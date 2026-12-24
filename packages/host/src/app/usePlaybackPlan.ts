import { useMemo } from 'react';
import {
  DEFAULT_DEVICE_CAPABILITIES, SIM_CAPABILITIES, analyzeBonuses, blockingIssues, compileComposition, planExecution,
  type CycleComposition,
} from '@ic/shared';

/** 切换选中片段时复用整曲编译结果，试听只检查所选的一轮。 */
export function usePlaybackPlan(
  project: CycleComposition,
  clipId: string | undefined,
  simulated: boolean,
  equipLeadBeats: number,
) {
  const capabilities = simulated ? SIM_CAPABILITIES : DEFAULT_DEVICE_CAPABILITIES;
  const plan = useMemo(() => compileComposition(project), [project]);
  const bonuses = useMemo(() => analyzeBonuses(plan), [plan]);
  const full = useMemo(() => planExecution(plan, capabilities, { equipLeadBeats }),
    [plan, capabilities, equipLeadBeats]);
  const single = useMemo(() => compileComposition(project, { clipId, maxCycles: 1 }), [project, clipId]);
  const issues = useMemo(() => {
    const startCycle = plan.cycles.findIndex(c => c.occurrence.clipId === clipId);
    const fromSelection = startCycle > 0 ? planExecution(plan, capabilities, { startCycle, equipLeadBeats }) : full;
    const once = planExecution(single, capabilities, { equipLeadBeats });
    const loop = planExecution(single, capabilities, { equipLeadBeats, loop: true });
    return {
      full: blockingIssues(full.issues)[0]?.message,
      arrange: blockingIssues(fromSelection.issues)[0]?.message,
      once: blockingIssues(once.issues)[0]?.message,
      loop: blockingIssues(loop.issues)[0]?.message,
    };
  }, [plan, clipId, full, single, capabilities, equipLeadBeats]);
  return { plan, bonuses, arrangeExecution: full, issues };
}
