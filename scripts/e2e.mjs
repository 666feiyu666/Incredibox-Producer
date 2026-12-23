#!/usr/bin/env node
/** 仅测试本地模拟器的 Bridge、Guest 注入、刷新恢复与 WebSocket 通信。 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import CDP from 'chrome-remote-interface';
import { WebSocket } from 'ws';
import { findChrome } from '../packages/bridge/src/sim-launcher.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.IC_E2E_PORT ?? 9461);
const base = `http://127.0.0.1:${port}`;
const stage = `${base}/sim/`;
const library = process.env.IC_E2E_LIBRARY_DIR ?? join(root, '.data', 'e2e', 'library');

async function waitFor(label, check) {
  const start = Date.now();
  do {
    const result = await check();
    if (result) return result;
    await sleep(100);
  } while (Date.now() - start < 15000);
  throw new Error(`等待超时，${label}`);
}

async function request(path, method = 'GET') {
  const response = await fetch(base + path, { method, signal: AbortSignal.timeout(3000) });
  assert(response.ok, `${path} HTTP ${response.status}`);
  const body = await response.json();
  assert(body.ok, body.error);
  return body;
}

async function main() {
  assert(Number.isInteger(port) && port > 0 && port <= 65535, 'IC_E2E_PORT 无效');
  assert(existsSync(join(root, 'dist', 'guest.bundle.js')), '请先运行 npm run build:guest');
  const chromePath = findChrome(process.env.IC_CHROME ?? null);
  assert(chromePath, '未找到 Chrome 或 Edge');

  // 只使用本次新进程分配的 CDP 端口，避免连接已运行的游戏或开发浏览器。
  const profile = mkdtempSync(join(tmpdir(), 'ib-e2e-'));
  const chrome = spawn(chromePath, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let page, bridge, host;
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    const cdpPort = await waitFor('独立浏览器启动', () => {
      assert.equal(chrome.exitCode, null, '浏览器已退出');
      return existsSync(portFile) && Number(readFileSync(portFile, 'utf8').split('\n')[0]);
    });
    page = await CDP({ host: '127.0.0.1', port: cdpPort, target: (targets) =>
      targets.find((t) => t.type === 'page' && t.url === 'about:blank') });
    // 空台也会在 Guest 挂载时启动节拍音频，在独立副本中先关闭页面音频引擎。
    const testBundle = join(profile, 'guest.bundle.js');
    writeFileSync(testBundle, 'window.AudioContext = window.webkitAudioContext = undefined;\n' +
      readFileSync(join(root, 'dist', 'guest.bundle.js'), 'utf8'));

    bridge = spawn(process.execPath, [
      'packages/bridge/src/server.ts', '--port', String(port), '--no-watch', '--bundle', testBundle,
      '--cdp-host', '127.0.0.1', '--cdp-port', String(cdpPort), '--library-dir', library,
    ], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    // 只有当前子进程成功监听才访问对应端口。
    await Promise.race([
      once(bridge.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
      once(bridge, 'exit').then(([code]) => { throw new Error(`Bridge 启动失败，退出码 ${code}`); }),
    ]);
    bridge.stdout.resume();
    await request('/health');
    await page.Page.navigate({ url: stage });

    const injected = (previous = 0) => waitFor('模拟器 Guest 注入', async () => {
      const { cdp, guest, bundle } = await request('/health');
      if (!cdp.connected) return false;
      assert.equal(cdp.target.url, stage);
      return guest?.online && guest.adapterKind === 'sim' && guest.injectedAt > previous &&
        bundle.hash && guest.bundleHash === bundle.hash && guest.injectedAt;
    });
    const before = await injected();
    console.log('✓ Bridge 已连接本地模拟器并注入 Guest');

    host = new WebSocket(`ws://127.0.0.1:${port}/host`);
    const events = [];
    host.on('message', (data) => events.push(JSON.parse(String(data))));
    await once(host, 'open', { signal: AbortSignal.timeout(5000) });
    const welcome = await waitFor('Host 握手', () => events.find((m) => m.type === 'welcome'));
    assert(welcome.cdpConnected && welcome.guest?.online);

    async function probe() {
      events.length = 0;
      host.send(JSON.stringify({ type: 'probe' }));
      const { report } = await waitFor('Guest 探测回执', () => events.find((m) => m.type === 'probe'));
      assert.equal(report.url, stage);
      assert.equal(report.adapterKind, 'sim');
      assert.equal(report.audioContexts, 0);
    }
    await probe();
    console.log('✓ Host WebSocket 握手与探测往返成功');
    await request('/reload', 'POST');
    await injected(before);
    await probe();
    console.log('✓ 刷新后重新注入并通过原连接收到新探测结果');
  } finally {
    host?.terminate();
    bridge?.kill();
    await page?.Browser.close().catch(() => {});
    await page?.close().catch(() => {});
    if (chrome.exitCode === null) {
      await once(chrome, 'exit', { signal: AbortSignal.timeout(3000) }).catch(() => chrome.kill());
    }
    if (dirname(profile) === tmpdir()) {
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      } catch (error) {
        console.warn('浏览器临时目录清理失败', error.message);
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
