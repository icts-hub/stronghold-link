'use strict';
// Stronghold Link v3 — Steam Lobby 信令协议（控制面与数据面严格解耦）
//
// Steam Lobby Metadata 仅用于交换 EasyTier 数据面建连所需的最小信令与成员发现，
// 不承载任何业务 TCP/UDP 流量；Steam 瞬时抖动不得影响已建立的 EasyTier 隧道。

const crypto = require('node:crypto');

const PROTO_TAG = 'stronghold-link/3';
const ENGINE_EASYTIER = 'easytier';
const DEFAULT_HOST_IP = '10.126.126.1';
const DEFAULT_GAME_PORT = 25565;
const DEFAULT_RELAY_NODES = Object.freeze([
  'tcp://easytier.weiai.org.cn:11010',
  'tcp://et.sumnight.top:11010',
  'tcp://43.228.79.100:11010',
]);

const LOBBY_KEYS = Object.freeze({
  networkName: 'et_net_name',
  networkSecret: 'et_net_secret',
  peers: 'et_peers',
  hostIp: 'et_host_ip',
  gamePort: 'et_game_port',
  gameProto: 'et_game_proto',
  hostSteamId: 'et_host_steam_id',
  proto: 'et_proto',
  engine: 'et_engine',
  version: 'et_version',
});

const MEMBER_KEYS = Object.freeze({
  ip: 'et_member_ip',
  hostname: 'et_member_hostname',
  ready: 'et_member_ready',
});

const VALID_GAME_PROTOS = new Set(['tcp', 'udp', 'both']);
const PEER_URI_RE = /^(tcp|udp|ws|wss|wg|quic|faketcp):\/\/[^\s,]+$/i;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const SECRET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function normalizeGameProto(value) {
  const s = String(value || 'tcp').trim().toLowerCase();
  return VALID_GAME_PROTOS.has(s) ? s : 'tcp';
}

function normalizePort(value, fallback = null) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function normalizeIpv4(value, fallback = DEFAULT_HOST_IP) {
  const raw = String(value || '').trim().split('/')[0];
  const m = IPV4_RE.exec(raw);
  if (!m) return fallback;
  for (let i = 1; i <= 4; i += 1) {
    const octet = Number(m[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return fallback;
  }
  return raw;
}

/**
 * 归一化国内中转节点列表：支持逗号/换行分隔字符串或字符串数组。
 * 若解析结果为空且 allowDefault=true，则兜底返回默认国内公共中转节点。
 */
function normalizePeers(input, { allowDefault = true } = {}) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,;]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const uri = String(item || '').trim();
    if (!uri || !PEER_URI_RE.test(uri)) continue;
    if (seen.has(uri)) continue;
    seen.add(uri);
    out.push(uri);
  }
  if (out.length === 0 && allowDefault) {
    return [...DEFAULT_RELAY_NODES];
  }
  return out;
}

/**
 * 在房主本地生成高熵随机 EasyTier 网络名与密钥：
 *   - networkName:   shlink-<8位随机十六进制>
 *   - networkSecret: 16位高熵随机字母数字串
 */
function generateNetworkCredentials() {
  const suffix = crypto.randomBytes(4).toString('hex');
  const bytes = crypto.randomBytes(16);
  let secret = '';
  for (let i = 0; i < 16; i += 1) {
    secret += SECRET_ALPHABET[bytes[i] % SECRET_ALPHABET.length];
  }
  return {
    networkName: `shlink-${suffix}`,
    networkSecret: secret,
  };
}

function encodeHostMetadata({
  networkName = '',
  networkSecret = '',
  peers = DEFAULT_RELAY_NODES,
  hostIp = DEFAULT_HOST_IP,
  gamePort = DEFAULT_GAME_PORT,
  gameProto = 'tcp',
  hostSteamId = '',
  engine = ENGINE_EASYTIER,
  version = '',
} = {}) {
  const normalizedPeers = normalizePeers(peers, { allowDefault: true });
  const normalizedIp = normalizeIpv4(hostIp, DEFAULT_HOST_IP);
  const normalizedPort = normalizePort(gamePort, DEFAULT_GAME_PORT);
  return {
    [LOBBY_KEYS.networkName]: String(networkName || '').trim(),
    [LOBBY_KEYS.networkSecret]: String(networkSecret || '').trim(),
    [LOBBY_KEYS.peers]: normalizedPeers.join(','),
    [LOBBY_KEYS.hostIp]: normalizedIp,
    [LOBBY_KEYS.gamePort]: String(normalizedPort),
    [LOBBY_KEYS.gameProto]: normalizeGameProto(gameProto),
    [LOBBY_KEYS.hostSteamId]: String(hostSteamId || '').trim(),
    [LOBBY_KEYS.proto]: PROTO_TAG,
    [LOBBY_KEYS.engine]: String(engine || ENGINE_EASYTIER),
    [LOBBY_KEYS.version]: String(version || '').trim(),
  };
}

function decodeHostMetadata(getter) {
  if (typeof getter !== 'function') return null;
  const read = (k) => {
    try { return String(getter(k) || '').trim(); } catch { return ''; }
  };
  const networkName = read(LOBBY_KEYS.networkName);
  const networkSecret = read(LOBBY_KEYS.networkSecret);
  const hostSteamId = read(LOBBY_KEYS.hostSteamId);
  const rawHostIp = read(LOBBY_KEYS.hostIp);
  if (!networkName && !hostSteamId && !rawHostIp) return null;

  const rawPeers = read(LOBBY_KEYS.peers);
  const peers = normalizePeers(rawPeers, { allowDefault: true });
  return {
    proto: read(LOBBY_KEYS.proto) || PROTO_TAG,
    engine: read(LOBBY_KEYS.engine) || ENGINE_EASYTIER,
    networkName,
    networkSecret,
    peers,
    hostIp: normalizeIpv4(rawHostIp, DEFAULT_HOST_IP),
    gamePort: normalizePort(read(LOBBY_KEYS.gamePort), DEFAULT_GAME_PORT),
    gameProto: normalizeGameProto(read(LOBBY_KEYS.gameProto)),
    hostSteamId,
    version: read(LOBBY_KEYS.version),
  };
}

function encodeMemberMetadata({ ip = '', hostname = '', ready = false } = {}) {
  return {
    [MEMBER_KEYS.ip]: ip ? normalizeIpv4(ip, '') : '',
    [MEMBER_KEYS.hostname]: String(hostname || '').trim().slice(0, 64),
    [MEMBER_KEYS.ready]: ready ? '1' : '0',
  };
}

function decodeMemberMetadata(getter) {
  if (typeof getter !== 'function') return { ip: '', hostname: '', ready: false };
  const read = (k) => {
    try { return String(getter(k) || '').trim(); } catch { return ''; }
  };
  return {
    ip: normalizeIpv4(read(MEMBER_KEYS.ip), ''),
    hostname: read(MEMBER_KEYS.hostname),
    ready: read(MEMBER_KEYS.ready) === '1',
  };
}

/**
 * 计算成员列表变更，驱动成员展示同步。
 */
function diffMembers(prevList = [], nextList = []) {
  const prevMap = new Map(prevList.map((m) => [m.steamId, m]));
  const nextMap = new Map(nextList.map((m) => [m.steamId, m]));
  const joined = [];
  const left = [];
  const updated = [];

  for (const [id, next] of nextMap.entries()) {
    const prev = prevMap.get(id);
    if (!prev) {
      joined.push(next);
    } else if (
      prev.ip !== next.ip
      || prev.hostname !== next.hostname
      || prev.ready !== next.ready
      || prev.owner !== next.owner
    ) {
      updated.push(next);
    }
  }
  for (const [id, prev] of prevMap.entries()) {
    if (!nextMap.has(id)) left.push(prev);
  }
  return {
    changed: joined.length > 0 || left.length > 0 || updated.length > 0,
    joined,
    left,
    updated,
  };
}

module.exports = {
  PROTO_TAG,
  ENGINE_EASYTIER,
  DEFAULT_HOST_IP,
  DEFAULT_GAME_PORT,
  DEFAULT_RELAY_NODES,
  LOBBY_KEYS,
  MEMBER_KEYS,
  normalizeGameProto,
  normalizePort,
  normalizeIpv4,
  normalizePeers,
  generateNetworkCredentials,
  encodeHostMetadata,
  decodeHostMetadata,
  encodeMemberMetadata,
  decodeMemberMetadata,
  diffMembers,
};
