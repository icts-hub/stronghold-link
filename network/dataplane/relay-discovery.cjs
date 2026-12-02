'use strict';
// Stronghold Link — EasyTier 国内中转节点自动发现与测速优选模块
//
// 流程：
//   1. 优先并行 TCP 测速当前配置节点 + 缓存节点 + 内置种子节点；
//   2. 若在线可用节点不足 2 个（或指定 forceRefresh=true），自动从 EasyTier 社区/GitHub 实时抓取最新节点并测速；
//   3. 按真实 TCP 握手延迟（ms）升序取 Top N（默认 3 个），写入 <dataDir>/relay-cache.json 供后续秒开复用。

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { DEFAULT_RELAY_NODES, normalizePeers } = require('../control/signaling.cjs');

const CACHE_TTL_MS = 30 * 60 * 1000;
const PROBE_TIMEOUT_MS = 2500;
const PRIVATE_HOST_RE = /^(0\.0\.0\.0|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost$|example\.|sample\.|test\.)/i;

function parseHostPort(uri) {
  const m = /^([a-z0-9]+):\/\/([^/:]+):(\d+)$/i.exec(String(uri || '').trim());
  if (!m) return null;
  const port = Number(m[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { proto: m[1].toLowerCase(), host: m[2], port, uri: `${m[1].toLowerCase()}://${m[2]}:${port}` };
}

function isPublicCandidate(uri) {
  const parsed = parseHostPort(uri);
  if (!parsed) return false;
  if (parsed.proto !== 'tcp') return false;
  if (PRIVATE_HOST_RE.test(parsed.host)) return false;
  return true;
}

function probeTcpNode(uri, timeoutMs = PROBE_TIMEOUT_MS) {
  const parsed = parseHostPort(uri);
  if (!parsed) return Promise.resolve({ uri, ok: false, latencyMs: null, error: 'invalid-uri' });
  return new Promise((resolve) => {
    const start = Date.now();
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    const sock = net.connect({ host: parsed.host, port: parsed.port });
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => {
      const ms = Math.max(1, Date.now() - start);
      sock.destroy();
      finish({ uri: parsed.uri, ok: true, latencyMs: ms });
    });
    sock.once('timeout', () => {
      sock.destroy();
      finish({ uri: parsed.uri, ok: false, latencyMs: null, error: 'timeout' });
    });
    sock.once('error', (err) => {
      sock.destroy();
      finish({ uri: parsed.uri, ok: false, latencyMs: null, error: err.code || err.message });
    });
  });
}

async function probeNodes(uris = [], { timeoutMs = PROBE_TIMEOUT_MS, concurrency = 12 } = {}) {
  const unique = [...new Set(normalizePeers(uris, { allowDefault: false }))];
  const results = [];
  for (let i = 0; i < unique.length; i += concurrency) {
    const batch = unique.slice(i, i + concurrency);
    const settled = await Promise.all(batch.map((u) => probeTcpNode(u, timeoutMs)));
    results.push(...settled);
  }
  return results.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1;
    return (a.latencyMs ?? 999999) - (b.latencyMs ?? 999999);
  });
}

function loadRelayCache(dataDir) {
  if (!dataDir) return null;
  try {
    const p = path.join(dataDir, 'relay-cache.json');
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!raw || !Array.isArray(raw.nodes) || !raw.updatedAt) return null;
    if (Date.now() - Number(raw.updatedAt) > CACHE_TTL_MS) return null;
    return raw.nodes.filter((n) => n && typeof n.uri === 'string');
  } catch {
    return null;
  }
}

function saveRelayCache(dataDir, nodes) {
  if (!dataDir || !Array.isArray(nodes) || nodes.length === 0) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const p = path.join(dataDir, 'relay-cache.json');
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), nodes }, null, 2), 'utf8');
    fs.renameSync(tmp, p);
  } catch { /* ignore */ }
}

/**
 * 从 GitHub EasyTier 社区动态抓取最新共享节点（自动兼容 Windows 系统代理）。
 */
function fetchRemoteCandidates(timeoutMs = 5000) {
  const apiUrl = 'https://api.github.com/search/issues?q=repo:EasyTier/EasyTier+tcp+11010&sort=updated&per_page=15';

  const extract = (text) => {
    const matches = String(text || '').match(/tcp:\/\/[a-zA-Z0-9._-]+:\d+/g) || [];
    return [...new Set(matches.filter(isPublicCandidate))].slice(0, 20);
  };

  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const cmd = `try { (Invoke-WebRequest -Uri '${apiUrl}' -Headers @{'User-Agent'='StrongholdLink'} -TimeoutSec ${Math.ceil(timeoutMs / 1000)} -UseBasicParsing).Content } catch { '' }`;
      execFile('powershell', ['-NoProfile', '-Command', cmd], {
        windowsHide: true,
        timeout: timeoutMs + 2000,
        maxBuffer: 4 * 1024 * 1024,
      }, (err, stdout) => {
        if (err || !stdout) return resolve([]);
        resolve(extract(stdout));
      });
    });
  }

  return fetch(apiUrl, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'StrongholdLink' },
  })
    .then((r) => (r.ok ? r.text() : ''))
    .then(extract)
    .catch(() => []);
}

/**
 * 自动发现并优选延迟最低的可用国内中转节点。
 * @returns {Promise<{ nodes: string[], probed: Array<{uri:string,ok:boolean,latencyMs:number|null}>, source: string }>}
 */
async function discoverBestRelays({
  preferred = [],
  dataDir = null,
  maxNodes = 3,
  timeoutMs = PROBE_TIMEOUT_MS,
  forceRefresh = false,
  skipRemote = false,
  probeFn = null,
  fetchFn = null,
  log = () => {},
} = {}) {
  const runProbe = typeof probeFn === 'function' ? probeFn : (list) => probeNodes(list, { timeoutMs });
  const runFetch = typeof fetchFn === 'function' ? fetchFn : () => fetchRemoteCandidates(5000);

  const userPreferred = normalizePeers(preferred, { allowDefault: false });
  const cached = !forceRefresh ? loadRelayCache(dataDir) : null;
  const cachedUris = cached ? cached.map((n) => n.uri) : [];

  // 第一阶段：并发测速（用户配置 + 缓存 + 内置种子）
  const localPool = [...new Set([...userPreferred, ...cachedUris, ...DEFAULT_RELAY_NODES])];
  let probed = await runProbe(localPool);
  let alive = probed.filter((r) => r.ok);
  let source = cachedUris.length > 0 ? 'cache+seed' : 'seed';

  // 第二阶段：若可用节点不足 2 个（或要求强制刷新），自动上网从社区拉新节点补齐并测速
  if (!skipRemote && (forceRefresh || alive.length < 2)) {
    log('正在从 EasyTier 社区自动搜寻更多可用国内中转节点…');
    const remote = await runFetch();
    const fresh = remote.filter((u) => !localPool.includes(u));
    if (fresh.length > 0) {
      const remoteProbed = await runProbe(fresh);
      probed = [...probed, ...remoteProbed].sort((a, b) => {
        if (a.ok !== b.ok) return a.ok ? -1 : 1;
        return (a.latencyMs ?? 999999) - (b.latencyMs ?? 999999);
      });
      alive = probed.filter((r) => r.ok);
      source = 'remote+seed';
    }
  }

  // 若用户手动配置了自建 VPS 且可达，优先排在最前
  const preferredSet = new Set(userPreferred.filter((u) => !DEFAULT_RELAY_NODES.includes(u)));
  alive.sort((a, b) => {
    const aCustom = preferredSet.has(a.uri) ? 0 : 1;
    const bCustom = preferredSet.has(b.uri) ? 0 : 1;
    if (aCustom !== bCustom) return aCustom - bCustom;
    return (a.latencyMs ?? 999999) - (b.latencyMs ?? 999999);
  });

  const selected = alive.slice(0, maxNodes);
  if (selected.length > 0) {
    saveRelayCache(dataDir, selected);
    return {
      nodes: selected.map((s) => s.uri),
      probed,
      alive: selected,
      source,
    };
  }

  // 极端断网兜底：返回原默认列表
  return {
    nodes: [...DEFAULT_RELAY_NODES],
    probed,
    alive: [],
    source: 'fallback',
  };
}

module.exports = {
  parseHostPort,
  isPublicCandidate,
  probeTcpNode,
  probeNodes,
  loadRelayCache,
  saveRelayCache,
  fetchRemoteCandidates,
  discoverBestRelays,
};
