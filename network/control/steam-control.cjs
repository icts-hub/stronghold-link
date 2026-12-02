'use strict';
// Stronghold Link — 控制面：Steam Lobby（身份识别、好友邀请与 EasyTier 信令交换）
//
// 职责严格限定在控制面：
//   1. 身份识别：通过 ISteamUser / ISteamFriends 读取当前登录 SteamID、昵称与头像；
//   2. 房间管理：通过 ISteamMatchmaking 创建/加入/离开 Lobby，监听 +connect_lobby 与好友邀请事件；
//   3. 邀请入口：调用 ISteamFriends::ActivateGameOverlayInviteDialog 呼出 Steam 原生邀请弹窗；
//   4. 信令交换：通过 Lobby Metadata 交换 EasyTier 组网参数（et_net_name / et_net_secret / et_peers / et_host_ip / et_game_port）；
//   5. 严格解耦：Steam 瞬时抖动、超时或丢包仅记录控制面告警，绝不清空已解析的 hostInfo 或触发数据面重启。

const { initSteamSdk } = require('../steam-adapter.cjs');
const { encodeRgbaToDataUri } = require('./avatar-png.cjs');
const {
  PROTO_TAG,
  ENGINE_EASYTIER,
  DEFAULT_HOST_IP,
  DEFAULT_GAME_PORT,
  DEFAULT_RELAY_NODES,
  encodeHostMetadata,
  decodeHostMetadata,
  encodeMemberMetadata,
  decodeMemberMetadata,
  diffMembers,
} = require('./signaling.cjs');

const LOBBY_TYPES = Object.freeze({ private: 0, friends: 1, public: 2, invisible: 3 });
const RELATIONSHIP_FRIEND = 3;
const STATE_NAMES = Object.freeze({
  0: '离线', 1: '在线', 2: '忙碌', 3: '离开', 4: '打盹', 5: '想交易', 6: '想玩', 7: '隐身',
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function friendlySteamError(err, fallback = 'Steam 服务未就绪') {
  if (err && err.friendly) return err.friendly;
  const msg = String(err && err.message ? err.message : err || '');
  if (/not running|SteamAPI_Init|未运行|未启动|offline|离线/i.test(msg)) {
    return '未检测到 Steam 正在运行或处于离线状态，请先启动并登录 Steam 客户端后重试。';
  }
  if (/steam_api64|redistributable|SDK|binding/i.test(msg)) {
    return '缺少 Steamworks 运行库，请确认 steamworks_sdk 目录完整后重试。';
  }
  return msg || fallback;
}

function createSteamControlPlane({
  appDir,
  appId = 480,
  sdk = null,
  steamModule = null,
  sdkFactory = null,
  onEvent = () => {},
  memberPollMs = 1500,
  callbackIntervalMs = 50,
} = {}) {
  let steam = null;
  let matchmaking = null;
  let friends = null;
  let overlay = null;
  let utils = null;
  let stopCallbackTimer = null;
  let stopMemberTimer = null;
  let offJoinRequested = null;
  let attaching = null;
  let stopped = false;

  let own = { steamId: null, name: '', avatar: '' };
  let lobbyId = null;
  let isOwner = false;
  let members = [];
  let hostInfo = null;
  let pendingJoin = null;
  let lastError = null;
  let lastJitterAt = 0;
  const avatarCache = new Map();

  const emit = (type, payload = {}) => {
    try { onEvent(type, payload); } catch { /* 回调异常不阻断控制面 */ }
  };

  function resolveName(steamId) {
    const id = String(steamId || '');
    if (!id) return '';
    if (own.steamId && id === own.steamId && own.name) return own.name;
    try {
      const name = friends?.getFriendPersonaName?.(id);
      if (name && name !== '[unknown]') return name;
    } catch { /* ignore */ }
    return id;
  }

  function resolveAvatar(steamId) {
    const id = String(steamId || '');
    if (!id) return '';
    if (avatarCache.has(id)) return avatarCache.get(id);
    if (!friends || !utils) return '';
    try {
      const handle = friends.getMediumFriendAvatar?.(id) || friends.getSmallFriendAvatar?.(id) || 0;
      if (!handle || handle <= 0) return '';
      const img = utils.getImageRGBA?.(handle);
      if (!img || !img.data || !img.width || !img.height) return '';
      const uri = encodeRgbaToDataUri(img.data, img.width, img.height);
      if (uri) avatarCache.set(id, uri);
      return uri;
    } catch {
      return '';
    }
  }

  function readHostInfo() {
    if (!lobbyId || !matchmaking) return null;
    try {
      const decoded = decodeHostMetadata((key) => matchmaking.getLobbyData(lobbyId, key));
      if (!decoded) return null;
      return {
        ...decoded,
        lobbyId,
        hostName: resolveName(decoded.hostSteamId),
      };
    } catch (err) {
      // 控制面抖动：保留上次有效 hostInfo，绝不因瞬时异常清零触发数据面断连
      lastJitterAt = Date.now();
      emit('jitter', { stage: 'read-host-info', message: friendlySteamError(err, 'Steam 信令读取抖动') });
      return hostInfo;
    }
  }

  function readMembers() {
    if (!lobbyId || !matchmaking) return { ok: false, list: members };
    try {
      const ids = matchmaking.getLobbyMembers(lobbyId);
      if (!Array.isArray(ids)) {
        return { ok: false, list: members };
      }
      const ownerId = matchmaking.getLobbyOwner?.(lobbyId) || null;
      const list = ids.map((rawId) => {
        const id = String(rawId);
        const meta = decodeMemberMetadata((key) => matchmaking.getLobbyMemberData?.(lobbyId, id, key));
        return {
          steamId: id,
          name: resolveName(id),
          avatar: resolveAvatar(id),
          owner: ownerId ? id === String(ownerId) : false,
          self: own.steamId ? id === own.steamId : false,
          ip: meta.ip,
          hostname: meta.hostname,
          ready: meta.ready,
        };
      });
      return { ok: true, list };
    } catch (err) {
      // 瞬时 Steam 抖动仅发 jitter 事件，不覆盖已有成员快照，不触发上层断连
      lastJitterAt = Date.now();
      emit('jitter', { stage: 'read-members', message: friendlySteamError(err, '读取房间成员抖动') });
      return { ok: false, list: members };
    }
  }

  function pollRoomState(reason = 'poll') {
    if (!lobbyId) return;
    const nextHost = readHostInfo();
    const effectiveHost = nextHost || hostInfo;
    const hostChanged = JSON.stringify(effectiveHost) !== JSON.stringify(hostInfo);
    hostInfo = effectiveHost;

    const memRes = readMembers();
    if (!memRes.ok) return; // 控制面读取抖动时直接跳过，不向协调器推脏变更

    const nextMembers = memRes.list;
    const diff = diffMembers(members, nextMembers);
    members = nextMembers;

    if (diff.changed || hostChanged) {
      emit('members-changed', {
        lobbyId,
        reason,
        members: nextMembers,
        joined: diff.joined,
        left: diff.left,
        updated: diff.updated,
        host: hostInfo,
      });
    }
  }

  function startLoops() {
    if (!stopCallbackTimer) {
      const t = setInterval(() => {
        if (stopped) return;
        try { steam?.runCallbacks?.(); } catch { /* ignore */ }
      }, callbackIntervalMs);
      if (typeof t.unref === 'function') t.unref();
      stopCallbackTimer = () => clearInterval(t);
    }
    if (!stopMemberTimer && lobbyId) {
      const t = setInterval(() => {
        if (!stopped && lobbyId) pollRoomState('poll');
      }, memberPollMs);
      if (typeof t.unref === 'function') t.unref();
      stopMemberTimer = () => clearInterval(t);
    }
  }

  function stopMemberLoop() {
    if (stopMemberTimer) stopMemberTimer();
    stopMemberTimer = null;
  }

  function stopAllLoops() {
    if (stopCallbackTimer) stopCallbackTimer();
    stopCallbackTimer = null;
    stopMemberLoop();
  }

  async function attach() {
    if (stopped) {
      const err = new Error('Steam 控制面已停止');
      err.code = 'ESTOPPED';
      err.friendly = err.message;
      throw err;
    }
    if (steam) return snapshot();
    if (attaching) return attaching;

    attaching = (async () => {
      try {
        const init = sdkFactory ? sdkFactory() : { steam: sdk, injected: Boolean(sdk) };
        const resolved = init && init.steam ? init : initSteamSdk({ appDir, appId, sdk, steamModule });
        steam = resolved.steam;
        matchmaking = steam.matchmaking;
        friends = steam.friends;
        overlay = steam.overlay || null;
        utils = steam.utils || null;

        if (!matchmaking || !friends) {
          const err = new Error('Steamworks 绑定缺少 matchmaking/friends 接口');
          err.code = 'ESTEAMAPI';
          err.friendly = '当前 Steam 运行库缺少大厅与好友接口，无法使用联机房间功能。';
          throw err;
        }

        const status = steam.getStatus?.() || {};
        own.steamId = status.steamId ? String(status.steamId) : null;
        own.name = friends.getPersonaName?.() || own.steamId || '';
        own.avatar = own.steamId ? resolveAvatar(own.steamId) : '';
        lastError = null;

        offJoinRequested = matchmaking.onGameLobbyJoinRequested?.((event) => {
          const targetId = event && event.lobbyId != null ? String(event.lobbyId) : '';
          if (!targetId || targetId === '0') return;
          const req = {
            lobbyId: targetId,
            friendSteamId: String(event.friendSteamId || ''),
            friendName: resolveName(event.friendSteamId),
          };
          pendingJoin = req;
          emit('join-requested', req);
        }) || null;

        startLoops();
        emit('identity-ready', { steamId: own.steamId, name: own.name, avatar: own.avatar, appId });
        return snapshot();
      } catch (err) {
        lastError = friendlySteamError(err);
        emit('error', { stage: 'attach', code: 'ESTEAM_OFFLINE', message: lastError });
        const wrapped = new Error(lastError);
        wrapped.code = err && err.code ? err.code : 'ESTEAM_OFFLINE';
        wrapped.friendly = lastError;
        throw wrapped;
      }
    })();

    try {
      return await attaching;
    } finally {
      attaching = null;
    }
  }

  function writeMemberSignaling({ ip = '', hostname = '', ready = false } = {}) {
    if (!lobbyId || !matchmaking || typeof matchmaking.setLobbyMemberData !== 'function') return;
    const kv = encodeMemberMetadata({ ip, hostname, ready });
    for (const [k, v] of Object.entries(kv)) {
      try { matchmaking.setLobbyMemberData(lobbyId, k, v); } catch { /* ignore */ }
    }
  }

  function writeHostSignaling({
    networkName = '',
    networkSecret = '',
    peers = DEFAULT_RELAY_NODES,
    hostIp = DEFAULT_HOST_IP,
    gamePort = DEFAULT_GAME_PORT,
    gameProto = 'tcp',
    version = '',
  } = {}) {
    if (!lobbyId || !matchmaking) return null;
    const kv = encodeHostMetadata({
      networkName,
      networkSecret,
      peers,
      hostIp,
      gamePort,
      gameProto,
      hostSteamId: own.steamId || '',
      engine: ENGINE_EASYTIER,
      version,
    });
    for (const [k, v] of Object.entries(kv)) {
      try { matchmaking.setLobbyData(lobbyId, k, v); } catch (err) {
        lastJitterAt = Date.now();
        emit('jitter', { stage: 'write-host-signaling', message: friendlySteamError(err) });
      }
    }
    try { matchmaking.setLobbyJoinable?.(lobbyId, true); } catch { /* ignore */ }
    hostInfo = readHostInfo();
    return hostInfo;
  }

  async function createRoom({
    maxMembers = 8,
    type = 'friends',
    networkName = '',
    networkSecret = '',
    peers = DEFAULT_RELAY_NODES,
    hostIp = DEFAULT_HOST_IP,
    gamePort = DEFAULT_GAME_PORT,
    gameProto = 'tcp',
    nodeInfo = null,
    version = '',
  } = {}) {
    await attach();
    if (lobbyId) {
      if (isOwner) {
        writeHostSignaling({ networkName, networkSecret, peers, hostIp, gamePort, gameProto, version });
        writeMemberSignaling({
          ip: nodeInfo?.virtualIp || hostIp,
          hostname: nodeInfo?.hostname || '',
          ready: Boolean(nodeInfo?.ready),
        });
        pollRoomState('updated');
      }
      return { ok: true, lobbyId, host: hostInfo, members, alreadyOpen: true };
    }

    const lobbyType = LOBBY_TYPES[type] ?? LOBBY_TYPES.friends;
    let result;
    try {
      result = await matchmaking.createLobby(lobbyType, Math.max(2, Math.min(64, Number(maxMembers) || 8)));
    } catch (err) {
      const msg = friendlySteamError(err, '创建 Steam 房间失败，请检查网络连接后重试。');
      lastError = msg;
      emit('error', { stage: 'create-room', code: 'ELOBBY_CREATE_FAILED', message: msg });
      return { ok: false, code: 'ELOBBY_CREATE_FAILED', error: msg };
    }
    if (!result || !result.success || !result.lobbyId) {
      const msg = '创建 Steam 房间失败，请检查网络连接后重试。';
      lastError = msg;
      emit('error', { stage: 'create-room', code: 'ELOBBY_CREATE_FAILED', message: msg });
      return { ok: false, code: 'ELOBBY_CREATE_FAILED', error: msg };
    }

    lobbyId = String(result.lobbyId);
    isOwner = true;
    members = [];
    writeHostSignaling({ networkName, networkSecret, peers, hostIp, gamePort, gameProto, version });
    writeMemberSignaling({
      ip: nodeInfo?.virtualIp || hostIp,
      hostname: nodeInfo?.hostname || '',
      ready: Boolean(nodeInfo?.ready),
    });
    startLoops();
    pollRoomState('created');
    emit('room-created', { lobbyId, host: hostInfo, members });
    return { ok: true, lobbyId, host: hostInfo, members };
  }

  async function joinRoom(targetLobbyId, { nodeInfo = null } = {}) {
    await attach();
    const id = String(targetLobbyId || '').trim();
    if (!id) return { ok: false, code: 'EINPUT', error: '请输入有效的房间号或通过 Steam 好友邀请加入。' };
    if (lobbyId && lobbyId === id) {
      return { ok: true, lobbyId, host: hostInfo, members, alreadyIn: true };
    }
    if (lobbyId) leaveRoom();

    let result;
    try {
      result = await matchmaking.joinLobby(id);
    } catch (err) {
      const msg = friendlySteamError(err, '加入房间失败，房间可能已关闭或已满。');
      lastError = msg;
      emit('error', { stage: 'join-room', code: 'ELOBBY_JOIN_FAILED', message: msg });
      return { ok: false, code: 'ELOBBY_JOIN_FAILED', error: msg };
    }
    if (!result || !result.success) {
      const msg = '加入房间失败，房间可能已关闭或已满。';
      lastError = msg;
      emit('error', { stage: 'join-room', code: 'ELOBBY_JOIN_FAILED', message: msg });
      return { ok: false, code: 'ELOBBY_JOIN_FAILED', error: msg };
    }

    lobbyId = id;
    isOwner = false;
    members = [];
    try { matchmaking.requestLobbyData?.(lobbyId); } catch { /* ignore */ }
    writeMemberSignaling({
      ip: nodeInfo?.virtualIp || '',
      hostname: nodeInfo?.hostname || '',
      ready: Boolean(nodeInfo?.ready),
    });
    startLoops();
    await sleep(120);
    pollRoomState('joined');
    emit('room-joined', { lobbyId, host: hostInfo, members });
    return { ok: true, lobbyId, host: hostInfo, members };
  }

  function leaveRoom() {
    if (!lobbyId) return { ok: true };
    const previous = lobbyId;
    try { matchmaking?.leaveLobby?.(previous); } catch { /* ignore */ }
    stopMemberLoop();
    lobbyId = null;
    isOwner = false;
    members = [];
    hostInfo = null;
    emit('room-left', { lobbyId: previous });
    return { ok: true, lobbyId: previous };
  }

  function openInviteOverlay() {
    if (!lobbyId) return { ok: false, code: 'ENOROOM', error: '请先创建或加入房间。' };
    if (overlay && typeof overlay.activateGameOverlayInviteDialog === 'function') {
      try {
        overlay.activateGameOverlayInviteDialog(lobbyId);
        emit('overlay-opened', { lobbyId });
        return { ok: true, lobbyId, method: 'overlay' };
      } catch (err) {
        const msg = friendlySteamError(err, '无法打开 Steam 邀请界面，请确认已开启 Steam 游戏内覆盖。');
        lastError = msg;
        return { ok: false, code: 'EOVERLAY', error: msg };
      }
    }
    return { ok: false, code: 'EOVERLAY_UNAVAILABLE', error: '当前 Steam 环境不支持覆盖层弹窗，请从好友列表直接发送邀请。', fallbackFriends: true };
  }

  function inviteFriend(steamId) {
    const target = String(steamId || '').trim();
    if (!lobbyId) return { ok: false, code: 'ENOROOM', error: '请先创建房间。' };
    if (!target) return { ok: false, code: 'EINPUT', error: '缺少好友 SteamID。' };
    try {
      const ok = Boolean(matchmaking?.inviteUserToLobby?.(lobbyId, target));
      return ok ? { ok: true, steamId: target, lobbyId } : { ok: false, code: 'EINVITE_FAILED', error: '发送邀请失败，对方可能当前离线。' };
    } catch (err) {
      return { ok: false, code: 'EINVITE_FAILED', error: friendlySteamError(err, '发送邀请失败。') };
    }
  }

  async function listFriends() {
    await attach();
    try {
      const all = friends.getAllFriends?.() || [];
      return all
        .filter((f) => Number(f.relationship) === RELATIONSHIP_FRIEND)
        .map((f) => ({
          steamId: String(f.steamId),
          name: f.personaName && f.personaName !== '[unknown]' ? f.personaName : String(f.steamId),
          avatar: resolveAvatar(f.steamId),
          online: Number(f.personaState) > 0 && Number(f.personaState) !== 7,
          stateName: STATE_NAMES[Number(f.personaState)] || '离线',
        }))
        .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
    } catch (err) {
      lastJitterAt = Date.now();
      return [];
    }
  }

  function connectLobbyFromCommandLine(argv = process.argv) {
    try {
      const fromSdk = matchmaking?.getConnectLobbyIdFromCommandLine?.();
      if (fromSdk) return String(fromSdk);
    } catch { /* ignore */ }
    const list = Array.isArray(argv) ? argv : [];
    const idx = list.findIndex((a) => a === '+connect_lobby' || a === '+connect');
    const val = idx >= 0 ? list[idx + 1] : null;
    return val && /^\d+$/.test(String(val)) ? String(val) : null;
  }

  function takePendingJoin() {
    const v = pendingJoin;
    pendingJoin = null;
    return v;
  }

  function snapshot() {
    return {
      ready: Boolean(steam && matchmaking),
      steamId: own.steamId,
      name: own.name,
      avatar: own.avatar,
      appId,
      lobbyId,
      isOwner,
      inRoom: Boolean(lobbyId),
      host: hostInfo,
      members,
      pendingJoin,
      error: lastError,
      lastJitterAt,
      proto: PROTO_TAG,
    };
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    stopAllLoops();
    try { offJoinRequested?.(); } catch { /* ignore */ }
    offJoinRequested = null;
    leaveRoom();
    try { steam?.shutdown?.(); } catch { /* ignore */ }
    steam = null;
    matchmaking = null;
    friends = null;
    overlay = null;
    utils = null;
  }

  return {
    attach,
    createRoom,
    joinRoom,
    leaveRoom,
    updateHostSignaling: writeHostSignaling,
    updateMemberSignaling: writeMemberSignaling,
    openInviteOverlay,
    inviteFriend,
    listFriends,
    connectLobbyFromCommandLine,
    takePendingJoin,
    pollRoomState,
    snapshot,
    stop,
    get lobbyId() { return lobbyId; },
    get isOwner() { return isOwner; },
  };
}

module.exports = {
  createSteamControlPlane,
  LOBBY_TYPES,
  friendlySteamError,
};
