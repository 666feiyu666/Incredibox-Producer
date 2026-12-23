/** 先解析音色继承，再按当前片段的静音和独奏区间求值。 */
import { SLOT_COUNT } from '../types.ts';
import {
  CYCLE_UNITS, slotOf, type CycleClip, type CycleSlot, type DesiredSlotState, type DesiredStage,
} from './model.ts';
import { rangeContains } from './time.ts';

export function mutedAt(slot: CycleSlot, unit: number): boolean {
  return slot.muteRanges.some((range) => rangeContains(range, unit));
}

export function soloAt(clip: CycleClip, unit: number): number | null {
  for (const range of clip.soloRanges) {
    if (rangeContains(range, unit)) return range.slotIndex;
  }
  return null;
}

/**
 * `audible(s,u) = hasIcon(s) && !muted(s,u) && (solo(u) == null || solo(u) == s)`
 *
 * 三态槽位下 `hasIcon` 依赖「上一轮末态」：`hold` 沿用它，`set` 用配置值，`clear` 恒为空。
 */
export function audibleAt(clip: CycleClip, slotIndex: number, unit: number, base?: SlotIconBase): boolean {
  const slot = slotOf(clip, slotIndex);
  if (!slot || resolveSlotIcon(slot, base) === null) return false;
  if (mutedAt(slot, unit)) return false;
  const mask = soloAt(clip, unit);
  return mask === null || mask === slotIndex;
}

/** 上一轮末态的音色表（索引即槽位号）；undefined = 没有上一轮，视为空舞台 */
export type SlotIconBase = ReadonlyArray<number | null>;

/** 槽位在这一轮实际使用的音色：'hold' 沿用基准，'set' 用配置值，'clear' 恒为空 */
function resolveSlotIcon(slot: CycleSlot, base?: SlotIconBase): number | null {
  if (slot.mode === 'set') return slot.iconId;
  if (slot.mode === 'hold') return base?.[slot.slotIndex] ?? null;
  return null;
}

/**
 * 整张卡片解析后的七槽音色，可直接作为下一张卡片的 `base`。
 * 继承链只跟 `mode` 有关，与循环内位置无关。
 */
export function resolveClipIcons(clip: CycleClip, base?: SlotIconBase): Array<number | null> {
  const out: Array<number | null> = [];
  for (let slotIndex = 0; slotIndex < SLOT_COUNT; slotIndex += 1) {
    const slot = slotOf(clip, slotIndex);
    out.push(slot ? resolveSlotIcon(slot, base) : null);
  }
  return out;
}

/** 某一位置七个槽位的完整期望状态（音色配置 + 可听掩码） */
export function evaluateClipAt(clip: CycleClip, unit: number, base?: SlotIconBase): DesiredStage {
  const soloSlotIndex = soloAt(clip, unit);
  const slots: DesiredSlotState[] = [];
  for (let slotIndex = 0; slotIndex < SLOT_COUNT; slotIndex += 1) {
    const slot = slotOf(clip, slotIndex);
    const iconId = slot ? resolveSlotIcon(slot, base) : null;
    const selfMuted = slot ? mutedAt(slot, unit) : false;
    const muted = iconId !== null && selfMuted;
    const audible = iconId !== null && !selfMuted && (soloSlotIndex === null || soloSlotIndex === slotIndex);
    slots.push({ slotIndex, iconId, muted, solo: soloSlotIndex === slotIndex, audible });
  }
  return { unit, soloSlotIndex, slots };
}

/** 片段内所有会改变期望状态的位置（0 加上所有 <1000 的区间端点），升序去重 */
export function clipBoundaries(clip: CycleClip): number[] {
  const set = new Set<number>([0]);
  const push = (unit: number) => {
    if (unit > 0 && unit < CYCLE_UNITS) set.add(unit);
  };
  for (const slot of clip.slots) {
    for (const range of slot.muteRanges) {
      push(range.start);
      push(range.end);
    }
  }
  for (const range of clip.soloRanges) {
    push(range.start);
    push(range.end);
  }
  return [...set].sort((a, b) => a - b);
}

/** 从循环末尾往前，某槽位连续「听不见」的单位数（转场安全窗口判断用） */
export function silentTailUnits(
  clip: CycleClip,
  slotIndex: number,
  base?: SlotIconBase,
  fromUnit = CYCLE_UNITS,
): number {
  let unit = fromUnit;
  while (unit > 0 && !audibleAt(clip, slotIndex, unit - 1, base)) unit -= 1;
  return fromUnit - unit;
}
