import type { CyclePlan, LogicalPlan } from './cycle-compile.ts';
import type { ValidationIssue } from './cycle-project.ts';

export interface BonusCandidate {
  name: string;
  icons: number[];
  missing: number[];
  /** 相比普通一轮额外增加的实测秒数，未知时为 null。 */
  extraSec: number | null;
}

export interface BonusCycle {
  cycleIndex: number;
  clipId: string;
  repeatIndex: number;
  selected: boolean;
  status: 'unknown' | 'incomplete' | 'matched';
  candidates: BonusCandidate[];
  match: BonusCandidate | null;
}

export interface BonusReport {
  cycles: BonusCycle[];
  selectedCount: number;
  /** 只累加已选且可估时的轮次。 */
  extraSec: number;
  /** 已选但组合或时长无法确认的轮次。 */
  unknownCount: number;
  estimatedTotalSec: number | null;
}

// Steam V1 Alpha 实测。五个音色在场即可，过场净增包含回接等待。
const ALPHA_BONUSES = [
  { name: 'The Choir', icons: [1, 3, 7, 10, 14], extraSec: 16 },
  { name: 'The Sailor', icons: [9, 10, 13, 14, 19], extraSec: 16 },
  { name: 'Santa', icons: [0, 8, 12, 13, 15], extraSec: 16 },
];

function analyzeCycle(versionId: string, { occurrence, startStage }: CyclePlan, selected: boolean): BonusCycle {
  const { cycleIndex, clipId, repeatIndex } = occurrence;
  const position = { cycleIndex, clipId, repeatIndex, selected };
  if (versionId !== 'V1_Alpha') return { ...position, status: 'unknown', candidates: [], match: null };

  const present = new Set(startStage.map(slot => slot.iconId));
  const candidates = ALPHA_BONUSES.map(({ name, icons, extraSec }) => ({
    name, icons: [...icons], extraSec, missing: icons.filter(icon => !present.has(icon)),
  }));
  const match = candidates.find(candidate => !candidate.missing.length) ?? null;
  return { ...position, status: match ? 'matched' : 'incomplete', candidates, match };
}

/** 基于已展开并解析沿用的舞台分析。匹配不会自动勾选，演奏时仍由游戏确认是否就绪。 */
export function analyzeBonuses(plan: LogicalPlan): BonusReport {
  const { versionId, clips } = plan.snapshot;
  const selected = new Set(clips.filter(clip => clip.bonus).map(clip => clip.id));
  const cycles = plan.cycles.map(cycle => analyzeCycle(versionId, cycle, selected.has(cycle.occurrence.clipId)));
  let selectedCount = 0;
  let extraSec = 0;
  let unknownCount = 0;
  for (const cycle of cycles) {
    if (!cycle.selected) continue;
    selectedCount++;
    const seconds = cycle.match?.extraSec;
    if (seconds == null) unknownCount++;
    else extraSec += seconds;
  }
  const estimatedTotalSec = plan.durationSec === null || unknownCount > 0
    ? null
    : plan.totalCycles * plan.durationSec + extraSec;
  return { cycles, selectedCount, extraSec, unknownCount, estimatedTotalSec };
}

/** 只对作者已标记的轮次提示缺口，不阻止手动尝试。 */
export function selectedBonusWarning(versionId: string, cycle: CyclePlan): ValidationIssue | null {
  const result = analyzeCycle(versionId, cycle, true);
  if (result.status !== 'incomplete') return null;
  const closest = result.candidates.reduce((a, b) => a.missing.length <= b.missing.length ? a : b);
  const missing = closest.missing.map(id => `#${id}`).join('、');
  return {
    severity: 'warning',
    code: 'bonus-incomplete',
    message: `第 ${result.cycleIndex + 1} 轮（${cycle.occurrence.clipName}）已选 Bonus，但组合不完整。最接近的 ${closest.name} 还缺音色 ${missing}`,
    clipId: result.clipId,
    repeatIndex: result.repeatIndex,
  };
}
