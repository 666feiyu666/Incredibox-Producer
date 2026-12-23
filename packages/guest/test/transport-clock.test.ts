import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUNTIME_OPTIONS } from '@ic/shared';
import { LoopClock } from '../src/transport/loop-clock.ts';
import { CueScheduler } from '../src/transport/cue-scheduler.ts';

function setup() {
  const source = {
    hasLoopClock: true,
    getLoopDuration: () => 4,
    getLoopStartTime: (): number | null => 2,
    getLoopProgress: () => 0.25,
  };
  return { source, clock: new LoopClock(source) };
}

describe('演奏循环时钟', () => {
  it('音源中断时沿最近轮头和实测轮长外推，恢复后改用游戏精确相位', () => {
    const { source, clock } = setup();
    clock.reset(0, 5);
    clock.sync(3);
    source.hasLoopClock = false;
    clock.sync(11);
    expect(clock.hasPhase).toBe(true);
    expect(clock.duration).toBe(4);
    expect(clock.startAt(11, clock.duration)).toBe(10);
    expect(clock.progressAt(11, clock.duration)).toBeCloseTo(0.25);

    source.hasLoopClock = true;
    source.getLoopStartTime = () => 11.25;
    source.getLoopDuration = () => 3;
    clock.sync(12);
    expect(clock.duration).toBe(3);
    expect(clock.startAt(12, clock.duration)).toBe(11.25);
  });

  it('只有进度时反推锚点，新一场空轮不继承旧时钟', () => {
    const { source, clock } = setup();
    source.getLoopStartTime = () => null;
    clock.sync(7);
    source.hasLoopClock = false;
    expect(clock.startAt(14, clock.duration)).toBe(14);
    clock.reset(15.5, 5.333);
    expect(clock.hasPhase).toBe(false);
    expect(clock.duration).toBe(5.333);
    expect(clock.startAt(20.833, clock.duration)).toBeCloseTo(20.833);
    expect(clock.progressAt(20.833, clock.duration)).toBeCloseTo(0);
  });
});

describe('定时派发', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('Steam 音频时钟落后系统计时时，在重排后只触发一次', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    let audio = 1.46;
    const dispatch = vi.fn();
    const scheduler = new CueScheduler(() => audio, dispatch);
    const group = { fraction: 0.5, scheduled: false, cues: [] };
    scheduler.enter([group], true);
    scheduler.schedule(1, audio, 1, DEFAULT_RUNTIME_OPTIONS, true);
    audio = 1.48;
    vi.advanceTimersByTime(41);
    expect(dispatch).not.toHaveBeenCalled();
    scheduler.schedule(1, audio, 1, DEFAULT_RUNTIME_OPTIONS, true);
    audio = 1.5;
    vi.advanceTimersByTime(21);
    scheduler.schedule(1, audio, 1, DEFAULT_RUNTIME_OPTIONS, true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(group, 1.5, 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('同步派发导致挂起时，不再为后续分组创建定时器', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    const scheduler = new CueScheduler(() => 1, () => scheduler.cancel());
    scheduler.enter([0, 0.04].map(fraction => ({ fraction, scheduled: false, cues: [] })), true);
    scheduler.schedule(1, 1, 1, DEFAULT_RUNTIME_OPTIONS, true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
