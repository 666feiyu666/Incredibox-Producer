import {
  STEAM_DRAG_SEC,
  STEAM_RETRY_MS,
  equipReleaseSlots,
  steamEquipBatches,
  steamExitSec,
  steamStartLeadSec,
  type DesiredSlotState,
  type StageSnapshot,
} from '@ic/shared';
import type { Adapter } from './adapter/index.ts';

type Equip = DesiredSlotState & { iconId: number };

/** 一次跨轮装载。设备回执只表示手势已结束，角色是否就位由游戏回读决定。 */
export class StageChange {
  private readonly adapter: Adapter;
  private equips: Equip[];
  private next: Equip[] | undefined;
  private releases: number[];
  private attempts = 0;
  private retryAt = 0;
  private complete = false;

  constructor(adapter: Adapter, targets: DesiredSlotState[]) {
    this.adapter = adapter;
    const current = adapter.getTrackedStage();
    const changes = targets.filter((s): s is Equip =>
      s.iconId !== null && s.iconId !== current[s.slotIndex]?.iconId);
    const batches = steamEquipBatches(current, changes);
    this.equips = batches[0];
    this.next = batches[1];
    this.releases = equipReleaseSlots(current, this.equips);
  }

  get done(): boolean {
    return this.complete;
  }

  start(): void {
    const game = this.adapter.readGame();
    if (game?.ready) this.release(game.stage);
  }

  /** 只撤下占用目标槽位或目标图标的原角色，其他撤下留到循环头。 */
  private release(stage: StageSnapshot): boolean {
    if (!this.releases.length) return false;
    const current = this.adapter.getTrackedStage();
    let sent = 0;
    for (const i of this.releases) {
      if (current[i]?.iconId != null && stage[i]?.iconId === current[i]?.iconId) {
        this.adapter.clearSlot(i);
        sent++;
      }
    }
    // V1 实测约 300 ms 就回读为空，此时新角色仍在入场，过早的拖放会被吞掉。
    if (sent) this.retryAt = performance.now() + steamExitSec(sent) * 1000;
    this.releases = [];
    return sent > 0;
  }

  tick(leftSec: number, pending: boolean): string | null {
    if (this.done) return null;
    const game = this.adapter.readGame();
    const missing = this.equips.filter(s => game?.stage[s.slotIndex]?.iconId !== s.iconId);
    if (leftSec <= 0) {
      const late = missing[0] ?? this.next?.[0];
      if (late) return `槽位 ${late.slotIndex + 1} 未能在循环头前完成换装`;
      this.complete = true;
      return null;
    }
    if (pending || !game?.ready || this.release(game.stage)) return null;

    if (!missing.length) {
      // 空场时静音键可能晚于角色出现，未启用前保持原跟踪值，由轮头快照接管。
      if (!game.controlsReady) return null;
      // 游戏可能已因原生独奏而静音新角色，轮头快照不能把已生效的开关再点一次。
      const tracked = this.adapter.getTrackedStage();
      if (this.equips.some(({ slotIndex: i }) => tracked[i]?.muted !== game.stage[i]?.muted ||
          tracked[i]?.iconId !== game.stage[i]?.iconId)) this.adapter.resyncStage();
      for (const s of this.equips) {
        if (!s.audible && !game.stage[s.slotIndex]?.muted) this.adapter.setMute(s.slotIndex, true);
      }
      if (this.next) {
        this.equips = this.next;
        this.next = undefined;
        this.releases = equipReleaseSlots(game.stage, this.equips);
        this.attempts = 0;
        this.retryAt = 0;
        this.release(game.stage);
      } else {
        this.complete = true;
      }
      return null;
    }

    // 图标会晚于槽位释放。交换时必须先等两端都空，不能让 equipIcon 再删一次。
    if (performance.now() < this.retryAt) return null;
    if (this.attempts && leftSec <= STEAM_DRAG_SEC * missing.length) return null;
    if (missing.some(s => game.stage[s.slotIndex]?.iconId !== null || !this.adapter.iconAvailable(s.iconId))) {
      return null;
    }
    if (game.stage.every(s => s.iconId === null)) {
      if (leftSec > steamStartLeadSec(missing.length)) return null;
      missing.sort((a, b) => Number(b.audible) - Number(a.audible));
    }

    // 漏拖或提前退场时，按实际空位同步，避免重复删除或跳过补拖。
    const tracked = this.adapter.getTrackedStage();
    if (missing.some(s => tracked[s.slotIndex]?.iconId !== null)) this.adapter.resyncStage();
    this.attempts++;
    // 仅重试仍为空且图标可用的目标，漏拖后逐次延长回读时间，轮头到达即停止。
    this.retryAt = performance.now() + STEAM_RETRY_MS * 2 ** (this.attempts - 1);
    for (const s of missing) this.adapter.equipIcon(s.slotIndex, s.iconId);
    return null;
  }
}
