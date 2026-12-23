import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEVICE_CAPABILITIES,
  MAX_CLIP_REPEAT,
  MAX_TOTAL_CYCLES,
  expandClipRepeats,
  SIM_CAPABILITIES,
  compileComposition,
  expandRepeats,
  equipReleaseSlots,
  steamStartLeadSec,
  parseInstructionId,
  planExecution,
  planToLegacyProject,
  setSlotMuteRanges,
  emptyClip,
  emptyComposition,
  type CycleClip,
  type CycleComposition,
  type StageChange,
} from '../src/index.ts';

function clipWith(
  icons: Array<[number, number]>,
  options: {
    mutes?: Record<number, { start: number; end: number }[]>;
    repeat?: number;
    id?: string;
    name?: string;
  } = {},
): CycleClip {
  const clip = emptyClip(options.name ?? '片段', options.id ?? 'clip-a');
  clip.repeat = options.repeat ?? 1;
  // 夹具沿用「绝对快照」语义：没点名的槽位一律撤下（要测「沿用」时显式设置 mode）
  for (const slot of clip.slots) slot.mode = 'clear';
  for (const [slotIndex, iconId] of icons) {
    const slot = clip.slots.find((s) => s.slotIndex === slotIndex)!;
    slot.mode = 'set';
    slot.iconId = iconId;
  }
  for (const [slotIndex, ranges] of Object.entries(options.mutes ?? {})) {
    clip.slots.find((s) => s.slotIndex === Number(slotIndex))!.muteRanges = ranges;
  }
  return clip;
}

/** 把指定槽位改成「沿用上一轮」（夹具默认是「撤下」） */
function holdSlots(clip: CycleClip, ...slotIndexes: number[]): CycleClip {
  for (const slotIndex of slotIndexes) {
    clip.slots.find((s) => s.slotIndex === slotIndex)!.mode = 'hold';
  }
  return clip;
}

function composition(clips: CycleClip[], durationSec: number | null = 8): CycleComposition {
  return emptyComposition({
    title: '编译测试',
    versionId: 'SIM_Test',
    timing:
      durationSec === null
        ? { referenceDurationSec: null, source: 'unknown', confirmed: false }
        : { referenceDurationSec: durationSec, source: 'manual', confirmed: true },
    clips,
  });
}

function changeLabels(changes: StageChange[]): string[] {
  return changes.map((c) => `${c.kind}${c.slotIndex}${c.iconId === undefined ? '' : `#${c.iconId}`}`).sort();
}

/** 最小验收作品：A(repeat 2) → B → C，8 秒循环 */
function acceptanceProject(): CycleComposition {
  const a = clipWith([[0, 0], [1, 2]], { id: 'a', name: 'A', repeat: 2 });
  const b = clipWith([[0, 0], [1, 2], [2, 10]], {
    id: 'b',
    name: 'B',
    mutes: { 2: [{ start: 0, end: 500 }], 0: [{ start: 750, end: 1000 }] },
  });
  const c = emptyClip('C', 'c');
  // C 是「全空片段」：七个槽位显式撤下，否则新建槽位默认「沿用上一轮」
  for (const slot of c.slots) slot.mode = 'clear';
  return composition([a, b, c]);
}

describe('展开与总时长', () => {
  it('A(2) B(1) C(1) 展开为四轮 32 秒', () => {
    const project = acceptanceProject();
    const plan = compileComposition(project);
    expect(plan.cycles).toHaveLength(4);
    expect(expandRepeats(project).map((o) => o.clipId)).toEqual(['a', 'a', 'b', 'c']);
    const execution = planExecution(plan, SIM_CAPABILITIES);
    expect(execution.totalDurationSec).toBe(32);
  });

  it('只展开指定片段时只保留该片段的第一轮（循环试听）', () => {
    const project = acceptanceProject();
    const plan = compileComposition(project, { clipId: 'b', maxCycles: 1 });
    expect(plan.cycles).toHaveLength(1);
    expect(plan.cycles[0]!.occurrence.clipId).toBe('b');
  });

  it('异常重复次数仍报告错误，前置推演和整曲编译不会按异常值分配内存', () => {
    const a = clipWith([[1, 0]], { id: 'a', repeat: 1e9 });
    const b = emptyClip('沿用', 'b');
    const project = composition([a, b]);
    const result = compileComposition(project);
    expect(planExecution(result).blocking).toBe(true);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'clip-repeat', clipId: 'a' }));
    expect(result.totalCycles).toBe(MAX_CLIP_REPEAT + 1);
    expect(compileComposition(project, { clipId: 'b' }).cycles[0]?.startStage[1]?.iconId).toBe(0);
    expect(expandClipRepeats(project, 'a')).toBeNull();
    expect(a.repeat).toBe(1e9);
  });

  it('总轮数超限时限制诊断工作量，保留已有的阻塞提示', () => {
    const project = composition(Array.from({ length: MAX_TOTAL_CYCLES / MAX_CLIP_REPEAT + 1 },
      (_, i) => clipWith([], { id: String(i), repeat: MAX_CLIP_REPEAT })));
    const plan = compileComposition(project);
    expect(plan.totalCycles).toBe(MAX_TOTAL_CYCLES);
    expect(plan.issues).toContainEqual(expect.objectContaining({ code: 'cycles-overflow' }));
    expect(planExecution(plan).blocking).toBe(true);
  });

  it('旧事件映射保留每轮 Bonus，空白变化轮和带效果轮的指令顺序一致', () => {
    const first = clipWith([[0, 0]], { id: 'intro', repeat: 2 });
    first.bonus = true;
    const last = clipWith([[1, 2]], { id: 'next', mutes: { 1: [{ start: 250, end: 500 }] } });
    const project = composition([first, last]);
    const plan = compileComposition(project);
    const legacy = planToLegacyProject(plan, project);
    expect(legacy.events.map(e => [e.bar, e.beat, e.action])).toEqual([
      [1, 1, 'EQUIP'], [1, 8, 'BONUS'], [2, 8, 'BONUS'],
      [3, 1, 'CLEAR'], [3, 1, 'EQUIP'], [3, 3, 'MUTE'], [3, 5, 'UNMUTE'],
    ]);
    expect(legacy.events.filter(e => e.action !== 'BONUS').map(e => e.id)).toEqual(plan.instructions.map(i => i.id));
    expect(legacy.events[0]?.iconId).toBe(0);
  });

  it('全空片段仍编译出一轮边界（保留时长）', () => {
    const project = composition([emptyClip('C', 'c')]);
    const plan = compileComposition(project);
    expect(plan.cycles).toHaveLength(1);
    expect(plan.cycles[0]!.points).toHaveLength(1);
    expect(plan.cycles[0]!.boundaryChanges).toEqual([]);
    expect(planExecution(plan, SIM_CAPABILITIES).totalDurationSec).toBe(8);
  });
});

describe('边界复位与差量', () => {
  it('同一片段重复时不在每轮重新换装', () => {
    const project = composition([clipWith([[0, 0], [1, 2]], { repeat: 3, id: 'a' })]);
    const plan = compileComposition(project);
    expect(plan.cycles).toHaveLength(3);
    expect(changeLabels(plan.cycles[0]!.boundaryChanges)).toEqual(['equip0#0', 'equip1#2']);
    expect(changeLabels(plan.cycles[1]!.boundaryChanges)).toEqual([]);
    expect(changeLabels(plan.cycles[2]!.boundaryChanges)).toEqual([]);
    // 每轮起点都是完整状态，而不是「相对上一轮」的推测
    expect(plan.cycles[2]!.startStage[0]).toMatchObject({ iconId: 0, muted: false, audible: true });
  });

  it('后半静音的片段重复三轮，每轮前半都响', () => {
    const half = clipWith([[0, 0]], { mutes: { 0: [{ start: 500, end: 1000 }] }, repeat: 3, id: 'a' });
    const plan = compileComposition(composition([half]));
    expect(plan.cycles).toHaveLength(3);
    plan.cycles.forEach((cycle, index) => {
      const first = cycle.points[0]!;
      expect(first.stage[0]).toMatchObject({ muted: false, audible: true });
      // 第 1 轮换装；之后每轮显式解除上一轮尾部留下的静音，而不是「假设上一轮解除成功了」
      expect(changeLabels(first.changes)).toEqual(index === 0 ? ['equip0#0'] : ['unmute0']);
      // 每轮都要在中点重新静音，绝不依赖上一轮是否成功解除静音
      const mid = cycle.points.find((p) => p.unit === 500)!;
      expect(changeLabels(mid.changes)).toEqual(['mute0']);
    });
  });

  it('B 的尾部静音不影响下一轮自己的起点状态', () => {
    const project = acceptanceProject();
    const plan = compileComposition(project);
    const b = plan.cycles[2]!;
    const c = plan.cycles[3]!;
    expect(b.points.map((p) => p.unit)).toEqual([0, 500, 750]);
    // B 结束在「槽位 0 静音」；C 空场起点是清的，但不产生多余的瞬时解除静音
    expect(changeLabels(c.boundaryChanges)).toEqual(['clear0', 'clear1', 'clear2']);
  });

  it('同一时刻结束一个区间并开始另一个区间：一次最终状态，没有多余解除', () => {
    const project = composition([
      clipWith([[0, 0], [1, 2]], {
        mutes: { 0: [{ start: 0, end: 500 }], 1: [{ start: 500, end: 1000 }] },
        id: 'a',
      }),
    ]);
    const plan = compileComposition(project);
    const point = plan.cycles[0]!.points.find((p) => p.unit === 500)!;
    expect(changeLabels(point.changes)).toEqual(['mute1', 'unmute0']);
    expect(point.stage[0]).toMatchObject({ muted: false, audible: true });
    expect(point.stage[1]).toMatchObject({ muted: true, audible: false });
  });
});

describe('来源映射与指令 ID', () => {
  it('每条指令都能定位回片段 / 轮次 / 位置 / 槽位', () => {
    const project = acceptanceProject();
    const plan = compileComposition(project);
    const mute = plan.instructions.find((i) => i.cycleIndex === 2 && i.unit === 750 && i.kind === 'mute')!;
    expect(parseInstructionId(mute.id)).toMatchObject({
      clipId: 'b',
      repeatIndex: 0,
      cycleIndex: 2,
      unit: 750,
      slotIndex: 0,
      kind: 'mute',
    });
  });

  it('指令 ID 对同一快照稳定（不随机生成）', () => {
    const project = acceptanceProject();
    const first = compileComposition(project).instructions.map((i) => i.id);
    const second = compileComposition(project).instructions.map((i) => i.id);
    expect(second).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
  });
});

describe('槽位三态：沿用 / 指定 / 撤下', () => {
  /** A 舞台是 S0=#0、S1=#2；B 只把 S0 换成 #5，其余槽位在夹具里是「撤下」 */
  function inheritProject(): CycleComposition {
    const a = clipWith([[0, 0], [1, 2]], { id: 'a', name: 'A' });
    const b = clipWith([[0, 5]], { id: 'b', name: 'B' });
    return composition([a, b]);
  }

  it('没撤换的槽位沿用上一轮，不产生多余的 clear', () => {
    const project = inheritProject();
    holdSlots(project.clips[1]!, 1);
    const plan = compileComposition(project);
    const b = plan.cycles[1]!;
    expect(b.startStage[1]).toMatchObject({ iconId: 2, audible: true, muted: false });
    expect(changeLabels(b.boundaryChanges)).toEqual(['equip0#5']);
  });

  it('显式撤下才清空槽位', () => {
    const plan = compileComposition(inheritProject());
    const b = plan.cycles[1]!;
    expect(b.startStage[1]).toMatchObject({ iconId: null, audible: false });
    expect(changeLabels(b.boundaryChanges)).toContain('clear1');
  });

  it('单独试听某卡片时先推演前面的卡片，听到的与整曲一致', () => {
    const project = inheritProject();
    holdSlots(project.clips[1]!, 1);
    const trial = compileComposition(project, { clipId: 'b', maxCycles: 1 });
    expect(trial.cycles).toHaveLength(1);
    expect(trial.cycles[0]!.occurrence.clipId).toBe('b');
    expect(trial.cycles[0]!.iconBase[1]).toBe(2);
    expect(trial.cycles[0]!.startStage[1]).toMatchObject({ iconId: 2, audible: true });

    // 关掉前置推演就退化成「没有上一轮」：用于对比与排障
    const bare = compileComposition(project, { clipId: 'b', maxCycles: 1, precedingContext: false });
    expect(bare.cycles[0]!.startStage[1]?.iconId).toBeNull();
  });

  it('沿用与指定音色撞车会在编译期报出来', () => {
    const a = clipWith([[0, 3]], { id: 'a', name: 'A' });
    const b = holdSlots(clipWith([[2, 3]], { id: 'b', name: 'B' }), 0);
    const plan = compileComposition(composition([a, b]));
    expect(plan.issues.some((i) => i.code === 'icon-conflict-inherited')).toBe(true);
  });

  it('沿用槽位上的静音区间作用于继承来的音色', () => {
    const a = clipWith([[0, 0], [1, 2]], { id: 'a', name: 'A' });
    const b = holdSlots(clipWith([], { id: 'b', name: 'B', mutes: { 1: [{ start: 0, end: 500 }] } }), 0, 1);
    const plan = compileComposition(composition([a, b]));
    const start = plan.cycles[1]!.startStage[1]!;
    expect(start).toMatchObject({ iconId: 2, muted: true, audible: false });
    const boundary = plan.cycles[1]!.points.find((p) => p.unit === 500)!;
    expect(boundary.stage[1]).toMatchObject({ iconId: 2, muted: false, audible: true });
  });

  it('第一张卡片全部沿用：没有上一轮，等同于空舞台', () => {
    const plan = compileComposition(composition([emptyClip('沿用', 'h')]));
    expect(plan.cycles[0]!.startStage.every((s) => s.iconId === null)).toBe(true);
    expect(plan.cycles[0]!.boundaryChanges).toEqual([]);
  });
});

describe('旧事件管线桥接', () => {
  it('一个展开循环 = 一个 bar，u 换算成 8 拍尺度', () => {
    const project = acceptanceProject();
    const plan = compileComposition(project);
    const legacy = planToLegacyProject(plan, project);
    expect(legacy.totalBars).toBe(4);
    expect(legacy.beatsPerBar).toBe(8);
    expect(legacy.bpm).toBeCloseTo(60, 6);
    const muteSlot0Tail = legacy.events.find(
      (e) => e.bar === 3 && e.action === 'MUTE' && e.slotIndex === 0 && e.beat === 7,
    )!;
    expect(muteSlot0Tail.beat).toBeCloseTo(7, 6);
    // u=1000 不生成「下一轮之前解除静音」的独立事件
    expect(legacy.events.some((e) => e.beat >= 9)).toBe(false);
    expect(legacy.events.find(e => e.action === 'CLEAR' && e.slotIndex === 2)).toMatchObject({ bar: 4, beat: 1 });
  });
});

describe('设备执行规划（先检查再执行）', () => {
  it.each([SIM_CAPABILITIES, DEFAULT_DEVICE_CAPABILITIES])('同槽直接换音色，无需给上一轮补静音', device => {
    const p = clipWith([[0, 0]], { id: 'p' });
    const q = clipWith([[0, 3]], { id: 'q' });
    const plan = compileComposition(composition([p, q]));
    const before = structuredClone(plan);
    const execution = planExecution(plan, device);
    expect(execution.blocking).toBe(false);
    expect(execution.transitions).toContainEqual(expect.objectContaining({ kind: 'replace', ok: true }));
    expect(execution.prepareAt.get(1)).toBeLessThan(1000);
    expect(plan).toEqual(before);
    expect(p.slots[0]!.muteRanges).toEqual([]);
  });

  it('给上一片段留出尾部静音后即可执行', () => {
    const p = clipWith([[0, 0]], { mutes: { 0: [{ start: 750, end: 1000 }] }, id: 'p', name: 'P' });
    const q = clipWith([[0, 3]], { id: 'q', name: 'Q' });
    const execution = planExecution(compileComposition(composition([p, q])), SIM_CAPABILITIES);
    expect(execution.issues.some((i) => i.code === 'transition-blocked')).toBe(false);
    const replace = execution.transitions.find((t) => t.kind === 'replace' && t.slotIndex === 0);
    expect(replace?.ok).toBe(true);
  });

  it('同一音色跨槽位搬移在支持提前准备时可执行', () => {
    const p = clipWith([[0, 0]], { id: 'p' });
    const q = clipWith([[1, 0]], { id: 'q' });
    const execution = planExecution(compileComposition(composition([p, q])), SIM_CAPABILITIES);
    expect(execution.blocking).toBe(false);
    const reuse = execution.transitions.find((t) => t.kind === 'reuse');
    expect(reuse?.ok).toBe(true);
  });

  it('设备不支持提前准备时跨槽位搬移阻塞', () => {
    const p = clipWith([[0, 0]], { id: 'p' });
    const q = clipWith([[1, 0]], { id: 'q' });
    const noPrepare = { ...SIM_CAPABILITIES, canPrepareAhead: false };
    const execution = planExecution(compileComposition(composition([p, q])), noPrepare);
    expect(execution.blocking).toBe(true);
    expect(execution.issues.some((i) => i.code === 'transition-blocked' && /音色 #0/.test(i.message))).toBe(true);
  });

  it('同音色跨轮保持装载：没有多余换装指令', () => {
    const project = composition([clipWith([[0, 0], [1, 2]], { repeat: 3, id: 'a' })]);
    const plan = compileComposition(project);
    const execution = planExecution(plan, SIM_CAPABILITIES);
    expect(execution.transitions.every((t) => t.kind === 'same')).toBe(true);
    expect(plan.instructions.filter((i) => i.kind === 'equip')).toHaveLength(2);
  });

  it('循环时长未确认时转场只能给出 warning', () => {
    const p = clipWith([[0, 0]], { id: 'p' });
    const q = clipWith([[0, 3]], { id: 'q' });
    const execution = planExecution(compileComposition(composition([p, q], null)), DEFAULT_DEVICE_CAPABILITIES);
    expect(execution.issues.some((i) => i.code === 'transition-unverified')).toBe(true);
  });

  it('循环试听把尾→头转场按片段自己检查', () => {
    const a = clipWith([[0, 0]], { id: 'a' });
    const loopPlan = compileComposition(composition([a]), { clipId: 'a', maxCycles: 1 });
    const execution = planExecution(loopPlan, SIM_CAPABILITIES, { loop: true });
    expect(execution.transitions.every((t) => t.kind === 'same')).toBe(true);
  });

  it('编辑后残留问题不会改变已编译计划（快照不可变）', () => {
    const project = acceptanceProject();
    const plan = compileComposition(project);
    const edited = setSlotMuteRanges(project, 'b', 0, [{ start: 0, end: 1000 }]).composition;
    expect(edited.clips[1]!.slots[0]!.muteRanges).toEqual([{ start: 0, end: 1000 }]);
    expect(plan.snapshot.clips[1]!.slots[0]!.muteRanges).toEqual([{ start: 750, end: 1000 }]);
  });
});

describe('独奏编译', () => {
  it('独奏区间产生 SOLO → UNSOLO 指令', () => {
    const clip = clipWith([[0, 0], [1, 2]]);
    clip.soloRanges = [{ start: 250, end: 500, slotIndex: 1 }];
    const plan = compileComposition(composition([clip]));
    const solo = plan.instructions.filter((i) => i.kind === 'solo');
    const unsolo = plan.instructions.filter((i) => i.kind === 'unsolo');
    expect(solo).toHaveLength(1);
    expect(solo[0]!.slotIndex).toBe(1);
    expect(solo[0]!.unit).toBe(250);
    expect(unsolo).toHaveLength(1);
    expect(unsolo[0]!.unit).toBe(500);
  });

  it('转成旧事件管线时输出 SOLO / UNSOLO', () => {
    const clip = clipWith([[0, 0], [1, 2]]);
    clip.soloRanges = [{ start: 250, end: 500, slotIndex: 1 }];
    const project = composition([clip]);
    const legacy = planToLegacyProject(compileComposition(project), project);
    const actions = legacy.events.map((e) => e.action);
    expect(actions).toContain('SOLO');
    expect(actions).toContain('UNSOLO');
  });
});

describe('Steam 循环边界', () => {
  it('全空后按首次拖放对齐，首次装载静音只给出提示', () => {
    const gap = clipWith([], { id: 'gap' });
    const next = clipWith([[0, 0]], { id: 'next' });
    const project = composition([gap, next], 5.3333);
    expect(planExecution(compileComposition(project)).prepareAt.get(1)).toBe(972);
    next.slots[0]!.muteRanges = [{ start: 0, end: 500 }];
    const plan = compileComposition(project);
    const execution = planExecution(plan);
    expect(execution.blocking).toBe(false);
    expect(execution.issues).toContainEqual(expect.objectContaining({
      severity: 'warning', code: 'cold-mute', clipId: 'next',
    }));
    expect(planExecution(plan, SIM_CAPABILITIES).blocking).toBe(false);
    expect(planExecution(plan, DEFAULT_DEVICE_CAPABILITIES, { startCycle: 1 }).blocking).toBe(false);
  });

  it('最后八分之一内的静音事件保留精确位置', () => {
    const p = clipWith([[0, 0]], { mutes: { 0: [{ start: 975, end: 1000 }] } });
    const project = composition([p]);
    const events = planToLegacyProject(compileComposition(project), project).events;
    expect(events.find(e => e.action === 'MUTE')?.beat).toBeCloseTo(8.8);
  });

  it('已有静音尾段足够时保留尾音，提前量太短时自动留出手势时间', () => {
    const p = clipWith([[0, 0], [1, 1]], { id: 'p', mutes: { 0: [{ start: 900, end: 1000 }] } });
    const q = clipWith([[0, 3], [1, 1]], { id: 'q' });
    const plan = compileComposition(composition([p, q]));
    expect(planExecution(plan).prepareAt.get(1)).toBe(900);
    const sooner = planExecution(plan, DEFAULT_DEVICE_CAPABILITIES, { equipLeadBeats: 0.25 });
    expect(sooner.blocking).toBe(false);
    expect(sooner.prepareAt.get(1)).toBeGreaterThanOrEqual(900);
    expect(sooner.prepareAt.get(1)).toBeLessThan(969);
    expect(planExecution(plan, DEFAULT_DEVICE_CAPABILITIES, { startCycle: 1 }).prepareAt.size).toBe(0);
  });

  it('静音尾段太短时提前撤场，作品上的静音区间不变', () => {
    const p = clipWith([[0, 0], [1, 1]], { id: 'p', mutes: { 0: [{ start: 990, end: 1000 }] } });
    const q = clipWith([[0, 3], [1, 1]], { id: 'q' });
    const plan = compileComposition(composition([p, q]));
    const execution = planExecution(plan);
    expect(execution.blocking).toBe(false);
    expect(execution.prepareAt.get(1)).toBeLessThan(990);
    expect(plan.cycles[0]!.points.map(p => p.unit)).toEqual([0, 990]);
  });

  it('原位交换、搬入空位与普通撤下并存，仅提前释放目标槽和图标的占用者', () => {
    const p = clipWith([[0, 0], [1, 1], [2, 2], [3, 3], [4, 4]], { id: 'p' });
    const q = clipWith([[0, 1], [1, 0], [4, 4], [5, 2]], { id: 'q' });
    const plan = compileComposition(composition([p, q], 5.333));
    const [previous, next] = plan.cycles;
    expect(equipReleaseSlots(previous!.startStage, next!.startStage)).toEqual([0, 1, 2]);
    const execution = planExecution(plan);
    expect(execution.blocking).toBe(false);
    expect(execution.transitions.filter(t => t.kind === 'reuse').map(t => t.slotIndex)).toEqual([0, 1, 5]);
    expect(execution.prepareAt.get(1)).toBeLessThan(820);
    expect(execution.issues.some(i => i.code === 'cold-mute')).toBe(false);
  });

  it('本轮结束时才要撤下的其他角色能保持相位', () => {
    const p = clipWith([[0, 0], [1, 1]], { id: 'p' });
    const q = clipWith([[2, 0]], { id: 'q', mutes: { 2: [{ start: 0, end: 1000 }] } });
    const result = planExecution(compileComposition(composition([p, q])));
    expect(result.issues).toEqual([]);
    expect(result.transitions).toContainEqual(expect.objectContaining({ kind: 'reuse', ok: true }));
  });

  it('短提前量可自动扩展，整轮放不下时才阻塞并定位到目标片段', () => {
    const p = clipWith([[0, 0], [1, 1]], { id: 'p' });
    const r = clipWith([[0, 2], [1, 3]], { id: 'r' });
    const execution = planExecution(compileComposition(composition([p, r], 4)));
    expect(execution.blocking).toBe(false);
    expect(execution.prepareAt.get(1)).toBeLessThan(875);
    // 串行点击、退场和两次拖放约需 0.535s，额外补拖的时间不足也能尝试。
    const tight = planExecution(compileComposition(composition([p, r], 0.6)));
    expect(tight.blocking).toBe(false);
    expect(tight.prepareAt.get(1)).toBe(0);
    const tooShort = planExecution(compileComposition(composition([p, r], 0.25)));
    expect(tooShort.blocking).toBe(true);
    expect(tooShort.issues).toContainEqual(expect.objectContaining({
      code: 'transition-blocked', clipId: 'r', slotIndex: 0,
    }));
    expect(tooShort.prepareAt.size).toBe(0);
  });

  it('全员轮换按两批的图标释放时间提前准备，直接沿用的角色可维持相位', () => {
    const first = clipWith([[0, 0], [1, 1], [2, 2]], { id: 'p' });
    const next = clipWith([[0, 1], [1, 2], [2, 0]], { id: 'q', mutes: { 2: [{ start: 0, end: 500 }] } });
    const plan = () => planExecution(compileComposition(composition([first, next], 5.333)));
    const full = plan();
    expect(full.blocking).toBe(false);
    expect(full.issues.some(i => i.code === 'cold-mute')).toBe(false);
    expect(full.prepareAt.get(1)).toBeLessThan(660);
    first.slots[3]!.mode = next.slots[3]!.mode = 'set';
    first.slots[3]!.iconId = next.slots[3]!.iconId = 3;
    expect(plan().prepareAt.get(1)).toBeGreaterThan(750);
  });

  it('多角色空场起音给串行拖放预留时间', () => {
    const p = clipWith([], { id: 'p' });
    const q = clipWith([[0, 2], [1, 3], [2, 4]], { id: 'q' });
    const execution = planExecution(compileComposition(composition([p, q], 5.3333)));
    expect(execution.blocking).toBe(false);
    expect(steamStartLeadSec(7)).toBeGreaterThan(steamStartLeadSec(1));
    expect(steamStartLeadSec(3)).toBe(steamStartLeadSec(1));
    expect(execution.prepareAt.get(1)).toBeLessThanOrEqual(972);
  });

  it('V9 一拍按 16 格计算，旧事件管线保留 8 拍换算尺度', () => {
    const p = clipWith([[0, 0]], { id: 'p' });
    const q = clipWith([[0, 0], [1, 2]], { id: 'q' });
    const project = { ...composition([p, q], 5.053), versionId: 'V9_Wekiddy' };
    const plan = compileComposition(project);
    const unit = planExecution(plan).prepareAt.get(1)!;
    expect(Math.abs(unit - 937.5)).toBeLessThanOrEqual(0.5);
    expect(planToLegacyProject(plan, project).beatsPerBar).toBe(8);
  });

  it('首轮和中途起播都检查密集效果，跳过起播前的轮次', () => {
    const a = clipWith([[0, 1]], { id: 'a', mutes: { 0: [{ start: 100, end: 101 }] } });
    const b = clipWith([[0, 1]], { id: 'b', mutes: { 0: [{ start: 200, end: 201 }] } });
    const plan = compileComposition(composition([a, b], 5.333));
    const dense = (startCycle: number) => planExecution(plan, DEFAULT_DEVICE_CAPABILITIES, { startCycle })
      .issues.filter(i => i.code === 'dense-modifiers').map(i => i.clipId);
    expect(dense(0)).toEqual(['a', 'b']);
    expect(dense(1)).toEqual(['b']);
  });
});
