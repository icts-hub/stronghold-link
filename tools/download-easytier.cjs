'use strict';
// Stronghold Link — EasyTier Windows x64 二进制下载辅助脚本
// 用法：node tools/download-easytier.cjs [--version v2.6.4]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const REQUIRED_FILES = ['easytier-core.exe', 'easytier-cli.exe', 'wintun.dll'];

async function main() {
  const versionArgIdx = process.argv.indexOf('--version');
  const wantedVersion = versionArgIdx >= 0 ? process.argv[versionArgIdx + 1] : null;
  const apiUrl = wantedVersion
    ? `https://api.github.com/repos/EasyTier/EasyTier/releases/tags/${wantedVersion}`
    : 'https://api.github.com/repos/EasyTier/EasyTier/releases/latest';

  const headers = { 'User-Agent': 'StrongholdLink-Setup' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

  console.log(`[easytier] 查询发布信息: ${apiUrl}`);
  const res = await fetch(apiUrl, { headers });
  if (!res.ok) throw new Error(`GitHub API 请求失败: HTTP ${res.status}`);
  const rel = await res.json();
  const asset = (rel.assets || []).find((a) => /easytier-windows-x86_64.*\.zip$/i.test(a.name));
  if (!asset) throw new Error(`未在 ${rel.tag_name} 中找到 windows-x86_64 压缩包`);

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmpZip = path.join(BIN_DIR, asset.name);
  const tmpDir = path.join(BIN_DIR, '.extract-tmp');

  console.log(`[easytier] 下载 ${asset.name} (${(asset.size / 1048576).toFixed(1)} MB)...`);
  const dl = await fetch(asset.browser_download_url, { headers });
  if (!dl.ok) throw new Error(`下载失败: HTTP ${dl.status}`);
  fs.writeFileSync(tmpZip, Buffer.from(await dl.arrayBuffer()));

  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `Expand-Archive -Path '${tmpZip}' -DestinationPath '${tmpDir}' -Force`,
  ], { stdio: 'inherit' });

  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (REQUIRED_FILES.includes(ent.name) || ent.name === 'Packet.dll') {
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
  console.log(`[easytier] 完成 (${rel.tag_name}) -> ${BIN_DIR}`);
}

main().catch((err) => {
  console.error(`[easytier] 错误: ${err.message}`);
  process.exit(1);
});
