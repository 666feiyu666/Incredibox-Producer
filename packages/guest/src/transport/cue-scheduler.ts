import { clamp, type RuntimeOptions } from '@ic/shared';
import type { CueGroup } from '../cue-groups.ts';

type Fire = (group: CueGroup, firedAt: number, lateMs: number) => void;

/** 按音频时间排入短期定时器。只管理尚未派发的组及本次演奏的计时偏差。 */
export class CueScheduler {
  private groups: CueGroup[] = [];
  private readonly timers = new Set<number>();
  private biasSec = 0;
  private readonly audioTime: () => number;
  private readonly dispatch: Fire;

  constructor(audioTime: () => number, dispatch: Fire) {
    this.audioTime = audioTime;
    this.dispatch = dispatch;
  }

  reset(): void {
    this.cancel();
    this.biasSec = 0;
  }

  cancel(): void {
    this.groups = [];
    for (const timer of this.timers) window.clearTimeout(timer);
    this.timers.clear();
  }

  /** 旧乐谱提前进入下一轮时，上一轮末尾的定时器仍需派发。 */
  enter(groups: CueGroup[], cancelPrevious: boolean): void {
    if (cancelPrevious) this.cancel();
    this.groups = groups;
  }

  schedule(start: number, t: number, duration: number, options: RuntimeOptions, steam: boolean): void {
    const groups = this.groups;
    for (const group of groups) {
      if (group.scheduled) continue;
      const target = start + group.fraction * duration + options.offsetMs / 1000;
      if (target - t > options.lookaheadMs / 1000) break;
      group.scheduled = true;
      if (target <= t + 0.002) {
        this.fire(group, target, false, steam);
        // 同步派发可能触发 Bonus、停止或切换轮次，此时旧分组已经失效。
        if (groups !== this.groups) break;
        continue;
      }
      const delay = Math.max(0, (target - t - this.biasSec) * 1000);
      const timer = window.setTimeout(() => {
        if (this.timers.delete(timer)) this.fire(group, target, true, steam);
      }, delay);
      this.timers.add(timer);
    }
  }

  private fire(group: CueGroup, target: number, viaTimer: boolean, steam: boolean): void {
    const firedAt = this.audioTime();
    const lateMs = (firedAt - target) * 1000;
    // Steam 全静音时音频时钟可能比系统时钟慢。过早唤醒时等待下一次轮询。
    if (viaTimer && steam && lateMs < -8) {
      group.scheduled = false;
      return;
    }
    if (viaTimer && Math.abs(lateMs) < 60) {
      this.biasSec = clamp(this.biasSec * 0.8 + (lateMs / 1000) * 0.2, -0.025, 0.025);
    }
    this.dispatch(group, firedAt, lateMs);
  }
}
