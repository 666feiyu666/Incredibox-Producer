import type { CompiledCue, StageSnapshot } from '@ic/shared';
import type { Adapter } from '../adapter/index.ts';

/** 模拟器与旧乐谱接口可直接排队装载。Steam 的受控演奏由 StageWarmup 预热。 */
export function preheat(adapter: Adapter, snapshot: StageSnapshot): void {
  const tracked = adapter.getTrackedStage();
  for (const current of tracked) if (current.solo) adapter.setSolo(current.slotIndex, false);
  for (const current of tracked) if (current.iconId !== null) adapter.setMute(current.slotIndex, true);
  for (const target of snapshot) {
    if (target.iconId === null || tracked[target.slotIndex]?.iconId === target.iconId) continue;
    adapter.equipIcon(target.slotIndex, target.iconId);
  }
}

export function applySnapshot(adapter: Adapter, snapshot: StageSnapshot): void {
  for (const target of snapshot) if (!target.solo) adapter.setSolo(target.slotIndex, false);
  for (const target of snapshot) {
    if (target.iconId === null) adapter.clearSlot(target.slotIndex);
    else adapter.setMute(target.slotIndex, target.muted);
  }
  for (const target of snapshot) if (target.solo) adapter.setSolo(target.slotIndex, true);
}

/** Steam 退出独奏会解除全场静音，先退出、再按目标恢复。轮内效果不得覆盖提前装载的新角色。 */
export function applySteamSnapshot(adapter: Adapter, snapshot: StageSnapshot, boundary: boolean): void {
  const solo = snapshot.find(s => s.solo);
  const current = adapter.getTrackedStage().find(s => s.solo);
  if (current && (!solo || solo.muted || solo.slotIndex !== current.slotIndex)) {
    adapter.setSolo(current.slotIndex, false);
  }
  if (boundary) {
    for (const s of snapshot) if (s.iconId === null) adapter.clearSlot(s.slotIndex);
  }
  const tracked = adapter.getTrackedStage();
  if (solo && !solo.muted && tracked[solo.slotIndex]?.iconId === solo.iconId) {
    adapter.setSolo(solo.slotIndex, true);
    return;
  }
  for (const s of snapshot) {
    if (s.iconId !== null && tracked[s.slotIndex]?.iconId === s.iconId) {
      adapter.setMute(s.slotIndex, !!solo || s.muted);
    }
  }
}

export function dispatchStageCue(adapter: Adapter, cue: CompiledCue): void {
  const { action, slotIndex, iconId } = cue;
  switch (action) {
    case 'EQUIP':
      if (iconId !== undefined) adapter.equipIcon(slotIndex, iconId);
      break;
    case 'MUTE':
    case 'UNMUTE':
      adapter.setMute(slotIndex, action === 'MUTE');
      break;
    case 'SOLO':
    case 'UNSOLO':
      adapter.setSolo(slotIndex, action === 'SOLO');
      break;
    case 'CLEAR':
      adapter.clearSlot(slotIndex);
      break;
  }
}
