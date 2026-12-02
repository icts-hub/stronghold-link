'use strict';
// Stronghold Link v3 — 双层架构协调器（Steam Lobby 控制面 + EasyTier 国内数据面）
//
// 核心原则：
//   1. 控制面（Steam Lobby）只做身份识别、邀请与建连信令（et_net_name / et_net_secret / et_peers / et_host_ip / et_game_port）；
//   2. 数据面（EasyTier）独立运行，Steam 控制面的瞬时抖动、超时或丢包绝不触发 EasyTier 重连或断开；
//   3. 退房、停机或异常退出时强制回收 EasyTier 子进程，严防僵尸进程与端口残留；
//   4. 向上暴露稳定状态机（idle / connecting / connected / error）、成员延迟与链路类型（direct / relay）、结构化日志与错误码。

const fs = require('node:fs');
const path = require('node:path');
const { createSteamControlPlane } = require('./control/steam-control.cjs');
const { createEasyTierDataPlane, DEFAULT_RPC_PORT } = require('./dataplane/easytier-driver.cjs');
const { discoverBestRelays } = require('./dataplane/relay-discovery.cjs');
const {
  ENGINE_EASYTIER,
  DEFAULT_HOST_IP,
  DEFAULT_GAME_PORT,
  DEFAULT_RELAY_NODES,
  normalizePort,
  normalizeGameProto,
  normalizeIpv4,
  normalizePeers,
  generateNetworkCredentials,
} = require('./control/signaling.cjs');

function loadEasyTierConfig(dataDir) {
  const defaults = {
    relayNodes: [...DEFAULT_RELAY_NODES],
    gamePort: DEFAULT_GAME_PORT,
    gameProto: 'tcp',
    hostIp: DEFAULT_HOST_IP,
    noTun: false,
  };
  if (!dataDir) return defaults;
  try {
    const p = path.join(dataDir, 'easytier-config.json');
    if (fs.existsSync(p)) {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      return {
        relayNodes: normalizePeers(raw.relayNodes, { allowDefault: true }),
        gamePort: normalizePort(raw.gamePort, DEFAULT_GAME_PORT),
        gameProto: normalizeGameProto(raw.gameProto),
        hostIp: normalizeIpv4(raw.hostIp, DEFAULT_HOST_IP),
        noTun: Boolean(raw.noTun),
      };
    }
  } catch { /* ignore */ }
  return defaults;
}

function saveEasyTierConfig(dataDir, cfg) {
  if (!dataDir) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const p = path.join(dataDir, 'easytier-config.json');
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      relayNodes: normalizePeers(cfg.relayNodes, { allowDefault: true }),
      gamePort: normalizePort(cfg.gamePort, DEFAULT_GAME_PORT),
      gameProto: normalizeGameProto(cfg.gameProto),
      hostIp: normalizeIpv4(cfg.hostIp, DEFAULT_HOST_IP),
      noTun: Boolean(cfg.noTun),
    }, null, 2), 'utf8');
    fs.renameSync(tmp, p);
  } catch { /* ignore */ }
}

function createRoomCoordinator({
  appDir = path.resolve(__dirname, '..'),
  dataDir = null,
  appId = 480,
  version = '0.15.0',
  onEvent = () => {},
  log = () => {},
  controlPlane = null,
  dataPlane = null,
  sdk = null,
  easyTierTransport = null,
  relayDiscoverer = null,
  rpcPort = DEFAULT_RPC_PORT,
  memberPollMs = 1500,
  callbackIntervalMs = 50,
  pollIntervalMs = 2500,
  noTun = null,
} = {}) {
  const saved = loadEasyTierConfig(dataDir);
  let gamePort = saved.gamePort;
  let gameProto = saved.gameProto;
  let hostIp = saved.hostIp;
  let relayNodes = saved.relayNodes;
  let useNoTun = noTun != null ? Boolean(noTun) : saved.noTun;
  let targetProcess = '';

  // 当前房间的 EasyTier 会话凭证（房主随机生成，成员从 Lobby Metadata 读取）
  let activeNetworkName = '';
  let activeNetworkSecret = '';
  let activeRoomPeers = [];
  let activeRoomHostIp = hostIp;
  let tunnelEnabled = false;

  let lastError = null;
  let lastErrorCode = null;
  const structuredLogs = [];

  const emit = (type, payload) => {
    try { onEvent(type, payload); } catch { /* ignore */ }
  };

  const pushLog = (message, { level = 'info', source = 'coordinator' } = {}) => {
    const ts = new Date().toISOString();
    const entry = { ts, level, source, message: String(message || '') };
    structuredLogs.push(entry);
    if (structuredLogs.length > 150) structuredLogs.shift();
    const formatted = `[${ts.slice(11, 19)}] [${source}] ${entry.message}`;
    log(formatted);
    emit('log', { line: formatted, entry });
  };

  const emitSnapshot = () => emit('state', snapshot());

  const control = controlPlane || createSteamControlPlane({
    appDir,
    appId,
    sdk,
    memberPollMs,
    callbackIntervalMs,
    onEvent: (type, payload) => {
      if (type === 'identity-ready') {
        pushLog(`Steam 身份已就绪：${payload.name || payload.steamId}`, { source: 'steam' });
      } else if (type === 'jitter') {
        // 控制面抖动：只记告警日志，绝不中断已建立的 EasyTier 隧道！
        pushLog(`Steam 控制面瞬时抖动（数据面保持不受影响）：${payload.message || payload.stage}`, {
          level: 'warn',
          source: 'steam',
        });
        return;
      } else if (type === 'members-changed') {
        handleMembersChanged(payload).catch((err) => {
          pushLog(`同步房间成员状态异常（数据面保持运行）：${(err && err.friendly) || err}`, {
            level: 'warn',
            source: 'steam',
          });
        });
      } else if (type === 'join-requested') {
        pushLog(`收到来自 ${payload.friendName || payload.friendSteamId} 的 Steam 房间邀请`, { source: 'steam' });
        emit('join-requested', payload);
      } else if (type === 'error') {
        // 仅在数据面未连接时才将 Steam 报错暴露为全局错误；已建连时控制面报错不破坏数据面
        if (!dataplane.snapshot().ready) {
          lastError = payload.message || 'Steam 控制面异常';
          lastErrorCode = payload.code || 'ESTEAM_ERROR';
        }
        pushLog(`Steam 控制面异常：${payload.message || '未知错误'}`, { level: 'error', source: 'steam' });
      }
      emitSnapshot();
    },
  });

  const dataplane = dataPlane || createEasyTierDataPlane({
    appDir,
    rpcPort,
    pollIntervalMs,
    noTun: useNoTun,
    transport: easyTierTransport,
    onEvent: (type, payload) => {
      if (type === 'log') {
        pushLog(payload.line, { source: 'easytier' });
        return;
      }
      if (type === 'relay-warning') {
        pushLog(`国内中转节点连接波动：${payload.line}`, { level: 'warn', source: 'easytier' });
        return;
      }
      if (type === 'peers') {
        // 成员在 DHCP 模式下拿到虚拟 IP 后，自动回写 Steam Lobby Member Metadata 供房主匹配延迟
        const cp = control.snapshot();
        if (cp.inRoom && payload && payload.virtualIp) {
          control.updateMemberSignaling?.({
            ip: payload.virtualIp,
            hostname: dataplane.snapshot().hostname || '',
            ready: true,
          });
        }
        emitSnapshot();
        return;
      }
      if (type === 'state') {
        if (payload && payload.ready) {
          lastError = null;
          lastErrorCode = null;
        } else if (payload && payload.error) {
          lastError = payload.error;
          lastErrorCode = payload.errorCode || 'EDATAPLANE_ERROR';
          pushLog(`数据面异常 [${lastErrorCode}]：${lastError}`, { level: 'error', source: 'easytier' });
        }
        emitSnapshot();
      }
    },
  });

  function buildGuestPortForwards(targetHostIp, targetPort, proto) {
    if (!targetHostIp || !targetPort) return [];
    const forwards = [];
    if (proto === 'tcp' || proto === 'both') {
      forwards.push(`tcp://127.0.0.1:${targetPort}/${targetHostIp}:${targetPort}`);
    }
    if (proto === 'udp' || proto === 'both') {
      forwards.push(`udp://127.0.0.1:${targetPort}/${targetHostIp}:${targetPort}`);
    }
    return forwards;
  }

  async function ensureGuestDataPlaneConnected(hostMeta) {
    if (!hostMeta || !hostMeta.networkName || !hostMeta.networkSecret) return;
    const dp = dataplane.snapshot();
    // 已连接至同一 EasyTier 网络，绝不重复重启
    if (dp.ready && dp.networkName === hostMeta.networkName) return;

    activeNetworkName = hostMeta.networkName;
    activeNetworkSecret = hostMeta.networkSecret;
    activeRoomPeers = normalizePeers(hostMeta.peers, { allowDefault: true });
    activeRoomHostIp = normalizeIpv4(hostMeta.hostIp, DEFAULT_HOST_IP);
    if (hostMeta.gamePort) gamePort = hostMeta.gamePort;
    if (hostMeta.gameProto) gameProto = hostMeta.gameProto;

    const cp = control.snapshot();
    const suffix = cp.steamId ? String(cp.steamId).slice(-6) : String(process.pid);
    const portForwards = buildGuestPortForwards(activeRoomHostIp, gamePort, gameProto);

    const dpSnap = await dataplane.start({
      role: 'guest',
      networkName: activeNetworkName,
      networkSecret: activeNetworkSecret,
      peers: activeRoomPeers,
      hostIp: activeRoomHostIp,
      hostname: `shl-${suffix}`,
      noTun: useNoTun,
      portForwards,
    });
    tunnelEnabled = true;
    control.updateMemberSignaling?.({
      ip: dpSnap.virtualIp || '',
      hostname: dpSnap.hostname || `shl-${suffix}`,
      ready: Boolean(dpSnap.ready),
    });
    pushLog(`EasyTier 已以 DHCP 模式加入网络 ${activeNetworkName}，本机虚拟 IP：${dpSnap.virtualIp || '分配中'}`, {
      source: 'easytier',
    });
  }

  async function handleMembersChanged(payload) {
    const cp = control.snapshot();
    const host = payload && payload.host ? payload.host : cp.host;
    // 成员端首次拿到房主 Lobby Metadata 时拉起 EasyTier；已连接则不再触发重连
    if (!cp.isOwner && cp.inRoom && host && host.networkName && host.networkSecret) {
      if (!dataplane.snapshot().ready || dataplane.snapshot().networkName !== host.networkName) {
        await ensureGuestDataPlaneConnected(host);
      }
    }
    emitSnapshot();
  }

  async function init({ argv = process.argv } = {}) {
    lastError = null;
    lastErrorCode = null;
    try {
      await control.attach();
    } catch (err) {
      lastError = (err && err.friendly) || String(err);
      lastErrorCode = (err && err.code) || 'ESTEAM_OFFLINE';
      emitSnapshot();
      return { ok: false, code: lastErrorCode, error: lastError, state: snapshot() };
    }

    const cliLobby = control.connectLobbyFromCommandLine?.(argv);
    if (cliLobby) {
      pushLog(`检测到 Steam 启动邀请参数，正在自动加入房间 ${cliLobby}`);
      return joinRoom({ lobbyId: cliLobby });
    }

    // 后台异步预热国内可用节点测速（不阻塞启动，建房时直接复用最优节点）
    if (!easyTierTransport) {
      discoverRelays({ forceRefresh: false, quiet: true }).catch(() => {});
    }

    emitSnapshot();
    return { ok: true, state: snapshot() };
  }

  async function discoverRelays({ forceRefresh = true, quiet = false } = {}) {
    const fn = typeof relayDiscoverer === 'function' ? relayDiscoverer : discoverBestRelays;
    const res = await fn({
      preferred: relayNodes,
      dataDir,
      maxNodes: 3,
      forceRefresh: Boolean(forceRefresh),
      log: (m) => { if (!quiet) pushLog(m, { source: 'relay' }); },
    });
    if (res && Array.isArray(res.nodes) && res.nodes.length > 0) {
      relayNodes = res.nodes;
      if (Array.isArray(res.alive) && res.alive.length > 0) {
        const summary = res.alive.map((a) => `${a.uri} (${a.latencyMs}ms)`).join(', ');
        pushLog(`已自动优选国内可用中转节点：${summary}`, { source: 'relay' });
      }
    }
    emitSnapshot();
    return { ok: true, nodes: [...relayNodes], alive: (res && res.alive) || [], source: (res && res.source) || 'seed', state: snapshot() };
  }

  async function createRoom(config = {}) {
    const opts = config && typeof config === 'object' ? config : {};
    if (opts.gamePort) {
      const p = normalizePort(opts.gamePort, null);
      if (p) gamePort = p;
    }
    if (opts.gameProto) gameProto = normalizeGameProto(opts.gameProto);
    if (typeof opts.targetProcess === 'string') targetProcess = opts.targetProcess.trim().slice(0, 64);
    if (opts.hostIp) hostIp = normalizeIpv4(opts.hostIp, DEFAULT_HOST_IP);
    if (opts.relayNodes || opts.peers) {
      relayNodes = normalizePeers(opts.relayNodes || opts.peers, { allowDefault: true });
    }
    if (typeof opts.noTun === 'boolean') useNoTun = opts.noTun;

    lastError = null;
    lastErrorCode = null;
    emitSnapshot();

    try {
      const cpSnap = await control.attach();
      const creds = generateNetworkCredentials();
      activeNetworkName = creds.networkName;
      activeNetworkSecret = creds.networkSecret;

      // 建房前自动测速并优选当前在线的国内中转节点（若调用方未显式禁用且非纯 mock 传输层）
      if (!opts.skipRelayDiscovery && (!easyTierTransport || typeof relayDiscoverer === 'function')) {
        try {
          await discoverRelays({ forceRefresh: false });
        } catch { /* 探测失败则沿用已有 relayNodes */ }
      }

      activeRoomPeers = [...relayNodes];
      activeRoomHostIp = hostIp;

      const suffix = cpSnap.steamId ? String(cpSnap.steamId).slice(-6) : String(process.pid);
      const dpSnap = await dataplane.start({
        role: 'host',
        networkName: activeNetworkName,
        networkSecret: activeNetworkSecret,
        peers: activeRoomPeers,
        hostIp: activeRoomHostIp,
        hostname: `shl-host-${suffix}`,
        noTun: useNoTun,
      });

      const created = await control.createRoom({
        maxMembers: Number(opts.maxMembers) > 0 ? Number(opts.maxMembers) : 8,
        type: opts.type || 'friends',
        networkName: activeNetworkName,
        networkSecret: activeNetworkSecret,
        peers: activeRoomPeers,
        hostIp: activeRoomHostIp,
        gamePort,
        gameProto,
        nodeInfo: dpSnap,
        version,
      });

      if (!created || !created.ok) {
        // 建房失败时必须立刻清理 EasyTier，防止孤儿进程残留
        await dataplane.stop();
        lastError = (created && created.error) || '创建 Steam 房间失败';
        lastErrorCode = (created && created.code) || 'ELOBBY_CREATE_FAILED';
        emitSnapshot();
        return { ok: false, code: lastErrorCode, error: lastError, state: snapshot() };
      }

      tunnelEnabled = true;
      pushLog(`已创建联机房间 ${created.lobbyId}（网络 ${activeNetworkName}，房主 IP ${activeRoomHostIp}:${gamePort}）`);
      emitSnapshot();
      return {
        ok: true,
        lobbyId: created.lobbyId,
        networkName: activeNetworkName,
        hostIp: activeRoomHostIp,
        gamePort,
        state: snapshot(),
      };
    } catch (err) {
      await dataplane.stop().catch(() => {});
      lastError = (err && err.friendly) || String(err && err.message ? err.message : err);
      lastErrorCode = (err && err.code) || 'ECREATE_ROOM_FAILED';
      emitSnapshot();
      return { ok: false, code: lastErrorCode, error: lastError, state: snapshot() };
    }
  }

  async function joinRoom(input) {
    const lobbyId = typeof input === 'string'
      ? input.trim()
      : String((input && input.lobbyId) || '').trim();
    if (!lobbyId) {
      return { ok: false, code: 'EINPUT', error: '请提供有效的 Steam 房间号。', state: snapshot() };
    }

    lastError = null;
    lastErrorCode = null;
    emitSnapshot();

    try {
      await control.attach();
      const joined = await control.joinRoom(lobbyId);
      if (!joined || !joined.ok) {
        lastError = (joined && joined.error) || '加入 Steam 房间失败';
        lastErrorCode = (joined && joined.code) || 'ELOBBY_JOIN_FAILED';
        emitSnapshot();
        return { ok: false, code: lastErrorCode, error: lastError, state: snapshot() };
      }

      const host = joined.host || control.snapshot().host;
      if (host && host.networkName && host.networkSecret) {
        await ensureGuestDataPlaneConnected(host);
      } else {
        pushLog(`已进入房间 ${lobbyId}，等待房主同步 EasyTier 组网信令…`);
      }

      emitSnapshot();
      return { ok: true, lobbyId, state: snapshot() };
    } catch (err) {
      await dataplane.stop().catch(() => {});
      control.leaveRoom();
      lastError = (err && err.friendly) || String(err && err.message ? err.message : err);
      lastErrorCode = (err && err.code) || 'EJOIN_ROOM_FAILED';
      emitSnapshot();
      return { ok: false, code: lastErrorCode, error: lastError, state: snapshot() };
    }
  }

  async function leaveRoom() {
    tunnelEnabled = false;
    activeNetworkName = '';
    activeNetworkSecret = '';
    activeRoomPeers = [];
    control.leaveRoom();
    await dataplane.stop();
    lastError = null;
    lastErrorCode = null;
    pushLog('已退出联机房间并回收 EasyTier 进程');
    emitSnapshot();
    return { ok: true, state: snapshot() };
  }

  async function toggleTunnel({ enabled, gamePort: nextPort, gameProto: nextProto } = {}) {
    if (nextPort) {
      const p = normalizePort(nextPort, null);
      if (p) gamePort = p;
    }
    if (nextProto) gameProto = normalizeGameProto(nextProto);
    const want = Boolean(enabled);
    const cp = control.snapshot();
    if (!cp.inRoom) {
      return { ok: false, code: 'ENOROOM', error: '当前未加入任何房间。', state: snapshot() };
    }

    try {
      if (!want) {
        tunnelEnabled = false;
        await dataplane.stop();
        pushLog('已暂停 EasyTier 数据面隧道');
      } else if (cp.isOwner) {
        const suffix = cp.steamId ? String(cp.steamId).slice(-6) : String(process.pid);
        const dpSnap = await dataplane.start({
          role: 'host',
          networkName: activeNetworkName,
          networkSecret: activeNetworkSecret,
          peers: activeRoomPeers.length ? activeRoomPeers : relayNodes,
          hostIp: activeRoomHostIp,
          hostname: `shl-host-${suffix}`,
          noTun: useNoTun,
        });
        tunnelEnabled = true;
        control.updateHostSignaling({
          networkName: activeNetworkName,
          networkSecret: activeNetworkSecret,
          peers: activeRoomPeers.length ? activeRoomPeers : relayNodes,
          hostIp: activeRoomHostIp,
          gamePort,
          gameProto,
          version,
        });
        control.updateMemberSignaling({ ip: dpSnap.virtualIp || activeRoomHostIp, hostname: dpSnap.hostname, ready: true });
      } else {
        await ensureGuestDataPlaneConnected(cp.host);
      }
      emitSnapshot();
      return { ok: true, state: snapshot() };
    } catch (err) {
      lastError = (err && err.friendly) || String(err && err.message ? err.message : err);
      lastErrorCode = (err && err.code) || 'ETUNNEL_FAILED';
      emitSnapshot();
      return { ok: false, code: lastErrorCode, error: lastError, state: snapshot() };
    }
  }

  async function inviteFriends() {
    const res = control.openInviteOverlay();
    if (!res.ok && res.fallbackFriends) {
      const friends = await control.listFriends();
      return { ...res, friends };
    }
    return res;
  }

  async function inviteFriend(steamId) {
    return control.inviteFriend(steamId);
  }

  async function listFriends() {
    return control.listFriends();
  }

  async function updateSettings(params = {}) {
    const input = params && typeof params === 'object' ? params : {};
    let relayChanged = false;
    let portChanged = false;

    if (input.relayNodes !== undefined || input.peers !== undefined) {
      const nextPeers = normalizePeers(input.relayNodes !== undefined ? input.relayNodes : input.peers, { allowDefault: true });
      if (JSON.stringify(nextPeers) !== JSON.stringify(relayNodes)) {
        relayNodes = nextPeers;
        relayChanged = true;
      }
    }
    if (input.gamePort !== undefined) {
      const p = normalizePort(input.gamePort, null);
      if (p && p !== gamePort) {
        gamePort = p;
        portChanged = true;
      }
    }
    if (input.gameProto !== undefined) {
      gameProto = normalizeGameProto(input.gameProto);
    }
    if (typeof input.targetProcess === 'string') {
      targetProcess = input.targetProcess.trim().slice(0, 64);
    }
    if (input.hostIp !== undefined) {
      hostIp = normalizeIpv4(input.hostIp, DEFAULT_HOST_IP);
    }
    if (typeof input.noTun === 'boolean') {
      useNoTun = input.noTun;
    }

    saveEasyTierConfig(dataDir, { relayNodes, gamePort, gameProto, hostIp, noTun: useNoTun });

    const cp = control.snapshot();
    if (cp.inRoom && cp.isOwner) {
      if (relayChanged && activeNetworkName && activeNetworkSecret) {
        activeRoomPeers = [...relayNodes];
        const suffix = cp.steamId ? String(cp.steamId).slice(-6) : String(process.pid);
        try {
          await dataplane.start({
            role: 'host',
            networkName: activeNetworkName,
            networkSecret: activeNetworkSecret,
            peers: activeRoomPeers,
            hostIp: activeRoomHostIp,
            hostname: `shl-host-${suffix}`,
            noTun: useNoTun,
          });
          control.updateHostSignaling({
            networkName: activeNetworkName,
            networkSecret: activeNetworkSecret,
            peers: activeRoomPeers,
            hostIp: activeRoomHostIp,
            gamePort,
            gameProto,
            version,
          });
          pushLog(`已更新国内中转节点并热切换 EasyTier：${activeRoomPeers.join(', ')}`);
        } catch (err) {
          lastError = (err && err.friendly) || String(err);
          lastErrorCode = (err && err.code) || 'ESETTINGS_APPLY_FAILED';
        }
      } else if (portChanged && activeNetworkName) {
        control.updateHostSignaling({
          networkName: activeNetworkName,
          networkSecret: activeNetworkSecret,
          peers: activeRoomPeers.length ? activeRoomPeers : relayNodes,
          hostIp: activeRoomHostIp,
          gamePort,
          gameProto,
          version,
        });
      }
    }

    emitSnapshot();
    return { ok: true, state: snapshot() };
  }

  async function retry() {
    lastError = null;
    lastErrorCode = null;
    emitSnapshot();
    try {
      await control.attach();
      const cp = control.snapshot();
      if (cp.inRoom) {
        if (cp.isOwner && activeNetworkName && activeNetworkSecret) {
          const suffix = cp.steamId ? String(cp.steamId).slice(-6) : String(process.pid);
          await dataplane.start({
            role: 'host',
            networkName: activeNetworkName,
            networkSecret: activeNetworkSecret,
            peers: activeRoomPeers.length ? activeRoomPeers : relayNodes,
            hostIp: activeRoomHostIp,
            hostname: `shl-host-${suffix}`,
            noTun: useNoTun,
          });
          tunnelEnabled = true;
        } else if (!cp.isOwner && cp.host) {
          await ensureGuestDataPlaneConnected(cp.host);
        }
      }
      emitSnapshot();
      return { ok: true, state: snapshot() };
    } catch (err) {
      lastError = (err && err.friendly) || String(err && err.message ? err.message : err);
      lastErrorCode = (err && err.code) || 'ERETRY_FAILED';
      emitSnapshot();
      return { ok: false, code: lastErrorCode, error: lastError, state: snapshot() };
    }
  }

  function computeRoomState(cp, dp) {
    if (dp.ready) return 'connected';
    if (dp.state === 'connecting') return 'connecting';
    if (lastError || dp.state === 'error' || (!cp.inRoom && cp.error)) return 'error';
    if (cp.inRoom) return 'connecting';
    return 'idle';
  }

  function snapshot() {
    const cp = control.snapshot();
    const dp = dataplane.snapshot();
    const peerByIp = dp.peerMap || {};
    const peerByHost = new Map((dp.peers || []).filter((p) => p.hostname).map((p) => [p.hostname, p]));

    const members = (cp.members || []).map((m) => {
      const memberIp = m.ip || (m.owner ? (cp.host?.hostIp || activeRoomHostIp) : '');
      const matched = (memberIp && peerByIp[memberIp]) || (m.hostname && peerByHost.get(m.hostname)) || null;
      const linkType = m.self ? 'local' : (matched ? matched.linkType : 'unknown');
      return {
        steamId: m.steamId,
        name: m.name,
        avatar: m.avatar || '',
        owner: Boolean(m.owner),
        self: Boolean(m.self),
        virtualIp: memberIp || (matched ? matched.virtualIp : ''),
        ready: Boolean(m.ready || memberIp || matched),
        latencyMs: m.self ? 0 : (matched ? matched.latencyMs : null),
        linkType,
        direct: linkType === 'direct',
      };
    });

    const roomState = computeRoomState(cp, dp);
    const effectiveNoTun = Boolean(useNoTun || dp.noTun);
    const connectHost = effectiveNoTun ? '127.0.0.1' : (cp.host?.hostIp || activeRoomHostIp || DEFAULT_HOST_IP);
    const localAddress = `${connectHost}:${gamePort}`;

    return {
      version,
      state: roomState,
      connectionState: roomState === 'idle' ? 'disconnected' : roomState,
      identity: {
        steamReady: cp.ready,
        steamId: cp.steamId || '',
        name: cp.name || '未连接 Steam',
        avatar: cp.avatar || '',
      },
      error: lastError || dp.error || (!dp.ready ? cp.error : null) || null,
      errorCode: lastErrorCode || dp.errorCode || null,
      inRoom: cp.inRoom,
      lobbyId: cp.lobbyId || '',
      isOwner: cp.isOwner,
      members,
      tunnel: {
        enabled: Boolean(tunnelEnabled && dp.ready),
        gamePort,
        gameProto,
        targetProcess,
        hostIp: cp.host?.hostIp || activeRoomHostIp,
        localAddress,
        mode: cp.isOwner ? 'host' : 'guest',
      },
      settings: {
        relayNodes: [...relayNodes],
        gamePort,
        gameProto,
        targetProcess,
        hostIp,
        noTun: useNoTun,
      },
      diagnostics: {
        engine: ENGINE_EASYTIER,
        dataplaneState: dp.state,
        pid: dp.pid,
        rpcPortal: dp.rpcPortal,
        networkName: dp.networkName || activeNetworkName,
        virtualIp: dp.virtualIp || '',
        peerId: dp.peerId || '',
        hostname: dp.hostname || '',
        easytierVersion: dp.version || '',
        peers: dp.peers || [],
        relayWarnings: dp.relayWarnings || [],
        steamAppId: cp.appId,
        logs: structuredLogs.slice(-60).map((e) => `[${e.ts.slice(11, 19)}] [${e.source}] ${e.message}`),
        structuredLogs: structuredLogs.slice(-60),
      },
    };
  }

  async function stop() {
    await leaveRoom();
    await control.stop();
  }

  return {
    init,
    createRoom,
    joinRoom,
    leaveRoom,
    toggleTunnel,
    inviteFriends,
    openInviteOverlay: inviteFriends,
    inviteFriend,
    listFriends,
    updateSettings,
    discoverRelays,
    retry,
    getState: snapshot,
    snapshot,
    stop,
    _internals: { control, dataplane },
  };
}

module.exports = {
  createRoomCoordinator,
  loadEasyTierConfig,
  saveEasyTierConfig,
  DEFAULT_GAME_PORT,
  DEFAULT_HOST_IP,
  DEFAULT_RELAY_NODES,
};
