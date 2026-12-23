import { clamp } from '@ic/shared';
import type { Adapter } from '../adapter/index.ts';

type LoopSource = Pick<Adapter, 'hasLoopClock' | 'getLoopDuration' | 'getLoopStartTime' | 'getLoopProgress'>;

/** 使用游戏音频时间（秒）。音源消失时，沿最近一次可靠的循环头外推。 */
export class LoopClock {
  private readonly source: LoopSource;
  private anchor = 0;
  private measuredDuration = 0;
  private fallbackDuration = 2;

  constructor(source: LoopSource) {
    this.source = source;
  }

  get hasPhase(): boolean {
    return this.measuredDuration > 0;
  }

  /** 新演奏、空场起播或等待超时，均不能借用旧演奏的相位。 */
  reset(at: number, fallbackDuration: number): void {
    this.anchor = at;
    this.measuredDuration = 0;
    this.fallbackDuration = fallbackDuration > 0 ? fallbackDuration : 2;
  }

  sync(t: number): void {
    if (!this.source.hasLoopClock) return;
    const duration = this.source.getLoopDuration();
    if (!(duration > 0)) return;
    this.measuredDuration = duration;
    this.anchor = this.source.getLoopStartTime() ?? t - this.source.getLoopProgress() * duration;
  }

  get duration(): number {
    if (this.source.hasLoopClock) {
      const duration = this.source.getLoopDuration();
      if (duration > 0) return duration;
    }
    return this.measuredDuration || this.fallbackDuration;
  }

  startAt(t: number, duration: number): number {
    if (this.source.hasLoopClock) {
      const exact = this.source.getLoopStartTime();
      if (exact !== null && Number.isFinite(exact)) return exact;
    }
    const cycles = Math.floor((t - this.anchor) / duration + 1e-9);
    return this.anchor + cycles * duration;
  }

  progressAt(t: number, duration: number): number {
    if (this.source.hasLoopClock) {
      const progress = this.source.getLoopProgress();
      if (Number.isFinite(progress)) return clamp(progress, 0, 0.999999);
    }
    return clamp((t - this.startAt(t, duration)) / duration, 0, 0.999999);
  }
}
