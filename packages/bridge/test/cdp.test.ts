import type { InputOp } from '@ic/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CdpManager, pickGameTarget } from '../src/cdp.ts';

vi.mock('chrome-remote-interface', () => ({ default: vi.fn() }));

describe('CDP 目标', () => {
  const game = {
    type: 'page', id: 'game', title: 'Incredibox',
    url: 'file:///C:/Temp/example/resources/app.asar/src/app.html?v=1',
  };
  const sim = {
    type: 'page', id: 'sim', title: 'Incredibox 模拟舞台（开发用）',
    url: 'http://127.0.0.1:9461/sim/',
  };

  it('优先连接游戏，允许本地模拟器', () => {
    expect(pickGameTarget([sim, game])).toBe(game);
    expect(pickGameTarget([sim])).toBe(sim);
  });

  it('首页和同目录的混音舞台共享连接，离开游戏目录时释放', async () => {
    const home = { ...game, url: new URL('index.html', game.url).href };
    expect(pickGameTarget([sim, home])).toBe(home);
    expect(pickGameTarget([{ ...home, url: 'file:///C:/Temp/other/index.html' }])).toBeNull();
    const { default: CDP } = await import('chrome-remote-interface');
    const close = vi.fn();
    let navigate!: (event: {frame: {url: string}}) => void;
    vi.mocked(CDP).mockResolvedValueOnce({
      on: (event: string, fn: typeof navigate) => { if (event === 'Page.frameNavigated') navigate = fn; },
      close, Runtime: { enable: vi.fn(), addBinding: vi.fn() }, Page: { enable: async () => {} },
      Emulation: { setFocusEmulationEnabled: async () => {} },
    } as never);
    const bridge = new CdpManager(
      { host: '127.0.0.1', port: 9222, watch: false, bundlePath: '' },
      { onGuestMessage: vi.fn(), onStatus: vi.fn(), log: vi.fn() },
    );
    Object.assign(bridge, { listTargets: async () => [home], inject: vi.fn() });
    try {
      await bridge.start();
      navigate({ frame: { url: game.url } });
      expect(bridge.currentTarget?.url).toBe(game.url);
      expect(bridge.connected).toBe(true);
      navigate({ frame: { url: game.url.replace('example/', 'other/') } });
      expect(bridge.connected).toBe(false);
      expect(close).toHaveBeenCalledOnce();
    } finally { bridge.stop(); }
  });

  it('Steam 每次连接在注入前保持后台渲染，不激活桌面窗口，模拟器不使用模拟焦点', async () => {
    const { default: CDP } = await import('chrome-remote-interface');
    const focus = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('unsupported'));
    const bringToFront = vi.fn();
    const log = vi.fn();
    const inject = vi.fn().mockResolvedValue(true);
    for (const target of [game, game, sim]) {
      vi.mocked(CDP).mockResolvedValueOnce({
        on: vi.fn(), close: vi.fn(),
        Runtime: { enable: vi.fn(), addBinding: vi.fn() },
        Page: { enable: vi.fn().mockResolvedValue({}), bringToFront },
        Emulation: { setFocusEmulationEnabled: focus },
      } as never);
      const bridge = new CdpManager(
        { host: '127.0.0.1', port: 9222, watch: false, bundlePath: '' },
        { onGuestMessage: vi.fn(), onStatus: vi.fn(), log },
      );
      Object.assign(bridge, { listTargets: async () => [target], inject });
      try { await bridge.start(); } finally { bridge.stop(); }
    }
    expect(focus.mock.calls).toEqual([[{ enabled: true }], [{ enabled: true }]]);
    expect(focus.mock.invocationCallOrder[0]).toBeLessThan(inject.mock.invocationCallOrder[0]!);
    expect(bringToFront).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('后台渲染不可用'));
    expect(inject).toHaveBeenCalledTimes(3);
  });

  it('停止后迟到的会话立即释放，不再注入或重启轮询', async () => {
    vi.useFakeTimers();
    const opening = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<{ close: () => Promise<void> }>();
    const close = vi.fn(async () => {});
    const inject = vi.fn();
    const onStatus = vi.fn();
    const bridge = new CdpManager(
      { host: '127.0.0.1', port: 9222, watch: false, bundlePath: '' },
      { onGuestMessage: vi.fn(), onStatus, log: vi.fn() },
    );
    Object.assign(bridge, {
      listTargets: async () => [game],
      openSession: () => { opening.resolve(); return opened.promise; },
      inject,
    });
    try {
      const starting = bridge.start();
      await opening.promise;
      bridge.stop();
      opened.resolve({ close });
      await starting;
      expect(close).toHaveBeenCalledTimes(1);
      expect(bridge.connected).toBe(false);
      expect(bridge.currentTarget).toBeNull();
      expect(onStatus).not.toHaveBeenCalled();
      expect(inject).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      bridge.stop();
      vi.useRealTimers();
    }
  });

  it('初始化绑定失败也关闭会话，避免失去管理的连接占用游戏', async () => {
    const { default: CDP } = await import('chrome-remote-interface');
    const close = vi.fn(async () => {});
    vi.mocked(CDP).mockResolvedValueOnce({
      on: vi.fn(), close,
      Runtime: { enable: async () => {}, addBinding: async () => { throw new Error('binding unavailable'); } },
      Page: { enable: async () => {} },
    } as never);
    const bridge = new CdpManager(
      { host: '127.0.0.1', port: 9222, watch: false, bundlePath: '' },
      { onGuestMessage: vi.fn(), onStatus: vi.fn(), log: vi.fn() },
    );
    Object.assign(bridge, { listTargets: async () => [sim] });
    try {
      await bridge.start();
      expect(bridge.lastErrorMessage).toContain('binding unavailable');
      expect(bridge.connected).toBe(false);
      expect(close).toHaveBeenCalledTimes(1);
    } finally { bridge.stop(); }
  });

  it('没有匹配时跳过浏览器、Host、其他 Electron 程序和远程同名页面', () => {
    expect(pickGameTarget([
      { ...game, url: 'chrome://newtab' },
      { ...game, title: 'Incredibox Composer', url: 'http://localhost:5173/' },
      { ...game, title: 'Electron' },
      { ...game, type: 'worker' },
      { ...game, url: 'https://example.org/resources/app.asar/src/app.html' },
      { ...sim, url: 'https://example.org/sim/' },
    ])).toBeNull();
  });
});

const click: InputOp = { kind: 'click', point: { x: 10, y: 20 }, source: 'mute S0' };
const drag: InputOp = { kind: 'drag', from: click.point, to: { x: 110, y: 120 }, source: 'equip S0' };

// 在 CDP 边界注入故障，不依赖游戏状态。
function setup() {
  vi.useFakeTimers();
  const bridge = new CdpManager(
    { host: '127.0.0.1', port: 9222, watch: false, bundlePath: '' },
    { onGuestMessage: vi.fn(), onStatus: vi.fn(), log: vi.fn() },
  );
  const dispatch = vi.fn(async (_event: { type: string; buttons: number }) => {});
  Object.assign(bridge, { client: { Input: { dispatchMouseEvent: dispatch } } });
  return { bridge, dispatch };
}

describe('CDP 串行手势', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('任一动作缺坐标或坐标无效时整批拒绝', async () => {
    const { bridge, dispatch } = setup();
    for (const invalid of [{ kind: 'drag' }, { kind: 'click', point: { x: NaN, y: 0 } }] as InputOp[]) {
      expect(await bridge.executeInputs([click, invalid])).toMatchObject({ ok: false });
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('换装等待期间停止，立即跳过本次运行剩余输入，允许下一次运行', async () => {
    const { bridge, dispatch } = setup();
    const old = bridge.executeInputs([{ ...drag, delayMs: 420 }], { runId: 'old' });
    const queued = bridge.executeInputs([click], { runId: 'old' });
    const next = bridge.executeInputs([click], { runId: 'next' });
    await vi.advanceTimersByTimeAsync(100);
    bridge.cancelInputs('old');
    await vi.advanceTimersByTimeAsync(100);
    expect(await old).toMatchObject({ ok: false, cancelled: true });
    expect(await queued).toMatchObject({ ok: false, cancelled: true });
    expect(await next).toMatchObject({ ok: true });
    expect(dispatch.mock.calls.map(([e]) => e.buttons)).toEqual([0, 1, 0]);
  });

  it('连续装载直接移动到落点，每次松手后再开始下一次拖拽', async () => {
    const { bridge, dispatch } = setup();
    expect(await bridge.executeInputs([drag, drag])).toMatchObject({ ok: true });
    const gesture = [
      expect.objectContaining({ type: 'mousePressed', buttons: 1, ...click.point }),
      expect.objectContaining({ type: 'mouseMoved', buttons: 1, ...drag.to }),
      expect.objectContaining({ type: 'mouseReleased', buttons: 0, ...drag.to }),
    ];
    expect(dispatch.mock.calls.map(([event]) => event)).toEqual([...gesture, ...gesture]);
  });

  it('拖拽中断时尝试释放，报告失败并跳过同批后续动作', async () => {
    const { bridge, dispatch } = setup();
    dispatch.mockImplementation(async (event) => {
      if (event.type === 'mouseMoved' && event.buttons === 1) throw new Error('move failed');
    });
    const batch = bridge.executeInputs([drag, click]);
    await vi.runAllTimersAsync();
    expect(await batch).toMatchObject({ ok: false, error: expect.stringMatching(/equip S0.*move failed/) });
    expect(dispatch.mock.calls.map(([e]) => [e.type, e.buttons])).toEqual([
      ['mousePressed', 1], ['mouseMoved', 1], ['mouseReleased', 0],
    ]);
  });

  it('松手失败时重试释放，收到前一次回执以前不发送下一手势', async () => {
    const { bridge, dispatch } = setup();
    let fail = true;
    dispatch.mockImplementation(async event => {
      if (event.type === 'mouseReleased' && fail) {
        fail = false;
        await new Promise(resolve => setTimeout(resolve, 20));
        throw Error('release failed');
      }
    });
    const first = bridge.executeInputs([drag]);
    const next = bridge.executeInputs([click]);
    await vi.advanceTimersByTimeAsync(10);
    expect(dispatch).toHaveBeenCalledTimes(3);
    await vi.runAllTimersAsync();
    expect(await first).toMatchObject({ ok: false, error: expect.stringContaining('release failed') });
    expect(await next).toMatchObject({ ok: true });
    expect(dispatch.mock.calls.map(([e]) => e.type)).toEqual([
      'mousePressed', 'mouseMoved', 'mouseReleased', 'mouseReleased', 'mouseMoved', 'mousePressed', 'mouseReleased',
    ]);
  });

  it('重注入取消所有旧批次，包括手动操作，释放取消标识', async () => {
    const { bridge, dispatch } = setup();
    const old = bridge.executeInputs([{ ...drag, delayMs: 420 }], { runId: 'manual' });
    const queued = bridge.executeInputs([click], { runId: 'old' });
    await vi.advanceTimersByTimeAsync(100);
    bridge.resetGuest();
    expect(await old).toMatchObject({ cancelled: true });
    expect(await queued).toMatchObject({ cancelled: true });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await bridge.executeInputs([click], { runId: 'manual' })).toMatchObject({ ok: true });
  });

  it('点击失败时透传错误，后续批次继续执行', async () => {
    const { bridge, dispatch } = setup();
    dispatch.mockRejectedValueOnce(new Error('click failed'));
    const first = bridge.executeInputs([click]);
    const second = bridge.executeInputs([drag]);
    await vi.runAllTimersAsync();
    expect(await first).toMatchObject({ ok: false, error: expect.stringMatching(/mute S0.*click failed/) });
    expect(await second).toMatchObject({ ok: true });
  });
});
