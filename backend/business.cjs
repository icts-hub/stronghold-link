'use strict';
// Stronghold Link 后端业务分发（**不依赖 Electron**）。
//
// QML 版通过 backend/stronghold-backend.cjs 的 JSONL 协议调用这里；Electron 版在 Phase 5 被删除。
// 这一层只做三件事：参数白名单校验、调 network/*.cjs、把结果整理成可直接渲染的形状。
// 它不碰窗口、不碰渲染进程、不注册任何 IPC —— 那些是前端的事。
//
// 约定：
//   · 配置与日志位置与旧版完全一致：%APPDATA%\stronghold-link\{game-profiles.json, settings.json, startup.log}
//     （可用 SHL_CONFIG_DIR 覆盖，测试用；Electron 的 app.getPath('userData') 就是 ProductName 目录）
//   · 版本号单一来源 = package.json（旧版三处不一致见 AUDIT_FINDINGS A-05）
//   · 出错时抛 { code, friendly } 形状的错误，由协议层翻成 { ok:false, error:{ code, message } }

const path = require('node:path');
const fs = require('node:fs/promises');
const nodeFs = require('node:fs');
const { execFile } = require('node:child_process');

const pkg = require('../package.json');
const { SessionManager, inviteText, parseInvite } = require('../network/session.cjs');
const { diagnoseSteam } = require('../network/steam-env.cjs');
const { describeAdapters, describeRecipes, describeHints } = require('../network/adapters.cjs');
const { createLobbyManager } = require('../network/steam-lobby.cjs');
const listeningPorts = require('../network/listening-ports.cjs');
const procTable = require('../network/process-table.cjs');
const gameDetect = require('../network/game-detect.cjs');
const routeCatalog = require('../network/routes.cjs');
const netconfig = require('../network/steam-netconfig.cjs');
const { createRelayStatusMonitor } = require('../network/relay-status.cjs');
const { createRoomCoordinator } = require('../network/room-coordinator.cjs');

const VERSION = pkg.version;                       // 单一来源
const LOG_LIMIT = 256 * 1024;                      // 与旧版 STARTUP_LOG 的截断阈值一致
const MAX_PROFILES = 500;
const MAX_RULES = 16;
const DEFAULT_APP_ID = 480;

const TRANSPORT_CHOICES = Object.freeze(['env', 'auto', 'ice', 'relay']);
const TRANSPORT_LABELS = Object.freeze({
  env: '跟随启动环境',
  auto: '自动选路',
  ice: '强制直连',
  relay: '强制中继',
});
const DEFAULT_SETTINGS = Object.freeze({ transport: 'env' });

const SESSION_KEYS = ['role', 'relayPort', 'targetPort', 'targetHost', 'bindHost', 'authToken', 'maxConnections',
  'idleTimeoutMs', 'connectTimeoutMs', 'localPort', 'remoteHost', 'remotePort', 'game', 'rules', 'protocol',
  'adapter', 'gamePort', 'hostSteamId', 'appId', 'recipe'];
const NUMERIC_KEYS = ['relayPort', 'targetPort', 'localPort', 'remotePort', 'maxConnections', 'gamePort', 'appId',
  'idleTimeoutMs', 'connectTimeoutMs'];

const fail = (code, friendly) => {
  const err = new Error(friendly || code);
  err.code = code;
  err.friendly = friendly || code;
  return err;
};

function createBusiness({
  appDir,
  configDir = null,
  env = process.env,
  log = () => {},
  onEvent = () => {},
  sessionFactory = null,
  lobbyFactory = null,
  coordinatorFactory = null,
} = {}) {
  const baseDir = path.resolve(appDir || path.join(__dirname, '..'));
  const dataDir = path.resolve(configDir
    || env.SHL_CONFIG_DIR
    || path.join(env.APPDATA || baseDir, 'stronghold-link'));
  const profilesPath = path.join(dataDir, 'game-profiles.json');
  const settingsPath = path.join(dataDir, 'settings.json');
  // 引语模块的收藏与上次看到哪一条：和其它配置一样放在数据目录里，重启后还在。
  const quotesPath = path.join(dataDir, 'quotes.json');
  const logPath = path.join(dataDir, 'startup.log');

  let sessionNetConfig = null;      // 线路档位覆盖（null = 不覆盖，跟随环境变量）
  let preferredGamePort = null;
  let lobbyManager = null;
  let lastLobbyHostInfo = null;
  let relayMonitor = null;
  let roomCoordinator = null;

  function getRoomCoordinator() {
    if (roomCoordinator) return roomCoordinator;
    const opts = {
      appDir: baseDir,
      dataDir,
      appId: Number(env.SH_LINK_STEAM_APP_ID) || DEFAULT_APP_ID,
      version: VERSION,
      log: writeLogLine,
      onEvent: (type, payload) => {
        onEvent(`room.${type}`, payload);
      },
    };
    roomCoordinator = typeof coordinatorFactory === 'function'
      ? coordinatorFactory(opts)
      : createRoomCoordinator(opts);
    return roomCoordinator;
  }

  // ---------------------------------------------------------------- 日志

  function writeLogLine(text) {
    const line = `[${new Date().toISOString()}] ${text}\n`;
    try {
      nodeFs.mkdirSync(dataDir, { recursive: true });
      const stat = nodeFs.existsSync(logPath) ? nodeFs.statSync(logPath) : { size: 0 };
      if (stat.size > LOG_LIMIT) nodeFs.writeFileSync(logPath, '', 'utf8');
      nodeFs.appendFileSync(logPath, line, 'utf8');
    } catch { /* 日志写不进去不能影响主流程 */ }
    log(text);
  }

  // ---------------------------------------------------------- 设置 / 配置

  const validateSettings = (raw) => {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return { transport: TRANSPORT_CHOICES.includes(src.transport) ? src.transport : DEFAULT_SETTINGS.transport };
  };

  function effectiveTransport(transport) {
    try {
      const overrides = transport && transport !== 'env' ? { transport } : {};
      return netconfig.resolveNetConfig(overrides, env).transport || null;
    } catch { return null; }
  }

  function describeSettings(saved) {
    let envKey = 'SHL_STEAM_TRANSPORT';
    try { if (netconfig.TRANSPORT_ENV) envKey = netconfig.TRANSPORT_ENV; } catch { /* 用默认键名 */ }
    const effective = effectiveTransport(saved.transport);
    return {
      ...saved,
      choices: [...TRANSPORT_CHOICES],
      labels: { ...TRANSPORT_LABELS },
      effective,
      effectiveLabel: TRANSPORT_LABELS[effective] || effective || '未知',
      envKey,
      envValue: env[envKey] ? String(env[envKey]) : null,
    };
  }

  async function readSettings() {
    try {
      return validateSettings(JSON.parse(await fs.readFile(settingsPath, 'utf8')));
    } catch { return { ...DEFAULT_SETTINGS }; }
  }

  async function writeSettings(raw) {
    const clean = validateSettings(raw);
    await fs.mkdir(dataDir, { recursive: true });
    const temp = `${settingsPath}.tmp`;
    await fs.writeFile(temp, JSON.stringify(clean, null, 2), 'utf8');
    await fs.rename(temp, settingsPath);
    return clean;
  }

  function applySettingToSession(saved) {
    sessionNetConfig = saved.transport === 'env' ? null : { transport: saved.transport };
    return saved;
  }

  function primeSettings() {
    try {
      const saved = validateSettings(JSON.parse(nodeFs.readFileSync(settingsPath, 'utf8')));
      applySettingToSession(saved);
      return saved;
    } catch {
      applySettingToSession({ ...DEFAULT_SETTINGS });
      return { ...DEFAULT_SETTINGS };
    }
  }

  // ------------------------------------------------------------ 引语模块
  // 只存"哪些收藏了"和"上次停在第几条"，引语正文在前端 quotes.js 里（改文案不用动存储）。
  const MAX_FAVORITES = 800;

  async function readQuotes() {
    try {
      const raw = JSON.parse(await fs.readFile(quotesPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { favorites: [], last: 0 };
      const favorites = Array.isArray(raw.favorites)
        ? raw.favorites.filter((k) => typeof k === 'string' && k.length <= 120).slice(0, MAX_FAVORITES)
        : [];
      const last = Number.isInteger(raw.last) && raw.last >= 0 ? raw.last : 0;
      return { favorites, last };
    } catch { return { favorites: [], last: 0 }; }
  }

  async function writeQuotes(raw) {
    const favorites = raw && Array.isArray(raw.favorites)
      ? raw.favorites.filter((k) => typeof k === 'string' && k.length <= 120).slice(0, MAX_FAVORITES)
      : [];
    const last = raw && Number.isInteger(raw.last) && raw.last >= 0 ? raw.last : 0;
    await fs.mkdir(dataDir, { recursive: true });
    const temp = `${quotesPath}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ favorites, last }, null, 2), 'utf8');
    await fs.rename(temp, quotesPath);
    return { favorites, last };
  }

  // ------------------------------------------------ 引语模块：联网自动补齐
  // 前端 quotes.js 里那 39 条是"离线兜底"，这里从公开接口抓真正来自各种著作的句子：
  //   一言（hitokoto.cn）的 k=哲学 / d=文学 / i=诗词；今日诗词（jinrishici.com）的古诗文。
  // 抓到的东西落在 quotes-cache.json，key 直接沿用接口给的 uuid（今日诗词用内容哈希）——
  // 收藏存的是 key，所以缓存被裁掉之后收藏也不会指错条目。
  const quotesCachePath = path.join(dataDir, 'quotes-cache.json');
  const MAX_QUOTE_CACHE = 600;
  const QUOTE_TIMEOUT = 7000;
  const KIND_BY_HITOKOTO = { k: '哲学', d: '文学', i: '诗歌' };

  async function fetchJson(url) {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(QUOTE_TIMEOUT),
      headers: { 'user-agent': 'StrongholdLink/0.14.7 (QML console; quote module)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  }

  function tidyQuoteText(text) {
    return String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, 240);
  }

  function quoteFromHitokoto(raw) {
    const text = tidyQuoteText(raw && raw.hitokoto);
    if (!text) return null;
    return {
      key: `hk-${tidyQuoteText(raw.uuid) || text.slice(0, 24)}`,
      kind: KIND_BY_HITOKOTO[raw.type] || '文学',
      who: tidyQuoteText(raw.from_who) || '佚名',
      work: tidyQuoteText(raw.from) || '未详',
      text,
      src: '一言',
    };
  }

  function quoteFromJinrishici(raw) {
    const text = tidyQuoteText(raw && raw.content);
    if (!text) return null;
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    return {
      key: `jr-${hash.toString(16)}`,
      kind: '诗歌',
      who: tidyQuoteText(raw.author) || '佚名',
      work: tidyQuoteText(raw.origin) || '未详',
      text,
      src: '今日诗词',
    };
  }

  async function readQuoteCache() {
    try {
      const raw = JSON.parse(await fs.readFile(quotesCachePath, 'utf8'));
      const items = Array.isArray(raw && raw.items) ? raw.items : [];
      return items.filter((it) => it && typeof it.key === 'string' && typeof it.text === 'string')
        .slice(-MAX_QUOTE_CACHE);
    } catch { return []; }
  }

  async function writeQuoteCache(items) {
    const trimmed = items.slice(-MAX_QUOTE_CACHE);
    await fs.mkdir(dataDir, { recursive: true });
    const temp = `${quotesCachePath}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ items: trimmed }, null, 2), 'utf8');
    await fs.rename(temp, quotesCachePath);
    return trimmed;
  }

  // 抓一批：一轮四个来源并行（三类各一条 + 一首古诗文），谁挂了都不影响别人；
  // 全都失败就返回空 items —— 前端继续用本地那批，界面上不会空掉。
  async function fetchQuotes(params) {
    const want = Math.max(1, Math.min(30, Number.isInteger(params && params.count) ? params.count : 8));
    const cache = await readQuoteCache();
    const seenKey = new Set(cache.map((it) => it.key));
    const seenText = new Set(cache.map((it) => it.text));
    const fresh = [];
    const errors = [];
    const rounds = Math.max(1, Math.ceil(want / 4));
    for (let round = 0; round < rounds && fresh.length < want; round += 1) {
      const jobs = [
        fetchJson('https://v1.hitokoto.cn/?c=k&encode=json').then(quoteFromHitokoto),
        fetchJson('https://v1.hitokoto.cn/?c=d&encode=json').then(quoteFromHitokoto),
        fetchJson('https://v1.hitokoto.cn/?c=i&encode=json').then(quoteFromHitokoto),
        fetchJson('https://v1.jinrishici.com/all.json').then(quoteFromJinrishici),
      ];
      const settled = await Promise.allSettled(jobs);
      for (const one of settled) {
        if (one.status !== 'fulfilled') {
          const why = one.reason && (one.reason.message || one.reason.name);
          if (errors.length < 3 && why) errors.push(String(why).slice(0, 80));
          continue;
        }
        const item = one.value;
        if (!item || seenKey.has(item.key) || seenText.has(item.text)) continue;
        seenKey.add(item.key);
        seenText.add(item.text);
        fresh.push(item);
      }
    }
    const merged = fresh.length > 0 ? await writeQuoteCache(cache.concat(fresh)) : cache;
    return { items: fresh, cached: merged.length, errors };
  }

  async function readProfiles() {
    try {
      const raw = JSON.parse(await fs.readFile(profilesPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { profiles: [] };
      const list = Array.isArray(raw.profiles) ? raw.profiles : [];
      return { profiles: list.slice(0, MAX_PROFILES) };
    } catch { return { profiles: [] }; }
  }

  async function writeProfiles(raw) {
    const list = raw && Array.isArray(raw.profiles) ? raw.profiles.slice(0, MAX_PROFILES) : [];
    await fs.mkdir(dataDir, { recursive: true });
    const temp = `${profilesPath}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ profiles: list }, null, 2), 'utf8');
    await fs.rename(temp, profilesPath);
    return { profiles: list };
  }

  // ------------------------------------------------------------ 会话

  const session = (sessionFactory || ((opts) => new SessionManager(opts)))({
    appDir: baseDir,
    logDir: dataDir,
    onEvent: (event) => {
      if (event && event.type === 'tunnel') {
        try { writeLogLine(`[tunnel] ${JSON.stringify(event.payload || event)}`); } catch { /* 忽略 */ }
      }
      if (event && event.type === 'log' && event.entry && typeof event.entry.text === 'string'
        && event.entry.text.startsWith('[Steam] ')) {
        writeLogLine(`[session] ${event.entry.text}`);
      }
      onEvent('session.event', event);
    },
  });

  function sanitizeSessionInput(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('EINPUT', '会话参数无效');
    const out = {};
    for (const key of SESSION_KEYS) {
      if (!(key in raw) || raw[key] === undefined || raw[key] === null) continue;
      if (key === 'rules') {
        if (!Array.isArray(raw.rules) || !raw.rules.length || raw.rules.length > MAX_RULES) {
          throw fail('EINPUT', `端口规则必须是 1–${MAX_RULES} 条的数组`);
        }
        out.rules = raw.rules.map((rule) => {
          if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw fail('EINPUT', '端口规则格式无效');
          return {
            protocol: String(rule.protocol || 'TCP').slice(0, 8),
            localPort: Number(rule.localPort),
            remotePort: Number(rule.remotePort),
          };
        });
        continue;
      }
      out[key] = NUMERIC_KEYS.includes(key) ? Number(raw[key]) : String(raw[key]).slice(0, key === 'authToken' ? 64 : 512);
    }
    // 线路档位只能由后端按本机设置注入，前端不许直接改 Steam 传输层配置。
    delete out.netConfig;
    if (sessionNetConfig) out.netConfig = { ...sessionNetConfig };
    return out;
  }

  const appIdFromEnv = () => (env.SH_LINK_STEAM_APP_ID ? Number(env.SH_LINK_STEAM_APP_ID) : null);
  const localAddress = () => {
    try { return require('../network/session.cjs').localIPv4(); } catch { return null; }
  };

  const withInviteText = (snapshot) => ({
    ...snapshot,
    inviteText: snapshot && snapshot.invite ? inviteText(snapshot.invite) : '',
  });

  // ------------------------------------------------------------ 大厅

  function sendLobbyEvent(type, payload) {
    onEvent('lobby.event', { type, payload: payload || {}, at: Date.now() });
  }

  function getLobby() {
    if (!lobbyManager) {
      lobbyManager = (lobbyFactory || createLobbyManager)({
        appDir: baseDir,
        appId: appIdFromEnv() || DEFAULT_APP_ID,
        sdk: (typeof globalThis !== 'undefined' && globalThis.__SHL_TEST_STEAM_SDK__) || null,
        onEvent: (type, payload) => {
          sendLobbyEvent(type, payload);
          if (type === 'join-requested') {
            handleJoinRequest(payload).catch((err) => writeLogLine(`处理加入请求失败 ${err && err.message ? err.message : err}`));
          }
        },
      });
    }
    return lobbyManager;
  }

  async function handleJoinRequest({ lobbyId, friendSteamId, friendName }) {
    if (!lobbyId) return;
    const manager = getLobby();
    writeLogLine(`收到联机邀请：大厅 ${lobbyId}（来自 ${friendName || friendSteamId || '好友'}）`);
    const joined = await manager.join(lobbyId);
    lastLobbyHostInfo = joined && joined.host ? joined.host : null;
    sendLobbyEvent('join-result', {
      ok: Boolean(joined && joined.ok),
      reason: (joined && joined.reason) || null,
      lobbyId,
      host: (joined && joined.host) || null,
      from: friendName || friendSteamId || null,
    });
  }

  function resolveLobbyPort(input, config) {
    const explicit = Number(input && input.port) > 0 ? Number(input.port) : 0;
    if (explicit) return explicit;
    const fromSession = Number(config && (config.targetPort || config.gamePort)) > 0
      ? Number(config.targetPort || config.gamePort)
      : (Array.isArray(config && config.rules) && config.rules[0] && Number(config.rules[0].localPort) > 0
        ? Number(config.rules[0].localPort) : 0);
    if (fromSession) return fromSession;
    if (Number(preferredGamePort) > 0) return Number(preferredGamePort);
    try {
      const found = listeningPorts.listListeningPorts({});
      if (found && found.ok) {
        let table = null;
        if (found.entries.some((e) => procTable.needsCommandLine(e.process))) {
          const t = procTable.readProcessTable({});
          if (t.ok) table = t.rows;
        }
        const game = gameDetect.pickPrimaryGame(found.entries, { processTable: table });
        if (game && Number(game.port) > 0) return Number(game.port);
        const pick = listeningPorts.suggestSteamGamePort(found.entries, {});
        if (pick && Number(pick.port) > 0) return Number(pick.port);
      }
    } catch { /* 探测失败就不写端口 */ }
    return null;
  }

  function resolveLobbyGame(input, config) {
    const explicit = input && input.game ? String(input.game).slice(0, 64) : '';
    if (explicit) return explicit;
    const fromSession = config && config.game ? String(config.game).slice(0, 64) : '';
    if (fromSession) return fromSession;
    try {
      const found = listeningPorts.listListeningPorts({});
      if (found && found.ok) {
        const game = gameDetect.pickPrimaryGame(found.entries);
        if (game) return game.name;
      }
    } catch { /* 忽略 */ }
    return '';
  }

  async function openLobbyForSession(snapshot) {
    const config = (snapshot && snapshot.config) || {};
    if (config.adapter !== 'steam' || !snapshot || snapshot.role !== 'host') return null;
    const manager = getLobby();
    try {
      const result = await manager.create({
        maxMembers: Number(config.maxConnections) > 0 ? Math.min(Number(config.maxConnections) + 1, 64) : 4,
        hostSteamId: (snapshot.channels && snapshot.channels[0] && snapshot.channels[0].steamId) || null,
        port: resolveLobbyPort({}, config),
        game: String(config.game || ''),
        version: VERSION,
      });
      writeLogLine(result && result.ok
        ? `已创建 Steam 大厅 ${result.lobbyId}，可在好友页一键邀请`
        : `创建 Steam 大厅失败：${(result && result.reason) || '未知原因'}`);
      return result || null;
    } catch (err) {
      writeLogLine(`创建 Steam 大厅失败：${err && err.message ? err.message : err}`);
      return null;
    }
  }

  // ------------------------------------------------------- 线路与诊断

  function relayMonitorOnce() {
    if (!relayMonitor) {
      try { relayMonitor = createRelayStatusMonitor({}); } catch { relayMonitor = null; }
    }
    return relayMonitor;
  }

  async function relaySelfTest() {
    const monitor = relayMonitorOnce();
    if (!monitor || typeof monitor.snapshot !== 'function') {
      return { measured: false, reason: '本机没有可用的 Relay 状态监视器', availability: 'UNKNOWN' };
    }
    try {
      const snap = monitor.snapshot();
      return { measured: true, ...snap };
    } catch (err) {
      return { measured: false, reason: String(err && err.message ? err.message : err), availability: 'UNKNOWN' };
    }
  }

  function routeReport() {
    try {
      const candidates = routeCatalog.describeRouteCandidates({});
      const policy = typeof session.getRoutePolicy === 'function' ? session.getRoutePolicy() : null;
      return {
        ok: true,
        routePolicy: policy,
        candidates: Array.isArray(candidates) ? candidates : (candidates && candidates.candidates) || [],
        natHints: routeCatalog.NAT_HINTS || null,
        measured: false,
        unmeasuredReasons: routeCatalog.UNMEASURED_REASONS || null,
      };
    } catch (err) {
      return { ok: false, reason: String(err && err.message ? err.message : err), candidates: [] };
    }
  }

  function listeningPortsReport() {
    const found = listeningPorts.listListeningPorts({});
    if (!found || !found.ok) return { ok: false, reason: (found && found.reason) || '端口探测失败', candidates: [] };
    let table = null;
    try {
      if (found.entries.some((e) => procTable.needsCommandLine(e.process))) {
        const t = procTable.readProcessTable({});
        if (t.ok) table = t.rows;
      }
    } catch { /* 没有进程表也能给候选 */ }
    const ranked = listeningPorts.rankCandidates(found.entries, { processTable: table });
    const game = gameDetect.pickPrimaryGame(found.entries, { processTable: table });
    const pick = listeningPorts.suggestSteamGamePort(found.entries, {});
    return {
      ok: true,
      candidates: Array.isArray(ranked) ? ranked : [],
      game: game || null,
      steamPick: pick || null,
      rules: (() => {
        try { return listeningPorts.suggestRules(found.entries, {}); } catch { return []; }
      })(),
      used: found.used || null,
    };
  }

  function processListReport() {
    const table = procTable.readProcessTable({});
    if (!table || !table.ok) return { ok: false, reason: (table && table.reason) || '进程列表不可用', rows: [] };
    return { ok: true, rows: (table.rows || []).slice(0, 200) };
  }

  // ------------------------------------------------------------ 分发

  const routes = {
    'app.info': async () => ({
      version: VERSION,
      appDir: baseDir,
      configDir: dataDir,
      profilesFile: profilesPath,
      settingsFile: settingsPath,
      logFile: logPath,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      pid: process.pid,
      backend: 'stronghold-backend',
    }),
    'app.revealConfig': async () => {
      await new Promise((resolve) => {
        execFile('explorer.exe', [dataDir], { windowsHide: true }, () => resolve());
      });
      return { ok: true, configDir: dataDir };
    },
    'app.metrics': async () => {
      const mem = process.memoryUsage();
      return {
        ok: true,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
        uptimeMs: Math.round(process.uptime() * 1000),
      };
    },
    'settings.load': async () => describeSettings(await readSettings()),
    'settings.save': async (params) => {
      const saved = applySettingToSession(await writeSettings(params));
      const info = describeSettings(saved);
      writeLogLine(`线路档位改为 ${saved.transport}（实际生效：${info.effectiveLabel}）`);
      return info;
    },
    'profiles.load': async () => readProfiles(),
    'profiles.save': async (params) => writeProfiles(params),
    'quotes.load': async () => readQuotes(),
    'quotes.save': async (params) => writeQuotes(params),
    'quotes.fetch': async (params) => fetchQuotes(params),

    'adapters.list': async () => {
      const running = session.state === 'running';
      const snapshot = session.getSnapshot();
      const config = (snapshot && snapshot.config) || {};
      const channelSummary = running
        ? (session.channels || []).map((c) => `${c.rule.protocol}:${c.listen.port}`).join('、')
        : '';
      const steamDiagnosis = diagnoseSteam({ appDir: baseDir, appId: appIdFromEnv() });
      return describeAdapters({
        steamDiagnosis,
        running,
        role: session.role,
        adapter: config.adapter || (running ? 'local' : null),
        rules: config.rules || [],
        channelSummary,
      });
    },
    'adapters.recipes': async () => {
      const steamDiagnosis = diagnoseSteam({ appDir: baseDir, appId: appIdFromEnv() });
      return describeRecipes({ steamAvailable: Boolean(steamDiagnosis.available) });
    },
    'adapters.recipeHints': async (params) => {
      const input = params && typeof params === 'object' ? params : {};
      const recipe = typeof input.recipe === 'string' ? input.recipe.slice(0, 40) : 'local-ports';
      const rules = Array.isArray(input.rules) ? input.rules.slice(0, MAX_RULES).map((rule) => ({
        protocol: String((rule && rule.protocol) || 'TCP').toUpperCase(),
        localPort: Number(rule && rule.localPort),
        remotePort: Number(rule && rule.remotePort),
      })).filter((rule) => Number.isInteger(rule.localPort) && Number.isInteger(rule.remotePort)) : [];
      return describeHints(recipe, {
        rules,
        gamePort: Number(input.gamePort) || null,
        localPort: Number(input.localPort) || null,
        targetHost: typeof input.targetHost === 'string' ? input.targetHost.slice(0, 255) : '127.0.0.1',
        lanAddress: localAddress(),
        game: typeof input.game === 'string' ? input.game.slice(0, 80) : '',
      });
    },
    'steam.diagnose': async () => diagnoseSteam({ appDir: baseDir, appId: appIdFromEnv() }),

    'session.start': async (params) => {
      const input = sanitizeSessionInput(params);
      if (Number(input.gamePort) > 0) preferredGamePort = Number(input.gamePort);
      const snapshot = await session.start(input);
      openLobbyForSession(snapshot).catch(() => { /* 建房失败不影响桥接 */ });
      return withInviteText(snapshot);
    },
    'session.stop': async () => {
      const snapshot = await session.stop();
      preferredGamePort = null;
      if (lobbyManager && lobbyManager.lobbyId && lobbyManager.isOwner) {
        lobbyManager.leave();
        sendLobbyEvent('lobby-left', { lobbyId: null, reason: '会话已停止' });
      }
      return snapshot;
    },
    'session.status': async () => withInviteText(session.getSnapshot()),
    'session.route': async () => {
      try { return session.getRouteReport(); } catch (err) {
        return { ok: false, route: 'UNKNOWN', routeLabel: 'UNKNOWN', reason: String(err && err.message ? err.message : err), channels: [] };
      }
    },
    'session.checkPort': async (params) => {
      const input = sanitizeSessionInput(params);
      return session.checkPort({
        port: input.relayPort != null ? input.relayPort : (input.localPort != null ? input.localPort : input.port),
        host: input.bindHost,
        protocol: input.protocol,
      });
    },
    'session.parseInvite': async (params) => {
      const code = typeof params === 'string' ? params : (params && params.code) || '';
      return parseInvite(String(code).slice(0, 4096));
    },

    'network.listeningPorts': async () => listeningPortsReport(),
    'network.processList': async () => processListReport(),
    'network.routes': async () => routeReport(),
    'network.relaySelfTest': async () => relaySelfTest(),

    'lobby.status': async () => {
      const manager = getLobby();
      const snap = typeof manager.snapshot === 'function' ? manager.snapshot() : {};
      return { ok: true, ...snap, hostInfo: lastLobbyHostInfo };
    },
    'lobby.friends': async () => {
      const manager = getLobby();
      const list = await manager.listFriends();
      return { ok: true, friends: Array.isArray(list) ? list : [] };
    },
    'lobby.create': async (params) => {
      const manager = getLobby();
      const input = params && typeof params === 'object' ? params : {};
      const snap = session.getSnapshot();
      const config = (snap && snap.config) || {};
      const result = await manager.create({
        maxMembers: Number(input.maxMembers) > 0 ? Math.min(Number(input.maxMembers), 64) : 4,
        hostSteamId: input.hostSteamId ? String(input.hostSteamId) : null,
        port: resolveLobbyPort(input, config),
        game: resolveLobbyGame(input, config),
        version: VERSION,
      });
      return { ok: Boolean(result && result.ok), ...(result || {}) };
    },
    'lobby.join': async (params) => {
      const input = params && typeof params === 'object' ? params : {};
      const lobbyId = input.lobbyId ? String(input.lobbyId) : (typeof params === 'string' ? params : '');
      if (!lobbyId) throw fail('EINPUT', '缺少大厅 ID');
      const manager = getLobby();
      const joined = await manager.join(lobbyId);
      lastLobbyHostInfo = (joined && joined.host) || null;
      return { ok: Boolean(joined && joined.ok), ...(joined || {}) };
    },
    'lobby.leave': async () => {
      const manager = getLobby();
      const result = await manager.leave();
      lastLobbyHostInfo = null;
      return { ok: Boolean(result && result.ok), ...(result || {}) };
    },
    'lobby.invite': async (params) => {
      const input = params && typeof params === 'object' ? params : {};
      const steamId = input.steamId ? String(input.steamId) : '';
      if (!steamId) throw fail('EINPUT', '缺少 SteamID');
      return getLobby().invite(steamId);
    },
    'lobby.setRoom': async (params) => {
      const input = params && typeof params === 'object' ? params : {};
      const room = input.room ? String(input.room).slice(0, 64) : '';
      return getLobby().setRoom(room);
    },
    'lobby.stop': async () => {
      if (lobbyManager) await lobbyManager.stop();
      lastLobbyHostInfo = null;
      return { ok: true };
    },

    // ── v3 控制面（Steam Lobby）+ 数据面（EasyTier 国内中转）统一房间接口 ──
    'room.init': async (params) => getRoomCoordinator().init(params || {}),
    'room.state': async () => ({ ok: true, state: getRoomCoordinator().snapshot() }),
    'room.create': async (params) => getRoomCoordinator().createRoom(params || {}),
    'room.join': async (params) => getRoomCoordinator().joinRoom(params || {}),
    'room.leave': async () => getRoomCoordinator().leaveRoom(),
    'room.toggleTunnel': async (params) => getRoomCoordinator().toggleTunnel(params || {}),
    'room.inviteFriends': async () => getRoomCoordinator().inviteFriends(),
    'room.inviteOverlay': async () => getRoomCoordinator().inviteFriends(),
    'room.inviteFriend': async (params) => {
      const steamId = params && params.steamId ? String(params.steamId) : '';
      return getRoomCoordinator().inviteFriend(steamId);
    },
    'room.friends': async () => ({ ok: true, friends: await getRoomCoordinator().listFriends() }),
    'room.updateSettings': async (params) => getRoomCoordinator().updateSettings(params || {}),
    'room.discoverRelays': async (params) => getRoomCoordinator().discoverRelays(params || {}),
    'room.retry': async () => getRoomCoordinator().retry(),
    'room.scanProcesses': async () => {
      try {
        const found = listeningPorts.listListeningPorts({});
        if (!found || !found.ok) {
          return { ok: false, processes: [], error: (found && found.reason) || '无法扫描本机监听端口' };
        }
        const entries = found.entries || [];
        let processTable = null;
        try {
          if (entries.some((e) => procTable.needsCommandLine(e.process))) {
            const t = procTable.readProcessTable({});
            if (t && t.ok) processTable = t.rows;
          }
        } catch { /* 命令行读取失败不影响基础扫描 */ }

        const ranked = listeningPorts.rankCandidates(entries, { limit: 64 });
        const seen = new Set();
        const processes = [];
        for (const e of ranked) {
          const key = `${e.pid}:${e.port}:${e.protocol}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const procName = e.process || `PID ${e.pid}`;
          let displayName = procName.replace(/\.exe$/i, '');
          let isGame = false;
          try {
            const g = gameDetect.pickPrimaryGame([e], { processTable });
            if (g && g.name) {
              displayName = g.name;
              isGame = true;
            }
          } catch { /* ignore */ }
          // 兜底：若命令行包含 minecraft / .minecraft，直接识别为 Minecraft
          if (!isGame && processTable && /java/i.test(procName)) {
            const row = processTable.find((r) => Number(r.pid) === Number(e.pid));
            if (row && /minecraft|mojang|fabric|forge|neoforge/i.test(String(row.commandLine || ''))) {
              displayName = 'Minecraft';
              isGame = true;
            }
          }
          processes.push({
            pid: e.pid,
            process: procName,
            displayName,
            port: e.port,
            protocol: String(e.protocol || 'TCP').toLowerCase(),
            address: e.address || '0.0.0.0',
            isGame,
          });
        }
        // 已识别的游戏永远置顶，其次按 TCP 优先与端口号排序
        processes.sort((a, b) => Number(b.isGame) - Number(a.isGame)
          || (a.protocol === 'tcp' ? 0 : 1) - (b.protocol === 'tcp' ? 0 : 1)
          || a.port - b.port);
        return { ok: true, processes: processes.slice(0, 32) };
      } catch (err) {
        return { ok: false, processes: [], error: String(err && err.message ? err.message : err) };
      }
    },
  };

  primeSettings();

  return {
    version: VERSION,
    dataDir,
    logPath,
    methods: Object.keys(routes).sort(),
    /** 未知方法必须报 EUNDEFINED，而不是静默当成功。 */
    async dispatch(method, params) {
      const handler = routes[method];
      if (typeof handler !== 'function') throw fail('EUNDEFINED', `未知方法：${method}`);
      return handler(params);
    },
    async shutdown() {
      try { if (roomCoordinator) await roomCoordinator.stop(); } catch { /* 已经停了 */ }
      try { await session.stop(); } catch { /* 已经停了 */ }
      try { if (lobbyManager) await lobbyManager.stop(); } catch { /* 已经停了 */ }
      try { if (typeof session.shutdown === 'function') session.shutdown(); } catch { /* 忽略 */ }
      try { if (relayMonitor && typeof relayMonitor.stop === 'function') relayMonitor.stop(); } catch { /* 忽略 */ }
      return { ok: true };
    },
    /** 供测试与协议层查询的内部句柄（不属于协议的一部分）。 */
    _internals: { session, getLobby, getRoomCoordinator, writeLogLine },
  };
}

module.exports = { createBusiness, VERSION, TRANSPORT_CHOICES };
