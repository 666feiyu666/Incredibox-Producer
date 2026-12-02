import { describe, expect, it } from 'vitest';
import {
  CYCLE_UNITS,
  audibleAt,
  clipBoundaries,
  compositionDurationSec,
  durationMismatch,
  durationToleranceSec,
  emptyClip,
  emptyComposition,
  evaluateClipAt,
  normalizeFocusRanges,
  normalizeRanges,
  secToUnits,
  silentTailUnits,
  totalCycleCount,
  unitsToSec,
  validateComposition,
  type CycleClip,
  type CycleComposition,
  type CycleRange,
  type FocusRange,
} from '../src/index.ts';

function clipWith(
  icons: Array<[number, number]>,
  options: { mutes?: Record<number, CycleRange[]>; focus?: FocusRange[]; repeat?: number; id?: string; name?: string } = {},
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
    const slot = clip.slots.find((s) => s.slotIndex === Number(slotIndex))!;
    slot.muteRanges = ranges;
  }
  clip.focusRanges = options.focus ?? [];
  return clip;
}

function composition(clips: CycleClip[], overrides: Partial<CycleComposition> = {}): CycleComposition {
  return emptyComposition({
    title: '测试作品',
    versionId: 'SIM_Test',
    timing: { referenceDurationSec: 8, source: 'manual', confirmed: true },
    clips,
    ...overrides,
  });
}

function codes(issues: Array<{ code: string }>): string[] {
  return issues.map((i) => i.code);
}

describe('区间语义（半开区间 + 归一化）', () => {
  it('静音区间是 [start, end)：起点静音、终点恢复发声', () => {
    const clip = clipWith([[0, 0]], { mutes: { 0: [{ start: 250, end: 375 }] } });
    expect(audibleAt(clip, 0, 249)).toBe(true);
    expect(audibleAt(clip, 0, 250)).toBe(false);
    expect(audibleAt(clip, 0, 374)).toBe(false);
    expect(audibleAt(clip, 0, 375)).toBe(true);
  });

  it('重叠与相邻区间合并', () => {
    expect(
      normalizeRanges([
        { start: 0, end: 100 },
        { start: 100, end: 200 },
        { start: 300, end: 400 },
        { start: 350, end: 500 },
      ]),
    ).toEqual([
      { start: 0, end: 200 },
      { start: 300, end: 500 },
    ]);
  });

  it('非法区间不被悄悄修正', () => {
    const normalized = normalizeRanges([{ start: 300, end: 300 }]);
    expect(normalized).toEqual([{ start: 300, end: 300 }]);
  });

  it('同目标突出区间合并，不同目标保留（由校验报冲突）', () => {
    const merged = normalizeFocusRanges([
      { start: 0, end: 200, slotIndex: 1 },
      { start: 200, end: 300, slotIndex: 1 },
      { start: 400, end: 500, slotIndex: 2 },
    ]);
    expect(merged).toEqual([
      { start: 0, end: 300, slotIndex: 1 },
      { start: 400, end: 500, slotIndex: 2 },
    ]);
  });
});

describe('秒 ↔ 归一化单位（§5.1 时间契约）', () => {
  it('8 秒循环里 2–3 秒静音落盘为 [250,375)', () => {
    expect(secToUnits(2, 8)).toEqual({ ok: true, unit: 250 });
    expect(secToUnits(3, 8)).toEqual({ ok: true, unit: 375 });
    expect(unitsToSec(250, 8)).toBe(2);
    expect(unitsToSec(375, 8)).toBe(3);
  });

  it('越界输入被拒绝，不静默 clamp', () => {
    expect(secToUnits(-0.1, 8)).toEqual({ ok: false, reason: 'out-of-range' });
    expect(secToUnits(9, 8)).toEqual({ ok: false, reason: 'out-of-range' });
  });

  it('没有参考时长时拒绝秒数换算', () => {
    expect(secToUnits(2, null)).toEqual({ ok: false, reason: 'no-reference' });
    expect(unitsToSec(250, null)).toBeNull();
  });

  it('容差是 max(0.05s, 参考值 × 1%)', () => {
    expect(durationToleranceSec(8)).toBeCloseTo(0.08, 6);
    expect(durationToleranceSec(2)).toBeCloseTo(0.05, 6);
    expect(durationMismatch(8, 8.05)).toBe(false);
    expect(durationMismatch(8, 8.5)).toBe(true);
  });
});

describe('求得期望状态（§5.2 叠加规则）', () => {
  const clip = clipWith([[0, 0], [1, 2], [2, 10]], {
    mutes: { 2: [{ start: 0, end: 500 }] },
    focus: [{ start: 400, end: 600, slotIndex: 1 }],
  });

  it('突出期间只有目标可听，静音优先', () => {
    const before = evaluateClipAt(clip, 0);
    expect(before.slots[0]).toMatchObject({ audible: true, muted: false });
    expect(before.slots[2]).toMatchObject({ audible: false, muted: true });
    expect(before.focusSlotIndex).toBeNull();

    const during = evaluateClipAt(clip, 400);
    expect(during.focusSlotIndex).toBe(1);
    expect(during.slots[0]).toMatchObject({ audible: false, muted: true });
    expect(during.slots[1]).toMatchObject({ audible: true, muted: false });
    // 槽位 2 自身静音 → 突出期间也不发声
    expect(during.slots[2]).toMatchObject({ audible: false, muted: true });
  });

  it('突出结束后按公式重算，而不是无条件全部解除静音', () => {
    const after = evaluateClipAt(clip, 600);
    expect(after.focusSlotIndex).toBeNull();
    expect(after.slots[0]).toMatchObject({ audible: true, muted: false });
    expect(after.slots[2]).toMatchObject({ audible: true, muted: false });
  });

  it('空槽位永远不可听、也不带静音掩码', () => {
    const stage = evaluateClipAt(clip, 0);
    expect(stage.slots[3]).toMatchObject({ iconId: null, audible: false, muted: false });
  });

  it('边界点只收集 <1000 的端点', () => {
    const whole = clipWith([[0, 0]], { mutes: { 0: [{ start: 0, end: CYCLE_UNITS }] } });
    expect(clipBoundaries(whole)).toEqual([0]);
    const tail = clipWith([[0, 0]], { mutes: { 0: [{ start: 750, end: 1000 }] } });
    expect(clipBoundaries(tail)).toEqual([0, 750]);
    expect(silentTailUnits(tail, 0)).toBe(250);
  });
});

describe('校验（不修正，只报告）', () => {
  it('合法作品没有 error', () => {
    const project = composition([clipWith([[0, 0], [1, 2]], { mutes: { 0: [{ start: 250, end: 375 }] } })]);
    expect(validateComposition(project).filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('同一片段内重复音色是 error', () => {
    const project = composition([clipWith([[0, 5], [1, 5]])]);
    expect(codes(validateComposition(project))).toContain('icon-duplicate');
  });

  it('突出指向空槽位是 error', () => {
    const project = composition([clipWith([[0, 0]], { focus: [{ start: 0, end: 100, slotIndex: 3 }] })]);
    expect(codes(validateComposition(project))).toContain('focus-target-empty');
  });

  it('不同目标的突出区间重叠是 error', () => {
    const project = composition([
      clipWith([[0, 0], [1, 2]], {
        focus: [
          { start: 0, end: 300, slotIndex: 0 },
          { start: 200, end: 400, slotIndex: 1 },
        ],
      }),
    ]);
    expect(codes(validateComposition(project))).toContain('focus-overlap');
  });

  it('「撤下」的槽位带静音区间是 error', () => {
    const clip = emptyClip('空', 'clip-empty');
    clip.slots[2]!.mode = 'clear';
    clip.slots[2]!.muteRanges = [{ start: 0, end: 100 }];
    expect(codes(validateComposition(composition([clip])))).toContain('mute-on-empty');
  });

  it('「沿用」的槽位可以带静音区间', () => {
    const clip = emptyClip('沿用', 'clip-hold');
    clip.slots[2]!.muteRanges = [{ start: 0, end: 100 }];
    expect(codes(validateComposition(composition([clip])))).not.toContain('mute-on-empty');
  });

  it('repeat 越界与总轮数超限是 error', () => {
    const bad = clipWith([[0, 0]], { repeat: 0 });
    expect(codes(validateComposition(composition([bad])))).toContain('clip-repeat');
    const many = Array.from({ length: 20 }, (_, i) =>
      clipWith([[0, 0]], { repeat: 64, id: `clip-${i}`, name: `c${i}` }),
    );
    expect(codes(validateComposition(composition(many)))).toContain('cycles-overflow');
  });

  it('突出目标自身被静音只给 warning，不擅自取消作者的静音', () => {
    const project = composition([
      clipWith([[0, 0]], { mutes: { 0: [{ start: 0, end: 1000 }] }, focus: [{ start: 100, end: 200, slotIndex: 0 }] }),
    ]);
    const issues = validateComposition(project);
    expect(codes(issues)).toContain('focus-all-muted');
    expect(issues.find((i) => i.code === 'focus-all-muted')?.severity).toBe('warning');
  });

  it('参考时长未确认时是 warning，正式播放要求时升级为 error', () => {
    const project = composition([clipWith([[0, 0]])], {
      timing: { referenceDurationSec: 8, source: 'legacy-estimate', confirmed: false },
    });
    expect(validateComposition(project).find((i) => i.code === 'timing-unconfirmed')?.severity).toBe('warning');
    expect(
      validateComposition(project, { requireConfirmedTiming: true }).find((i) => i.code === 'timing-unconfirmed')
        ?.severity,
    ).toBe('error');
  });
});

describe('派生值', () => {
  it('总轮数与总时长都从卡片派生', () => {
    const project = composition([
      clipWith([[0, 0]], { repeat: 2, id: 'a' }),
      clipWith([[1, 2]], { repeat: 1, id: 'b' }),
      emptyClip('空', 'c'),
    ]);
    expect(totalCycleCount(project)).toBe(4);
    expect(compositionDurationSec(project)).toBe(32);
  });

  it('没有已确认参考时长时不给伪造的秒数', () => {
    const project = composition([clipWith([[0, 0]])], {
      timing: { referenceDurationSec: 8, source: 'legacy-estimate', confirmed: false },
    });
    expect(compositionDurationSec(project)).toBeNull();
  });

  it('全空片段仍占一个完整循环', () => {
    const project = composition([emptyClip('空', 'c')], { timing: { referenceDurationSec: 5, source: 'manual', confirmed: true } });
    expect(totalCycleCount(project)).toBe(1);
    expect(compositionDurationSec(project)).toBe(5);
  });
});

describe('独奏 Solo', () => {
  it('独奏区间内只有目标槽位可听，区间外恢复', () => {
    const clip = clipWith([[0, 0], [1, 2]]);
    clip.soloRanges = [{ start: 250, end: 500, slotIndex: 1 }];
    expect(audibleAt(clip, 0, 249)).toBe(true);
    expect(audibleAt(clip, 1, 249)).toBe(true);
    expect(audibleAt(clip, 0, 300)).toBe(false);
    expect(audibleAt(clip, 1, 300)).toBe(true);
    expect(audibleAt(clip, 0, 500)).toBe(true);
  });

  it('evaluateClipAt 标记 solo 目标，且独奏不主动 mute 其他角色', () => {
    const clip = clipWith([[0, 0], [1, 2]]);
    clip.soloRanges = [{ start: 0, end: 500, slotIndex: 1 }];
    const stage = evaluateClipAt(clip, 100);
    expect(stage.soloSlotIndex).toBe(1);
    expect(stage.slots[1]!.solo).toBe(true);
    expect(stage.slots[1]!.audible).toBe(true);
    expect(stage.slots[0]!.audible).toBe(false);
    expect(stage.slots[0]!.muted).toBe(false);
  });

  it('独奏与突出同位置重叠会被校验报告', () => {
    const clip = clipWith([[0, 0]], { focus: [{ start: 0, end: 500, slotIndex: 0 }] });
    clip.soloRanges = [{ start: 250, end: 750, slotIndex: 0 }];
    const codes = validateComposition(composition([clip])).map((i) => i.code);
    expect(codes).toContain('solo-focus-overlap');
  });
});
