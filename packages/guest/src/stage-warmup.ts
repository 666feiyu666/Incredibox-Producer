import type { StageSnapshot } from '@ic/shared';
import type { Adapter } from './adapter/index.ts';

type Game = NonNullable<ReturnType<Adapter['readGame']>>;

/** 起播前可等待完整的退场动画。冷启动先装一人，等静音键可用再装其余角色。 */
export class StageWarmup {
  private readonly adapter: Adapter;
  private readonly target: StageSnapshot;
  private readonly releasing: number[] = [];
  private readonly retries = new Set<number>();
  private first: number | null;
  readonly coldSingle: boolean;

  constructor(adapter: Adapter, target: StageSnapshot) {
    this.adapter = adapter;
    this.target = target;
    const loaded = target.filter(s => s.iconId !== null);
    const current = adapter.getTrackedStage();
    this.coldSingle = loaded.length === 1 && !loaded[0]!.muted && !adapter.hasLoopClock &&
      current.every(s => s.iconId === null);
    this.first = loaded.length > 1 && !loaded.some(s => current[s.slotIndex]?.iconId === s.iconId)
      ? (loaded.find(s => !s.muted) ?? loaded[0]!).slotIndex : null;
  }

  start(): void {
    const { adapter, target } = this;
    const current = adapter.getTrackedStage();
    for (const s of current) if (s.solo) adapter.setSolo(s.slotIndex, false);
    for (const s of current) {
      if (s.iconId === null) continue;
      if (target[s.slotIndex]?.iconId !== s.iconId) {
        adapter.clearSlot(s.slotIndex);
        this.releasing.push(s.iconId);
      } else adapter.setMute(s.slotIndex, true);
    }
    if (!this.releasing.length) this.loadMissing(current);
  }

  private loadMissing(stage: StageSnapshot): void {
    for (const s of this.target) {
      if (this.first !== null && this.first !== s.slotIndex) continue;
      if (s.iconId !== null && stage[s.slotIndex]?.iconId === null) this.adapter.equipIcon(s.slotIndex, s.iconId);
    }
  }

  /** 仅在 Bridge 已无未完成的输入且舞台可操作时调用。 */
  ready(game: Game, sinceInputMs: number): boolean {
    const { adapter, target } = this;
    if (this.releasing.length) {
      if (this.releasing.some(id => !adapter.iconAvailable(id))) return false;
      if (game.stage.some(s => s.iconId !== null && target[s.slotIndex]?.iconId !== s.iconId)) return false;
      if (target.some(s => s.iconId !== null && game.stage[s.slotIndex]?.iconId !== s.iconId &&
          !adapter.iconAvailable(s.iconId))) return false;
      this.releasing.length = 0;
      adapter.resyncStage();
      this.start();
      return false;
    }

    if (this.first !== null && game.stage[this.first]?.iconId === target[this.first]?.iconId) {
      adapter.setMute(this.first, true);
      this.first = null;
      this.loadMissing(game.stage);
      return false;
    }

    const missing = target.filter(s => s.iconId !== game.stage[s.slotIndex]?.iconId &&
      (this.first === null || this.first === s.slotIndex));
    if (!missing.length) return true;
    // 预热没有固定的轮尾截止时间。等游戏回读稳定后，只补拖一次已释放的空槽。
    if (sinceInputMs >= 150) {
      const retry = missing.filter(s => !this.retries.has(s.slotIndex) && s.iconId !== null &&
        game.stage[s.slotIndex]?.iconId === null && adapter.iconAvailable(s.iconId));
      if (retry.length) {
        adapter.resyncStage();
        for (const s of retry) {
          this.retries.add(s.slotIndex);
          adapter.equipIcon(s.slotIndex, s.iconId!);
        }
      }
    }
    return false;
  }
}
