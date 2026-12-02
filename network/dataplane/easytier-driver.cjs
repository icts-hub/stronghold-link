'use strict';
// Stronghold Link v3 — 数据面：EasyTier 国内中转与虚拟组网驱动
//
// 核心职责：
//   1. 自动检测 bin/easytier-core.exe、bin/easytier-cli.exe 与 bin/wintun.dll，缺失时给出明确错误码与安装指引；
//   2. 房主固定虚拟 IP（如 10.126.126.1），成员 DHCP（-d）接入同一高熵随机网络，启用 --enable-kcp-proxy 与 --latency-first；
//   3. 通过本地 RPC 门户（--rpc-portal 127.0.0.1:<port>）定时调用 easytier-cli -o json 采集真实延迟（ms）与链路类型（direct / relay）；
//   4. 严防僵尸进程：维护活跃 PID 注册表，进程退出 / 信号中断 / 异常崩溃 / 退房时同步/异步 taskkill /F /T 强制回收。

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const readline = require('node:readline');
const { spawn, execFile, execFileSync } = require('node:child_process');
const {
  ENGINE_EASYTIER,
  DEFAULT_HOST_IP,
  DEFAULT_RELAY_NODES,
  normalizeIpv4,
  normalizePeers,
  normalizePort,
} = require('../control/signaling.cjs');

const DEFAULT_RPC_PORT = 15888;
const DEFAULT_POLL_MS = 2500;
const READY_TIMEOUT_MS = 15000;

// 全局活跃子进程表：即便父进程崩溃或意外退出，process.on('exit') 也能同步清干净，保证 0 残留
const ACTIVE_PIDS = new Set();
let exitHooksInstalled = false;

function killPidTreeSync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  ACTIVE_PIDS.delete(pid);
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 4000,
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch { /* 进程可能已退出 */ }
}

function killPidTreeAsync(pid) {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) return resolve();
    ACTIVE_PIDS.delete(pid);
    if (process.platform === 'win32') {
      execFile('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        timeout: 4000,
      }, () => resolve());
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 200);
    }
  });
}

function installGlobalCleanupHooks() {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  process.on('exit', () => {
    for (const pid of Array.from(ACTIVE_PIDS)) {
      killPidTreeSync(pid);
    }
  });
}

function resolveBinaries(appDir, overrides = {}) {
  const isWin = process.platform === 'win32';
  const coreName = isWin ? 'easytier-core.exe' : 'easytier-core';
  const cliName = isWin ? 'easytier-cli.exe' : 'easytier-cli';

  const pick = (explicit, names) => {
    if (explicit) return explicit;
    for (const n of names) {
      const p = path.join(appDir, n);
      if (fs.existsSync(p)) return p;
    }
    return path.join(appDir, names[0]);
  };

  const corePath = pick(overrides.corePath, [path.join('bin', coreName), coreName]);
  const cliPath = pick(overrides.cliPath, [path.join('bin', cliName), cliName]);
  const wintunPath = isWin
    ? pick(overrides.wintunPath, [path.join('bin', 'wintun.dll'), 'wintun.dll'])
    : null;
  const packetPath = isWin
    ? pick(overrides.packetPath, [path.join('bin', 'Packet.dll'), 'Packet.dll'])
    : null;

  return { corePath, cliPath, wintunPath, packetPath };
}

function checkBinaries(appDir, { noTun = false, ...overrides } = {}) {
  const { corePath, cliPath, wintunPath, packetPath } = resolveBinaries(appDir, overrides);
  const missing = [];
  if (!fs.existsSync(corePath)) missing.push({ file: 'bin/easytier-core.exe', path: corePath, code: 'EEASYTIER_MISSING' });
  if (!fs.existsSync(cliPath)) missing.push({ file: 'bin/easytier-cli.exe', path: cliPath, code: 'EEASYTIER_CLI_MISSING' });
  if (process.platform === 'win32' && packetPath && !fs.existsSync(packetPath)) {
    missing.push({ file: 'bin/Packet.dll', path: packetPath, code: 'EEASYTIER_DLL_MISSING' });
  }
  if (process.platform === 'win32' && !noTun && wintunPath && !fs.existsSync(wintunPath)) {
    missing.push({ file: 'bin/wintun.dll', path: wintunPath, code: 'EWINTUN_MISSING' });
  }
  if (missing.length > 0) {
    const primary = missing[0];
    return {
      ok: false,
      code: primary.code,
      missing: missing.map((m) => m.file),
      corePath,
      cliPath,
      wintunPath,
      packetPath,
      message: `缺少 EasyTier 组件（${missing.map((m) => m.file).join(', ')}）。请运行 "node tools/download-easytier.cjs" 自动下载，或手动将官方 Windows x64 发行包中的 easytier-core.exe、easytier-cli.exe、wintun.dll、Packet.dll 放入 bin/ 目录。`,
    };
  }
  return { ok: true, code: null, missing: [], corePath, cliPath, wintunPath, packetPath, message: '' };
}

function checkTcpPortAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (err) => {
      resolve({ ok: false, code: err.code || 'EPORTINUSE', error: err.message });
    });
    srv.once('listening', () => {
      const addr = srv.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : port;
      srv.close(() => resolve({ ok: true, port: boundPort }));
    });
    try {
      srv.listen(port, host);
    } catch (err) {
      resolve({ ok: false, code: err.code || 'EPORTINUSE', error: err.message });
    }
  });
}

async function pickAvailableRpcPort(preferred = DEFAULT_RPC_PORT, host = '127.0.0.1') {
  const base = normalizePort(preferred, DEFAULT_RPC_PORT);
  for (let offset = 0; offset < 20; offset += 1) {
    const candidate = base + offset;
    if (candidate > 65535) break;
    const chk = await checkTcpPortAvailable(candidate, host);
    if (chk.ok) return { ok: true, port: chk.port || candidate };
  }
  return checkTcpPortAvailable(0, host);
}

function parseLatencyMs(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s || s === '-' || s === 'N/A') return null;
  const m = s.match(/([0-9]+(?:\.[0-9]+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function classifyLinkType(costRaw) {
  const s = String(costRaw || '').trim().toLowerCase();
  if (!s || s === 'local') return 'local';
  if (s === 'p2p' || s === 'direct' || s === '1') return 'direct';
  return 'relay';
}

function parsePeerList(rawJson) {
  const arr = Array.isArray(rawJson) ? rawJson : [];
  return arr.map((row) => {
    const ip = normalizeIpv4(row.ipv4 || row.cidr || '', '');
    const linkType = classifyLinkType(row.cost);
    const latencyMs = linkType === 'local' ? 0 : parseLatencyMs(row.lat_ms);
    return {
      peerId: String(row.id || ''),
      virtualIp: ip,
      hostname: String(row.hostname || ''),
      latencyMs,
      linkType,
      direct: linkType === 'direct',
      cost: String(row.cost || ''),
      lossRate: String(row.loss_rate || '-'),
      tunnelProto: String(row.tunnel_proto || '-'),
      natType: String(row.nat_type || 'Unknown'),
      version: String(row.version || ''),
    };
  });
}

function buildEasyTierArgs({
  role = 'host',
  networkName,
  networkSecret,
  peers = DEFAULT_RELAY_NODES,
  hostIp = DEFAULT_HOST_IP,
  rpcPort = DEFAULT_RPC_PORT,
  hostname = '',
  enableKcpProxy = true,
  latencyFirst = true,
  noTun = false,
  noListener = false,
  portForwards = [],
  extraArgs = [],
} = {}) {
  const args = [
    '--network-name', String(networkName || '').trim(),
    '--network-secret', String(networkSecret || '').trim(),
    '--rpc-portal', `127.0.0.1:${rpcPort}`,
  ];

  if (role === 'host') {
    args.push('--ipv4', normalizeIpv4(hostIp, DEFAULT_HOST_IP));
  } else {
    args.push('-d');
  }

  if (hostname) {
    args.push('--hostname', String(hostname).trim().slice(0, 48));
  }

  const normalizedPeers = normalizePeers(peers, { allowDefault: true });
  for (const uri of normalizedPeers) {
    args.push('-p', uri);
  }

  if (enableKcpProxy) args.push('--enable-kcp-proxy');
  if (latencyFirst) args.push('--latency-first');
  if (noListener) args.push('--no-listener');
  if (noTun) {
    args.push('--no-tun', '--use-smoltcp');
  }
  if (Array.isArray(portForwards)) {
    for (const pf of portForwards) {
      if (pf && typeof pf === 'string') args.push('--port-forward', pf);
    }
  }
  if (Array.isArray(extraArgs)) {
    for (const a of extraArgs) {
      if (typeof a === 'string' && a) args.push(a);
    }
  }
  return args;
}

function runCliJson(cliPath, rpcPortal, subcmd, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    execFile(cliPath, ['-p', rpcPortal, '-o', 'json', subcmd], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || err).trim();
        return reject(new Error(msg || `easytier-cli ${subcmd} failed`));
      }
      try {
        resolve(JSON.parse(String(stdout || '').trim()));
      } catch (parseErr) {
        reject(new Error(`easytier-cli ${subcmd} 返回非 JSON: ${parseErr.message}`));
      }
    });
  });
}

function createEasyTierDataPlane({
  appDir = path.resolve(__dirname, '../..'),
  corePath = null,
  cliPath = null,
  wintunPath = null,
  rpcPort = DEFAULT_RPC_PORT,
  strictRpcPort = false,
  pollIntervalMs = DEFAULT_POLL_MS,
  readyTimeoutMs = READY_TIMEOUT_MS,
  enableKcpProxy = true,
  latencyFirst = true,
  noTun = false,
  noListener = false,
  onEvent = () => {},
  transport = null, // 单元测试可注入模拟传输层
} = {}) {
  installGlobalCleanupHooks();

  let proc = null;
  let procPid = null;
  let pollTimer = null;
  let stopping = false;

  let state = 'idle'; // idle | connecting | connected | error
  let activeConfig = null;
  let activeConfigKey = '';
  let virtualIp = '';
  let peerId = '';
  let hostname = '';
  let version = '';
  let peers = []; // [{ peerId, virtualIp, hostname, latencyMs, linkType, direct, ... }]
  let peerMap = {}; // { [virtualIp]: peer }
  let relayErrors = [];
  let lastError = null;
  let lastErrorCode = null;
  let activeRpcPort = normalizePort(rpcPort, DEFAULT_RPC_PORT);

  const emit = (type, payload = {}) => {
    try { onEvent(type, payload); } catch { /* ignore */ }
  };

  function setState(next, errMsg = null, errCode = null) {
    state = next;
    lastError = errMsg;
    lastErrorCode = errCode;
    emit('state', snapshot());
  }

  function stopPollLoop() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  function startPollLoop() {
    if (pollTimer || pollIntervalMs <= 0) return;
    pollTimer = setInterval(() => {
      if (state === 'connected' || state === 'connecting') {
        pollStatusOnce().catch(() => { /* 单次轮询失败不中断隧道 */ });
      }
    }, pollIntervalMs);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  async function queryNodeAndPeers() {
    if (transport) {
      const node = await transport.getNode();
      const rawPeers = await transport.getPeers();
      return { node, rawPeers };
    }
    const bins = resolveBinaries(appDir, { corePath, cliPath, wintunPath });
    const portal = `127.0.0.1:${activeRpcPort}`;
    const [node, rawPeers] = await Promise.all([
      runCliJson(bins.cliPath, portal, 'node', 3000),
      runCliJson(bins.cliPath, portal, 'peer', 3000),
    ]);
    return { node, rawPeers };
  }

  async function pollStatusOnce() {
    if (!proc && !transport) return snapshot();
    const { node, rawPeers } = await queryNodeAndPeers();
    if (node && typeof node === 'object') {
      const ip = normalizeIpv4(node.ipv4_addr || node.ipv4 || '', '');
      if (ip) virtualIp = ip;
      if (node.peer_id != null) peerId = String(node.peer_id);
      if (node.hostname) hostname = String(node.hostname);
      if (node.version) version = String(node.version);
    }
    const parsed = parsePeerList(rawPeers);
    peers = parsed;
    const nextMap = {};
    for (const p of parsed) {
      if (p.virtualIp) nextMap[p.virtualIp] = p;
    }
    peerMap = nextMap;
    emit('peers', { virtualIp, peers, peerMap });
    return snapshot();
  }

  async function waitForRpcReady(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      if (stopping || (!transport && (!proc || proc.exitCode !== null))) {
        // 等待 stdout/stderr 管道最后几行日志刷完，避免误判 lastErrorCode
        if (!stopping) await new Promise((r) => setTimeout(r, 200));
        const msg = lastError || 'easytier-core 在就绪前意外退出';
        const err = new Error(msg);
        err.code = lastErrorCode || 'EDATAPLANE_EXITED';
        err.friendly = msg;
        throw err;
      }
      try {
        await pollStatusOnce();
        if (virtualIp || peerId) return true;
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    const err = new Error(`EasyTier RPC 就绪超时（${lastErr ? lastErr.message : '无响应'}）`);
    err.code = 'ERPC_TIMEOUT';
    err.friendly = 'EasyTier 核心启动超时，请检查本地防火墙或端口占用后重试。';
    throw err;
  }

  function makeConfigKey(cfg) {
    return JSON.stringify({
      role: cfg.role,
      networkName: cfg.networkName,
      networkSecret: cfg.networkSecret,
      hostIp: cfg.hostIp,
      peers: cfg.peers,
      rpcPort: cfg.rpcPort,
      noTun: cfg.noTun,
      portForwards: cfg.portForwards,
    });
  }

  async function start({
    role = 'host',
    networkName = '',
    networkSecret = '',
    peers: inputPeers = DEFAULT_RELAY_NODES,
    hostIp = DEFAULT_HOST_IP,
    rpcPort: overrideRpcPort = null,
    hostname: desiredHostname = '',
    noTun: overrideNoTun = null,
    noListener: overrideNoListener = null,
    portForwards = [],
    extraArgs = [],
  } = {}) {
    const netName = String(networkName || '').trim();
    const netSecret = String(networkSecret || '').trim();
    if (!netName || !netSecret) {
      const err = new Error('缺少 EasyTier 网络名或密钥');
      err.code = 'EINPUT';
      err.friendly = '缺少组网凭证（network_name / network_secret）。';
      throw err;
    }

    const resolvedPeers = normalizePeers(inputPeers, { allowDefault: true });
    const resolvedHostIp = normalizeIpv4(hostIp, DEFAULT_HOST_IP);
    const resolvedRpcPort = normalizePort(overrideRpcPort, activeRpcPort) || DEFAULT_RPC_PORT;
    const resolvedNoTun = overrideNoTun != null ? Boolean(overrideNoTun) : Boolean(noTun);
    const resolvedNoListener = overrideNoListener != null ? Boolean(overrideNoListener) : Boolean(noListener);

    const nextCfg = {
      role: role === 'guest' ? 'guest' : 'host',
      networkName: netName,
      networkSecret: netSecret,
      peers: resolvedPeers,
      hostIp: resolvedHostIp,
      rpcPort: resolvedRpcPort,
      hostname: String(desiredHostname || '').trim(),
      noTun: resolvedNoTun,
      noListener: resolvedNoListener,
      portForwards: Array.isArray(portForwards) ? portForwards : [],
      extraArgs: Array.isArray(extraArgs) ? extraArgs : [],
    };
    const nextKey = makeConfigKey(nextCfg);

    // 若已以相同参数稳定运行，直接复用（避免控制面抖动引起无谓重启）
    if (state === 'connected' && activeConfigKey === nextKey && (transport || (proc && proc.exitCode === null))) {
      return snapshot();
    }

    if (proc || (transport && state !== 'idle')) {
      await stop();
    }

    stopping = false;
    relayErrors = [];
    activeRpcPort = resolvedRpcPort;
    activeConfig = nextCfg;
    activeConfigKey = nextKey;
    virtualIp = nextCfg.role === 'host' ? resolvedHostIp : '';
    peerId = '';
    hostname = nextCfg.hostname;
    peers = [];
    peerMap = {};

    setState('connecting', null, null);

    if (transport) {
      try {
        await transport.start(nextCfg);
        await waitForRpcReady(readyTimeoutMs);
        setState('connected', null, null);
        startPollLoop();
        return snapshot();
      } catch (err) {
        const code = err.code || 'EDATAPLANE_START_FAILED';
        const msg = err.friendly || err.message || 'EasyTier 启动失败';
        setState('error', msg, code);
        throw err;
      }
    }

    // 1. 检查二进制与 wintun.dll
    const binCheck = checkBinaries(appDir, { corePath, cliPath, wintunPath, noTun: resolvedNoTun });
    if (!binCheck.ok) {
      setState('error', binCheck.message, binCheck.code);
      const err = new Error(binCheck.message);
      err.code = binCheck.code;
      err.friendly = binCheck.message;
      throw err;
    }

    // 2. 检查本地 RPC 端口：默认自动避让被占用端口，strictRpcPort=true 时严格报 EPORTINUSE
    if (strictRpcPort) {
      const portCheck = await checkTcpPortAvailable(activeRpcPort, '127.0.0.1');
      if (!portCheck.ok) {
        const msg = `EasyTier RPC 端口 127.0.0.1:${activeRpcPort} 已被占用，请关闭冲突进程或更换端口。`;
        setState('error', msg, 'EPORTINUSE');
        const err = new Error(msg);
        err.code = 'EPORTINUSE';
        err.friendly = msg;
        throw err;
      }
    } else {
      const picked = await pickAvailableRpcPort(activeRpcPort, '127.0.0.1');
      if (!picked.ok || !picked.port) {
        const msg = `无法分配 EasyTier 本地 RPC 端口（${picked.error || '无可用端口'}）。`;
        setState('error', msg, 'EPORTINUSE');
        const err = new Error(msg);
        err.code = 'EPORTINUSE';
        err.friendly = msg;
        throw err;
      }
      if (picked.port !== activeRpcPort) {
        emit('log', { stream: 'system', line: `RPC 端口 ${activeRpcPort} 已被占用，自动切换至空闲端口 ${picked.port}` });
        activeRpcPort = picked.port;
        nextCfg.rpcPort = picked.port;
      }
    }

    // 2.5 预检默认监听端口 11010：Guest 默认无需固定监听，Host 若未显式指定 -l 且 11010 已被占用则直接切 --no-listener
    const hasCustomListener = Array.isArray(nextCfg.extraArgs) && nextCfg.extraArgs.some((a) => a === '-l' || a === '--listeners');
    if (!nextCfg.noListener && !hasCustomListener) {
      if (nextCfg.role === 'guest') {
        nextCfg.noListener = true;
      } else {
        const l11010 = await checkTcpPortAvailable(11010, '0.0.0.0');
        if (!l11010.ok) {
          emit('log', { stream: 'system', line: '默认监听端口 11010 已被占用，自动启用 --no-listener 模式' });
          nextCfg.noListener = true;
        }
      }
    }

    // 3. 拉起 easytier-core 子进程（仅在 --no-tun 模式下附带 --port-forward）
    const args = buildEasyTierArgs({
      ...nextCfg,
      portForwards: nextCfg.noTun ? nextCfg.portForwards : [],
      enableKcpProxy,
      latencyFirst,
    });
    const child = spawn(binCheck.corePath, args, {
      cwd: path.dirname(binCheck.corePath),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    proc = child;
    procPid = child.pid || null;
    if (procPid) ACTIVE_PIDS.add(procPid);

    const handleLogLine = (stream, raw) => {
      const line = String(raw || '').trim();
      if (!line) return;
      emit('log', { stream, line });
      if (/connect to peer error|connection refused|handshake timeout/i.test(line)) {
        relayErrors.push(line);
        if (relayErrors.length > 20) relayErrors.shift();
        emit('relay-warning', { line });
      }
      if (/failed to listen|os error 10048|address already in use/i.test(line)) {
        lastErrorCode = 'ELISTENER_CONFLICT';
        lastError = '监听端口（11010）被占用，正在自动切换至免监听模式（--no-listener）。';
      } else if (/failed to create adapter|tun device error|0x80070005|access is denied|administrator|elevation|wintun/i.test(line)) {
        lastErrorCode = 'ETUN_PERMISSION';
        lastError = '创建虚拟网卡失败（需要管理员权限，正在切换至免管理员模式）。';
      }
    };

    const rlOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rlOut.on('line', (l) => handleLogLine('stdout', l));
    const rlErr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    rlErr.on('line', (l) => handleLogLine('stderr', l));

    child.on('exit', (code, signal) => {
      if (procPid) ACTIVE_PIDS.delete(procPid);
      if (proc === child) {
        proc = null;
        procPid = null;
      }
      stopPollLoop();
      if (!stopping && state !== 'idle') {
        const msg = lastError || `EasyTier 核心进程意外退出（code=${code ?? 'null'}, signal=${signal ?? 'none'}）`;
        setState('error', msg, lastErrorCode || 'EDATAPLANE_EXITED');
      }
    });

    try {
      await waitForRpcReady(readyTimeoutMs);
      setState('connected', null, null);
      startPollLoop();
      return snapshot();
    } catch (err) {
      const detectedCode = lastErrorCode || err.code || 'EDATAPLANE_START_FAILED';
      await stop();
      // 监听端口（11010~11013）被其他 EasyTier/程序占用时，自动回退到 --no-listener
      if (detectedCode === 'ELISTENER_CONFLICT' && !resolvedNoListener) {
        emit('log', { stream: 'system', line: '默认监听端口（11010）被占用，自动切换至 --no-listener 模式重试' });
        return start({
          role: nextCfg.role,
          networkName: nextCfg.networkName,
          networkSecret: nextCfg.networkSecret,
          peers: nextCfg.peers,
          hostIp: nextCfg.hostIp,
          rpcPort: nextCfg.rpcPort,
          hostname: nextCfg.hostname,
          noTun: resolvedNoTun,
          noListener: true,
          portForwards: nextCfg.portForwards,
          extraArgs: nextCfg.extraArgs,
        });
      }
      // 非管理员运行导致 WinTun 创建失败时，自动无缝回退到 --no-tun --use-smoltcp 用户态模式
      if (detectedCode === 'ETUN_PERMISSION' && !resolvedNoTun) {
        emit('log', { stream: 'system', line: '未获取管理员权限，自动切换至免管理员用户态模式（--no-tun + smoltcp）' });
        return start({
          role: nextCfg.role,
          networkName: nextCfg.networkName,
          networkSecret: nextCfg.networkSecret,
          peers: nextCfg.peers,
          hostIp: nextCfg.hostIp,
          rpcPort: nextCfg.rpcPort,
          hostname: nextCfg.hostname,
          noTun: true,
          noListener: resolvedNoListener,
          portForwards: nextCfg.portForwards,
          extraArgs: nextCfg.extraArgs,
        });
      }
      const msg = err.friendly || err.message || 'EasyTier 启动失败';
      setState('error', msg, detectedCode);
      throw err;
    }
  }

  async function stop() {
    stopping = true;
    stopPollLoop();
    const pidToKill = procPid;
    const childRef = proc;
    proc = null;
    procPid = null;
    activeConfig = null;
    activeConfigKey = '';
    peers = [];
    peerMap = {};
    virtualIp = '';
    peerId = '';

    if (transport && typeof transport.stop === 'function') {
      try { await transport.stop(); } catch { /* ignore */ }
    }
    if (pidToKill) {
      await killPidTreeAsync(pidToKill);
    } else if (childRef && !childRef.killed) {
      try { childRef.kill('SIGKILL'); } catch { /* ignore */ }
    }
    state = 'idle';
    lastError = null;
    lastErrorCode = null;
    emit('state', snapshot());
    return { stopped: true };
  }

  function snapshot() {
    return {
      engine: ENGINE_EASYTIER,
      state,
      ready: state === 'connected',
      pid: procPid,
      rpcPortal: `127.0.0.1:${activeRpcPort}`,
      role: activeConfig ? activeConfig.role : null,
      networkName: activeConfig ? activeConfig.networkName : '',
      hostIp: activeConfig ? activeConfig.hostIp : DEFAULT_HOST_IP,
      noTun: Boolean(activeConfig && activeConfig.noTun),
      relayNodes: activeConfig ? [...activeConfig.peers] : [...DEFAULT_RELAY_NODES],
      virtualIp,
      peerId,
      hostname,
      version,
      peers: peers.map((p) => ({ ...p })),
      peerMap: { ...peerMap },
      relayWarnings: relayErrors.slice(-5),
      error: lastError,
      errorCode: lastErrorCode,
    };
  }

  return {
    start,
    stop,
    pollStatusOnce,
    snapshot,
    checkBinaries: (opts) => checkBinaries(appDir, { corePath, cliPath, wintunPath, noTun, ...opts }),
    get pid() { return procPid; },
    get state() { return state; },
  };
}

module.exports = {
  DEFAULT_RPC_PORT,
  DEFAULT_POLL_MS,
  ACTIVE_PIDS,
  resolveBinaries,
  checkBinaries,
  checkTcpPortAvailable,
  parseLatencyMs,
  classifyLinkType,
  parsePeerList,
  buildEasyTierArgs,
  killPidTreeSync,
  killPidTreeAsync,
  createEasyTierDataPlane,
};
