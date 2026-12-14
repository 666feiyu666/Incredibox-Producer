import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { SERVER_VERSION, type GuestCommand, type GuestMessage, type HostCommand, type InputOp } from '@ic/shared';
import { CdpManager, type CdpTarget } from './cdp.ts';
import { parseConfig, type BridgeConfig } from './config.ts';
import { Hub } from './hub.ts';
import { GameControl } from './control.ts';
import { createLibraryApi, LibraryHost } from './library-api.ts';
import { createStaticHandler } from './static.ts';
import { findChrome, launchSimulator } from './sim-launcher.ts';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

let config: BridgeConfig;
try {
  config = parseConfig(process.argv.slice(2), rootDir);
} catch (error) {
  // 目录配置非法时不回退到其他位置：报告并退出（docs/music-project.md「本地项目库目录」）
  console.error(`\n[配置错误] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

const hub = new Hub();
const library = new LibraryHost(config.library.dir, {
  log: (level, message) => hub.log(level, 'bridge', message),
  onCommitted: (info) => hub.broadcast({ type: 'library', ...info }),
});
const libraryApi = createLibraryApi(library);

let fallbackGuest: WebSocket | null = null;

const cdp = new CdpManager(
  {
    host: config.cdpHost,
    port: config.cdpPort,
    bundlePath: config.bundlePath,
    watch: config.watch,
  },
  {
    onGuestReset() {
      hub.setGuest(null);
    },
    onStatus(connected: boolean, detail: { target?: CdpTarget; error?: string }) {
      if (connected && fallbackGuest) {
        fallbackGuest.close();
        fallbackGuest = null;
        hub.setGuest(null);
      }
      if (!connected && !hub.snapshot.cdpConnected && fallbackGuest) return;
      hub.setCdpConnected(connected);
      if (connected && detail.target) {
        hub.log('info', 'bridge', `目标页面：${detail.target.title || detail.target.url}`);
      }
    },
    onGuestMessage(payload: string) {
      let msg: GuestMessage;
      try {
        msg = JSON.parse(payload) as GuestMessage;
      } catch {
        hub.log('warn', 'bridge', 'Guest 传来无法解析的消息');
        return;
      }
      // 重注入时忽略旧实例 dispose 发来的动作和播放状态。
      if (msg.type !== 'hello' && !hub.snapshot.guest) return;
      if (msg.type === 'input:exec') {
        void control.track(() => executeInputs(msg.runId, msg.batchId, msg.ops));
        return;
      }
      if (msg.type === 'input:cancel') {
        cdp.cancelInputs(msg.runId);
        return;
      }
      const previous = hub.snapshot.guest?.injectedAt;
      hub.handleGuestMessage(msg);
      if (msg.type === 'hello' && previous !== msg.info.injectedAt) {
        // 只恢复运行参数，旧播放与舞台状态由新实例重新读取。
        void forward({ type: 'options:set', options: hub.runtimeOptions });
      }
    },
    log(level, message) {
      hub.log(level, 'bridge', message);
    },
  },
);

async function forward(command: GuestCommand): Promise<boolean> {
  if (!hub.snapshot.guest?.online) return false;
  if (cdp.connected) return cdp.send(command);
  const socket = fallbackGuest;
  if (!socket || socket.readyState !== socket.OPEN) return false;
  return new Promise(resolve => socket.send(JSON.stringify(command), error => resolve(!error)));
}

/** 执行一批 CDP 输入并把回执送回 Guest */
async function executeInputs(runId: string, batchId: number, ops: InputOp[]): Promise<void> {
  const guest = hub.snapshot.guest?.injectedAt;
  const result = control.switching
    ? { ok: false, error: '版本切换中，已拒绝舞台手势', queuedMs: 0, execMs: 0, cancelled: false }
    : await cdp.executeInputs(ops, { runId, batchId });
  if (guest !== hub.snapshot.guest?.injectedAt) return;
  await forward({
    type: 'input:result',
    runId,
    batchId,
    status: result.cancelled ? 'cancelled' : result.ok ? 'completed' : 'failed',
    queuedMs: result.queuedMs,
    execMs: result.execMs,
    ...(result.error ? { error: result.error } : {}),
  });
}

const control = new GameControl(hub, cdp, forward);

const serveStatic = createStaticHandler({ simDir: config.simDir, hostDist: config.hostDist });

function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (chunks.reduce((n, c) => n + c.length, 0) > 1_000_000) {
        reject(new Error('body 过大'));
        req.destroy();
      }
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const conflict = () => {
    res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '演奏或舞台操作进行中' }));
  };
  // 项目库接口（/library*）统一由 library-api 处理，与游戏控制逻辑分开
  if (libraryApi.handle(req, res, url)) return;
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify(
        {
          ok: true,
          version: SERVER_VERSION,
          cdp: { connected: cdp.connected, target: cdp.currentTarget, error: cdp.lastErrorMessage },
          guest: hub.snapshot.guest,
          hosts: hub.hostCount,
          bundle: { path: config.bundlePath, hash: cdp.bundleHash, injectedAt: cdp.agentInjectedAt },
          library: library.status,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (url.pathname === '/state') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ...hub.snapshot, options: hub.runtimeOptions, project: hub.projectRef }, null, 2));
    return;
  }
  if (url.pathname === '/eval') {
    const expr = url.searchParams.get('expr');
    const target = expr ?? (req.method === 'POST' ? await readBody(req) : null);
    if (!target) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '需要 expr 参数或 POST body' }));
      return;
    }
    if (control.switching) return conflict();
    const result = await cdp.evaluate(target);
    res.writeHead(result.ok ? 200 : 500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }
  if (url.pathname === '/screenshot') {
    const shot = await cdp.screenshot();
    if (!shot.ok || !shot.data) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: shot.error ?? '截图失败' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
    res.end(Buffer.from(shot.data, 'base64'));
    return;
  }
  if (url.pathname === '/reload') {
    if (control.busy) return conflict();
    const result = await control.track(() => cdp.reload());
    res.writeHead(result.ok ? 200 : 500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }
  if (url.pathname === '/input' && req.method === 'POST') {
    let parsed: {
      kind?: string;
      x?: number;
      y?: number;
      from?: { x: number; y: number };
      to?: { x: number; y: number };
      steps?: number;
      holdMs?: number;
    };
    try {
      parsed = JSON.parse(await readBody(req)) as typeof parsed;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'body 必须是 JSON' }));
      return;
    }
    // 真实鼠标事件：合成 DOM 事件被框架忽略时用它点界面 / 拖音色图标
    if (control.busy) return conflict();
    const result = await control.track(async () =>
      parsed?.kind === 'drag' && parsed.from && parsed.to
        ? cdp.drag(parsed.from, parsed.to, parsed.steps ?? 12, parsed.holdMs ?? 0)
        : typeof parsed?.x === 'number' && typeof parsed.y === 'number'
          ? cdp.click(parsed.x, parsed.y)
          : { ok: false, error: '需要 {kind:"click",x,y} / {kind:"drag",from,to}' });
    res.writeHead(result.ok ? 200 : 500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }
  if (serveStatic(req, res, url)) return;
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  if (url.pathname !== '/host' && url.pathname !== '/guest') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (url.pathname === '/host') handleHost(ws);
    else handleGuest(ws);
  });
});

function handleHost(ws: WebSocket): void {
  hub.addHost(ws);
  hub.log('info', 'bridge', `Host UI 已连接（当前 ${hub.hostCount} 个）`);
  ws.on('message', (data) => {
    let command: HostCommand;
    try {
      command = JSON.parse(String(data)) as HostCommand;
    } catch {
      hub.log('warn', 'bridge', '收到无法解析的 Host 消息');
      return;
    }
    if (command && typeof command.type === 'string') void control.handle(command, ws);
  });
  ws.on('close', () => {
    hub.removeHost(ws);
    hub.log('info', 'bridge', `Host UI 已断开（剩余 ${hub.hostCount} 个）`);
  });
  ws.on('error', () => undefined);
}

function handleGuest(ws: WebSocket): void {
  if (cdp.connected || fallbackGuest) {
    ws.close(1008, '已有游戏连接');
    return;
  }
  fallbackGuest = ws;
  hub.log('info', 'bridge', 'Guest 通过 WebSocket 兜底通道接入');
  ws.on('message', (data) => {
    if (ws !== fallbackGuest || cdp.connected) return;
    try {
      hub.handleGuestMessage(JSON.parse(String(data)) as GuestMessage);
    } catch {
      /* ignore */
    }
  });
  ws.on('close', () => {
    if (ws !== fallbackGuest) return;
    fallbackGuest = null;
    hub.setGuest(null);
  });
  ws.on('error', () => undefined);
}

server.listen(config.port, '127.0.0.1', () => {
  console.log('');
  console.log('  ╭──────────────────────────────────────────────╮');
  console.log('  │  Incredibox Composer · CDP Bridge            │');
  console.log('  ╰──────────────────────────────────────────────╯');
  console.log(`  Host UI / 静态资源   http://127.0.0.1:${config.port}/`);
  console.log(`  内置模拟器           http://127.0.0.1:${config.port}/sim`);
  console.log(`  健康检查             http://127.0.0.1:${config.port}/health`);
  console.log(`  WebSocket            ws://127.0.0.1:${config.port}/host`);
  console.log(`  CDP 目标             http://${config.cdpHost}:${config.cdpPort}`);
  console.log(`  Guest bundle         ${config.bundlePath}`);

  // 启动恢复：取得写锁、读取清单并校验引用到的作品（docs/music-project.md「文件提交与启动恢复」）
  const opened = library.ensure();
  if (opened.ok) {
    console.log(`  项目库目录           ${opened.session.root}`);
    console.log(`  项目库身份           ${opened.session.libraryId}`);
    try {
      const snapshot = opened.session.read();
      library.noteRevision(snapshot.manifest.revision);
      if (snapshot.issues.length > 0) {
        hub.log(
          'error',
          'bridge',
          `项目库有 ${snapshot.issues.length} 个作品无法校验：${snapshot.issues[0]?.message ?? ''}（原文件保持不动）`,
        );
      } else {
        hub.log(
          'info',
          'bridge',
          `项目库已就绪：${snapshot.manifest.projects.length} 个作品，修订 ${snapshot.manifest.revision}`,
        );
      }
    } catch (error) {
      hub.log('error', 'bridge', `读取项目库失败：${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    console.log(`  项目库目录           ${library.dir}（不可用）`);
    hub.log('error', 'bridge', `项目库不可用：${opened.message}`);
  }
  console.log('');

  hub.log('info', 'bridge', `Bridge ${SERVER_VERSION} 监听 127.0.0.1:${config.port}`);

  if (config.launchSim) {
    const chrome = findChrome(config.chromePath);
    if (!chrome) {
      hub.log('warn', 'bridge', '没找到 Chrome / Edge，无法自动拉起模拟器，请手动打开 /sim');
    } else {
      launchSimulator({
        chromePath: chrome,
        cdpPort: config.cdpPort,
        url: `http://127.0.0.1:${config.port}/sim`,
        headless: config.headless,
      });
      hub.log('info', 'bridge', `已启动 ${chrome} 打开模拟器（调试端口 ${config.cdpPort}）`);
    }
  }

  void cdp.start();
});

function shutdown(): void {
  hub.log('info', 'bridge', 'Bridge 正在关闭…');
  cdp.stop();
  // 正常退出释放目录写所有权，避免下次启动被自己的锁挡住
  library.close();
  server.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
