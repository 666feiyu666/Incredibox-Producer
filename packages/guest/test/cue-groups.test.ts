import { expect, it } from 'vitest';
import { compileProject, emptyProject } from '@ic/shared';
import { groupCues } from '../src/cue-groups.ts';

it('跨槽换装的准备点早于 Bonus 时，先触发动画，恢复后使用原准备点', () => {
  const project = emptyProject({ totalBars: 2, events: [
    { id: 'bonus', action: 'BONUS', bar: 1, beat: 8, slotIndex: 0 },
    { id: 'move', action: 'EQUIP', bar: 2, beat: 1, slotIndex: 1, iconId: 0 },
    { id: 'effect', action: 'MUTE', bar: 1, beat: 7, slotIndex: 2 },
  ] });
  const cues = compileProject(project, { equipLeadBeats: 2 }).byFireBar.get(1)!;
  const prepareAt = new Map([[1, 790]]);
  const groups = groupCues(cues, new Set(), true, prepareAt);
  expect(groups.map(g => g.fraction)).toEqual([0.75, 0.875]);
  expect(groups[1]!.cues.map(c => c.id)).toEqual(['bonus', 'move']);
  const resumed = groupCues(cues, new Set(['effect', 'bonus']), true, prepareAt);
  expect(resumed).toMatchObject([{ fraction: 0.79, cues: [{ id: 'move' }] }]);
});
