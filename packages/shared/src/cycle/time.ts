/** 一轮内的位置使用 0–1000 整数和半开区间，拍和秒仅用于换算。 */
import { CYCLE_UNITS, type CycleRange } from './model.ts';

export function isValidRange(range: CycleRange): boolean {
  return (
    Number.isInteger(range.start) &&
    Number.isInteger(range.end) &&
    range.start >= 0 &&
    range.start < range.end &&
    range.end <= CYCLE_UNITS
  );
}

export function rangeContains(range: CycleRange, unit: number): boolean {
  return unit >= range.start && unit < range.end;
}

export function rangeOverlap(a: CycleRange, b: CycleRange): CycleRange | null {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return start < end ? { start, end } : null;
}

/** 把区间夹到片段内（拖动时用；不合法输入返回 null） */
export function clampRangeToCycle(range: CycleRange): CycleRange | null {
  const start = Math.max(0, Math.min(CYCLE_UNITS - 1, Math.round(range.start)));
  const end = Math.max(0, Math.min(CYCLE_UNITS, Math.round(range.end)));
  return start < end ? { start, end } : null;
}

// ---------------------------------------------------------------------------
// 拍 ↔ 归一化单位（编辑时间轴用；存储单位仍是 0..1000）
// ---------------------------------------------------------------------------

/** 单位 → 拍：`beat = unit / 1000 × beatsPerCycle`（1 循环 = beatsPerCycle 拍） */
export function unitsToBeat(unit: number, beatsPerCycle: number): number {
  return (unit / CYCLE_UNITS) * beatsPerCycle;
}

/** 拍 → 单位：`unit = round(beat / beatsPerCycle × 1000)`，夹到 [0, 1000] */
export function beatToUnits(beat: number, beatsPerCycle: number): number {
  if (!(beatsPerCycle > 0)) return 0;
  return Math.max(0, Math.min(CYCLE_UNITS, Math.round((beat / beatsPerCycle) * CYCLE_UNITS)));
}

// ---------------------------------------------------------------------------
// 秒 ↔ 归一化单位
// ---------------------------------------------------------------------------

export function unitsToSec(unit: number, durationSec: number | null): number | null {
  if (durationSec === null || !(durationSec > 0)) return null;
  return (unit / CYCLE_UNITS) * durationSec;
}

export type SecToUnitsResult =
  | { ok: true; unit: number }
  | { ok: false; reason: 'no-reference' | 'not-a-number' | 'out-of-range' };

/** 秒数 → 单位：先校验范围（0..durationSec）再换算，不静默吞掉越界输入 */
export function secToUnits(value: number, durationSec: number | null): SecToUnitsResult {
  if (durationSec === null || !(durationSec > 0)) return { ok: false, reason: 'no-reference' };
  if (!Number.isFinite(value)) return { ok: false, reason: 'not-a-number' };
  if (value < 0 || value > durationSec) return { ok: false, reason: 'out-of-range' };
  return { ok: true, unit: Math.round((value / durationSec) * CYCLE_UNITS) };
}

/** 显示用秒数（保留 2 位小数，仅用于展示，不回写数据） */
export function formatSec(unit: number, durationSec: number | null): string {
  const sec = unitsToSec(unit, durationSec);
  return sec === null ? `${((unit / CYCLE_UNITS) * 100).toFixed(0)}%` : `${sec.toFixed(2)}s`;
}

/** 实测时长与作品参考值的容差（music-project.md「时间与效果」）：max(0.05s, 参考值 × 1%) */
export function durationToleranceSec(referenceSec: number): number {
  return Math.max(0.05, referenceSec * 0.01);
}

export function durationMismatch(referenceSec: number | null, measuredSec: number | null): boolean {
  if (referenceSec === null || measuredSec === null) return false;
  if (!(referenceSec > 0) || !(measuredSec > 0)) return false;
  return Math.abs(measuredSec - referenceSec) > durationToleranceSec(referenceSec);
}
