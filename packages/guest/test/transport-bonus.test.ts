import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUNTIME_OPTIONS, type CompositionProject } from '@ic/shared';
import { Transport } from '../src/transport.ts';
import type { Adapter } from '../src/adapter/index.ts';

/**
 * `BONUS` 的时序契约（真机实测）：
 * 游戏接受点击后要先走 loader / 全屏过渡（约 9s）才播 `.video.show`，
 * 这期间任何换装、撤下都会把动画打断。所以触发之后必须冻结派发，
 * 等 `isBonusPlaying()` 结束再重新对齐循环继续。
 */

class FakeAdapter {
  readonly kind = 'dom' as const;
  readonly clockSource = 'hook' as const;
  readonly playing = true;
  readonly loopDuration = 4;
  time = 0;
  loopStart = 0;
  bonusPlaying = false;
  bonusAccepted = true;
  calls: string[] = [];

  get hasLoopClock(): boolean {
    return true;
  }
  getAudioTime(): number {
    return this.time;
  }
  getLoopDuration(): number {
    return this.loopDuration;
  }
  getLoopStartTime(): number {
    return this.loopStart;
  }
  getLoopProgress(): number {
    return (this.time - this.loopStart) / this.loopDuration;
  }
  getTrackedStage() {
    return [];
  }
  observeStage() {
    return null;
  }
  equipIcon(slotIndex: number, iconId: number): void {
    this.calls.push(`equip:${slotIndex}:${iconId}`);
  }
  setMute(slotIndex: number, muted: boolean): void {
    this.calls.push(`mute:${slotIndex}:${muted}`);
  }
  setSolo(slotIndex: number, solo: boolean): void {
    this.calls.push(`solo:${slotIndex}:${solo}`);
  }
  clearSlot(slotIndex: number): void {
    this.calls.push(`clear:${slotIndex}`);
  }
  triggerBonus(): boolean {
    this.calls.push('bonus');
    return this.bonusAccepted;
  }
  isBonusPlaying(): boolean {
    return this.bonusPlaying;
  }
}

const project: CompositionProject = {
  title: 'bonus 挂起',
  versionId: 'V1_Alpha',
  bpm: 120,
  beatsPerBar: 8,
  totalBars: 3,
  events: [
    // beat 8 → 本轮 87.5% 派发
    { id: 'b1-bonus', bar: 1, beat: 8, slotIndex: 0, action: 'BONUS' },
    // 下一轮边界换装：与 BONUS 同在 87.5% 那一组，bonus 被接受后必须推迟
    { id: 'b2-equip', bar: 2, beat: 1, slotIndex: 1, action: 'EQUIP', iconId: 5 },
    // 下一轮的即时常量：bonus 播放期间不许派发
    { id: 'b2-mute', bar: 2, beat: 1, slotIndex: 3, action: 'MUTE' },
  ],
};

describe('Transport bonus 挂起', () => {
  let adapter: FakeAdapter;
  let transport: Transport;
  let logs: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as unknown as { window: unknown }).window = globalThis;
    adapter = new FakeAdapter();
    logs = [];
    transport = new Transport(adapter as unknown as Adapter, () => DEFAULT_RUNTIME_OPTIONS, {
      onCue: () => undefined,
      onBarStart: () => undefined,
      onState: () => undefined,
      onFinish: () => undefined,
      log: (level, message) => logs.push(`${level}: ${message}`),
    });
  });

  afterEach(() => {
    transport.stop();
    vi.useRealTimers();
  });

  /** 推进音频时间；每步都让 ticker 跑一次，保证小节推进与调度都被执行 */
  const advance = (seconds: number): void => {
    const step = 0.025;
    for (let i = 0; i < Math.round(seconds / step); i += 1) {
      adapter.time = Number((adapter.time + step).toFixed(4));
      adapter.loopStart = Math.floor(adapter.time / adapter.loopDuration) * adapter.loopDuration;
      vi.advanceTimersByTime(step * 1000);
    }
  };

  it('触发后冻结派发，动画播完才继续下一轮', () => {
    transport.start(project, 1, 'play');

    // 等待循环边界 → bar 1 起播，再走到 87.5% 触发 BONUS
    advance(7.6);
    expect(adapter.calls).toContain('bonus');
    expect(logs.some((l) => l.includes('等待动画播放'))).toBe(true);
    // 同组（87.5%）的下一轮换装必须被推迟，否则会立刻改写 bonus 组合、打断动画
    expect(adapter.calls).not.toContain('equip:1:5');
    expect(logs.some((l) => l.includes('推迟本组的 1 条边界指令'))).toBe(true);

    // 动画还在准备/播放：后面几秒的换装、静音一条都不能发出去
    adapter.calls = [];
    adapter.bonusPlaying = true;
    advance(6);
    expect(adapter.calls).toEqual([]);
    expect(adapter.bonusPlaying).toBe(true);

    // 动画播完 → 解除挂起，被推迟的边界换装补发（仍在下一个循环头生效）
    adapter.bonusPlaying = false;
    advance(0.2);
    expect(logs.some((l) => l.includes('bonus 动画播放完毕'))).toBe(true);
    expect(adapter.calls).toEqual([]);

    // 推迟的换装会在本轮剩余位置（87.5%）补发
    advance(2);
    expect(adapter.calls).toContain('equip:1:5');

    advance(5);
    expect(adapter.calls).toContain('mute:3:true');
    expect(transport.currentBar).toBeGreaterThanOrEqual(2);
  });

  it('点击没被游戏接受时不挂起', () => {
    adapter.bonusAccepted = false;
    transport.start(project, 1, 'play');

    advance(7.6);
    expect(adapter.calls).toContain('bonus');
    expect(logs.some((l) => l.includes('等待动画播放'))).toBe(false);

    // 不挂起：第 2 轮的动作照常按小节推进
    advance(5);
    expect(adapter.calls).toContain('mute:3:true');
  });

  it('动画始终没出现时按未播放处理并恢复派发', () => {
    transport.start(project, 1, 'play');
    advance(7.6);
    expect(adapter.calls).toContain('bonus');

    advance(16);
    expect(logs.some((l) => l.includes('按未播放处理'))).toBe(true);
    expect(adapter.calls).toContain('equip:1:5');

    advance(5);
    expect(adapter.calls).toContain('mute:3:true');
  });
});
