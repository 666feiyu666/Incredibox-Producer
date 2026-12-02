/**
 * 片段编辑纯函数（design.md §5.1–§5.3）。
 *
 * 全部为纯函数：输入作品 → 返回新作品，不修改入参、不依赖 DOM、不发控制指令。
 * 每次调用对应「一次用户动作」，调用方按调用粒度记录撤销步骤。
 */

import {
  CYCLE_UNITS,
  MAX_CLIP_REPEAT,
  MAX_TOTAL_CYCLES,
  clipById,
  cloneClip,
  cloneComposition,
  clampRangeToCycle,
  emptyClip,
  isValidRange,
  normalizeFocusRanges,
  normalizeRanges,
  normalizeSoloRanges,
  slotOf,
  totalCycleCount,
  type CycleClip,
  type CycleComposition,
  type CycleRange,
  type CycleSlotMode,
  type FocusRange,
  type SoloRange,
  type TimingInfo,
  type ValidationIssue,
} from './cycle-project.ts';
import { ICON_COUNT } from './types.ts';

export interface EditOutcome {
  composition: CycleComposition;
  accepted: boolean;
  issues: ValidationIssue[];
}

function ok(composition: CycleComposition): EditOutcome {
  return { composition, accepted: true, issues: [] };
}

function reject(project: CycleComposition, code: string, message: string, extra: Partial<ValidationIssue> = {}): EditOutcome {
  return {
    composition: cloneComposition(project),
    accepted: false,
    issues: [{ severity: 'error', code, message, ...extra }],
  };
}

function withClips(project: CycleComposition, clips: CycleClip[]): CycleComposition {
  return {
    schemaVersion: 2,
    title: project.title,
    versionId: project.versionId,
    timing: { ...project.timing },
    clips,
  };
}

function updateClip(
  project: CycleComposition,
  clipId: string,
  update: (clip: CycleClip) => CycleClip,
): CycleComposition {
  return withClips(
    project,
    project.clips.map((clip) => (clip.id === clipId ? update(cloneClip(clip, { keepId: true })) : clip)),
  );
}

// ---------------------------------------------------------------------------
// 作品级
// ---------------------------------------------------------------------------

export function setTitle(project: CycleComposition, title: string): CycleComposition {
  return { ...cloneComposition(project), title };
}

export function setVersionId(project: CycleComposition, versionId: string): CycleComposition {
  return { ...cloneComposition(project), versionId };
}

function setTiming(project: CycleComposition, timing: TimingInfo): CycleComposition {
  return { ...cloneComposition(project), timing: { ...timing } };
}

/**
 * 采用一个新的参考循环时长。区间保存的是归一化单位，因此相对位置天然保留；
 * 秒数显示随之变化，作品内容不被偷偷改写。
 */
export function adoptReferenceDuration(
  project: CycleComposition,
  durationSec: number,
  source: TimingInfo['source'] = 'manual',
): CycleComposition {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return cloneComposition(project);
  return setTiming(project, { referenceDurationSec: durationSec, source, confirmed: true });
}

/** 新建一个空片段（七个空槽位、无区间、repeat=1），追加到排列末尾 */
export function addClip(project: CycleComposition, name?: string): { composition: CycleComposition; clipId: string } {
  const clip = emptyClip(name ?? `片段 ${project.clips.length + 1}`);
  if (totalCycleCount(project) + clip.repeat > MAX_TOTAL_CYCLES) {
    return { composition: cloneComposition(project), clipId: '' };
  }
  return { composition: withClips(project, [...project.clips, clip]), clipId: clip.id };
}

/** 独立复制：深拷贝内容 + 新 ID，插在原卡片之后，之后互不联动 */
export function duplicateClip(
  project: CycleComposition,
  clipId: string,
): { composition: CycleComposition; clipId: string } | null {
  const index = project.clips.findIndex((clip) => clip.id === clipId);
  const source = project.clips[index];
  if (!source) return null;
  const copy = cloneClip(source);
  copy.name = `${source.name} 副本`;
  const clips = [...project.clips];
  clips.splice(index + 1, 0, copy);
  if (totalCycleCount(withClips(project, clips)) > MAX_TOTAL_CYCLES) {
    return { composition: cloneComposition(project), clipId: '' };
  }
  return { composition: withClips(project, clips), clipId: copy.id };
}

/**
 * 展开重复：把一张 repeat=N 的卡片变成 N 张内容相同、ID 各异、repeat=1 的卡片，
 * 位置序号之外不保存任何「第几次重复」身份。
 */
export function expandClipRepeats(
  project: CycleComposition,
  clipId: string,
): { composition: CycleComposition; clipIds: string[] } | null {
  const index = project.clips.findIndex((clip) => clip.id === clipId);
  const source = project.clips[index];
  if (!source) return null;
  if (source.repeat <= 1) return { composition: cloneComposition(project), clipIds: [source.id] };
  const cards: CycleClip[] = [];
  for (let i = 0; i < source.repeat; i += 1) {
    const card = cloneClip(source);
    card.repeat = 1;
    card.name = `${source.name}·${i + 1}`;
    cards.push(card);
  }
  const clips = [...project.clips];
  clips.splice(index, 1, ...cards);
  return { composition: withClips(project, clips), clipIds: cards.map((c) => c.id) };
}

export function removeClip(project: CycleComposition, clipId: string): CycleComposition {
  return withClips(
    project,
    project.clips.filter((clip) => clip.id !== clipId),
  );
}

/** 拖动排序：只改数组顺序，不改变任何片段内容；位置序号是派生值 */
function moveClip(project: CycleComposition, fromIndex: number, toIndex: number): CycleComposition {
  const clips = [...project.clips];
  if (fromIndex < 0 || fromIndex >= clips.length) return cloneComposition(project);
  const target = Math.min(Math.max(0, toIndex), clips.length - 1);
  if (fromIndex === target) return cloneComposition(project);
  const [moved] = clips.splice(fromIndex, 1);
  if (!moved) return cloneComposition(project);
  clips.splice(target, 0, moved);
  return withClips(project, clips);
}

export function moveClipById(project: CycleComposition, clipId: string, toIndex: number): CycleComposition {
  const from = project.clips.findIndex((clip) => clip.id === clipId);
  if (from < 0) return cloneComposition(project);
  return moveClip(project, from, toIndex);
}

export function setClipName(project: CycleComposition, clipId: string, name: string): CycleComposition {
  return updateClip(project, clipId, (clip) => ({ ...clip, name }));
}

/** 该片段播完后是否触发游戏 bonus */
export function setClipBonus(project: CycleComposition, clipId: string, bonus: boolean): CycleComposition {
  return updateClip(project, clipId, (clip) => ({ ...clip, bonus }));
}

export function setClipRepeat(project: CycleComposition, clipId: string, repeat: number): EditOutcome {
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > MAX_CLIP_REPEAT) {
    return reject(
      project,
      'clip-repeat',
      `重复轮数必须是 1–${MAX_CLIP_REPEAT} 的整数`,
      { clipId },
    );
  }
  const others = totalCycleCount(project) - (clipById(project, clipId)?.repeat ?? 0);
  if (others + repeat > MAX_TOTAL_CYCLES) {
    return reject(
      project,
      'cycles-overflow',
      `展开后总轮数会超过 ${MAX_TOTAL_CYCLES} 轮上限（其他卡片已占 ${others} 轮）`,
      { clipId },
    );
  }
  return ok(updateClip(project, clipId, (clip) => ({ ...clip, repeat })));
}

// ---------------------------------------------------------------------------
// 槽位与区间
// ---------------------------------------------------------------------------

/**
 * 槽位取值方式（三态）：'hold' 沿用上一轮、'set' 指定音色、'clear' 撤下。
 *
 * 撤下时同时删除该槽位的静音区间与指向它的突出区间（同一次可撤销事务）；
 * 换成「沿用」或另一个指定音色时保留时间修饰（区间作用于解析后的音色）。
 */
export function setSlotMode(
  project: CycleComposition,
  clipId: string,
  slotIndex: number,
  mode: CycleSlotMode,
  iconId: number | null = null,
): EditOutcome {
  const clip = clipById(project, clipId);
  const slot = clip ? slotOf(clip, slotIndex) : null;
  if (!clip || !slot) return reject(project, 'slot-missing', `槽位 ${slotIndex} 不存在`, { clipId, slotIndex });

  if (mode === 'set') {
    if (iconId === null || !Number.isInteger(iconId) || iconId < 0 || iconId >= ICON_COUNT) {
      return reject(project, 'icon-range', `音色编号必须是 0–${ICON_COUNT - 1} 的整数`, { clipId, slotIndex });
    }
    const conflict = clip.slots.find(
      (other) => other.slotIndex !== slotIndex && other.mode === 'set' && other.iconId === iconId,
    );
    if (conflict) {
      return reject(
        project,
        'icon-duplicate',
        `音色 #${iconId} 已在槽位 ${conflict.slotIndex + 1}，同一片段内不能重复使用`,
        { clipId, slotIndex },
      );
    }
  }

  return ok(
    updateClip(project, clipId, (next) => {
      next.slots = next.slots.map((s) => {
        if (s.slotIndex !== slotIndex) return s;
        if (mode === 'set') return { ...s, mode, iconId };
        if (mode === 'hold') return { ...s, mode, iconId: null };
        return { ...s, mode: 'clear', iconId: null, muteRanges: [] };
      });
      if (mode === 'clear') {
        next.focusRanges = next.focusRanges.filter((range) => range.slotIndex !== slotIndex);
        next.soloRanges = next.soloRanges.filter((range) => range.slotIndex !== slotIndex);
      }
      return next;
    }),
  );
}

/** 拖动一次写入整个槽位的静音区间集合（一次手势 = 一次调用 = 一次撤销） */
export function setSlotMuteRanges(
  project: CycleComposition,
  clipId: string,
  slotIndex: number,
  ranges: readonly CycleRange[],
): EditOutcome {
  const clip = clipById(project, clipId);
  const slot = clip ? slotOf(clip, slotIndex) : null;
  if (!clip || !slot) return reject(project, 'slot-missing', `槽位 ${slotIndex} 不存在`, { clipId, slotIndex });

  const normalized = normalizeRanges(ranges.map((r) => ({ start: Math.round(r.start), end: Math.round(r.end) })));
  const invalid = normalized.filter((r) => !isValidRange(r));
  if (invalid.length > 0) {
    return reject(project, 'range-bounds', '静音区间必须满足 0 ≤ start < end ≤ 1000', { clipId, slotIndex });
  }
  if (slot.mode === 'clear' && normalized.length > 0) {
    return reject(project, 'mute-on-empty', '「撤下」的槽位不能添加静音区间，请先选择音色或设为沿用', { clipId, slotIndex });
  }

  return ok(
    updateClip(project, clipId, (next) => {
      next.slots = next.slots.map((s) => (s.slotIndex === slotIndex ? { ...s, muteRanges: normalized } : s));
      return next;
    }),
  );
}

/** 添加一个静音区间（拖动创建用；与已有区间重叠/相邻会自动合并） */
export function addMuteRange(
  project: CycleComposition,
  clipId: string,
  slotIndex: number,
  range: CycleRange,
): EditOutcome {
  const clip = clipById(project, clipId);
  const slot = clip ? slotOf(clip, slotIndex) : null;
  if (!clip || !slot) return reject(project, 'slot-missing', `槽位 ${slotIndex} 不存在`, { clipId, slotIndex });
  if (slot.mode === 'clear') {
    return reject(project, 'mute-on-empty', '「撤下」的槽位不能添加静音区间，请先选择音色或设为沿用', { clipId, slotIndex });
  }
  const clamped = clampRangeToCycle(range);
  if (!clamped) return reject(project, 'range-too-short', '区间过短：拖动至少要跨过一个吸附格', { clipId, slotIndex });
  return setSlotMuteRanges(project, clipId, slotIndex, [...slot.muteRanges, clamped]);
}

/**
 * 写入突出区间集合。不同目标重叠 → 拒绝并指出冲突位置（不用创建顺序隐式决定优先级）；
 * 同目标重叠/相邻自动合并。
 */
export function setFocusRanges(
  project: CycleComposition,
  clipId: string,
  ranges: readonly FocusRange[],
): EditOutcome {
  const clip = clipById(project, clipId);
  if (!clip) return reject(project, 'clip-missing', `片段 ${clipId} 不存在`, { clipId });

  const normalized = normalizeFocusRanges(
    ranges.map((r) => ({ start: Math.round(r.start), end: Math.round(r.end), slotIndex: r.slotIndex })),
  );
  for (const range of normalized) {
    if (!isValidRange(range)) {
      return reject(project, 'focus-bounds', '突出区间必须满足 0 ≤ start < end ≤ 1000', {
        clipId,
        slotIndex: range.slotIndex,
      });
    }
    const target = slotOf(clip, range.slotIndex);
    if (!target || target.mode === 'clear') {
      return reject(project, 'focus-target-empty', `突出不能指向「撤下」的槽位 ${range.slotIndex + 1}`, {
        clipId,
        slotIndex: range.slotIndex,
      });
    }
  }
  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      const a = normalized[i]!;
      const b = normalized[j]!;
      if (a.slotIndex === b.slotIndex) continue;
      const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
      if (overlap > 0) {
        return reject(
          project,
          'focus-overlap',
          `突出目标冲突：槽位 ${a.slotIndex + 1} 与 ${b.slotIndex + 1} 在 [${Math.max(a.start, b.start)},${Math.min(a.end, b.end)}) 重叠`,
          { clipId, slotIndex: b.slotIndex, at: Math.max(a.start, b.start) },
        );
      }
    }
  }

  return ok(
    updateClip(project, clipId, (next) => {
      next.focusRanges = normalized;
      return next;
    }),
  );
}

/**
 * 写入独奏区间集合。不同目标重叠 → 拒绝；独奏与突出同位置重叠也拒绝（同一位置至多一个强约束）。
 */
export function setSoloRanges(
  project: CycleComposition,
  clipId: string,
  ranges: readonly SoloRange[],
): EditOutcome {
  const clip = clipById(project, clipId);
  if (!clip) return reject(project, 'clip-missing', `片段 ${clipId} 不存在`, { clipId });

  const normalized = normalizeSoloRanges(
    ranges.map((r) => ({ start: Math.round(r.start), end: Math.round(r.end), slotIndex: r.slotIndex })),
  );
  for (const range of normalized) {
    if (!isValidRange(range)) {
      return reject(project, 'solo-bounds', '独奏区间必须满足 0 ≤ start < end ≤ 1000', { clipId, slotIndex: range.slotIndex });
    }
    const target = slotOf(clip, range.slotIndex);
    if (!target || target.mode === 'clear') {
      return reject(project, 'solo-target-empty', `独奏不能指向「撤下」的槽位 ${range.slotIndex + 1}`, {
        clipId,
        slotIndex: range.slotIndex,
      });
    }
  }
  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      const a = normalized[i]!;
      const b = normalized[j]!;
      if (a.slotIndex === b.slotIndex) continue;
      const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
      if (overlap > 0) {
        return reject(
          project,
          'solo-overlap',
          `独奏目标冲突：槽位 ${a.slotIndex + 1} 与 ${b.slotIndex + 1} 在 [${Math.max(a.start, b.start)},${Math.min(a.end, b.end)}) 重叠`,
          { clipId, slotIndex: b.slotIndex, at: Math.max(a.start, b.start) },
        );
      }
    }
  }
  for (const solo of normalized) {
    for (const focus of clip.focusRanges) {
      const overlap = Math.min(solo.end, focus.end) - Math.max(solo.start, focus.start);
      if (overlap > 0) {
        return reject(
          project,
          'solo-focus-overlap',
          `独奏与突出在 [${Math.max(solo.start, focus.start)},${Math.min(solo.end, focus.end)}) 重叠：同一位置只能有一个`,
          { clipId, slotIndex: solo.slotIndex, at: Math.max(solo.start, focus.start) },
        );
      }
    }
  }

  return ok(
    updateClip(project, clipId, (next) => {
      next.soloRanges = normalized;
      return next;
    }),
  );
}

/** 添加一个独奏区间（拖动创建用；同目标重叠/相邻自动合并） */
export function addSoloRange(
  project: CycleComposition,
  clipId: string,
  range: CycleRange,
  slotIndex: number,
): EditOutcome {
  const clip = clipById(project, clipId);
  if (!clip) return reject(project, 'clip-missing', `片段 ${clipId} 不存在`, { clipId });
  const clamped = clampRangeToCycle(range);
  if (!clamped) return reject(project, 'range-too-short', '区间过短：拖动至少要跨过一个吸附格', { clipId, slotIndex });
  return setSoloRanges(project, clipId, [...clip.soloRanges, { ...clamped, slotIndex }]);
}

export function addFocusRange(
  project: CycleComposition,
  clipId: string,
  range: CycleRange,
  slotIndex: number,
): EditOutcome {
  const clip = clipById(project, clipId);
  if (!clip) return reject(project, 'clip-missing', `片段 ${clipId} 不存在`, { clipId });
  const clamped = clampRangeToCycle(range);
  if (!clamped) return reject(project, 'range-too-short', '区间过短：拖动至少要跨过一个吸附格', { clipId, slotIndex });
  return setFocusRanges(project, clipId, [...clip.focusRanges, { ...clamped, slotIndex }]);
}


/** 整轮静音（便捷操作）：`[0,1000)` */
export function muteWholeCycle(project: CycleComposition, clipId: string, slotIndex: number): EditOutcome {
  return setSlotMuteRanges(project, clipId, slotIndex, [{ start: 0, end: CYCLE_UNITS }]);
}

/** 片段摘要：按三态统计槽位，以及静音/突出区间数量 */
export function clipSummary(clip: CycleClip): {
  /** 指定了具体音色的槽位 */
  setSlots: number[];
  /** 沿用上一轮的槽位 */
  holdSlots: number[];
  /** 显式撤下的槽位 */
  clearedSlots: number[];
  muteRangeCount: number;
  focusRangeCount: number;
  soloRangeCount: number;
} {
  return {
    setSlots: clip.slots.filter((s) => s.mode === 'set').map((s) => s.slotIndex),
    holdSlots: clip.slots.filter((s) => s.mode === 'hold').map((s) => s.slotIndex),
    clearedSlots: clip.slots.filter((s) => s.mode === 'clear').map((s) => s.slotIndex),
    muteRangeCount: clip.slots.reduce((n, s) => n + s.muteRanges.length, 0),
    focusRangeCount: clip.focusRanges.length,
    soloRangeCount: clip.soloRanges.length,
  };
}
