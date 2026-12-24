import { describe, expect, it } from 'vitest';
import {
  analyzeBonuses,
  compileComposition,
  emptyClip,
  emptyComposition,
  parseComposition,
  placeSlotIcon,
  planExecution,
  planToLegacyProject,
  serializeComposition,
  setRepeatBonus,
  setSlotMode,
  type CycleClip,
} from '../src/index.ts';

function stage(id: string, icons: number[], repeat = 1): CycleClip {
  const clip = emptyClip(id, id);
  clip.repeat = repeat;
  icons.forEach((iconId, index) => Object.assign(clip.slots[index]!, { mode: 'set', iconId }));
  return clip;
}

function alpha(...clips: CycleClip[]) {
  return emptyComposition({
    versionId: 'V1_Alpha',
    timing: { referenceDurationSec: 5.333, confirmed: true, source: 'manual' },
    clips,
  });
}

describe('逐轮 Bonus 检测', () => {
  it('补齐最后一个音色后识别 The Choir，交换、静音、独奏和额外角色均不影响匹配', () => {
    const clip = stage('a', [1, 3, 7, 10, 2, 4]);
    clip.slots[0]!.muteRanges = [{ start: 0, end: 1000 }];
    clip.soloRanges = [{ start: 0, end: 1000, slotIndex: 4 }];
    const project = alpha(clip);
    const incomplete = compileComposition(project);
    expect(incomplete.issues).not.toContainEqual(expect.objectContaining({ code: 'bonus-incomplete' }));
    expect(analyzeBonuses(incomplete).cycles[0]).toMatchObject({
      status: 'incomplete', selected: false, match: null,
      candidates: expect.arrayContaining([expect.objectContaining({ name: 'The Choir', missing: [14] })]),
    });
    const filled = setSlotMode(project, 'a', 6, 'set', 14).composition;
    const swapped = placeSlotIcon(filled, 'a', 0, 14).composition;
    for (const draft of [filled, swapped]) {
      const plan = compileComposition(draft);
      const report = analyzeBonuses(plan);
      expect(report.cycles[0]).toMatchObject({
        status: 'matched', selected: false, match: { name: 'The Choir', icons: [1, 3, 7, 10, 14], missing: [] },
      });
      expect(report).toMatchObject({ selectedCount: 0, extraSec: 0, unknownCount: 0, estimatedTotalSec: 5.333 });
      expect(planToLegacyProject(plan, draft).events.some(e => e.action === 'BONUS')).toBe(false);
    }
  });

  it('三组均按每次标记估算净增时长，读取编译快照、单片段试听仅统计展开范围', () => {
    const project = alpha(stage('a', [1, 3, 7, 10, 14]), stage('b', [9, 10, 13, 14, 19], 2), stage('c', [0, 8, 12, 13, 15]));
    for (const clip of project.clips) clip.bonus = true;
    const plan = compileComposition(project);
    const preview = compileComposition(project, { clipId: 'b', maxCycles: 1 });
    project.clips[0]!.bonus = false;
    const report = analyzeBonuses(plan);
    expect(report.cycles.map(cycle => cycle.match?.name)).toEqual(['The Choir', 'The Sailor', 'The Sailor', 'Santa']);
    expect(report).toMatchObject({ selectedCount: 4, extraSec: 64, unknownCount: 0, estimatedTotalSec: 4 * 5.333 + 64 });
    expect(analyzeBonuses(preview)).toMatchObject({ selectedCount: 1, extraSec: 16, estimatedTotalSec: 5.333 + 16 });
  });

  it('沿用来源改变后逐次提醒缺失音色，不阻塞、不修改原选择和旧事件', () => {
    const inherited = stage('沿用', [], 2);
    inherited.bonus = true;
    const project = alpha(stage('来源', [1, 3, 7, 10, 14]), inherited);
    expect(analyzeBonuses(compileComposition(project)).selectedCount).toBe(2);
    const preview = compileComposition(project, { clipId: '沿用' });
    expect(analyzeBonuses(preview).cycles.every(c => c.match?.name === 'The Choir')).toBe(true);
    const changed = setSlotMode(project, '来源', 2, 'clear').composition;
    const plan = compileComposition(changed);
    const warnings = plan.issues.filter(issue => issue.code === 'bonus-incomplete');
    expect(warnings).toHaveLength(2);
    warnings.forEach((warning, index) => {
      expect(warning).toMatchObject({ severity: 'warning', clipId: '沿用', repeatIndex: index });
      expect(warning.message).toContain('第 ' + (index + 2) + ' 轮');
      expect(warning.message).toContain('The Choir 还缺音色 #7');
    });
    expect(planExecution(plan).blocking).toBe(false);
    expect(planToLegacyProject(plan, changed).events.filter(e => e.action === 'BONUS').map(e => e.bar)).toEqual([2, 3]);
    expect(analyzeBonuses(plan)).toMatchObject({ selectedCount: 2, unknownCount: 2, estimatedTotalSec: null });
  });

  it('只汇总可估时部分，循环时长未确认时也不推算总长', () => {
    const project = alpha(stage('a', [1, 3, 7, 10, 14]), stage('b', [2]));
    for (const clip of project.clips) clip.bonus = true;
    expect(analyzeBonuses(compileComposition(project))).toMatchObject({
      selectedCount: 2, extraSec: 16, unknownCount: 1, estimatedTotalSec: null,
    });
    project.timing.confirmed = false;
    project.clips[1]!.bonus = false;
    expect(analyzeBonuses(compileComposition(project))).toMatchObject({
      selectedCount: 1, extraSec: 16, unknownCount: 0, estimatedTotalSec: null,
    });
  });

  it('无版本资料时仍能手动选择，不把相同图标误认成 V1，也不给不完整警告', () => {
    const project = alpha(stage('a', [1, 3, 7, 10, 14]));
    project.versionId = 'SIM_Test';
    const plan = compileComposition(setRepeatBonus(project, 'a', 0, true));
    expect(plan.issues).not.toContainEqual(expect.objectContaining({ code: 'bonus-incomplete' }));
    expect(analyzeBonuses(plan)).toMatchObject({
      cycles: [{ clipId: 'a', selected: true, status: 'unknown', candidates: [], match: null }],
      selectedCount: 1, extraSec: 0, unknownCount: 1, estimatedTotalSec: null,
    });
    expect(analyzeBonuses(compileComposition(project)).estimatedTotalSec).toBe(5.333);
  });
});

describe('单次重复的 Bonus 选择', () => {
  it('重复四轮只标记第四轮，序列化往返后效果和指令轮次保留', () => {
    const clip = stage('a', [1, 3, 7, 10, 14], 4);
    clip.slots[0]!.muteRanges = [{ start: 200, end: 300 }];
    clip.soloRanges = [{ start: 400, end: 600, slotIndex: 1 }];
    const project = alpha(clip);
    const next = setRepeatBonus(project, 'a', 3, true);
    expect(project.clips).toHaveLength(1);
    expect(clip).toMatchObject({ repeat: 4, bonus: false });
    expect(new Set(next.clips.map(c => c.id)).size).toBe(4);
    expect(next.clips.map(c => c.bonus)).toEqual([false, false, false, true]);
    const parsed = parseComposition(JSON.parse(serializeComposition(next)));
    if (!parsed.ok) throw new Error(parsed.message);
    const plan = compileComposition(parsed.project);
    expect(plan.cycles.map(c => c.points)).toEqual(compileComposition(project).cycles.map(c => c.points));
    expect(planToLegacyProject(plan, parsed.project).events.filter(e => e.action === 'BONUS').map(e => e.bar)).toEqual([4]);
  });

  it('取消中间一轮保留相邻片段和其他选择，无变化和越界时不展开', () => {
    const repeated = stage('b', [], 3);
    repeated.bonus = true;
    const project = alpha(stage('a', [1, 3, 7, 10, 14]), repeated, stage('c', []));
    expect(setRepeatBonus(project, 'b', 1, true)).toBe(project);
    for (const index of [-1, 0.5, 3, NaN]) expect(setRepeatBonus(project, 'b', index, false)).toBe(project);
    expect(setRepeatBonus(project, '缺失', 0, true)).toBe(project);
    const next = setRepeatBonus(project, 'b', 1, false);
    expect(next.clips.map(c => c.name)).toEqual(['a', 'b·1', 'b·2', 'b·3', 'c']);
    expect(analyzeBonuses(compileComposition(next)).cycles.map(c => c.selected)).toEqual([false, true, false, true, false]);
  });
});
