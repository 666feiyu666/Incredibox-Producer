/**
 * 循环片段作品（schemaVersion 2）——唯一创作数据源。
 *
 * 严格对齐 docs/design.md §6.1：
 *  · 一个片段（CycleClip）恰好描述游戏自身的一轮循环：七个槽位的音色、静音区间与突出区间。
 *  · 位置使用归一化整数单位 `CYCLE_UNITS = 1000`，与音乐拍数无关；秒数只是显示换算。
 *  · 效果区间一律半开区间 `[start, end)`，`0 <= start < end <= 1000`，只在当前循环内生效。
 *  · 片段自包含：不读上一片段的事件、没有 `inherit`、没有隐藏状态。
 *
 * 本模块只提供「读 + 校验 + 求值 + 规范化」，不含任何编辑动作（见 cycle-edits.ts）。
 */

import { ICON_COUNT, SLOT_COUNT } from './types.ts';

/** 一个循环的归一化长度：0..1000，与音乐拍数无关 */
export const CYCLE_UNITS = 1000;
/** 单张卡片的重复轮数上限 */
export const MAX_CLIP_REPEAT = 64;
/** 作品展开后的总轮数上限 */
export const MAX_TOTAL_CYCLES = 1024;
/** 编辑器默认吸附步长（秒）；关闭吸附后可自由输入数值 */
export const DEFAULT_SNAP_SEC = 0.1;

export interface CycleRange {
  /** 整数，0 <= start < end */
  start: number;
  end: number;
}

/** 槽位的取值方式：沿用上一轮 / 指定音色 / 撤下 */
export type CycleSlotMode = 'hold' | 'set' | 'clear';

export interface CycleSlot {
  /** 唯一的 0..6 */
  slotIndex: number;
  /**
   * 'hold'  = 沿用上一轮该槽位的音色（没有任何上一轮时为空）
   * 'set'   = 使用 iconId
   * 'clear' = 该轮该槽位为空（显式撤下）
   */
  mode: CycleSlotMode;
  /** 仅 mode === 'set' 时有效 */
  iconId: number | null;
  muteRanges: CycleRange[];
}

export interface FocusRange extends CycleRange {
  /** 突出目标槽位；同一位置最多一个目标 */
  slotIndex: number;
}

export interface SoloRange extends CycleRange {
  /** 独奏目标槽位；同一位置最多一个目标 */
  slotIndex: number;
}

export interface CycleClip {
  id: string;
  name: string;
  /** 1..MAX_CLIP_REPEAT 的整数；重复不改变片段内部长度 */
  repeat: number;
  /** 必须恰好包含七个不同槽位，保存时按 slotIndex 排序 */
  slots: CycleSlot[];
  focusRanges: FocusRange[];
  soloRanges: SoloRange[];
  /** 该片段播完后触发游戏 bonus（如 Incredibox 的 Santa 动画） */
  bonus?: boolean;
}

export type TimingSource = 'measured' | 'manual' | 'legacy-estimate' | 'unknown';

export interface TimingInfo {
  /** 已确认的参考循环时长（秒）；null 表示未知，只能用相对位置编辑 */
  referenceDurationSec: number | null;
  source: TimingSource;
  /** 只有 true 才允许按秒编辑与正式演奏 */
  confirmed: boolean;
}

export interface CycleComposition {
  schemaVersion: 2;
  title: string;
  versionId: string;
  timing: TimingInfo;
  /** 本数组就是排列；每张卡片直接拥有自己的内容 */
  clips: CycleClip[];
}

export interface ValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  clipId?: string;
  repeatIndex?: number;
  slotIndex?: number;
  /** 片段内归一化位置 0..1000 */
  at?: number;
}

/** 某个循环位置上的单个槽位期望状态 */
export interface DesiredSlotState {
  slotIndex: number;
  iconId: number | null;
  /** 设备静音掩码：muteRanges 与突出造成的静音；独奏交给游戏原生 SOLO，不主动 mute 其他角色 */
  muted: boolean;
  /** 该槽位在此位置是否需要游戏原生 SOLO */
  solo: boolean;
  /** 按 §5.2 公式算出的「应该听得见」 */
  audible: boolean;
}

export interface DesiredStage {
  unit: number;
  focusSlotIndex: number | null;
  soloSlotIndex: number | null;
  slots: DesiredSlotState[];
}

// ---------------------------------------------------------------------------
// 构造 / 规范化
// ---------------------------------------------------------------------------

let clipSeq = 0;

/** 稳定可读的片段 ID（不依赖数组下标，排序后不失效） */
export function newClipId(): string {
  clipSeq += 1;
  return `clip${Date.now().toString(36)}${clipSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 新建槽位默认「沿用上一轮」：没有撤换就继续沿用，符合「只描述变化」的直觉。
 */
export function emptySlot(slotIndex: number): CycleSlot {
  return { slotIndex, mode: 'hold', iconId: null, muteRanges: [] };
}

export function emptyClip(name = '新片段', id = newClipId()): CycleClip {
  return {
    id,
    name,
    repeat: 1,
    slots: Array.from({ length: SLOT_COUNT }, (_, slotIndex) => emptySlot(slotIndex)),
    focusRanges: [],
    soloRanges: [],
    bonus: false,
  };
}

export function emptyComposition(overrides: Partial<CycleComposition> = {}): CycleComposition {
  return {
    schemaVersion: 2,
    title: '未命名作品',
    versionId: 'SIM_Test',
    timing: { referenceDurationSec: null, source: 'unknown', confirmed: false },
    clips: [],
    ...overrides,
  };
}

export function cloneSlot(slot: CycleSlot): CycleSlot {
  return {
    slotIndex: slot.slotIndex,
    mode: slot.mode,
    iconId: slot.iconId,
    muteRanges: slot.muteRanges.map((r) => ({ start: r.start, end: r.end })),
  };
}

/** 深拷贝片段内容（区间数组也拷贝，之后互不联动） */
export function cloneClip(clip: CycleClip, options: { keepId?: boolean } = {}): CycleClip {
  return {
    id: options.keepId ? clip.id : newClipId(),
    name: clip.name,
    repeat: clip.repeat,
    slots: clip.slots.map(cloneSlot),
    focusRanges: clip.focusRanges.map((r) => ({ start: r.start, end: r.end, slotIndex: r.slotIndex })),
    soloRanges: clip.soloRanges.map((r) => ({ start: r.start, end: r.end, slotIndex: r.slotIndex })),
    bonus: clip.bonus ?? false,
  };
}

export function cloneComposition(project: CycleComposition): CycleComposition {
  return {
    schemaVersion: 2,
    title: project.title,
    versionId: project.versionId,
    timing: { ...project.timing },
    clips: project.clips.map((clip) => cloneClip(clip, { keepId: true })),
  };
}

export function clipById(project: CycleComposition, clipId: string): CycleClip | null {
  return project.clips.find((clip) => clip.id === clipId) ?? null;
}

function clipIndexOf(project: CycleComposition, clipId: string): number {
  return project.clips.findIndex((clip) => clip.id === clipId);
}

export function slotOf(clip: CycleClip, slotIndex: number): CycleSlot | null {
  return clip.slots.find((slot) => slot.slotIndex === slotIndex) ?? null;
}

// ---------------------------------------------------------------------------
// 区间工具
// ---------------------------------------------------------------------------

export function isValidRange(range: CycleRange): boolean {
  return (
    Number.isInteger(range.start) &&
    Number.isInteger(range.end) &&
    range.start >= 0 &&
    range.start < range.end &&
    range.end <= CYCLE_UNITS
  );
}

export function rangeLength(range: CycleRange): number {
  return Math.max(0, range.end - range.start);
}

export function rangeContains(range: CycleRange, unit: number): boolean {
  return unit >= range.start && unit < range.end;
}

export function rangeOverlap(a: CycleRange, b: CycleRange): CycleRange | null {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return start < end ? { start, end } : null;
}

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

/** 规范化突出区间：同目标重叠/相邻合并，不同目标重叠保留（由校验报告冲突） */
export function normalizeFocusRanges(ranges: readonly FocusRange[]): FocusRange[] {
  return [...ranges]
    .map((r) => ({ start: r.start, end: r.end, slotIndex: r.slotIndex }))
    .sort((a, b) => a.start - b.start || a.end - b.end || a.slotIndex - b.slotIndex)
    .reduce<FocusRange[]>((acc, range) => {
      const last = acc[acc.length - 1];
      if (last && last.slotIndex === range.slotIndex && range.start <= last.end) {
        last.end = Math.max(last.end, range.end);
        return acc;
      }
      acc.push(range);
      return acc;
    }, []);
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

/** 把区间夹到片段内（拖动时用；不合法输入返回 null） */
export function clampRangeToCycle(range: CycleRange): CycleRange | null {
  const start = Math.max(0, Math.min(CYCLE_UNITS - 1, Math.round(range.start)));
  const end = Math.max(0, Math.min(CYCLE_UNITS, Math.round(range.end)));
  return start < end ? { start, end } : null;
}

/** 把一段区间从集合里挖掉（用于「清除局部」类编辑） */
export function subtractRange(ranges: readonly CycleRange[], cut: CycleRange): CycleRange[] {
  const out: CycleRange[] = [];
  for (const range of ranges) {
    const overlap = rangeOverlap(range, cut);
    if (!overlap) {
      out.push({ start: range.start, end: range.end });
      continue;
    }
    if (range.start < overlap.start) out.push({ start: range.start, end: overlap.start });
    if (overlap.end < range.end) out.push({ start: overlap.end, end: range.end });
  }
  return normalizeRanges(out);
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

/** 显示用秒数（保留 3 位小数，仅用于展示，不回写数据） */
export function formatSec(unit: number, durationSec: number | null): string {
  const sec = unitsToSec(unit, durationSec);
  return sec === null ? `${((unit / CYCLE_UNITS) * 100).toFixed(0)}%` : `${sec.toFixed(2)}s`;
}

/** 实测时长与作品参考值的容差 §5.1：max(0.05s, 参考值 × 1%) */
export function durationToleranceSec(referenceSec: number): number {
  return Math.max(0.05, referenceSec * 0.01);
}

export function durationMismatch(referenceSec: number | null, measuredSec: number | null): boolean {
  if (referenceSec === null || measuredSec === null) return false;
  if (!(referenceSec > 0) || !(measuredSec > 0)) return false;
  return Math.abs(measuredSec - referenceSec) > durationToleranceSec(referenceSec);
}

// ---------------------------------------------------------------------------
// 求值：§5.2 叠加规则
// ---------------------------------------------------------------------------

export function mutedAt(slot: CycleSlot, unit: number): boolean {
  return slot.muteRanges.some((range) => rangeContains(range, unit));
}

export function focusAt(clip: CycleClip, unit: number): number | null {
  // 规范化后同位置至多一个目标；若数据非法（多目标重叠），取起点最小者，
  // 并由 validateComposition 报错，求值不隐式改变已保存内容。
  for (const range of clip.focusRanges) {
    if (rangeContains(range, unit)) return range.slotIndex;
  }
  return null;
}

export function soloAt(clip: CycleClip, unit: number): number | null {
  for (const range of clip.soloRanges) {
    if (rangeContains(range, unit)) return range.slotIndex;
  }
  return null;
}

/**
 * `audible(s,u) = hasIcon(s) && !muted(s,u) && (mask(u) == null || mask(u) == s)`
 * `mask(u)` 取突出问题或独奏目标（同一位置互斥）。
 *
 * 三态槽位下 `hasIcon` 依赖「上一轮末态」：`hold` 沿用它，`set` 用配置值，`clear` 恒为空。
 */
export function audibleAt(clip: CycleClip, slotIndex: number, unit: number, base?: SlotIconBase): boolean {
  const slot = slotOf(clip, slotIndex);
  if (!slot || resolveSlotIcon(slot, base) === null) return false;
  if (mutedAt(slot, unit)) return false;
  const mask = focusAt(clip, unit) ?? soloAt(clip, unit);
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

function sortedSlots(clip: CycleClip): CycleSlot[] {
  return [...clip.slots].sort((a, b) => a.slotIndex - b.slotIndex);
}

/** 某一位置七个槽位的完整期望状态（音色配置 + 可听掩码） */
export function evaluateClipAt(clip: CycleClip, unit: number, base?: SlotIconBase): DesiredStage {
  const focusSlotIndex = focusAt(clip, unit);
  const soloSlotIndex = soloAt(clip, unit);
  const mask = focusSlotIndex ?? soloSlotIndex;
  const slots: DesiredSlotState[] = [];
  for (let slotIndex = 0; slotIndex < SLOT_COUNT; slotIndex += 1) {
    const slot = slotOf(clip, slotIndex);
    const iconId = slot ? resolveSlotIcon(slot, base) : null;
    const selfMuted = slot ? mutedAt(slot, unit) : false;
    // 突出用静音掩码：非目标被主动静音；独奏交给游戏原生 SOLO，不主动 mute 其他角色。
    const focusMuted = focusSlotIndex !== null && focusSlotIndex !== slotIndex;
    const muted = iconId !== null && (selfMuted || focusMuted);
    const audible = iconId !== null && !selfMuted && (mask === null || mask === slotIndex);
    slots.push({ slotIndex, iconId, muted, solo: soloSlotIndex === slotIndex, audible });
  }
  return { unit, focusSlotIndex, soloSlotIndex, slots };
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
  for (const range of clip.focusRanges) {
    push(range.start);
    push(range.end);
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

// ---------------------------------------------------------------------------
// 派生值
// ---------------------------------------------------------------------------

export function totalCycleCount(project: CycleComposition): number {
  return project.clips.reduce((sum, clip) => sum + clampRepeat(clip.repeat), 0);
}

function clampRepeat(repeat: number): number {
  if (!Number.isFinite(repeat)) return 1;
  return Math.min(MAX_CLIP_REPEAT, Math.max(1, Math.round(repeat)));
}

/** 作品总时长（秒）；没有已确认参考时长时返回 null，不猜 */
export function compositionDurationSec(project: CycleComposition): number | null {
  const { referenceDurationSec, confirmed } = project.timing;
  if (!confirmed || referenceDurationSec === null || !(referenceDurationSec > 0)) return null;
  return totalCycleCount(project) * referenceDurationSec;
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

export interface ValidateOptions {
  /** 正式播放/录制时把「参考时长未确认」也算作阻塞 */
  requireConfirmedTiming?: boolean;
}

function issue(
  severity: ValidationIssue['severity'],
  code: string,
  message: string,
  extra: Partial<ValidationIssue> = {},
): ValidationIssue {
  return { severity, code, message, ...extra };
}

/**
 * 严格校验：不做任何修正。`normalizeClip` 只负责排序与合并，其余问题全部作为 issue 上报。
 */
export function validateComposition(
  project: CycleComposition,
  options: ValidateOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (project.schemaVersion !== 2) {
    issues.push(issue('error', 'schema-version', `schemaVersion 必须是 2，当前 ${String(project.schemaVersion)}`));
  }
  if (typeof project.title !== 'string' || project.title.trim() === '') {
    issues.push(issue('warning', 'title-empty', '作品标题为空'));
  }
  if (typeof project.versionId !== 'string' || project.versionId === '') {
    issues.push(issue('error', 'version-missing', '作品必须固定一个 Incredibox 版本'));
  }

  const timing = project.timing;
  if (timing === null || typeof timing !== 'object') {
    issues.push(issue('error', 'timing-missing', '缺少 timing 参考时钟信息'));
  } else {
    if (timing.referenceDurationSec !== null) {
      if (typeof timing.referenceDurationSec !== 'number' || !(timing.referenceDurationSec > 0)) {
        issues.push(issue('error', 'timing-value', '参考循环时长必须是正数或 null'));
      }
    }
    if (timing.confirmed && timing.referenceDurationSec === null) {
      issues.push(issue('error', 'timing-confirmed-without-value', '已确认的时钟必须有参考循环时长'));
    }
    if (!timing.confirmed) {
      issues.push(
        issue(
          options.requireConfirmedTiming ? 'error' : 'warning',
          'timing-unconfirmed',
          timing.referenceDurationSec === null
            ? '循环时长未知：只能按 0–100% 相对位置编辑，禁用秒数输入与正式演奏'
            : `循环时长 ${timing.referenceDurationSec}s 尚未确认（来源 ${timing.source}），正式演奏前需校准`,
        ),
      );
    }
  }

  if (!Array.isArray(project.clips)) {
    issues.push(issue('error', 'clips-missing', 'clips 必须是数组（它就是排列）'));
    return issues;
  }
  if (project.clips.length === 0) {
    issues.push(issue('warning', 'clips-empty', '作品还没有任何片段：可以保存，但无法播放'));
  }

  const clipIds = new Set<string>();
  for (const clip of project.clips) {
    if (typeof clip.id !== 'string' || clip.id === '') {
      issues.push(issue('error', 'clip-id', '片段缺少稳定 ID'));
    } else if (clipIds.has(clip.id)) {
      issues.push(issue('error', 'clip-id-duplicate', `片段 ID 重复：${clip.id}`, { clipId: clip.id }));
    } else {
      clipIds.add(clip.id);
    }
    issues.push(...validateClip(clip));
  }

  const cycles = totalCycleCount(project);
  if (cycles > MAX_TOTAL_CYCLES) {
    issues.push(
      issue('error', 'cycles-overflow', `展开后共 ${cycles} 轮，超过上限 ${MAX_TOTAL_CYCLES} 轮`, {}),
    );
  }

  return issues;
}

export function validateClip(clip: CycleClip): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const at = (extra: Partial<ValidationIssue>) => ({ clipId: clip.id, ...extra });

  if (typeof clip.name !== 'string' || clip.name.trim() === '') {
    issues.push(issue('warning', 'clip-name', '片段名称为空', at({})));
  }
  if (!Number.isInteger(clip.repeat) || clip.repeat < 1 || clip.repeat > MAX_CLIP_REPEAT) {
    issues.push(
      issue('error', 'clip-repeat', `重复轮数必须是 1–${MAX_CLIP_REPEAT} 的整数，当前 ${String(clip.repeat)}`, at({})),
    );
  }
  if (!Array.isArray(clip.slots) || clip.slots.length !== SLOT_COUNT) {
    issues.push(issue('error', 'slot-count', `片段必须包含 ${SLOT_COUNT} 个槽位`, at({})));
    return issues;
  }

  const seen = new Set<number>();
  const icons = new Map<number, number>();
  for (const slot of clip.slots) {
    if (!Number.isInteger(slot.slotIndex) || slot.slotIndex < 0 || slot.slotIndex >= SLOT_COUNT) {
      issues.push(issue('error', 'slot-index', `非法槽位编号 ${String(slot.slotIndex)}`, at({})));
      continue;
    }
    if (seen.has(slot.slotIndex)) {
      issues.push(issue('error', 'slot-duplicate', `槽位 ${slot.slotIndex} 重复`, at({ slotIndex: slot.slotIndex })));
      continue;
    }
    seen.add(slot.slotIndex);

    const mode = slot.mode;
    const iconId = slot.iconId;
    if (mode !== 'hold' && mode !== 'set' && mode !== 'clear') {
      issues.push(
        issue('error', 'slot-mode', `槽位 ${slot.slotIndex} 的取值方式 ${String(mode)} 非法`, at({ slotIndex: slot.slotIndex })),
      );
      continue;
    }
    if (mode === 'set') {
      if (iconId === null) {
        issues.push(
          issue('error', 'slot-icon-missing', `槽位 ${slot.slotIndex} 指定了音色但没有 iconId`, at({ slotIndex: slot.slotIndex })),
        );
      } else if (!Number.isInteger(iconId) || iconId < 0 || iconId >= ICON_COUNT) {
        issues.push(
          issue('error', 'icon-range', `槽位 ${slot.slotIndex} 的音色编号 ${String(iconId)} 越界`, at({ slotIndex: slot.slotIndex })),
        );
      } else if (icons.has(iconId)) {
        // MVP 限制：同一个 iconId 同时只能配置到一个槽位（仅对静态可判的 set 成立）
        issues.push(
          issue(
            'error',
            'icon-duplicate',
            `音色 #${iconId} 已配置在槽位 ${icons.get(iconId)}，同一片段内不能重复使用`,
            at({ slotIndex: slot.slotIndex }),
          ),
        );
      } else {
        icons.set(iconId, slot.slotIndex);
      }
    } else if (iconId !== null) {
      issues.push(
        issue(
          'error',
          'slot-icon-ignored',
          `槽位 ${slot.slotIndex} 是「${mode === 'hold' ? '沿用' : '撤下'}」，不应带 iconId`,
          at({ slotIndex: slot.slotIndex }),
        ),
      );
    }

    if (!Array.isArray(slot.muteRanges)) {
      issues.push(issue('error', 'mute-ranges-missing', `槽位 ${slot.slotIndex} 缺少 muteRanges`, at({ slotIndex: slot.slotIndex })));
    } else if (mode === 'clear' && slot.muteRanges.length > 0) {
      issues.push(
        issue('error', 'mute-on-empty', `槽位 ${slot.slotIndex} 是「撤下」，不能带静音区间`, at({ slotIndex: slot.slotIndex })),
      );
    } else {
      let previousEnd = -1;
      for (const range of slot.muteRanges) {
        if (!isValidRange(range)) {
          issues.push(
            issue(
              'error',
              'range-bounds',
              `槽位 ${slot.slotIndex} 的静音区间 [${String(range.start)},${String(range.end)}) 非法`,
              at({ slotIndex: slot.slotIndex, at: Number.isFinite(range.start) ? range.start : 0 }),
            ),
          );
          continue;
        }
        if (range.start < previousEnd) {
          issues.push(
            issue('warning', 'range-overlap', `槽位 ${slot.slotIndex} 的静音区间重叠或未合并`, at({ slotIndex: slot.slotIndex, at: range.start })),
          );
        }
        previousEnd = Math.max(previousEnd, range.end);
      }
    }
  }

  if (seen.size !== SLOT_COUNT) {
    const missing = Array.from({ length: SLOT_COUNT }, (_, i) => i).filter((i) => !seen.has(i));
    issues.push(issue('error', 'slot-missing', `缺少槽位 ${missing.join(', ')}`, at({})));
  }

  if (!Array.isArray(clip.focusRanges)) {
    issues.push(issue('error', 'focus-missing', '缺少 focusRanges', at({})));
    return issues;
  }

  for (const range of clip.focusRanges) {
    if (!isValidRange(range)) {
      issues.push(
        issue('error', 'focus-bounds', `突出区间 [${String(range.start)},${String(range.end)}) 非法`, at({ at: Number.isFinite(range.start) ? range.start : 0 })),
      );
      continue;
    }
    const target = slotOf(clip, range.slotIndex);
    if (!target || target.mode === 'clear') {
      issues.push(
        issue(
          'error',
          'focus-target-empty',
          `突出指向空槽位 ${String(range.slotIndex)}`,
          at({ slotIndex: range.slotIndex, at: range.start }),
        ),
      );
      continue;
    }
    for (const other of clip.focusRanges) {
      if (other === range) continue;
      if (!isValidRange(other) || other.slotIndex === range.slotIndex) continue;
      const overlap = rangeOverlap(range, other);
      if (overlap) {
        issues.push(
          issue(
            'error',
            'focus-overlap',
            `突出目标冲突：槽位 ${range.slotIndex} 与 ${other.slotIndex} 在 [${overlap.start},${overlap.end}) 重叠`,
            at({ slotIndex: range.slotIndex, at: overlap.start }),
          ),
        );
      }
    }
    // 突出目标自身被静音 → 该区间会变成全场静音，这里只提示，不擅自取消作者的静音
    for (const mute of target.muteRanges) {
      if (!isValidRange(mute)) continue;
      const overlap = rangeOverlap(range, mute);
      if (overlap) {
        issues.push(
          issue(
            'warning',
            'focus-all-muted',
            `槽位 ${range.slotIndex} 在突出区间 [${overlap.start},${overlap.end}) 内自身被静音，结果会是全场静音`,
            at({ slotIndex: range.slotIndex, at: overlap.start }),
          ),
        );
      }
    }
  }

  if (!Array.isArray(clip.soloRanges)) {
    issues.push(issue('error', 'solo-missing', '缺少 soloRanges', at({})));
    return issues;
  }

  for (const range of clip.soloRanges) {
    if (!isValidRange(range)) {
      issues.push(
        issue('error', 'solo-bounds', `独奏区间 [${String(range.start)},${String(range.end)}) 非法`, at({ at: Number.isFinite(range.start) ? range.start : 0 })),
      );
      continue;
    }
    const target = slotOf(clip, range.slotIndex);
    if (!target || target.mode === 'clear') {
      issues.push(
        issue('error', 'solo-target-empty', `独奏指向空槽位 ${String(range.slotIndex)}`, at({ slotIndex: range.slotIndex, at: range.start })),
      );
      continue;
    }
    for (const other of clip.soloRanges) {
      if (other === range) continue;
      if (!isValidRange(other)) continue;
      const overlap = rangeOverlap(range, other);
      if (overlap) {
        issues.push(
          issue(
            'error',
            'solo-overlap',
            other.slotIndex === range.slotIndex
              ? `独奏目标 ${range.slotIndex} 区间重叠 [${overlap.start},${overlap.end})（应合并）`
              : `独奏目标冲突：槽位 ${range.slotIndex} 与 ${other.slotIndex} 在 [${overlap.start},${overlap.end}) 重叠`,
            at({ slotIndex: range.slotIndex, at: overlap.start }),
          ),
        );
      }
    }
    // 独奏与突出在同一位置互斥
    for (const focus of clip.focusRanges) {
      if (!isValidRange(focus)) continue;
      const overlap = rangeOverlap(range, focus);
      if (overlap) {
        issues.push(
          issue(
            'error',
            'solo-focus-overlap',
            `独奏与突出在 [${overlap.start},${overlap.end}) 重叠：同一位置只能有一个强约束（突出或独奏）`,
            at({ slotIndex: range.slotIndex, at: overlap.start }),
          ),
        );
      }
    }
    // 独奏目标自身被静音 → 会变成全场静音
    for (const mute of target.muteRanges) {
      if (!isValidRange(mute)) continue;
      const overlap = rangeOverlap(range, mute);
      if (overlap) {
        issues.push(
          issue(
            'warning',
            'solo-all-muted',
            `槽位 ${range.slotIndex} 在独奏区间 [${overlap.start},${overlap.end}) 内自身被静音，结果会是全场静音`,
            at({ slotIndex: range.slotIndex, at: overlap.start }),
          ),
        );
      }
    }
  }

  return issues;
}

/**
 * 规范化片段：槽位按 slotIndex 排序，静音/突出区间排序并合并同类重叠。
 * 非法内容原样保留，交给 `validateClip` 报告。
 */
export function normalizeClip(clip: CycleClip): CycleClip {
  return {
    id: clip.id,
    name: clip.name,
    repeat: clip.repeat,
    slots: sortedSlots(clip).map((slot) => ({
      slotIndex: slot.slotIndex,
      mode: slot.mode,
      iconId: slot.iconId,
      muteRanges: normalizeRanges(slot.muteRanges),
    })),
    focusRanges: normalizeFocusRanges(clip.focusRanges),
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

export function blockingIssues(issues: ValidationIssue[]): ValidationIssue[] {
  return issues.filter((i) => i.severity === 'error');
}

export function describeIssueLocation(issue: ValidationIssue, project: CycleComposition): string {
  const parts: string[] = [];
  if (issue.clipId) {
    const index = clipIndexOf(project, issue.clipId);
    const clip = clipById(project, issue.clipId);
    parts.push(index >= 0 ? `片段 ${index + 1}${clip ? `「${clip.name}」` : ''}` : `片段 ${issue.clipId}`);
  }
  if (issue.repeatIndex !== undefined) parts.push(`第 ${issue.repeatIndex + 1} 轮`);
  if (issue.slotIndex !== undefined) parts.push(`槽位 ${issue.slotIndex + 1}`);
  if (issue.at !== undefined) parts.push(`位置 ${issue.at}/1000`);
  return parts.join(' · ');
}
