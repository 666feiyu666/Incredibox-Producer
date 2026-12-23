import { createHash } from 'node:crypto';
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { dirname, basename } from 'node:path';
import { AGENT_GLOBAL, EMIT_BINDING, gameVersionPreset, type GuestCommand, type InputOp } from '@ic/shared';
import { InputQueue, validPoint, type Point } from './cdp/input-queue.ts';
import type { CdpSession } from './cdp/session.ts';
import { allowedPages, pickGameTarget, type CdpTarget } from './cdp/targets.ts';

export { pickGameTarget, type CdpTarget } from './cdp/targets.ts';

interface CdpOptions {
  host: string;
  port: number;
  bundlePath: string;
  watch: boolean;
}

export interface CdpCallbacks {
  onStatus(connected: boolean, detail: { target?: CdpTarget; error?: string }): void;
  onGuestReset?(): void;
  onGuestMessage(payload: string): void;
  log(level: 'info' | 'warn' | 'error' | 'success', message: string): void;
}

/**
 * CDP 连接管理：定位目标页面 → 装 binding → 注入 bundle → 断线自动重连。
 *
 * 之所以用 `Runtime.addBinding` 而不是让 Guest 主动连 WebSocket：
 * 这是 Chrome 官方支持的双向通道，即使游戏页面有 CSP 限制脚本发起新连接也照常工作。
 */
export class CdpManager {
  private client: CdpSession | null = null;
  private connecting = false;
  private stopped = true;
  private pollTimer: NodeJS.Timeout | null = null;
  private watcher: FSWatcher | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private lastError: string | null = null;
  private target: CdpTarget | null = null;
  private injectedHash: string | null = null;
  private injectedAt = 0;
  private injectRetries = 0;
  private earlyScriptId: string | null = null;
  private readonly inputs = new InputQueue(() => this.client);
  private generation = 0;

  private readonly opts: CdpOptions;
  private readonly cb: CdpCallbacks;

  constructor(opts: CdpOptions, cb: CdpCallbacks) {
    this.opts = opts;
    this.cb = cb;
  }

  get connected(): boolean {
    return this.client !== null;
  }

  get currentTarget(): CdpTarget | null {
    return this.target;
  }

  get bundleHash(): string | null {
    return this.injectedHash;
  }

  get lastErrorMessage(): string | null {
    return this.lastError;
  }

  get agentInjectedAt(): number {
    return this.injectedAt;
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.pollTimer = setInterval(() => {
      void this.tick();
    }, 1000);
    if (this.opts.watch) this.startWatch();
    await this.tick();
  }

  stop(): void {
    this.stopped = true;
    this.resetGuest();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
    this.watcher?.close();
    this.watcher = null;
    const client = this.client;
    this.client = null;
    this.target = null;
    this.earlyScriptId = null;
    void client?.close();
  }

  /** 旧页面中的延时、排队输入和迟到回执都不能落到新页面。 */
  resetGuest(): void {
    this.generation++;
    this.injectedHash = null;
    this.injectedAt = 0;
    this.injectRetries = 0;
    this.inputs.reset();
    this.cb.onGuestReset?.();
  }

  private startWatch(): void {
    const dir = dirname(this.opts.bundlePath);
    const file = basename(this.opts.bundlePath);
    if (!existsSync(dir)) return;
    try {
      this.watcher = watch(dir, (_event, changed) => {
        if (changed && changed !== file) return;
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          this.watchTimer = null;
          void this.inject('文件变更');
        }, 120);
      });
      this.cb.log('info', `已监听热注入源：${this.opts.bundlePath}`);
    } catch (err) {
      this.cb.log('warn', `无法监听 bundle 变更：${String(err)}`);
    }
  }

  /** 每 1s 尝试一次连接，实现「游戏重启后 3 秒内自动恢复」 */
  private async tick(): Promise<void> {
    if (this.stopped || this.client || this.connecting) return;
    await this.connect();
  }

  private async connect(): Promise<void> {
    this.connecting = true;
    const generation = this.generation;
    try {
      const targets = (await this.listTargets()) as CdpTarget[];
      if (this.stopped || this.generation !== generation) return;
      const target = pickGameTarget(targets);
      if (!target) {
        this.setError(`未找到游戏页面 Target（已探测 ${targets.length} 个）`);
        this.cb.onStatus(false, { error: this.lastError ?? undefined });
        return;
      }
      const client = await this.openSession(target);
      if (this.stopped || this.generation !== generation) {
        await client.close();
        return;
      }
      this.client = client;
      this.target = target;
      this.lastError = null;
      this.cb.log('success', `已连接 CDP 目标：${target.title || target.url}`);
      this.cb.onStatus(true, { target });
      await this.inject('初始化');
    } catch (err) {
      if (this.stopped || this.generation !== generation) return;
      this.setError(`连接 ${this.opts.host}:${this.opts.port} 失败：${String(err)}`);
      this.cb.onStatus(false, { error: this.lastError ?? undefined });
    } finally {
      this.connecting = false;
    }
  }

  private setError(message: string): void {
    if (this.lastError !== message) this.cb.log('warn', message);
    this.lastError = message;
  }

  private async listTargets(): Promise<unknown[]> {
    // 直接用 HTTP 探测，避免 chrome-remote-interface 的 List 在无端口时抛异常链
    const url = `http://${this.opts.host}:${this.opts.port}/json/list`;
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as unknown;
    return Array.isArray(json) ? json : [];
  }

  private async openSession(target: CdpTarget): Promise<CdpSession> {
    const { default: CDP } = await import('chrome-remote-interface');
    const client = (await CDP({
      target: target.id,
      host: this.opts.host,
      port: this.opts.port,
    })) as unknown as CdpSession;

    try {
      await this.bindSession(client, target);
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  private async bindSession(client: CdpSession, target: CdpTarget): Promise<void> {
    const disconnected = () => {
      if (this.client === client) {
        this.client = null;
        this.resetGuest();
        this.earlyScriptId = null;
        this.target = null;
        this.cb.log('warn', 'CDP 连接断开，等待游戏页面后自动重连…');
        this.cb.onStatus(false, { error: 'disconnected' });
      }
    };
    client.on('disconnect', disconnected);

    await client.Runtime.enable();
    await client.Page.enable().catch(() => undefined);
    // 只对已识别的 Steam 游戏页生效。先保持渲染，再注入 Guest，首份状态即可用于播放。
    // 模拟焦点随 CDP 会话释放，无需激活桌面窗口或修改游戏的可见性属性。
    if (target.url.startsWith('file:')) {
      try {
        await client.Emulation.setFocusEmulationEnabled({ enabled: true });
      } catch (error) {
        this.cb.log('warn', `游戏后台渲染不可用，请保持游戏窗口可见（${String(error)}）`);
      }
    }
    await client.Runtime.addBinding({ name: EMIT_BINDING });

    client.on('Runtime.bindingCalled', (event: { name: string; payload: string }) => {
      if (client === this.client && event.name === EMIT_BINDING) this.cb.onGuestMessage(event.payload);
    });

    const pages = allowedPages(target);
    client.on('Page.frameNavigated', ({ frame }: { frame: { parentId?: string; url: string } }) => {
      if (frame.parentId || client !== this.client) return;
      if (pages.includes(frame.url.split(/[?#]/)[0]!)) {
        this.target = { ...target, url: frame.url };
        return;
      }
      disconnected();
      void client.close();
    });

    // 页面刷新 / 导航后上下文重建，需要重新注入
    client.on('Runtime.executionContextsCleared', () => {
      if (client !== this.client) return;
      this.resetGuest();
      const generation = this.generation;
      this.cb.log('info', '页面上下文已重建，准备重新注入');
      setTimeout(() => {
        if (client === this.client && this.generation === generation) void this.inject('上下文重建');
      }, 250);
    });
  }

  /** 把 bundle 注入目标页面（幂等：先 dispose 旧实例） */
  async inject(reason: string): Promise<boolean> {
    const client = this.client;
    if (!client || !this.target) return false;
    const generation = this.generation;
    const pages = JSON.stringify(allowedPages(this.target));
    const match = `window === top && ${pages}.includes(location.href.split(/[?#]/)[0])`;
    let source: string;
    try {
      source = readFileSync(this.opts.bundlePath, 'utf8');
    } catch (err) {
      this.cb.log('error', `读取 guest bundle 失败：${String(err)}（先执行 npm run build:guest）`);
      return false;
    }
    // 页面还没 load 完就注入，会错过游戏自己挂到 window 上的全局对象（AudioContext、游戏 API），
    // 适配层会退化成纯 DOM 推断。所以先等 readyState 变 complete。
    const ready = await this.evaluate('document.readyState');
    if (this.generation !== generation || client !== this.client) return false;
    if (ready.ok && ready.value !== 'complete') {
      if (this.injectRetries < 20) {
        this.injectRetries += 1;
        setTimeout(() => {
          if (generation === this.generation) void this.inject(reason);
        }, 250);
        return false;
      }
      this.cb.log('warn', '页面长时间未完成加载，仍然注入');
    }
    this.injectRetries = 0;

    const hash = createHash('sha1').update(source).digest('hex').slice(0, 12);
    // 两种注入路径共享同一个构建标识。以磁盘上实际读取的产物为准，热更新时也一致。
    source = `const __BUNDLE_HASH__ = ${JSON.stringify(hash)};\n${source}`;

    // 关键：AudioContext 往往在页面加载时就创建好了，而注入发生在那之后 ——
    // 只 patch 构造器会永远抓不到已存在的 ctx。用 addScriptToEvaluateOnNewDocument
    // 让 hook 在文档创建时（游戏脚本之前）就装上去，刷新/导航后也自动生效。
    if (client !== this.client) return false;
    await this.installEarlyHook(`if (${match}) {\n${source}\n}`);
    if (this.generation !== generation || client !== this.client) return false;
    if (this.injectedHash) this.resetGuest();
    const injecting = this.generation;
    const expression = `(() => {
  if (!(${match})) return 'ERR:目标页面已变化';
  try {
    if (window.${AGENT_GLOBAL} && typeof window.${AGENT_GLOBAL}.dispose === 'function') {
      window.${AGENT_GLOBAL}.dispose();
    }
  } catch (e) { console.warn('[IB·Bridge] 旧实例卸载失败', e); }
  try {
${source}
    return 'ok';
  } catch (err) {
    return 'ERR:' + ((err && err.stack) || String(err));
  }
})()`;

    try {
      const result = await client.Runtime.evaluate({
        expression,
        returnByValue: true,
        awaitPromise: false,
        userGesture: true,
        includeCommandLineAPI: true,
      });
      if (injecting !== this.generation || client !== this.client) return false;
      const value = result.result?.value;
      if (result.exceptionDetails) {
        this.cb.log('error', `注入异常：${result.exceptionDetails.text ?? ''}`);
        return false;
      }
      if (typeof value === 'string' && value.startsWith('ERR:')) {
        this.cb.log('error', `注入失败：${value.slice(4).split('\n')[0]}`);
        return false;
      }
      this.injectedHash = hash;
      this.injectedAt = Date.now();
      this.cb.log('success', `guest.bundle.js 已注入（${reason}，hash=${hash}）`);
      return true;
    } catch (err) {
      this.cb.log('error', `注入调用失败：${String(err)}`);
      return false;
    }
  }

  /** 在页面里求值（调试 / e2e 断言用） */
  async evaluate(expression: string): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    const client = this.client;
    if (!client) return { ok: false, error: 'CDP 未连接' };
    try {
      const result = await client.Runtime.evaluate({
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
      if (result.exceptionDetails) {
        return { ok: false, error: result.exceptionDetails.text ?? 'exception' };
      }
      return { ok: true, value: result.result?.value };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  /**
   * 截图（调试真机适配：看清游戏当前界面）。
   * Electron 窗口被遮挡/最小化时合成器不会产出新帧，captureScreenshot 会一直挂起，
   * 所以先 bringToFront，再优先用 fromSurface=false（直接从渲染器抓），并加硬超时。
   */
  async screenshot(format: 'png' | 'jpeg' = 'png'): Promise<{ ok: boolean; data?: string; error?: string }> {
    const client = this.client;
    if (!client) return { ok: false, error: 'CDP 未连接' };
    let lastError: string | undefined;
    // bringToFront 在部分 Electron 版本上也会挂起，一律给硬超时
    await Promise.race([
      client.Page.bringToFront().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    for (const fromSurface of [false, true]) {
      try {
        const result = await Promise.race([
          client.Page.captureScreenshot({ format, fromSurface }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
        ]);
        if (result?.data) return { ok: true, data: result.data };
      } catch (err) {
        lastError = String(err);
      }
    }
    return { ok: false, error: lastError ?? '截图超时（窗口可能被遮挡/最小化，先切到游戏窗口）' };
  }

  /** 在每一个新文档创建时（游戏脚本之前）注入 hook 代码 */
  private async installEarlyHook(source: string): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      if (this.earlyScriptId) {
        await client.Page.removeScriptToEvaluateOnNewDocument({ identifier: this.earlyScriptId }).catch(
          () => undefined,
        );
        this.earlyScriptId = null;
      }
      const result = await client.Page.addScriptToEvaluateOnNewDocument({
        source: `try{
${source}
}catch(e){console.warn('[IB·Bridge] 早注入失败',e);}`,
      });
      this.earlyScriptId = result?.identifier ?? null;
    } catch (err) {
      this.cb.log('warn', `早注入注册失败（不影响轮询式注入）：${String(err)}`);
    }
  }

  executeInputs(ops: InputOp[], context?: { runId?: string; batchId?: number }) {
    return this.inputs.executeInputs(ops, context);
  }

  cancelInputs(runId: string): void {
    this.inputs.cancelInputs(runId);
  }

  /** 重载页面（页面被脚本卡死 / 需要从头开始时的逃生通道） */
  async reload(): Promise<{ ok: boolean; error?: string }> {
    const client = this.client;
    if (!client) return { ok: false, error: 'CDP 未连接' };
    try {
      await Promise.race([
        client.Page.reload({ ignoreCache: false }),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      this.injectedHash = null;
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  click(x: number, y: number) {
    return this.inputs.click(x, y);
  }

  drag(from: Point, to: Point, steps = 12, holdMs = 0) {
    return this.inputs.drag(from, to, steps, holdMs);
  }

  /** 按可见的菜单、封面和版本按钮导航，页面换代后重新读取状态。 */
  async selectVersion(
    versionIndex: number,
    versionId: string,
    onState: (state: { phase: 'selecting' | 'opening' | 'loading'; detected?: string }) => void,
  ): Promise<{ ok: boolean; detected?: string; error?: string }> {
    const client = this.client;
    if (!client) return { ok: false, error: 'CDP 未连接' };
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const want = versionIndex + 1;
    if (!Number.isInteger(versionIndex) || gameVersionPreset(want)?.id !== versionId) {
      return { ok: false, error: '游戏版本编号与名称不符' };
    }
    const detected = `INCREDIBOX V${want}`;
    const ready = async () => {
      const status = await this.evaluate(`window.${AGENT_GLOBAL}?.status()`);
      const info = status.value as { gameVersion?: number; gameReady?: boolean } | undefined;
      return info?.gameVersion === want && info.gameReady;
    };
    if (await ready()) return { ok: true, detected };
    // 版本图标在混音页下方仍有布局尺寸，必须检查实际命中元素。
    const clickVisible = async (selector: string) => {
      const point = await this.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || document.hidden) return null;
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        return r.width && r.height && el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      })()`);
      const p = point.value as Point | undefined;
      return validPoint(p) && (await this.click(p.x, p.y)).ok;
    };

    onState({ phase: 'selecting' });
    const icon = '#icon' + want + '.vicon';
    // 初次进入封面时按钮已经布局，但过场尚未结束，需等待可交互。
    let previous = '';
    let clickedAt = 0;
    for (let i = 0; i < 100; i++) {
      if (client !== this.client) return { ok: false, error: '切换时游戏连接中断' };
      if (await ready()) return { ok: true, detected };
      const cover = await this.evaluate(`!!document.querySelector('${icon}.open')`);
      const buttons = [icon, cover.value ? '#home-bt-play' : '#home-bt-switch', '#bt-home', '#bt-tool'];
      for (const selector of buttons) {
        if (previous === selector && Date.now() - clickedAt < 2000) break;
        if (!(await clickVisible(selector))) continue;
        if (selector === icon) onState({ phase: 'opening' });
        if (selector === '#home-bt-play') onState({ phase: 'loading', detected });
        previous = selector;
        clickedAt = Date.now();
        await wait(950);
        break;
      }
      await wait(200);
    }
    return { ok: false, error: `请手动进入 V${want} 的混音舞台` };
  }

  /** 把 Host 指令转发给 Guest */
  async send(command: GuestCommand): Promise<boolean> {
    const client = this.client;
    const generation = this.generation;
    if (!client) return false;
    const payload = JSON.stringify(JSON.stringify(command));
    const expression =
      `!!window.${AGENT_GLOBAL} && (window.${AGENT_GLOBAL}.receive(${payload}), true)`;
    try {
      const result = await client.Runtime.evaluate({ expression, returnByValue: true });
      return client === this.client && generation === this.generation &&
        !result.exceptionDetails && result.result?.value === true;
    } catch (err) {
      this.cb.log('warn', `指令下发失败：${String(err)}`);
      return false;
    }
  }
}
