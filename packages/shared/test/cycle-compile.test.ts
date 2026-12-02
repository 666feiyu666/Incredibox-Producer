import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEVICE_CAPABILITIES,
  SIM_CAPABILITIES,
  compileComposition,
  expandRepeats,
  parseInstructionId,
  planExecution,
  planToLegacyProject,
  setFocusRanges,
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
    focus?: Array<{ start: number; end: number; slotIndex: number }>;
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
  clip.focusRanges = options.focus ?? [];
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

/** §8.1 的最小验收作品：A(repeat 2) → B → C，8 秒循环 */
function acceptanceProject(): CycleComposition {
  const a = clipWith([[0, 0], [1, 2]], { id: 'a', name: 'A', repeat: 2 });
  const b = clipWith([[0, 0], [1, 2], [2, 10]], {
    id: 'b',
    name: 'B',
    mutes: { 2: [{ start: 0, end: 500 }], 0: [{ start: 750, end: 1000 }] },
    focus: [{ start: 500, end: 625, slotIndex: 2 }],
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
    expect(b.points.map((p) => p.unit)).toEqual([0, 500, 625, 750]);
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

describe('突出编译成静音掩码', () => {
  it('突出区间内其余角色被静音，结束后按公式重算', () => {
    const project = acceptanceProject();
    const plan = compileComposition(project);
    const b = plan.cycles[2]!;
    const at500 = b.points.find((p) => p.unit === 500)!;
    expect(at500.focusSlotIndex).toBe(2);
    expect(changeLabels(at500.changes)).toEqual(['mute0', 'mute1', 'unmute2']);
    const at625 = b.points.find((p) => p.unit === 625)!;
    expect(at625.focusSlotIndex).toBeNull();
    expect(changeLabels(at625.changes)).toEqual(['unmute0', 'unmute1']);
    // 不使用原生 SOLO：所有指令都是 equip/clear/mute/unmute
    expect(plan.instructions.every((i) => ['equip', 'clear', 'mute', 'unmute'].includes(i.kind))).toBe(true);
  });

  it('突出目标自身静音时会变成全场静音', () => {
    const project = composition([
      clipWith([[0, 0], [1, 2]], {
        mutes: { 1: [{ start: 0, end: 1000 }] },
        focus: [{ start: 0, end: 500, slotIndex: 1 }],
        id: 'a',
      }),
    ]);
    const plan = compileComposition(project);
    const start = plan.cycles[0]!.points[0]!;
    expect(start.stage.filter((s) => s.audible)).toHaveLength(0);
  });

  it('Focus 只通过掩码表达，不产生 SOLO 事件', () => {
    const project = composition([
      clipWith([[0, 0], [1, 2]], { focus: [{ start: 100, end: 200, slotIndex: 0 }], id: 'a' }),
    ]);
    const plan = compileComposition(project);
    const legacy = planToLegacyProject(plan, project);
    expect(legacy.events.some((e) => e.action === 'SOLO')).toBe(false);
    expect(legacy.events.some((e) => e.action === 'MUTE')).toBe(true);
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
    expect(bare.cycles[0]!.startStage[1].iconId).toBeNull();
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
    const focusStart = legacy.events.filter((e) => e.bar === 3 && e.beat === 5);
    expect(focusStart.map((e) => `${e.action}${e.slotIndex}`).sort()).toEqual(['MUTE0', 'MUTE1', 'UNMUTE2']);
    // u=1000 不生成「下一轮之前解除静音」的独立事件
    expect(legacy.events.some((e) => e.beat >= 9)).toBe(false);
    // 清空是队列机制：第 4 轮（C）的空位清空在上一轮尾部提前排队
    const preQueuedClear = legacy.events.find((e) => e.action === 'CLEAR' && e.slotIndex === 2 && e.bar === 3)!;
    expect(preQueuedClear.beat).toBeCloseTo(8, 6);
  });
});

describe('设备执行规划（先检查再执行）', () => {
  const tailMuteProject = (): CycleComposition => {
    const p = clipWith([[0, 0]], { id: 'p', name: 'P' });
    const q = clipWith([[0, 3]], { id: 'q', name: 'Q' });
    return composition([p, q]);
  };

  it('同槽位换音色但没有安全窗口 → 阻塞并定位到片段', () => {
    const plan = compileComposition(tailMuteProject());
    const execution = planExecution(plan, SIM_CAPABILITIES);
    expect(execution.blocking).toBe(true);
    const blocked = execution.issues.find((i) => i.code === 'transition-blocked')!;
    expect(blocked.clipId).toBe('q');
    expect(blocked.slotIndex).toBe(0);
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
    const edited = setSlotMuteRanges(setFocusRanges(project, 'b', []).composition, 'b', 0, [
      { start: 0, end: 1000 },
    ]).composition;
    expect(edited.clips[1]!.slots[0]!.muteRanges).toEqual([{ start: 0, end: 1000 }]);
    expect(plan.snapshot.clips[1]!.slots[0]!.muteRanges).toEqual([{ start: 750, end: 1000 }]);
    expect(plan.snapshot.clips[1]!.focusRanges).toHaveLength(1);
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
