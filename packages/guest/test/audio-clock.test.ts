import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioClock } from '../src/audio-clock.ts';

function setup() {
  // 模拟注入早于或晚于 AudioContext 构造的情况，只记录 start 时间参数。
  class Context {
    currentTime = 0;
    state = 'running';
  }
  class Source extends EventTarget {
    loop = false;
    buffer = { duration: 5.33333 };
    constructor(readonly context: Context) { super(); }
    start(_when?: number, _offset?: number) {}
  }
  const ctx = new Context();
  vi.stubGlobal('window', { AudioContext: Context });
  vi.stubGlobal('AudioBufferSourceNode', Source);
  const clock = new AudioClock();
  return { clock, ctx, Source };
}

afterEach(() => vi.unstubAllGlobals());

describe('AudioClock', () => {
  it('使用游戏时长筛选同一轮音源，忽略音效和上一版本', () => {
    const { ctx, clock, Source } = setup();
    clock.setExpectedDuration(5.333);
    for (const duration of [8, 5.33333, 5.33299, 0.3]) {
      const source = new Source(ctx);
      source.buffer.duration = duration;
      source.start(100);
    }
    ctx.currentTime = 100.25;
    expect(clock.loopDuration).toBeCloseTo(5.33333, 5);
    expect(clock.candidates()).toHaveLength(2);
    clock.setExpectedDuration(6);
    expect(clock.clockSource).toBe('none');
    expect(clock.playing).toBe(false);
    expect(clock.audioTime).toBe(100.25);
  });

  it('在 source 所属的时间轴上等待预排起点，注入前创建的时钟也可用', () => {
    const { ctx, clock, Source } = setup();
    const other = new window.AudioContext();
    Object.assign(other, { currentTime: 900 });
    ctx.currentTime = 100;
    new Source(ctx).start(95);
    new Source(ctx).start(100.33333);
    expect(clock.audioTime).toBe(100);
    expect(clock.loopStartTime()).toBe(95);
    ctx.currentTime = 100.34;
    expect(clock.loopStartTime()).toBeCloseTo(100.33333);
    ctx.currentTime = 200;
    expect(clock.loopStartTime()).toBeNull();
    expect(clock.audioTime).toBe(200);
    expect(clock.playing).toBe(false);
  });

  it('预排和偏移起播都按音频时间处理，单次音源到期即失效', () => {
    const { ctx, clock, Source } = setup();
    const source = new Source(ctx);
    source.buffer.duration = 4;
    source.start(1, 2);
    expect(clock.loopStartTime()).toBeNull();
    ctx.currentTime = 1;
    expect(clock.progress).toBe(0.5);
    expect(clock.loopStartTime()).toBe(-1);
    ctx.currentTime = 3;
    expect(clock.playing).toBe(false);
  });

  it('未设置游戏时长时支持循环 source，并在提前停止后释放', () => {
    const { ctx, clock, Source } = setup();
    const source = new Source(ctx);
    source.buffer.duration = 4;
    source.loop = true;
    source.start();
    ctx.currentTime = 21;
    expect(clock.loopStartTime()).toBe(20);
    expect(clock.progress).toBe(0.25);
    source.dispatchEvent(new Event('ended'));
    expect(clock.clockSource).toBe('none');
  });

  it('手动时长覆盖后最近循环起点逐轮推进', () => {
    const { ctx, clock, Source } = setup();
    ctx.currentTime = 15;
    new Source(ctx).start();
    clock.setOverride(4);
    ctx.currentTime = 24;
    expect(clock.loopStartTime()).toBe(23);
    expect(clock.progress).toBe(0.25);
    clock.setOverride(null);
    expect(clock.playing).toBe(false);
  });
});
