'use strict';
// Stronghold Link v3 — Steam Lobby 控制面 + EasyTier 国内数据面单元测试

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { encodeRgbaToDataUri } = require('../network/control/avatar-png.cjs');
const {
  PROTO_TAG,
  ENGINE_EASYTIER,
  DEFAULT_HOST_IP,
  DEFAULT_GAME_PORT,
  DEFAULT_RELAY_NODES,
  LOBBY_KEYS,
  generateNetworkCredentials,
  encodeHostMetadata,
  decodeHostMetadata,
  encodeMemberMetadata,
  decodeMemberMetadata,
  diffMembers,
} = require('../network/control/signaling.cjs');
const { createEasyTierDataPlane, checkBinaries, buildEasyTierArgs, parsePeerList } = require('../network/dataplane/easytier-driver.cjs');
const { discoverBestRelays } = require('../network/dataplane/relay-discovery.cjs');
const { createRoomCoordinator } = require('../network/room-coordinator.cjs');
const { createBusiness } = require('../backend/business.cjs');

function createMockSteamSdk({
  steamId = '76561198000000001',
  name = 'HostPlayer',
  failLobbyCreate = false,
} = {}) {
  const lobbyData = new Map();
  const memberData = new Map();
  let members = [steamId];
  let inviteOpened = null;
  let invitedUsers = [];
  let joinCallback = null;
  let jitterEnabled = false;

  return {
    getStatus: () => ({ initialized: true, steamId, appId: 480 }),
    runCallbacks: () => {},
    shutdown: () => {},
    friends: {
      getPersonaName: () => name,
      getFriendPersonaName: (id) => (id === steamId ? name : `Friend-${id.slice(-4)}`),
      getMediumFriendAvatar: () => 1,
      getAllFriends: () => [
        { steamId: '76561198000000002', personaName: 'Alice', relationship: 3, personaState: 1 },
      ],
    },
    utils: {
      getImageRGBA: () => ({ width: 2, height: 2, data: Buffer.alloc(16, 200) }),
    },
    overlay: {
      activateGameOverlayInviteDialog: (id) => { inviteOpened = String(id); },
    },
    matchmaking: {
      createLobby: async () => (failLobbyCreate ? { success: false } : { success: true, lobbyId: '109775241840643818' }),
      joinLobby: async () => ({ success: true }),
      leaveLobby: () => {},
      requestLobbyData: () => true,
      setLobbyJoinable: () => true,
      setLobbyData: (lid, k, v) => { lobbyData.set(`${lid}:${k}`, v); return true; },
      getLobbyData: (lid, k) => {
        if (jitterEnabled) throw new Error('Steam backend timeout');
        return lobbyData.get(`${lid}:${k}`) || '';
      },
      setLobbyMemberData: (lid, k, v) => { memberData.set(`${lid}:${steamId}:${k}`, v); },
      getLobbyMemberData: (lid, mid, k) => {
        if (jitterEnabled) throw new Error('Steam backend timeout');
        return memberData.get(`${lid}:${mid}:${k}`) || '';
      },
      getLobbyMembers: () => {
        if (jitterEnabled) throw new Error('Steam backend timeout');
        return [...members];
      },
      getLobbyOwner: () => steamId,
      inviteUserToLobby: (lid, target) => { invitedUsers.push({ lid, target }); return true; },
      onGameLobbyJoinRequested: (cb) => { joinCallback = cb; return () => { joinCallback = null; }; },
      getConnectLobbyIdFromCommandLine: () => null,
    },
    _test: {
      lobbyData,
      setJitter: (v) => { jitterEnabled = Boolean(v); },
      addMember: (id, ip = '10.126.126.2') => {
        if (!members.includes(id)) members.push(id);
        memberData.set(`109775241840643818:${id}:et_member_ip`, ip);
        memberData.set(`109775241840643818:${id}:et_member_ready`, '1');
      },
      triggerJoinRequest: (lobbyId, friendSteamId) => joinCallback?.({ lobbyId, friendSteamId }),
      getInviteOpened: () => inviteOpened,
      getInvitedUsers: () => invitedUsers,
    },
  };
}

function createMockEasyTierTransport({
  virtualIp = '10.126.126.1',
  peers = [
    { id: '1001', ipv4: '10.126.126.1', hostname: 'shl-host', cost: 'Local', lat_ms: '-', loss_rate: '-', tunnel_proto: '-', nat_type: 'Open' },
    { id: '1002', ipv4: '10.126.126.2', hostname: 'shl-guest', cost: 'p2p', lat_ms: '18.5', loss_rate: '0%', tunnel_proto: 'udp', nat_type: 'FullCone' },
  ],
} = {}) {
  let startCalls = 0;
  let stopCalls = 0;
  let lastConfig = null;
  return {
    start: async (cfg) => { startCalls += 1; lastConfig = cfg; },
    stop: async () => { stopCalls += 1; },
    getNode: async () => ({
      peer_id: 1001,
      ipv4_addr: `${virtualIp}/24`,
      hostname: (lastConfig && lastConfig.hostname) || 'shl-host',
      version: '2.6.4-mock',
    }),
    getPeers: async () => peers,
    stats: () => ({ startCalls, stopCalls, lastConfig }),
  };
}

describe('Stronghold Link v3 — Steam Lobby + EasyTier Architecture', () => {
  it('encodes RGBA avatars into valid PNG data URIs', () => {
    const rgba = Buffer.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
    const uri = encodeRgbaToDataUri(rgba, 2, 2);
    assert.ok(uri.startsWith('data:image/png;base64,'));
    const raw = Buffer.from(uri.split(',')[1], 'base64');
    assert.deepEqual(raw.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
  });

  it('generates high-entropy network credentials and round-trips Lobby Metadata with fallbacks', () => {
    const c1 = generateNetworkCredentials();
    const c2 = generateNetworkCredentials();
    assert.match(c1.networkName, /^shlink-[0-9a-f]{8}$/);
    assert.equal(c1.networkSecret.length, 16);
    assert.notEqual(c1.networkName, c2.networkName);
    assert.notEqual(c1.networkSecret, c2.networkSecret);

    const encoded = encodeHostMetadata({
      networkName: c1.networkName,
      networkSecret: c1.networkSecret,
      peers: ['tcp://cn-relay.example.com:11010', 'udp://cn-relay.example.com:11010'],
      hostIp: '10.126.126.1',
      gamePort: 25565,
      hostSteamId: '76561198000000001',
      version: '0.14.7',
    });
    assert.equal(encoded[LOBBY_KEYS.networkName], c1.networkName);
    assert.equal(encoded[LOBBY_KEYS.networkSecret], c1.networkSecret);
    assert.equal(encoded[LOBBY_KEYS.peers], 'tcp://cn-relay.example.com:11010,udp://cn-relay.example.com:11010');
    assert.equal(encoded[LOBBY_KEYS.hostIp], '10.126.126.1');
    assert.equal(encoded[LOBBY_KEYS.gamePort], '25565');

    const decoded = decodeHostMetadata((k) => encoded[k]);
    assert.equal(decoded.proto, PROTO_TAG);
    assert.equal(decoded.engine, ENGINE_EASYTIER);
    assert.equal(decoded.networkName, c1.networkName);
    assert.equal(decoded.networkSecret, c1.networkSecret);
    assert.deepEqual(decoded.peers, ['tcp://cn-relay.example.com:11010', 'udp://cn-relay.example.com:11010']);
    assert.equal(decoded.hostIp, '10.126.126.1');
    assert.equal(decoded.gamePort, 25565);

    // 缺省与非法值兜底
    const fallbackDecoded = decodeHostMetadata((k) => ({
      et_net_name: 'shlink-deadbeef',
      et_net_secret: '0123456789abcdef',
      et_peers: 'invalid-uri',
      et_host_ip: '999.999.999.999',
      et_game_port: 'not-a-port',
    }[k] || ''));
    assert.deepEqual(fallbackDecoded.peers, [...DEFAULT_RELAY_NODES]);
    assert.equal(fallbackDecoded.hostIp, DEFAULT_HOST_IP);
    assert.equal(fallbackDecoded.gamePort, DEFAULT_GAME_PORT);

    const mKv = encodeMemberMetadata({ ip: '10.126.126.2', hostname: 'shl-002', ready: true });
    assert.deepEqual(decodeMemberMetadata((k) => mKv[k]), { ip: '10.126.126.2', hostname: 'shl-002', ready: true });

    const diff = diffMembers(
      [{ steamId: '1', ip: '10.126.126.1', hostname: 'h', ready: true, owner: true }],
      [
        { steamId: '1', ip: '10.126.126.1', hostname: 'h', ready: true, owner: true },
        { steamId: '2', ip: '10.126.126.2', hostname: 'g', ready: true, owner: false },
      ],
    );
    assert.equal(diff.changed, true);
    assert.equal(diff.joined.length, 1);
  });

  it('builds EasyTier host/guest args with KCP proxy and parses peer direct/relay link types', () => {
    const hostArgs = buildEasyTierArgs({
      role: 'host',
      networkName: 'shlink-11223344',
      networkSecret: 'Secret1234567890',
      peers: ['tcp://public.easytier.cn:11010'],
      hostIp: '10.126.126.1',
      rpcPort: 15888,
    });
    assert.ok(hostArgs.includes('--ipv4'));
    assert.ok(hostArgs.includes('10.126.126.1'));
    assert.ok(hostArgs.includes('--enable-kcp-proxy'));
    assert.ok(hostArgs.includes('--rpc-portal'));
    assert.ok(hostArgs.includes('127.0.0.1:15888'));

    const guestArgs = buildEasyTierArgs({
      role: 'guest',
      networkName: 'shlink-11223344',
      networkSecret: 'Secret1234567890',
      peers: ['tcp://public.easytier.cn:11010'],
      rpcPort: 15888,
    });
    assert.ok(guestArgs.includes('-d'));
    assert.ok(!guestArgs.includes('--ipv4'));

    const parsed = parsePeerList([
      { id: '1', ipv4: '10.126.126.1', hostname: 'h', cost: 'Local', lat_ms: '-' },
      { id: '2', ipv4: '10.126.126.2', hostname: 'g1', cost: 'p2p', lat_ms: '14.2' },
      { id: '3', ipv4: '10.126.126.3', hostname: 'g2', cost: 'relay', lat_ms: '42.6' },
    ]);
    assert.equal(parsed[0].linkType, 'local');
    assert.equal(parsed[1].linkType, 'direct');
    assert.equal(parsed[1].latencyMs, 14.2);
    assert.equal(parsed[2].linkType, 'relay');
    assert.equal(parsed[2].latencyMs, 42.6);
  });

  it('orchestrates Host createRoom, Steam jitter decoupling, inviteFriends, settings, and leaveRoom', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shl-et-coord-'));
    try {
      const sdk = createMockSteamSdk();
      const transport = createMockEasyTierTransport();
      const coord = createRoomCoordinator({
        dataDir: tmpDir,
        sdk,
        easyTierTransport: transport,
        memberPollMs: 5000,
        pollIntervalMs: 5000,
      });

      const initRes = await coord.init();
      assert.equal(initRes.ok, true);
      assert.equal(initRes.state.state, 'idle');

      const created = await coord.createRoom({ gamePort: 25565, relayNodes: ['tcp://cn.example.com:11010'] });
      assert.equal(created.ok, true);
      assert.equal(created.state.state, 'connected');
      assert.equal(created.state.inRoom, true);
      assert.equal(created.state.diagnostics.engine, ENGINE_EASYTIER);
      assert.equal(transport.stats().startCalls, 1);

      // 验证 Lobby Metadata 已写入 et_net_name / et_net_secret / et_peers / et_host_ip / et_game_port
      const lid = created.lobbyId;
      assert.match(sdk._test.lobbyData.get(`${lid}:et_net_name`), /^shlink-[0-9a-f]{8}$/);
      assert.equal(sdk._test.lobbyData.get(`${lid}:et_net_secret`).length, 16);
      assert.equal(sdk._test.lobbyData.get(`${lid}:et_peers`), 'tcp://cn.example.com:11010');
      assert.equal(sdk._test.lobbyData.get(`${lid}:et_host_ip`), '10.126.126.1');
      assert.equal(sdk._test.lobbyData.get(`${lid}:et_game_port`), '25565');

      // 模拟好友加入并读取延迟
      sdk._test.addMember('76561198000000002', '10.126.126.2');
      coord._internals.control.pollRoomState('test');
      const snapWithPeer = coord.snapshot();
      const guest = snapWithPeer.members.find((m) => m.steamId === '76561198000000002');
      assert.ok(guest);
      assert.equal(guest.latencyMs, 18.5);
      assert.equal(guest.linkType, 'direct');

      // 关键验收：模拟 Steam 控制面抖动/超时，EasyTier 绝对不能重启或断开
      sdk._test.setJitter(true);
      coord._internals.control.pollRoomState('jitter-test');
      assert.equal(coord.snapshot().state, 'connected');
      assert.equal(transport.stats().startCalls, 1);
      assert.equal(transport.stats().stopCalls, 0);
      sdk._test.setJitter(false);

      // 邀请弹窗与单人邀请
      const ov = await coord.inviteFriends();
      assert.equal(ov.ok, true);
      assert.equal(sdk._test.getInviteOpened(), lid);

      // 退出房间并确认数据面停止
      await coord.leaveRoom();
      assert.equal(coord.snapshot().state, 'idle');
      assert.equal(transport.stats().stopCalls, 1);
      await coord.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles Steam offline, missing EasyTier binaries, and occupied RPC port without crashing', async () => {
    // 1. Steam 离线
    const offlineCoord = createRoomCoordinator({
      controlPlane: {
        attach: async () => {
          const e = new Error('Steam is not running');
          e.code = 'ESTEAM_OFFLINE';
          e.friendly = '未检测到 Steam 正在运行';
          throw e;
        },
        leaveRoom: () => {},
        snapshot: () => ({ ready: false, inRoom: false, members: [], error: '未检测到 Steam 正在运行' }),
        stop: async () => {},
      },
      easyTierTransport: createMockEasyTierTransport(),
    });
    const resOffline = await offlineCoord.createRoom({});
    assert.equal(resOffline.ok, false);
    assert.equal(resOffline.code, 'ESTEAM_OFFLINE');

    // 2. 缺失 EasyTier 二进制
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shl-nobin-'));
    try {
      const check = checkBinaries(emptyDir);
      assert.equal(check.ok, false);
      assert.equal(check.code, 'EEASYTIER_MISSING');

      const dp = createEasyTierDataPlane({ appDir: emptyDir });
      await assert.rejects(
        () => dp.start({ role: 'host', networkName: 'shlink-aabbccdd', networkSecret: '1234567890abcdef' }),
        (err) => err && err.code === 'EEASYTIER_MISSING',
      );
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }

    // 3. RPC 端口被占用（strictRpcPort=true 报 EPORTINUSE，跨平台不依赖真实 bin/）
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const busyPort = blocker.address().port;
    try {
      const dp = createEasyTierDataPlane({
        appDir: path.resolve(__dirname, '..'),
        corePath: process.execPath,
        cliPath: process.execPath,
        packetPath: process.execPath,
        rpcPort: busyPort,
        strictRpcPort: true,
        noTun: true,
      });
      await assert.rejects(
        () => dp.start({ role: 'host', networkName: 'shlink-aabbccdd', networkSecret: '1234567890abcdef' }),
        (err) => err && err.code === 'EPORTINUSE',
      );
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('exposes room.* IPC methods through backend/business.cjs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shl-biz-et-'));
    try {
      const sdk = createMockSteamSdk();
      const transport = createMockEasyTierTransport();
      const biz = createBusiness({
        configDir: tmpDir,
        coordinatorFactory: (opts) => createRoomCoordinator({ ...opts, sdk, easyTierTransport: transport }),
      });

      const initRes = await biz.dispatch('room.init', {});
      assert.equal(initRes.ok, true);
      const upd = await biz.dispatch('room.updateSettings', {
        relayNodes: ['tcp://vps.cn.example:11010'],
        gamePort: 25566,
      });
      assert.equal(upd.ok, true);
      assert.deepEqual(upd.state.settings.relayNodes, ['tcp://vps.cn.example:11010']);
      assert.equal(upd.state.settings.gamePort, 25566);

      const created = await biz.dispatch('room.create', {});
      assert.equal(created.ok, true);
      const invited = await biz.dispatch('room.inviteFriends', {});
      assert.equal(invited.ok, true);

      await biz.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-discovers fastest reachable relays, fetches remote nodes when seeds fail, and caches results', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shl-relay-disc-'));
    try {
      const mockProbe = async (uris) => uris.map((uri) => {
        if (uri === 'tcp://dead.example:11010') return { uri, ok: false, latencyMs: null, error: 'timeout' };
        if (uri === 'tcp://fast.cn.example:11010') return { uri, ok: true, latencyMs: 18 };
        if (uri === 'tcp://mid.cn.example:11010') return { uri, ok: true, latencyMs: 42 };
        return { uri, ok: false, latencyMs: null, error: 'ENOTFOUND' };
      });
      const mockFetch = async () => ['tcp://mid.cn.example:11010', 'tcp://fast.cn.example:11010'];

      const res = await discoverBestRelays({
        preferred: ['tcp://dead.example:11010'],
        dataDir: tmpDir,
        maxNodes: 3,
        probeFn: mockProbe,
        fetchFn: mockFetch,
      });
      assert.deepEqual(res.nodes, ['tcp://fast.cn.example:11010', 'tcp://mid.cn.example:11010']);
      assert.equal(res.source, 'remote+seed');
      assert.equal(fs.existsSync(path.join(tmpDir, 'relay-cache.json')), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
