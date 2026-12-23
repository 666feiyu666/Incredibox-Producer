/** schemaVersion 2 的作品结构、构造和深拷贝。槽位继承仅影响求值。 */
import { SLOT_COUNT } from '../types.ts';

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
  /** 设备静音掩码：muteRanges 造成的静音；独奏交给游戏原生 SOLO，不主动 mute 其他角色 */
  muted: boolean;
  /** 该槽位在此位置是否需要游戏原生 SOLO */
  solo: boolean;
  /** 按 music-project.md「可听状态」公式算出的「应该听得见」 */
  audible: boolean;
}

export interface DesiredStage {
  unit: number;
  soloSlotIndex: number | null;
  slots: DesiredSlotState[];
}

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

export function slotOf(clip: CycleClip, slotIndex: number): CycleSlot | null {
  return clip.slots.find((slot) => slot.slotIndex === slotIndex) ?? null;
}

export function totalCycleCount(project: CycleComposition): number {
  return project.clips.reduce((sum, clip) => sum + clampRepeat(clip.repeat), 0);
}

export function clampRepeat(repeat: number): number {
  if (!Number.isFinite(repeat)) return 1;
  return Math.min(MAX_CLIP_REPEAT, Math.max(1, Math.round(repeat)));
}

/** 已确认的单轮参考时长。编译、时长统计和旧协议换算共用同一个判断。 */
export function confirmedDuration(project: CycleComposition): number | null {
  const { referenceDurationSec: seconds, confirmed } = project.timing;
  return confirmed && seconds !== null && seconds > 0 ? seconds : null;
}

export function compositionDurationSec(project: CycleComposition): number | null {
  const seconds = confirmedDuration(project);
  return seconds === null ? null : totalCycleCount(project) * seconds;
}
