/**
 * 循环片段作品的逻辑编译与设备执行规划（music-project.md「逻辑编译」/ game-control.md「时钟与设备规划」）。
 *
 * 分两步，故意不合并：
 *  1. `compileComposition` —— 纯逻辑：每个展开循环在哪些位置「应该听到什么」，
 *     以及每条派生指令的来源（clipId / repeatIndex / unit / slotIndex）。
 *  2. `planExecution` —— 设备：这些目标在当前真机能力下能不能做到（转场窗口、队列耗时、录制上限）。
 *
 * 还能把逻辑计划桥接成旧的 `CompositionProject`（一个展开循环 = 一个 bar、固定 8 拍），
 * 让旧的 Transport / Bridge 输入管线继续承担派发 —— 这只是协议换算尺度，不是音乐拍号。
 */

import {
  CYCLE_UNITS,
  blockingIssues,
  clipBoundaries,
  clipById,
  cloneComposition,
  evaluateClipAt,
  resolveClipIcons,
  silentTailUnits,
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
 * `EQUIP` 目标仍位于循环起点，是否提前执行由旧调度器的 equipLeadBeats 决定。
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

// ---------------------------------------------------------------------------
// 设备执行规划（game-control.md「时钟与设备规划」）
// ---------------------------------------------------------------------------

export interface DeviceCapabilities {
  /** 串行点击的预算（秒）。 */
  minActionIntervalSec: number;
  /** 旧音色 → 新音色替换所需的安全准备窗口（秒） */
  equipPrepWindowSec: number;
  /** 能否在目标边界之前提前准备音色（空位 → 新音色） */
  canPrepareAhead: boolean;
  /** 是否能从游戏观测实际舞台（false 时状态只能标 unknown） */
  observesStage: boolean;
  /** Steam 的删除即时生效，退场动画可以同时进行。 */
  immediateClear?: boolean;
}

/** 模拟器（确定性舞台）的能力假设 */
export const SIM_CAPABILITIES: DeviceCapabilities = {
  minActionIntervalSec: 0.02,
  equipPrepWindowSec: 0.12,
  canPrepareAhead: true,
  observesStage: true,
};

/** Steam V1 在可见窗口中的手势预算。退场只等一次，点击和拖动串行。 */
export const STEAM_EXIT_MS = 425;
export const STEAM_DRAG_SEC = 0.055;
// V1 清空最后一个角色会丢失相位。首次拖放约 0.18s 后起音，不能提前整拍。
export const STEAM_FIRST_DRAG_LEAD_SEC = 0.15;
export const DEFAULT_DEVICE_CAPABILITIES: DeviceCapabilities = {
  minActionIntervalSec: 0.025,
  equipPrepWindowSec: STEAM_EXIT_MS / 1000 + 0.025 + STEAM_DRAG_SEC,
  canPrepareAhead: true,
  observesStage: true,
  immediateClear: true,
};

export type TransitionKind = 'same' | 'clear' | 'prepare' | 'replace' | 'reuse';

export interface TransitionCheck {
  kind: TransitionKind;
  cycleIndex: number;
  clipId: string;
  repeatIndex: number;
  slotIndex: number;
  previousIconId: number | null;
  iconId: number | null;
  ok: boolean;
}

export interface ExecutionPlan {
  instructions: LogicalInstruction[];
  cycles: number;
  transitions: TransitionCheck[];
  /** 目标轮索引 → 上一轮可开始准备的位置，单位 0–1000。 */
  prepareAt: Map<number, number>;
  issues: ValidationIssue[];
  blocking: boolean;
  /** 计划覆盖的总时长（秒）；没有已确认参考时长时为 null */
  totalDurationSec: number | null;
}

export interface PlanExecutionOptions {
  /** 循环试听：尾→头转场按「本片段自己」检查 */
  loop?: boolean;
  mode?: 'preview' | 'arrange';
  equipLeadBeats?: number;
  startCycle?: number;
}

/**
 * 先检查，再执行。返回可定位到片段/轮次/位置的问题列表；
 * `blocking = true` 表示存在阻塞级问题，正式演奏必须被拒绝。
 */
export function planExecution(
  plan: LogicalPlan,
  capabilities: DeviceCapabilities = DEFAULT_DEVICE_CAPABILITIES,
  options: PlanExecutionOptions = {},
): ExecutionPlan {
  const issues: ValidationIssue[] = [...plan.issues];
  const transitions: TransitionCheck[] = [];
  const prepareAt = new Map<number, number>();
  const cycles = plan.cycles;
  const durationSec = plan.durationSec;

  const check = (
    kind: TransitionKind,
    cycle: CyclePlan,
    slotIndex: number,
    previousIconId: number | null,
    iconId: number | null,
    message: string | null,
    severity: 'error' | 'warning' = 'error',
  ) => {
    const ok = message === null;
    transitions.push({
      kind,
      cycleIndex: cycle.occurrence.cycleIndex,
      clipId: cycle.occurrence.clipId,
      repeatIndex: cycle.occurrence.repeatIndex,
      slotIndex,
      previousIconId,
      iconId,
      ok,
    });
    if (message !== null) {
      issues.push({
        severity,
        code: severity === 'error' ? 'transition-blocked' : 'transition-unverified',
        message,
        clipId: cycle.occurrence.clipId,
        repeatIndex: cycle.occurrence.repeatIndex,
        slotIndex,
        at: 0,
      });
    }
  };

  for (let index = 0; index < cycles.length; index += 1) {
    if (index <= (options.startCycle ?? 0) && !options.loop) continue;
    const next = cycles[index]!;
    const previousCycle = options.loop ? next : cycles[index - 1];
    if (!previousCycle) continue;
    const previousClip = clipById(plan.snapshot, previousCycle.occurrence.clipId);
    const previousEnd = previousCycle.points[previousCycle.points.length - 1]?.stage ?? previousCycle.startStage;
    const nextStart = next.startStage;
    let leadUnits = Math.max(0, Math.min(CYCLE_UNITS,
      Math.floor((options.equipLeadBeats ?? 1) * CYCLE_UNITS / LEGACY_BEATS_PER_CYCLE)));
    const prepSec = capabilities.equipPrepWindowSec;

    for (let slotIndex = 0; slotIndex < SLOT_COUNT; slotIndex += 1) {
      const before = previousEnd[slotIndex]?.iconId ?? null;
      const after = nextStart[slotIndex]?.iconId ?? null;
      if (before === after) {
        transitions.push({
          kind: 'same',
          cycleIndex: next.occurrence.cycleIndex,
          clipId: next.occurrence.clipId,
          repeatIndex: next.occurrence.repeatIndex,
          slotIndex,
          previousIconId: before,
          iconId: after,
          ok: true,
        });
        continue;
      }
      if (before !== null && after === null) {
        check('clear', next, slotIndex, before, after, null);
        continue;
      }
      if (before === null && after !== null) {
        check(
          'prepare',
          next,
          slotIndex,
          before,
          after,
          capabilities.canPrepareAhead
            ? null
            : `槽位 ${slotIndex + 1} 需要在循环头从空位装载音色 #${after}，但当前设备不支持提前准备`,
        );
        continue;
      }
      // 旧音色 → 新音色：必须有安全撤场/装载窗口，且不截短旧片段原本应响的尾部
      if (!previousClip) {
        check(
          'replace',
          next,
          slotIndex,
          before,
          after,
          `槽位 ${slotIndex + 1} 需要从 #${String(before)} 换成 #${String(after)}，但找不到上一轮片段内容`,
        );
        continue;
      }
      const tailUnits = silentTailUnits(previousClip, slotIndex, previousCycle.iconBase);
      if (durationSec === null) {
        check(
          'replace',
          next,
          slotIndex,
          before,
          after,
          `槽位 ${slotIndex + 1} 需要从 #${String(before)} 换成 #${String(after)}：循环时长未确认，无法验证安全准备窗口`,
          'warning',
        );
        continue;
      }
      if (capabilities.immediateClear) leadUnits = Math.min(leadUnits, tailUnits);
      const tailSec = (tailUnits / CYCLE_UNITS) * durationSec;
      check(
        'replace',
        next,
        slotIndex,
        before,
        after,
        tailSec + 1e-9 >= prepSec
          ? null
          : `槽位 ${slotIndex + 1} 在上一轮结尾只有 ${tailSec.toFixed(2)}s 静音窗口，` +
            `换装需要 ${prepSec.toFixed(2)}s：请给上一片段留出尾部静音，或把新音色放到空槽`,
      );
    }

    // 同一图标在角色退出动画结束后仍可能被占用。
    const previousIcons = iconBySlot(previousEnd);
    const nextIcons = iconBySlot(nextStart);
    for (const [iconId, slotIndex] of previousIcons) {
      const nextSlot = nextIcons.get(iconId);
      if (nextSlot !== undefined && nextSlot !== slotIndex) {
        check(
          'reuse',
          next,
          nextSlot,
          iconId,
          iconId,
          capabilities.canPrepareAhead && !capabilities.immediateClear
            ? null
            : `音色 #${iconId} 从槽位 ${slotIndex + 1} 移到 ${nextSlot + 1}：请先撤下，隔一轮再装载`,
        );
      }
    }

    if (capabilities.immediateClear && durationSec !== null && !options.loop) {
      const equips = next.boundaryChanges.filter(change => change.kind === 'equip');
      const replacements = equips.filter(change => previousEnd[change.slotIndex]?.iconId != null);
      const muted = equips.filter(change => !nextStart[change.slotIndex]?.audible);
      const leadSec = leadUnits * durationSec / CYCLE_UNITS;
      const required = (replacements.length ? STEAM_EXIT_MS / 1000 : 0) +
        (replacements.length + muted.length) * capabilities.minActionIntervalSec +
        equips.length * STEAM_DRAG_SEC;
      const restart = equips.length > 0 && previousEnd.every(s => s.iconId === null ||
        replacements.some(change => change.slotIndex === s.slotIndex));
      if (restart) {
        const exit = replacements.length ? STEAM_EXIT_MS / 1000 +
          replacements.length * capabilities.minActionIntervalSec : 0;
        leadUnits = Math.min(leadUnits, Math.floor((exit + STEAM_FIRST_DRAG_LEAD_SEC) / durationSec * CYCLE_UNITS));
        if (muted.length) {
          issues.push({ severity: 'error', code: 'cold-mute', clipId: next.occurrence.clipId,
            repeatIndex: next.occurrence.repeatIndex, at: 0, slotIndex: muted[0]!.slotIndex,
            message: '空场首次装载会在静音键启用前起音，请在上一轮保留一个静音角色，或从可听角色开始分轮装载' });
        }
      }
      if (equips.length) prepareAt.set(index, CYCLE_UNITS - leadUnits);
      if (required > leadSec + 1e-9 && !transitions.some(t => t.cycleIndex === index && !t.ok)) {
        issues.push({ severity: 'error', code: 'transition-blocked', clipId: next.occurrence.clipId,
          repeatIndex: next.occurrence.repeatIndex, at: 0,
          message: `换装预计需要 ${required.toFixed(2)}s，可用窗口只有 ${leadSec.toFixed(2)}s，请分轮换装` });
      }
    }

    // 循环内密集修饰：相邻两个点位之间的间隔不够串行执行
    if (durationSec !== null) {
      for (let p = 0; p < next.points.length - 1; p += 1) {
        const current = next.points[p]!;
        const following = next.points[p + 1]!;
        const requiredSec = current.changes.length * capabilities.minActionIntervalSec;
        const gapSec = ((following.unit - current.unit) / CYCLE_UNITS) * durationSec;
        if (current.changes.length > 0 && requiredSec > gapSec + 1e-9) {
          issues.push({
            severity: 'warning',
            code: 'dense-modifiers',
            message:
              `位置 ${current.unit}/1000 有 ${current.changes.length} 条操作需要 ${requiredSec.toFixed(2)}s，` +
              `但下一个修饰点在 ${following.unit}/1000（仅 ${gapSec.toFixed(2)}s）`,
            clipId: next.occurrence.clipId,
            repeatIndex: next.occurrence.repeatIndex,
            at: current.unit,
          });
        }
      }
    }
  }

  const totalDurationSec =
    durationSec === null ? null : plan.cycles.length * durationSec;

  return {
    instructions: plan.instructions,
    cycles: plan.cycles.length,
    transitions,
    prepareAt,
    issues,
    blocking: blockingIssues(issues).length > 0,
    totalDurationSec,
  };
}

function iconBySlot(stage: DesiredSlotState[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const slot of stage) {
    if (slot.iconId !== null) map.set(slot.iconId, slot.slotIndex);
  }
  return map;
}
