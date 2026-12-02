'use strict';
// Stronghold Link — EasyTier Windows x64 二进制下载辅助脚本
// 用法：node tools/download-easytier.cjs [--version v2.6.4] [--latest]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const DEFAULT_VERSION = 'v2.6.4';
const REQUIRED_FILES = ['easytier-core.exe', 'easytier-cli.exe', 'wintun.dll', 'Packet.dll'];

async function resolveDownloadInfo() {
  const useLatest = process.argv.includes('--latest');
  const versionArgIdx = process.argv.indexOf('--version');
  const explicitVersion = versionArgIdx >= 0 ? process.argv[versionArgIdx + 1] : null;

  // 默认直接下载固定版本的直链，不依赖 GitHub API，彻底规避 CI 限流与跨仓 Token 401
  if (!useLatest) {
    const tag = explicitVersion || DEFAULT_VERSION;
    const name = `easytier-windows-x86_64-${tag}.zip`;
    return {
      tag,
      name,
      url: `https://github.com/EasyTier/EasyTier/releases/download/${tag}/${name}`,
    };
  }

  const apiUrl = 'https://api.github.com/repos/EasyTier/EasyTier/releases/latest';
  console.log(`[easytier] 查询最新发布信息: ${apiUrl}`);
  const res = await fetch(apiUrl, { headers: { 'User-Agent': 'StrongholdLink-Setup' } });
  if (!res.ok) throw new Error(`GitHub API 请求失败: HTTP ${res.status}`);
  const rel = await res.json();
  const asset = (rel.assets || []).find((a) => /easytier-windows-x86_64.*\.zip$/i.test(a.name));
  if (!asset) throw new Error(`未在 ${rel.tag_name} 中找到 windows-x86_64 压缩包`);
  return { tag: rel.tag_name, name: asset.name, url: asset.browser_download_url };
}

async function main() {
  const { tag, name, url } = await resolveDownloadInfo();
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmpZip = path.join(BIN_DIR, name);
  const tmpDir = path.join(BIN_DIR, '.extract-tmp');

  console.log(`[easytier] 下载 ${name} (${url})...`);
  const dl = await fetch(url, { headers: { 'User-Agent': 'StrongholdLink-Setup' }, redirect: 'follow' });
  if (!dl.ok) throw new Error(`下载失败: HTTP ${dl.status}`);
  const buf = Buffer.from(await dl.arrayBuffer());
  fs.writeFileSync(tmpZip, buf);
  console.log(`[easytier] 已下载 ${(buf.length / 1048576).toFixed(1)} MB，正在解压...`);

  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `Expand-Archive -Path '${tmpZip}' -DestinationPath '${tmpDir}' -Force`,
  ], { stdio: 'inherit' });

  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (REQUIRED_FILES.includes(ent.name)) {
        fs.copyFileSync(full, path.join(BIN_DIR, ent.name));
        console.log(`[easytier] 已安装 bin/${ent.name}`);
      }
    }
  };
  walk(tmpDir);

  fs.rmSync(tmpZip, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const missing = REQUIRED_FILES.filter((f) => !fs.existsSync(path.join(BIN_DIR, f)));
  if (missing.length) throw new Error(`解压后缺少必需文件: ${missing.join(', ')}`);
  console.log(`[easytier] 完成 (${tag}) -> ${BIN_DIR}`);
}

main().catch((err) => {
  console.error(`[easytier] 错误: ${err.message}`);
  process.exit(1);
});
