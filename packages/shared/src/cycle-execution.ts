import type { CyclePlan, LogicalInstruction, LogicalPlan } from './cycle-compile.ts';
import { CYCLE_UNITS, beatToUnits, blockingIssues, type ValidationIssue } from './cycle-project.ts';
import { beatsPerCycleFor } from './icons.ts';
import type { SlotStage } from './types.ts';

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
export const STEAM_DRAG_SEC = 0.03;
export const STEAM_RETRY_MS = 90;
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

/** 在场角色占用了目标槽或目标图标才需提前撤下。原位沿用和单纯清空的角色保留到轮头。 */
export function equipReleaseSlots(
  stage: readonly Pick<SlotStage, 'slotIndex' | 'iconId'>[],
  equips: readonly { slotIndex: number; iconId?: number | null }[],
): number[] {
  const releases: number[] = [];
  for (const slot of stage) {
    if (slot.iconId === null) continue;
    const conflict = equips.some(target => {
      if (target.iconId == null) return false;
      const sameSlot = target.slotIndex === slot.slotIndex;
      return sameSlot ? target.iconId !== slot.iconId : target.iconId === slot.iconId;
    });
    if (conflict) releases.push(slot.slotIndex);
  }
  return releases;
}

/** 全员换装分两批，留一名原角色维持相位，等新角色到位再换下。
 * 只有一两次拖放时可在游戏首次起音前完成，避免多等一次退场。 */
export function steamEquipBatches<T extends Pick<SlotStage, 'slotIndex' | 'iconId'>>(
  stage: readonly Pick<SlotStage, 'slotIndex' | 'iconId'>[],
  equips: T[],
): [T[]] | [T[], T[]] {
  if (equips.length < 3) return [equips];
  const occupied = stage.filter(s => s.iconId !== null);
  if (!occupied.length || equipReleaseSlots(stage, equips).length !== occupied.length) return [equips];

  // 优先保留不再复用的旧图标，这样第二批只需拖放一次。
  const anchor = occupied.find(s => !equips.some(e => e.iconId === s.iconId)) ?? occupied[0]!;
  const first = equips.filter(e => e.slotIndex !== anchor.slotIndex && e.iconId !== anchor.iconId);
  return [first, equips.filter(e => !first.includes(e))];
}

/** 从首个删除手势算起，退场动画并行，后排角色还需等待前面的点击。 */
export function steamExitSec(count: number, clickSec = DEFAULT_DEVICE_CAPABILITIES.minActionIntervalSec): number {
  return count > 0 ? STEAM_EXIT_MS / 1000 + (count - 1) * clickSec : 0;
}

/** 空场首次拖放会重启循环。靠近轮头开始拖放，给后续串行手势留出时间。 */
export function steamStartLeadSec(count: number): number {
  // 后续拖放可利用首音等待期，重复计算这段时间会让空轮提前结束。
  return count > 0 ? Math.max(STEAM_FIRST_DRAG_LEAD_SEC, count * STEAM_DRAG_SEC) : 0;
}

/** 轮头的七槽分类，搬移同时涉及替换时只记一次。 */
function classify(previous: CyclePlan, next: CyclePlan): TransitionCheck[] {
  const { cycleIndex, clipId, repeatIndex } = next.occurrence;
  return next.startStage.map(({ slotIndex, iconId }) => {
    const previousIconId = previous.startStage[slotIndex]!.iconId;
    let kind: TransitionKind;
    if (iconId === previousIconId) kind = 'same';
    else if (iconId === null) kind = 'clear';
    else if (previous.startStage.some(s => s.iconId === iconId)) kind = 'reuse';
    else kind = previousIconId === null ? 'prepare' : 'replace';
    return { kind, cycleIndex, clipId, repeatIndex, slotIndex, previousIconId, iconId, ok: true };
  });
}

/** 从已编译的效果边界取所有待撤角色共同的静音尾段，包含独奏造成的静音。 */
function silentTail(previous: CyclePlan, releases: number[]): number {
  let start = CYCLE_UNITS;
  for (let i = previous.points.length - 1; i >= 0; i--) {
    const point = previous.points[i]!;
    if (releases.some(slot => point.stage[slot]?.audible)) break;
    start = point.unit;
  }
  return CYCLE_UNITS - start;
}

// 允许一次额外拖放及约两次 15ms 轮询。旧图标在角色退场后还需约 414ms 才能复用。
const STEAM_MARGIN_SEC = STEAM_DRAG_SEC + 0.03;
const STEAM_ICON_RETURN_SEC = 0.425;

function planTransition(
  previous: CyclePlan,
  next: CyclePlan,
  changes: TransitionCheck[],
  device: DeviceCapabilities,
  duration: number | null,
  preferred: number,
  issues: ValidationIssue[],
): number | undefined {
  const equips = changes.filter(t => t.iconId !== null && t.kind !== 'same');
  const first = equips[0];
  if (!first) return;
  const { clipId, repeatIndex } = next.occurrence;
  const location = { clipId, repeatIndex, slotIndex: first.slotIndex, at: 0 };
  function block(message: string): undefined {
    for (const equip of equips) equip.ok = false;
    issues.push({ ...location, severity: 'error', code: 'transition-blocked', message });
  }
  if (!device.canPrepareAhead) {
    return block(`当前设备无法提前装载音色 #${first.iconId}`);
  }
  if (duration === null) {
    issues.push({ ...location, severity: 'warning', code: 'transition-unverified',
      message: '循环时长未确认，暂时无法估算换装时间' });
    return;
  }

  // 模拟器直接排队，Steam 需串行点击、等待并行退场和图标回位，再逐个拖放。
  let required = device.equipPrepWindowSec;
  let reserve = 0;
  if (device.immediateClear) {
    const releases = equipReleaseSlots(previous.startStage, equips);
    const batches = steamEquipBatches(previous.startStage, equips);
    const restart = batches.length === 1 && previous.startStage.every(s => s.iconId === null || releases.includes(s.slotIndex));
    const muted = equips.filter(t => !next.startStage[t.slotIndex]!.audible);
    const exit = releases.length
      ? steamExitSec(releases.length, device.minActionIntervalSec) + device.minActionIntervalSec : 0;
    const iconReturn = equips.some(t => t.kind === 'reuse') ? STEAM_ICON_RETURN_SEC : 0;
    const drag = equips.length * STEAM_DRAG_SEC + muted.length * device.minActionIntervalSec;
    required = exit + iconReturn + drag;
    reserve = STEAM_MARGIN_SEC;
    if (releases.length) {
      required = Math.max(required, device.equipPrepWindowSec);
      const tail = silentTail(previous, releases);
      if (tail > 0) preferred = Math.min(preferred, tail);
    }
    if (batches.length === 2) {
      // 分批只改变首选准备时间。第一批可能全是空槽，复用图标也可能只需等一次。
      const [firstBatch, lastBatch] = batches;
      if (equipReleaseSlots(previous.startStage, firstBatch).length) reserve += STEAM_EXIT_MS / 1000;
      if (firstBatch.some(t => t.kind === 'reuse') && lastBatch.some(t => t.kind === 'reuse')) {
        reserve += STEAM_ICON_RETURN_SEC;
      }
      // 首批延迟会挤占最后一人的退场时间，为每批留出一次读取稳定状态后补拖的机会。
      reserve += STEAM_MARGIN_SEC + batches.length * STEAM_RETRY_MS / 1000;
    }
    if (restart) {
      // 空台首次拖放位置由实际角色数决定。涉及退场时，Guest 仍会等到轮头附近再拖入。
      const start = steamStartLeadSec(equips.length);
      if (releases.length) reserve += Math.max(0, start - drag);
      else preferred = Math.round(start * CYCLE_UNITS / duration);
      if (muted.length) {
        issues.push({ ...location, slotIndex: muted[0]!.slotIndex, severity: 'warning', code: 'cold-mute',
          message: '空场首次装载可能在静音键启用前短暂出声。需要无声过渡时可保留一个静音角色' });
      }
    }
  }

  if (required > duration + 1e-9) {
    return block(`换装预计需要 ${required.toFixed(2)}s，超过整轮时长 ${duration.toFixed(2)}s，请分轮换装`);
  }
  // 允许追加的补拖和轮询时间只能影响提前量，不应单独阻止起播。
  const budget = Math.ceil((required + reserve) * CYCLE_UNITS / duration);
  return Math.max(0, CYCLE_UNITS - Math.max(preferred, budget));
}

function checkDensity(cycle: CyclePlan, duration: number, device: DeviceCapabilities, issues: ValidationIssue[]) {
  const { clipId, repeatIndex } = cycle.occurrence;
  for (let i = 1; i < cycle.points.length; i++) {
    const point = cycle.points[i - 1]!;
    const next = cycle.points[i]!;
    // 装载由上一轮或预热处理，不占轮头的即时开关时间。
    const count = point.changes.filter(c => c.kind !== 'equip').length;
    const required = count * device.minActionIntervalSec;
    const gap = (next.unit - point.unit) * duration / CYCLE_UNITS;
    if (required > gap + 1e-9) {
      issues.push({
        severity: 'warning', code: 'dense-modifiers', clipId, repeatIndex, at: point.unit,
        message: `位置 ${point.unit}/${CYCLE_UNITS} 有 ${count} 条操作需要 ${required.toFixed(3)}s，` +
          `到下一处变化只有 ${gap.toFixed(3)}s`,
      });
    }
  }
}

/** 只派生执行时序和设备诊断，保留作品、效果区间和逻辑指令。 */
export function planExecution(
  plan: LogicalPlan,
  capabilities: DeviceCapabilities = DEFAULT_DEVICE_CAPABILITIES,
  options: PlanExecutionOptions = {},
): ExecutionPlan {
  const { cycles, durationSec } = plan;
  const issues = [...plan.issues];
  const transitions: TransitionCheck[] = [];
  const prepareAt = new Map<number, number>();
  const beats = beatsPerCycleFor(plan.snapshot.versionId);
  const lead = options.equipLeadBeats ?? 1;
  const preferred = beatToUnits(Number.isFinite(lead) ? lead : 1, beats);
  const start = Math.max(0, Math.trunc(options.startCycle ?? 0));
  for (let index = start; index < cycles.length; index++) {
    const next = cycles[index]!;
    if (durationSec !== null) checkDensity(next, durationSec, capabilities, issues);
    // 起播轮单独预热。单片段循环试听时，每一轮沿用同样的阵容。
    if (index === start && !options.loop) continue;
    const previous = options.loop ? next : cycles[index - 1]!;
    const changes = classify(previous, next);
    const unit = planTransition(previous, next, changes, capabilities, durationSec, preferred, issues);
    if (unit !== undefined) prepareAt.set(index, unit);
    transitions.push(...changes);
  }
  return {
    instructions: plan.instructions,
    cycles: cycles.length,
    transitions,
    prepareAt,
    issues,
    blocking: blockingIssues(issues).length > 0,
    totalDurationSec: durationSec === null ? null : cycles.length * durationSec,
  };
}
