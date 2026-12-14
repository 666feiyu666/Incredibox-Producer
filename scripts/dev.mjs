#!/usr/bin/env node
/**
 * 开发模式编排：
 *   1. packages/guest  vite build --watch  → dist/guest.bundle.js（Bridge 监听到变更后热注入）
 *   2. packages/bridge node src/server.ts  → HTTP + WebSocket + CDP
 *   3. packages/host   vite dev            → 5173（/host 代理到 Bridge）
 *
 * 环境变量：
 *   IC_NO_SIM=0     显式拉起模拟器，默认连接 Steam 游戏
 *   IC_CDP_PORT     真实游戏的远程调试端口（默认 9222）
 *   IC_WS_PORT      Bridge 端口（默认 9451）
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDevBridgeTarget } from './dev-utils.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const children = [];

const COLOR = {
  guest: '\x1b[35m',
  bridge: '\x1b[36m',
  host: '\x1b[32m',
  reset: '\x1b[0m',
};

function run(name, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: ROOT,
    // npm 在 Windows 上需要 shell 才能解析 npm.cmd；node 可执行文件路径带空格时不能过 shell
    shell: options.shell ?? false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...(options.env ?? {}) },
  });
  children.push(child);
  const prefix = `${COLOR[name] ?? ''}[${name}]${COLOR.reset}`;
  const pipe = (stream, isErr) =>
    stream.on('data', (chunk) => {
      const text = String(chunk).trimEnd();
      if (!text) return;
      for (const line of text.split(/\r?\n/)) {
        process.stdout.write(`${prefix} ${isErr ? '\x1b[31m' : ''}${line}${isErr ? COLOR.reset : ''}\n`);
      }
    });
  pipe(child.stdout, false);
  pipe(child.stderr, true);
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      process.stdout.write(`${prefix} 进程退出，code=${code}\n`);
    }
  });
  return child;
}

function shutdown() {
  for (const child of children) {
    if (child.exitCode === null) {
      if (isWin) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else child.kill('SIGTERM');
    }
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const cdpPort = process.env.IC_CDP_PORT ?? '9222';
// 开发界面必须连本次启动的 Bridge：地址冲突直接报错，不静默连到另一个库
const bridgeTarget = resolveDevBridgeTarget();
if (!bridgeTarget.ok) {
  console.error(`
[配置错误] ${bridgeTarget.message}
`);
  process.exit(1);
}
const wsPort = bridgeTarget.wsPort;
const bridgeUrl = bridgeTarget.bridgeUrl;
// 开发测试库与日常库分开：日常作品在 .data/library，开发/调试用 .data/dev/library
const devLibraryDir = resolve(ROOT, '.data', 'dev', 'library');
const libraryDir = process.env.IC_LIBRARY_DIR ?? devLibraryDir;
const libraryArgs = process.env.IC_LIBRARY_DIR ? [] : ['--library-dir', devLibraryDir];

console.log(`
  Incredibox Composer · dev
  ──────────────────────────────
  Host UI (vite)   http://127.0.0.1:5173/
  控制目标         ${process.env.IC_NO_SIM === '0' ? '模拟器' : 'Steam Incredibox'}
  Bridge           ${bridgeUrl}（Vite 代理目标）
  CDP              http://127.0.0.1:${cdpPort}
  项目库（开发）   ${libraryDir}
`);

run('guest', 'npm', ['--prefix', 'packages/guest', 'run', 'watch'], { shell: isWin });
run('bridge', process.execPath, [
  'packages/bridge/src/server.ts',
  '--port',
  wsPort,
  '--cdp-port',
  cdpPort,
  ...libraryArgs,
  ...(process.env.IC_NO_SIM === '0' ? ['--launch-sim'] : []),
]);
run('host', 'npm', ['--prefix', 'packages/host', 'run', 'dev'], {
  shell: isWin,
  // 让 Vite 代理指向本次启动的 Bridge，而不是默认的 9451
  env: { IC_BRIDGE_URL: bridgeUrl },
});
