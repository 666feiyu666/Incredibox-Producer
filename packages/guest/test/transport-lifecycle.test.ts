import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUNTIME_OPTIONS, emptyProject } from '@ic/shared';
import { Transport } from '../src/transport.ts';
import type { Adapter } from '../src/adapter/index.ts';

const project = emptyProject({
  bpm: 120,
  beatsPerBar: 2,
  totalBars: 2,
  events: [{ id: 'cut', bar: 1, beat: 2, action: 'MUTE', slotIndex: 0 }],
});

function setup() {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  const time = () => performance.now() / 1000;
  const adapter = {
    kind: 'sim', hasLoopClock: true, playing: true, clockSource: 'game',
    getAudioTime: time, getLoopDuration: () => 1,
    getLoopStartTime: () => Math.floor(time()), getLoopProgress: () => time() % 1,
    getTrackedStage: () => [], observeStage: () => null,
    clearSlot: vi.fn(), setMute: vi.fn(), setSolo: vi.fn(), equipIcon: vi.fn(),
  };
  const cb = { onCue: vi.fn(), onState: vi.fn(), onBarStart: vi.fn(), onFinish: vi.fn(), log: vi.fn() };
  const transport = new Transport(adapter as unknown as Adapter, () => ({ ...DEFAULT_RUNTIME_OPTIONS, tickMs: 10 }), cb);
  return { transport, adapter, cb };
}

describe('Transport 定时器生命周期', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['stop', 'fail', 'dispose'] as const)('%s 清除轮询和已经排入前瞻窗口的动作', method => {
    const { transport, adapter, cb } = setup();
    transport.start(project, 1);
    vi.advanceTimersByTime(1470);
    expect(vi.getTimerCount()).toBe(2);
    transport[method]();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1500);
    expect(adapter.setMute).not.toHaveBeenCalled();
    expect(cb.onCue).not.toHaveBeenCalled();
  });

  it('重新起播后旧动作失效，新演奏独立计数', () => {
    const { transport, cb } = setup();
    transport.start(project, 1);
    vi.advanceTimersByTime(1470);
    transport.start(project, 1);
    vi.advanceTimersByTime(100);
    expect(cb.onCue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(970);
    expect(cb.onCue).toHaveBeenCalledTimes(1);
    expect(transport.getState()).toMatchObject({ firedCues: 1, lateCues: 0 });
    transport.stop();
  });

  it('旧乐谱提前进入下一轮时保留上一轮已排定的末拍', () => {
    const { transport, cb } = setup();
    transport.start({ ...project, events: [{ ...project.events[0]!, beat: 2.96 }] }, 1);
    vi.advanceTimersByTime(1960);
    expect(transport.currentBar).toBe(2);
    expect(cb.onCue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40);
    expect(cb.onCue).toHaveBeenCalledTimes(1);
    transport.stop();
  });

  it('收到指令回调后立即停止，不再派发同组剩余指令', () => {
    const { transport, adapter, cb } = setup();
    const first = project.events[0]!;
    cb.onCue.mockImplementationOnce(() => transport.stop());
    transport.start({ ...project, events: [first, { ...first, id: 'other', slotIndex: 1 }] }, 1);
    vi.advanceTimersByTime(1600);
    expect(cb.onCue).toHaveBeenCalledTimes(1);
    expect(adapter.setMute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('同步结束发出一次 synced、释放定时器，随后可以完整演奏', () => {
    const { transport, cb } = setup();
    transport.syncStage(project, 1);
    vi.advanceTimersByTime(1000);
    expect(transport.currentMode).toBe('idle');
    expect(cb.onFinish.mock.calls).toEqual([['synced']]);
    expect(vi.getTimerCount()).toBe(0);

    transport.start(project, 1);
    vi.advanceTimersByTime(3000);
    expect(cb.onCue).toHaveBeenCalledTimes(1);
    expect(cb.onFinish.mock.calls).toEqual([['synced'], ['end']]);
    expect(transport.currentMode).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });
});
