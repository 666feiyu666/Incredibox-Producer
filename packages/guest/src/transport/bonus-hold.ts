import type { Adapter } from '../adapter/index.ts';

// 游戏接受点击后可能先加载数秒，待动画和遮罩均消失才能继续输入。
const START_TIMEOUT_SEC = 15;
const HOLD_MAX_SEC = 60;

type BonusResult = { reason: string } | { error: string };

/** 只跟踪一次已接受的 Bonus。计时独立于可能暂停的游戏音频时钟。 */
export class BonusHold {
  private readonly clickedAt = performance.now() / 1000;
  private sawPlaying = false;
  private readySince?: number;

  poll(adapter: Adapter, steam: boolean, strict: boolean): BonusResult | null {
    const playing = adapter.isBonusPlaying?.() === true;
    if (playing) this.sawPlaying = true;
    const elapsed = performance.now() / 1000 - this.clickedAt;
    if (!this.sawPlaying && elapsed > START_TIMEOUT_SEC) {
      return steam && strict ? { error: '点击 Bonus 后未观测到动画，已停止演奏' }
        : { reason: `点击后 ${START_TIMEOUT_SEC}s 仍未出现 bonus 动画，按未播放处理` };
    }
    if (elapsed > HOLD_MAX_SEC) {
      return strict ? { error: 'Bonus 结束后舞台未恢复' } : { reason: `bonus 等待超过 ${HOLD_MAX_SEC}s` };
    }
    if (!this.sawPlaying || playing) return null;
    if (steam) {
      if (!adapter.readGame()?.ready || !adapter.hasLoopClock) {
        this.readySince = undefined;
        return null;
      }
      this.readySince ??= performance.now();
      if (performance.now() - this.readySince < 120) return null;
      adapter.resyncStage();
    }
    return { reason: 'bonus 动画播放完毕' };
  }
}
