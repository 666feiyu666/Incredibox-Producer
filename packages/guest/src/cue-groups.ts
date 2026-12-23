import { CYCLE_UNITS, type CompiledCue } from '@ic/shared';

export interface CueGroup {
  fraction: number;
  cues: CompiledCue[];
  scheduled: boolean;
}

/** 换装可早于默认派发点。Bonus 依赖当前阵容，等动画结束再按原计划重建分组。 */
export function groupCues(
  cues: readonly CompiledCue[],
  fired: ReadonlySet<string>,
  hasSnapshot: boolean,
  prepareAt?: ReadonlyMap<number, number>,
): CueGroup[] {
  const bonus = cues.find(c => c.action === 'BONUS' && !fired.has(c.id));
  const groups = new Map<number, CueGroup>();
  for (const cue of cues) {
    if (fired.has(cue.id) || (hasSnapshot && !cue.preEquip && cue.fireFraction === 0)) continue;
    const unit = cue.preEquip ? prepareAt?.get(cue.bar - 1) : undefined;
    let fraction = unit === undefined ? cue.fireFraction : unit / CYCLE_UNITS;
    if (hasSnapshot && cue.preEquip && bonus) fraction = Math.max(fraction, bonus.fireFraction);
    const key = Math.round(fraction * 100000);
    let group = groups.get(key);
    if (!group) {
      group = { fraction, cues: [], scheduled: false };
      groups.set(key, group);
    }
    if (cue === bonus) group.cues.unshift(cue);
    else group.cues.push(cue);
  }
  return [...groups.values()].sort((a, b) => a.fraction - b.fraction);
}
