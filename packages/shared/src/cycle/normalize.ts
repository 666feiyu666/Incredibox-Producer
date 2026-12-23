import type { CycleClip, CycleComposition, CycleRange, SoloRange } from './model.ts';
import { isValidRange } from './time.ts';

/**
 * 规范化区间：按起点排序，合并重叠/相邻区间。
 * 非法区间（start >= end、越界）原样保留在末尾 —— 它们是验证错误，不在这里被悄悄修好。
 */
export function normalizeRanges(ranges: readonly CycleRange[]): CycleRange[] {
  const valid: CycleRange[] = [];
  const invalid: CycleRange[] = [];
  for (const range of ranges) {
    const copy = { start: range.start, end: range.end };
    if (isValidRange(copy)) valid.push(copy);
    else invalid.push(copy);
  }
  valid.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: CycleRange[] = [];
  for (const range of valid) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push(range);
    }
  }
  return invalid.length > 0 ? [...merged, ...invalid] : merged;
}

export function normalizeSoloRanges(ranges: readonly SoloRange[]): SoloRange[] {
  return [...ranges]
    .map((r) => ({ start: r.start, end: r.end, slotIndex: r.slotIndex }))
    .sort((a, b) => a.start - b.start || a.end - b.end || a.slotIndex - b.slotIndex)
    .reduce<SoloRange[]>((acc, range) => {
      const last = acc[acc.length - 1];
      if (last && last.slotIndex === range.slotIndex && range.start <= last.end) {
        last.end = Math.max(last.end, range.end);
        return acc;
      }
      acc.push(range);
      return acc;
    }, []);
}

/**
 * 规范化片段：槽位按 slotIndex 排序，静音/独奏区间排序并合并同类重叠。
 * 非法内容原样保留，交给 `validateClip` 报告。
 */
export function normalizeClip(clip: CycleClip): CycleClip {
  return {
    id: clip.id,
    name: clip.name,
    repeat: clip.repeat,
    slots: [...clip.slots].sort((a, b) => a.slotIndex - b.slotIndex).map((slot) => ({
      slotIndex: slot.slotIndex,
      mode: slot.mode,
      iconId: slot.iconId,
      muteRanges: normalizeRanges(slot.muteRanges),
    })),
    soloRanges: normalizeSoloRanges(clip.soloRanges),
    bonus: clip.bonus ?? false,
  };
}

export function normalizeComposition(project: CycleComposition): CycleComposition {
  return {
    schemaVersion: 2,
    title: project.title,
    versionId: project.versionId,
    timing: { ...project.timing },
    clips: project.clips.map(normalizeClip),
  };
}
