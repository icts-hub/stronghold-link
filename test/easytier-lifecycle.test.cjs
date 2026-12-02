'use strict';
// Stronghold Link v3 — EasyTier 真实进程生命周期、本地 RPC 状态轮询与 0 残留验收测试
//
// 真实拉起 bin/easytier-core.exe 与 bin/easytier-cli.exe：
//   1. 启动真实 Host 节点（固定 10.126.126.1）与真实 Guest 节点（DHCP -d）并通过中转节点互联；
//   2. 通过真实本地 RPC（easytier-cli -o json）读取虚拟 IP、真实延迟（ms）与链路类型（direct / relay）；
//   3. 验证正常退出（stop）与父进程异常终止后，系统进程列表中 easytier-core 数量为 0（0 僵尸残留）。

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const { createEasyTierDataPlane, checkBinaries } = require('../network/dataplane/easytier-driver.cjs');
const { generateNetworkCredentials } = require('../network/control/signaling.cjs');

const ROOT = path.resolve(__dirname, '..');

function listEasyTierCorePids() {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq easytier-core.exe', '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^"easytier-core\.exe"/i.test(line))
        .map((line) => {
          const cols = line.split('","');
          return Number((cols[1] || '').replace(/"/g, ''));
        })
        .filter((pid) => Number.isInteger(pid) && pid > 0);
    } catch {
      return [];
    }
  }
  return [];
}

describe('EasyTier Real Sidecar Lifecycle & RPC Integration', () => {
  it('starts real easytier-core host & guest, queries RPC latency/linkType via easytier-cli, and leaves 0 residual processes', async () => {
    const bins = checkBinaries(ROOT);
    assert.equal(bins.ok, true, `EasyTier 二进制缺失: ${bins.message}`);
    const baselinePids = new Set(listEasyTierCorePids());

    const creds = generateNetworkCredentials();
    const hostDp = createEasyTierDataPlane({
      appDir: ROOT,
      rpcPort: 15901,
      pollIntervalMs: 0,
      noTun: true,
      noListener: false,
    });
    const guestDp = createEasyTierDataPlane({
      appDir: ROOT,
      rpcPort: 15902,
      pollIntervalMs: 0,
      noTun: true,
      noListener: true,
    });

    try {
      // 1. 拉起真实 Host 节点（固定 10.126.126.1，监听本地 11110 + 连接国内默认节点）
      const hostSnap = await hostDp.start({
        role: 'host',
        networkName: creds.networkName,
        networkSecret: creds.networkSecret,
        hostIp: '10.126.126.1',
        peers: ['tcp://public.easytier.cn:11010'],
        hostname: 'shl-test-host',
        extraArgs: ['-l', 'tcp://0.0.0.0:11110', '--bind-device', 'false', '--machine-id', '11111111-1111-4111-8111-111111111111'],
      });
      assert.equal(hostSnap.ready, true);
      assert.equal(hostSnap.virtualIp, '10.126.126.1');
      assert.ok(Number.isInteger(hostSnap.pid) && hostSnap.pid > 0);

      // 2. 拉起真实 Guest 节点（DHCP -d 接入同一网络，连接至 Host 中转/入口）
      const guestSnap = await guestDp.start({
        role: 'guest',
        networkName: creds.networkName,
        networkSecret: creds.networkSecret,
        peers: ['tcp://127.0.0.1:11110'],
        hostname: 'shl-test-guest',
        extraArgs: ['--bind-device', 'false', '--machine-id', '22222222-2222-4222-8222-222222222222'],
      });
      assert.equal(guestSnap.ready, true);
      assert.ok(Number.isInteger(guestSnap.pid) && guestSnap.pid > 0);

      // 3. 轮询等待两个真实节点完成握手、DHCP 分配 IP 并读取真实延迟与链路类型
      let remotePeer = null;
      let guestIp = '';
      for (let i = 0; i < 25; i += 1) {
        const snap = await guestDp.pollStatusOnce();
        remotePeer = snap.peers.find((p) => p.virtualIp === '10.126.126.1');
        guestIp = snap.virtualIp || '';
        if (remotePeer && remotePeer.latencyMs !== null && guestIp.startsWith('10.126.126.')) break;
        await new Promise((r) => setTimeout(r, 400));
      }

      assert.ok(remotePeer, 'Guest 应通过 RPC 读取到 Host 节点 (10.126.126.1)');
      assert.equal(typeof remotePeer.latencyMs, 'number', '应解析出真实数值延迟(ms)');
      assert.ok(['direct', 'relay'].includes(remotePeer.linkType), `链路类型应为 direct 或 relay，实际: ${remotePeer.linkType}`);
      assert.ok(guestIp.startsWith('10.126.126.'), `Guest DHCP 虚拟 IP 应在同网段，实际: ${guestIp}`);

      // 4. 正常停止，验证进程完全退出
      await guestDp.stop();
      await hostDp.stop();
      await new Promise((r) => setTimeout(r, 400));

      const remaining = listEasyTierCorePids().filter((pid) => !baselinePids.has(pid));
      assert.equal(remaining.length, 0, `正常退出后发现残留 easytier-core 进程: ${remaining.join(', ')}`);
    } finally {
      await guestDp.stop().catch(() => {});
      await hostDp.stop().catch(() => {});
    }
  });

  it('reaps easytier-core with 0 residual processes when parent process exits abnormally', async () => {
    const baselinePids = new Set(listEasyTierCorePids());
    const childScript = `
      const { createEasyTierDataPlane } = require(${JSON.stringify(path.join(ROOT, 'network', 'dataplane', 'easytier-driver.cjs'))});
      const dp = createEasyTierDataPlane({ appDir: ${JSON.stringify(ROOT)}, rpcPort: 15905, pollIntervalMs: 0, noTun: true, noListener: true });
      (async () => {
        const snap = await dp.start({
          role: 'host',
          networkName: 'shlink-crashtest',
          networkSecret: 'CrashSecret12345',
          hostIp: '10.126.126.1',
          peers: ['tcp://public.easytier.cn:11010'],
        });
        process.stdout.write('READY:' + snap.pid + '\\n');
        setTimeout(() => process.exit(1), 300);
      })();
    `;

    const child = spawn(process.execPath, ['-e', childScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    let spawnedEtPid = null;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('crash-test child timeout')), 15000);
      child.stdout.on('data', (chunk) => {
        const m = String(chunk).match(/READY:(\d+)/);
        if (m) spawnedEtPid = Number(m[1]);
      });
      child.on('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    assert.ok(Number.isInteger(spawnedEtPid) && spawnedEtPid > 0, '子进程应已拉起 easytier-core');
    await new Promise((r) => setTimeout(r, 500));
    const remaining = listEasyTierCorePids().filter((pid) => !baselinePids.has(pid));
    assert.equal(remaining.length, 0, `异常退出后发现残留 easytier-core 进程: ${remaining.join(', ')}`);
  });
});
