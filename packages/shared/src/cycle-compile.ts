/** 逻辑编译与旧版事件转换。设备时序单独由 cycle-execution.ts 规划。 */
import {
  CYCLE_UNITS,
  clipBoundaries,
  clipById,
  cloneComposition,
  evaluateClipAt,
  resolveClipIcons,
  slotOf,
  validateComposition,
  type CycleClip,
  type CycleComposition,
  type DesiredSlotState,
  type DesiredStage,
  type ValidationIssue,
} from './cycle-project.ts';
import type { CompositionProject, CueEvent } from './types.ts';
import { SLOT_COUNT } from './types.ts';

/** 旧协议换算尺度：一个循环固定 8 拍（不是音乐拍号） */
const LEGACY_BEATS_PER_CYCLE = 8;

export type StageChangeKind = 'equip' | 'clear' | 'mute' | 'unmute' | 'solo' | 'unsolo';

export interface StageChange {
  slotIndex: number;
  kind: StageChangeKind;
  iconId?: number;
}

export interface CycleOccurrence {
  /** 全局展开循环索引，0 起 */
  cycleIndex: number;
  clipId: string;
  clipName: string;
  /** 卡片内第几次重复，0 起 */
  repeatIndex: number;
  repeatCount: number;
}

export interface CyclePoint {
  unit: number;
  stage: DesiredSlotState[];
  changes: StageChange[];
}

export interface CyclePlan {
  occurrence: CycleOccurrence;
  /** 本轮开始前舞台上的音色（继承链的基准；第一轮全为 null） */
  iconBase: Array<number | null>;
  /** u=0 的完整期望状态（循环起点复位用），以及相对上一轮计划末态的差量 */
  startStage: DesiredSlotState[];
  boundaryChanges: StageChange[];
  points: CyclePoint[];
}

export interface LogicalInstruction extends StageChange {
  /** 对「作品快照 + 展开位置」确定，不在每次编译时随机生成 */
  id: string;
  cycleIndex: number;
  clipId: string;
  repeatIndex: number;
  unit: number;
}

export interface LogicalPlan {
  cycles: CyclePlan[];
  occurrences: CycleOccurrence[];
  instructions: LogicalInstruction[];
  issues: ValidationIssue[];
  totalCycles: number;
  /** 编译时的作品快照（不可变；播放期间草稿继续编辑也不影响它） */
  snapshot: CycleComposition;
  /** 参考循环时长（秒）；未确认时为 null */
  durationSec: number | null;
}

export interface ExpandOptions {
  /** 只展开某个片段（试听单片段） */
  clipId?: string;
  /** 最多展开多少轮（循环试听只要一轮） */
  maxCycles?: number;
  /**
   * 单片段试听时，是否先把它前面的片段静默推演一遍，得到正确的「沿用」基准。
   * 默认开启：这样单独试听听到的内容与整曲演奏一致。
   */
  precedingContext?: boolean;
}

export function expandRepeats(project: CycleComposition, options: ExpandOptions = {}): CycleOccurrence[] {
  const out: CycleOccurrence[] = [];
  const limit = options.maxCycles ?? Number.POSITIVE_INFINITY;
  for (const clip of project.clips) {
    if (options.clipId !== undefined && clip.id !== options.clipId) continue;
    const repeatCount = Math.max(1, Math.round(clip.repeat));
    for (let repeatIndex = 0; repeatIndex < repeatCount; repeatIndex += 1) {
      if (out.length >= limit) return out;
      out.push({
        cycleIndex: out.length,
        clipId: clip.id,
        clipName: clip.name,
        repeatIndex,
        repeatCount,
      });
    }
    if (options.clipId !== undefined) break;
  }
  return out;
}

const KIND_ORDER: Record<StageChangeKind, number> = { clear: 0, equip: 1, solo: 2, unsolo: 3, unmute: 4, mute: 5 };

function diffStages(previous: DesiredSlotState[], next: DesiredSlotState[]): StageChange[] {
  const changes: StageChange[] = [];
  for (let slotIndex = 0; slotIndex < SLOT_COUNT; slotIndex += 1) {
    const before = previous[slotIndex];
    const after = next[slotIndex];
    if (!before || !after) continue;
    if (before.iconId !== after.iconId) {
      if (after.iconId === null) {
        // CLEAR 本身就会清掉该槽位的静音与独奏状态，不再额外下发 UNSOLO / UNMUTE
        changes.push({ slotIndex, kind: 'clear' });
        continue;
      }
      changes.push({ slotIndex, kind: 'equip', iconId: after.iconId });
    }
    if (before.solo !== after.solo) {
      changes.push({ slotIndex, kind: after.solo ? 'solo' : 'unsolo' });
    }
    if (before.muted !== after.muted) {
      changes.push({ slotIndex, kind: after.muted ? 'mute' : 'unmute' });
    }
  }
  return changes.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.slotIndex - b.slotIndex);
}

export function instructionId(part: {
  clipId: string;
  repeatIndex: number;
  cycleIndex: number;
  unit: number;
  slotIndex: number;
  kind: StageChangeKind;
}): string {
  return [part.clipId, part.repeatIndex, part.cycleIndex, part.unit, part.slotIndex, part.kind].join('|');
}

export type InstructionSource = {
  clipId: string;
  repeatIndex: number;
  cycleIndex: number;
  unit: number;
  slotIndex: number;
  kind: StageChangeKind;
};

export function parseInstructionId(id: string): InstructionSource | null {
  const parts = id.split('|');
  if (parts.length !== 6) return null;
  const [clipId, repeatIndex, cycleIndex, unit, slotIndex, kind] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const parsed: InstructionSource = {
    clipId,
    repeatIndex: Number(repeatIndex),
    cycleIndex: Number(cycleIndex),
    unit: Number(unit),
    slotIndex: Number(slotIndex),
    kind: kind as StageChangeKind,
  };
  if (
    !Number.isFinite(parsed.repeatIndex) ||
    !Number.isFinite(parsed.cycleIndex) ||
    !Number.isFinite(parsed.unit) ||
    !Number.isFinite(parsed.slotIndex)
  ) {
    return null;
  }
  if (!(parsed.kind in KIND_ORDER)) return null;
  return parsed;
}

/**
 * 「沿用」解析后同一音色可能落到两个槽位（例如上一轮的 #3 被沿用，而本卡片又把 #3 指到别的槽位）。
 * 静态校验看不到，只能在求值后按实际舞台检查。
 */
function resolvedIconConflicts(stage: DesiredStage, occurrence: CycleOccurrence): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Map<number, number>();
  for (const slot of stage.slots) {
    if (slot.iconId === null) continue;
    const first = seen.get(slot.iconId);
    if (first === undefined) {
      seen.set(slot.iconId, slot.slotIndex);
      continue;
    }
    issues.push({
      severity: 'error',
      code: 'icon-conflict-inherited',
      message:
        `第 ${occurrence.cycleIndex + 1} 轮（${occurrence.clipName}）：音色 #${slot.iconId} 同时落在槽位 ` +
        `${first + 1} 与 ${slot.slotIndex + 1}，可能是「沿用」与指定音色撞车`,
      clipId: occurrence.clipId,
      repeatIndex: occurrence.repeatIndex,
      slotIndex: slot.slotIndex,
      at: 0,
    });
  }
  return issues;
}

/**
 * 「独奏指向解析后非空的槽位」：`hold` 槽位在无上一轮（或上一轮为空）时解析为空，
 * 作为独奏目标是无效的（`set` 恒非空、`clear` 已在 validateComposition 里报错）。
 */
function resolvedEmptyTargets(clip: CycleClip, stage: DesiredStage, occurrence: CycleOccurrence): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const isEmpty = (slotIndex: number): boolean => stage.slots[slotIndex]?.iconId === null;
  for (const range of clip.soloRanges) {
    const slot = slotOf(clip, range.slotIndex);
    if (slot?.mode !== 'hold' || !isEmpty(range.slotIndex)) continue;
    issues.push({
      severity: 'error',
      code: 'solo-target-empty-resolved',
      message: `独奏指向槽位 ${range.slotIndex + 1}，但该槽位本轮「沿用」后为空`,
      clipId: occurrence.clipId,
      repeatIndex: occurrence.repeatIndex,
      slotIndex: range.slotIndex,
      at: range.start,
    });
  }
  return issues;
}

/**
 * 编译逻辑计划：逐轮收集边界位置，逐点按 music-project.md「可听状态」公式求七槽位最终掩码，再生成差量。
 *
 * 槽位是三态的：`hold` 沿用上一轮末态，所以每轮起点都以上一轮「解析后」的音色为基准（继承链）。
 * 差量仍相对上一轮计划末态计算 —— 那只是派发优化，不参与「应该听到什么」的判定。
 */
export function compileComposition(project: CycleComposition, options: ExpandOptions = {}): LogicalPlan {
  const issues = validateComposition(project);
  const occurrences = expandRepeats(project, options);
  const cycles: CyclePlan[] = [];
  const instructions: LogicalInstruction[] = [];

  // 单片段试听：先静默推演到目标片段之前，让「沿用」拿到与整曲演奏一致的基准
  let base: Array<number | null> = Array.from({ length: SLOT_COUNT }, () => null);
  if (options.clipId !== undefined && options.precedingContext !== false) {
    for (const clip of project.clips) {
      if (clip.id === options.clipId) break;
      const repeatCount = Math.max(1, Math.round(clip.repeat));
      for (let repeat = 0; repeat < repeatCount; repeat += 1) base = resolveClipIcons(clip, base);
    }
  }

  let previousEndStage: DesiredSlotState[] = emptyStage();
  for (const occurrence of occurrences) {
    const clip = clipById(project, occurrence.clipId);
    if (!clip) {
      issues.push({
        severity: 'error',
        code: 'clip-missing',
        message: `展开时找不到片段 ${occurrence.clipId}`,
        clipId: occurrence.clipId,
        repeatIndex: occurrence.repeatIndex,
      });
      continue;
    }
    const iconBase = base;
    const startStage = evaluateClipAt(clip, 0, iconBase);
    issues.push(...resolvedIconConflicts(startStage, occurrence));
    issues.push(...resolvedEmptyTargets(clip, startStage, occurrence));
    const boundaryChanges = diffStages(previousEndStage, startStage.slots);
    const points: CyclePoint[] = [
      {
        unit: 0,
        stage: startStage.slots,
        changes: boundaryChanges,
      },
    ];

    let cursor = startStage.slots;
    for (const unit of clipBoundaries(clip)) {
      if (unit === 0) continue;
      const evaluated = evaluateClipAt(clip, unit, iconBase);
      points.push({
        unit,
        stage: evaluated.slots,
        changes: diffStages(cursor, evaluated.slots),
      });
      cursor = evaluated.slots;
    }

    cycles.push({ occurrence, iconBase, startStage: startStage.slots, boundaryChanges, points });
    previousEndStage = cursor;
    base = resolveClipIcons(clip, iconBase);

    for (const point of points) {
      for (const change of point.changes) {
        instructions.push({
          ...change,
          id: instructionId({
            clipId: occurrence.clipId,
            repeatIndex: occurrence.repeatIndex,
            cycleIndex: occurrence.cycleIndex,
            unit: point.unit,
            slotIndex: change.slotIndex,
            kind: change.kind,
          }),
          cycleIndex: occurrence.cycleIndex,
          clipId: occurrence.clipId,
          repeatIndex: occurrence.repeatIndex,
          unit: point.unit,
        });
      }
    }
  }

  return {
    cycles,
    occurrences,
    instructions,
    issues,
    totalCycles: occurrences.length,
    snapshot: cloneComposition(project),
    durationSec: resolveDuration(project),
  };
}

/** 已确认的参考循环时长（秒）；未确认返回 null（不猜） */
function resolveDuration(project: CycleComposition): number | null {
  const { referenceDurationSec, confirmed } = project.timing;
  if (!confirmed || referenceDurationSec === null || !(referenceDurationSec > 0)) return null;
  return referenceDurationSec;
}

function emptyStage(): DesiredSlotState[] {
  return Array.from({ length: SLOT_COUNT }, (_, slotIndex) => ({
    slotIndex,
    iconId: null,
    muted: false,
    solo: false,
    audible: false,
  }));
}

// ---------------------------------------------------------------------------
// 兼容桥接：逻辑计划 → 旧 CompositionProject
// ---------------------------------------------------------------------------

/**
 * 把逻辑计划转成旧事件管线能派发的乐谱：
 * 一个展开循环 = 一个 `bar`，`beatsPerBar = 8`，`beat = 1 + u/1000 × 8`，只生成 `u < 1000` 的即时事件。
 * `EQUIP` 目标仍位于循环起点，由设备规划的 prepareAt 指定实际派发位置。
 */
export function planToLegacyProject(plan: LogicalPlan, project: CycleComposition): CompositionProject {
  const beatsPerBar = LEGACY_BEATS_PER_CYCLE;
  const durationSec =
    project.timing.confirmed && project.timing.referenceDurationSec !== null && project.timing.referenceDurationSec > 0
      ? project.timing.referenceDurationSec
      : null;
  const events: CueEvent[] = [];

  plan.cycles.forEach((cycle, index) => {
    const bar = index + 1;
    for (const point of cycle.points) {
      if (point.unit >= CYCLE_UNITS) continue;
      const beat = 1 + (point.unit / CYCLE_UNITS) * beatsPerBar;
      for (const change of point.changes) {
        const base = {
          id: instructionId({
            clipId: cycle.occurrence.clipId,
            repeatIndex: cycle.occurrence.repeatIndex,
            cycleIndex: cycle.occurrence.cycleIndex,
            unit: point.unit,
            slotIndex: change.slotIndex,
            kind: change.kind,
          }),
          bar,
          beat,
          slotIndex: change.slotIndex,
        };
        switch (change.kind) {
          case 'equip':
            if (change.iconId === undefined) break;
            events.push({ ...base, action: 'EQUIP', iconId: change.iconId });
            break;
          case 'clear':
            // Steam 的删除按钮会立即停止当前角色，不能提前截断上一轮。
            events.push({ ...base, action: 'CLEAR' });
            break;
          case 'solo':
            events.push({ ...base, action: 'SOLO' });
            break;
          case 'unsolo':
            events.push({ ...base, action: 'UNSOLO' });
            break;
          case 'mute':
            events.push({ ...base, action: 'MUTE' });
            break;
          case 'unmute':
            events.push({ ...base, action: 'UNMUTE' });
            break;
          default:
            break;
        }
      }
    }
    // 该片段播完后触发游戏 bonus（编排里显式标记的卡片）
    const bonusClip = clipById(plan.snapshot, cycle.occurrence.clipId);
    if (bonusClip?.bonus) {
      events.push({
        id: `bonus|${cycle.occurrence.clipId}|${cycle.occurrence.repeatIndex}`,
        bar,
        beat: beatsPerBar,
        slotIndex: 0,
        action: 'BONUS',
      });
    }
  });

  return {
    title: project.title,
    versionId: project.versionId,
    // BPM 只是兼容元数据：Host 与 Guest 的时长/循环时钟都不再由它决定
    bpm: durationSec ? (60 * beatsPerBar) / durationSec : 120,
    beatsPerBar,
    totalBars: Math.max(1, plan.cycles.length),
    events,
  };
}
