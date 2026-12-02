'use strict';
// Stronghold Link — EasyTier Windows x64 二进制下载辅助脚本
// 用法：node tools/download-easytier.cjs [--version v2.6.4]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const DEFAULT_VERSION = 'v2.6.4';
const REQUIRED_FILES = ['easytier-core.exe', 'easytier-cli.exe', 'wintun.dll', 'Packet.dll'];

function main() {
  const versionArgIdx = process.argv.indexOf('--version');
  const tag = (versionArgIdx >= 0 && process.argv[versionArgIdx + 1]) ? process.argv[versionArgIdx + 1] : DEFAULT_VERSION;
  const name = `easytier-windows-x86_64-${tag}.zip`;
  const url = `https://github.com/EasyTier/EasyTier/releases/download/${tag}/${name}`;

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmpZip = path.join(BIN_DIR, name);
  const tmpDir = path.join(BIN_DIR, 'extract-tmp');

  console.log(`[easytier] 下载 ${name} (${url})...`);
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  execFileSync(curlBin, [
    '-fSL',
    '--retry', '3',
    '--retry-delay', '2',
    '-o', tmpZip,
    url,
  ], { stdio: 'inherit' });

  const stat = fs.statSync(tmpZip);
  console.log(`[easytier] 已下载 ${(stat.size / 1048576).toFixed(1)} MB，正在解压...`);

  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  execFileSync('tar', ['-xf', tmpZip, '-C', tmpDir], { stdio: 'inherit' });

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

try {
  main();
} catch (err) {
  console.error(`[easytier] 错误: ${err.message}`);
  process.exit(1);
}
