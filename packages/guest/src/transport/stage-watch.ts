import { durationMismatch, gameVersionPreset } from '@ic/shared';
import type { Adapter } from '../adapter/index.ts';

export function armTimeout(duration: number): number {
  return Math.max(4, duration * 2.5);
}

interface InputStatus {
  pendingInputs?(): boolean;
  lastInputAt?(): number;
}

/** 每次 Steam 演奏独立计时。使用系统时钟检测音频中断、预热或输入回执超时。 */
export class StageWatch {
  readonly startedAt = performance.now();
  private phaseSeenAt = this.startedAt;
  private checkedAt = 0;
  private readonly adapter: Adapter;
  private readonly input: InputStatus;
  private readonly versionId: string;
  private readonly durationSec: number;

  constructor(adapter: Adapter, input: InputStatus, versionId: string, durationSec: number) {
    this.adapter = adapter;
    this.input = input;
    this.versionId = versionId;
    this.durationSec = durationSec;
  }

  resume(): void {
    this.phaseSeenAt = performance.now();
  }

  check(now: number, duration: number, playing: boolean, changing: boolean): string | null {
    const { adapter, input } = this;
    if (adapter.hasLoopClock && adapter.playing) this.phaseSeenAt = now;
    if (durationMismatch(this.durationSec, adapter.getLoopDuration())) return '游戏循环时长已变化，请重新校准';
    if (now - this.checkedAt < 100) return null;
    this.checkedAt = now;

    const game = adapter.readGame();
    const pending = input.pendingInputs?.();
    const sinceInput = now - (input.lastInputAt?.() ?? 0);
    if (!game || gameVersionPreset(game.version)?.id !== this.versionId) return '无法读取当前游戏舞台或版本已经切换';
    if (adapter.gameBlocker) return adapter.gameBlocker;
    const settled = !pending && sinceInput > 650;
    if (settled && !changing && !game.ready) return '舞台不可操作';
    if (pending && sinceInput > 4000) return '等待 Bridge 输入回执超时';
    if (!playing && now - this.startedAt > armTimeout(duration) * 1000) return '未能在限定时间内确认舞台及音频循环起点';
    if (playing && settled && game.stage.some(s => s.iconId !== null)) {
      if (now - this.phaseSeenAt > duration * 1500) return '游戏音频循环观测中断';
      if (!game.playing && adapter.getLoopProgress() < 0.5) return '角色未在目标循环头就位';
    }
    if (settled && !changing) {
      const expected = adapter.getTrackedStage();
      const mismatch = game.stage.find(slot => {
        const wanted = expected[slot.slotIndex];
        return slot.iconId !== wanted?.iconId || (slot.iconId !== null &&
          (slot.solo !== wanted.solo || slot.muted !== wanted.muted));
      });
      if (mismatch) return `槽位 ${mismatch.slotIndex + 1} 的游戏状态与已提交操作不符`;
    }
    return adapter.lastErrorMessage;
  }
}
