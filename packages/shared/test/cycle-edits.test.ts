import { describe, expect, it } from 'vitest';
import {
  MAX_CLIP_REPEAT,
  addClip,
  addMuteRange,
  duplicateClip,
  emptyClip,
  emptyComposition,
  expandClipRepeats,
  moveClipById,
  muteWholeCycle,
  parseComposition,
  placeSlotIcon,
  removeClip,
  serializeComposition,
  setClipRepeat,
  setSlotMode,
  setSoloRanges,
  setSlotMuteRanges,
  totalCycleCount,
  type CycleClip,
  type CycleComposition,
} from '../src/index.ts';

function clipWith(
  icons: Array<[number, number]>,
  options: { mutes?: Record<number, { start: number; end: number }[]>; repeat?: number; id?: string; name?: string } = {},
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

function composition(clips: CycleClip[]): CycleComposition {
  return emptyComposition({
    title: '编辑测试',
    versionId: 'SIM_Test',
    timing: { referenceDurationSec: 8, source: 'manual', confirmed: true },
    clips,
  });
}

describe('片段新建 / 复制 / 排序 / 删除', () => {
  it('新建空片段：七个空槽位、无区间、repeat=1', () => {
    const { composition: next, clipId } = addClip(composition([]), 'Intro');
    expect(next.clips).toHaveLength(1);
    const clip = next.clips[0]!;
    expect(clip.id).toBe(clipId);
    expect(clip.repeat).toBe(1);
    expect(clip.slots).toHaveLength(7);
    expect(clip.slots.every((s) => s.iconId === null && s.muteRanges.length === 0)).toBe(true);
  });

  it('复制是深拷贝：修改 B 不影响 A', () => {
    const a = clipWith([[0, 0]], { mutes: { 0: [{ start: 0, end: 250 }] }, id: 'a', name: 'A' });
    const source = composition([a]);
    const duplicated = duplicateClip(source, 'a')!;
    expect(duplicated.clipId).not.toBe('');
    const b = duplicated.composition.clips[1]!;
    expect(b.id).not.toBe('a');

    const edited = setSlotMuteRanges(duplicated.composition, b.id, 0, [{ start: 500, end: 750 }]);
    const editedIcon = setSlotMode(edited.composition, b.id, 0, 'set', 3);
    expect(editedIcon.accepted).toBe(true);

    const back = editedIcon.composition;
    expect(serializeComposition(composition([back.clips[0]!]))).toBe(serializeComposition(composition([a])));
    expect(back.clips[1]!.slots[0]!.muteRanges).toEqual([{ start: 500, end: 750 }]);
    expect(back.clips[1]!.slots[0]!.iconId).toBe(3);
  });

  it('排序只改顺序，片段内容与总时长不变', () => {
    const project = composition([
      clipWith([[0, 0]], { id: 'a', name: 'A' }),
      clipWith([[1, 2]], { id: 'b', name: 'B' }),
      clipWith([[2, 10]], { id: 'c', name: 'C' }),
    ]);
    const moved = moveClipById(project, 'c', 0);
    expect(moved.clips.map((c) => c.id)).toEqual(['c', 'a', 'b']);
    expect(moved.clips[1]!.slots[0]!.iconId).toBe(0);
    expect(totalCycleCount(moved)).toBe(totalCycleCount(project));
  });

  it('删除最后一张卡片后作品为空但可以保存', () => {
    const project = composition([clipWith([[0, 0]], { id: 'a' })]);
    const empty = removeClip(project, 'a');
    expect(empty.clips).toHaveLength(0);
    expect(() => serializeComposition(empty)).not.toThrow();
    expect(totalCycleCount(empty)).toBe(0);
  });
});

describe('重复次数与展开', () => {
  it('repeat 限定 1–64', () => {
    const project = composition([clipWith([[0, 0]], { id: 'a' })]);
    expect(setClipRepeat(project, 'a', 0).accepted).toBe(false);
    expect(setClipRepeat(project, 'a', MAX_CLIP_REPEAT + 1).accepted).toBe(false);
    const ok = setClipRepeat(project, 'a', 4);
    expect(ok.accepted).toBe(true);
    expect(ok.composition.clips[0]!.repeat).toBe(4);
  });

  it('总轮数超过 1024 时拒绝并说明限制', () => {
    const clips = [
      clipWith([[0, 0]], { repeat: 1, id: 'c0', name: 'c0' }),
      ...Array.from({ length: 16 }, (_, i) => clipWith([[0, 0]], { repeat: 61, id: `d${i}`, name: `d${i}` })),
    ];
    const project = composition(clips);
    expect(totalCycleCount(project)).toBe(977);
    const result = setClipRepeat(project, 'c0', 64);
    expect(result.accepted).toBe(false);
    expect(result.issues[0]!.code).toBe('cycles-overflow');
  });

  it('展开重复：内容相同、ID 各异、repeat 均为 1', () => {
    const project = composition([clipWith([[0, 0]], { mutes: { 0: [{ start: 500, end: 750 }] }, repeat: 4, id: 'a' })]);
    const expanded = expandClipRepeats(project, 'a')!;
    expect(expanded.composition.clips).toHaveLength(4);
    expect(new Set(expanded.composition.clips.map((c) => c.id)).size).toBe(4);
    expect(expanded.composition.clips.every((c) => c.repeat === 1)).toBe(true);
    expect(expanded.composition.clips[2]!.slots[0]!.muteRanges).toEqual([{ start: 500, end: 750 }]);
  });
});

describe('槽位与区间编辑', () => {
  it('清空音色会同时清理该槽位的静音区间（一次事务）', () => {
    const project = composition([
      clipWith([[0, 0], [2, 10]], { mutes: { 0: [{ start: 0, end: 500 }] } }),
    ]);
    const cleared = setSlotMode(project, 'clip-a', 0, 'clear');
    expect(cleared.accepted).toBe(true);
    const slot = cleared.composition.clips[0]!.slots[0]!;
    expect(slot.iconId).toBeNull();
    expect(slot.muteRanges).toEqual([]);
  });

  it('替换为另一个音色时保留时间修饰', () => {
    const project = composition([clipWith([[0, 0]], { mutes: { 0: [{ start: 0, end: 250 }] } })]);
    const replaced = setSlotMode(project, 'clip-a', 0, 'set', 7);
    expect(replaced.accepted).toBe(true);
    expect(replaced.composition.clips[0]!.slots[0]).toMatchObject({
      iconId: 7,
      muteRanges: [{ start: 0, end: 250 }],
    });
  });

  it('把沿用的音色与另一声部互换，保留效果和原作品，一次生成完整结果', () => {
    const first = clipWith([[0, 0], [1, 7]]);
    const second = emptyClip('沿用', 'swap');
    second.slots[0]!.muteRanges = [{ start: 20, end: 40 }];
    second.soloRanges = [{ slotIndex: 1, start: 50, end: 60 }];
    const project = composition([first, second]);
    const result = placeSlotIcon(project, second.id, 0, 7);
    const next = result.composition.clips[1]!;
    expect(result.accepted).toBe(true);
    expect(next.slots[0]).toMatchObject({ mode: 'set', iconId: 7, muteRanges: [] });
    expect(next.slots[1]).toMatchObject({ mode: 'set', iconId: 0, muteRanges: [{ start: 20, end: 40 }] });
    expect(next.soloRanges[0]?.slotIndex).toBe(0);
    expect(second.soloRanges[0]?.slotIndex).toBe(1);
    expect(second.slots[0]?.mode).toBe('hold');
  });

  it('移入空槽时原槽变为空，音色和效果只保留一份', () => {
    const clip = clipWith([[0, 0]], { mutes: { 0: [{ start: 0, end: 200 }] } });
    Object.assign(clip.slots[2]!, { mode: 'hold', muteRanges: [{ start: 150, end: 230 }] });
    clip.soloRanges = [{ slotIndex: 0, start: 250, end: 500 }];
    const next = placeSlotIcon(composition([clip]), clip.id, 2, 0).composition.clips[0]!;
    expect(next.slots[0]).toMatchObject({ mode: 'clear', iconId: null, muteRanges: [] });
    expect(next.slots[2]).toMatchObject({ mode: 'set', iconId: 0, muteRanges: [{ start: 0, end: 230 }] });
    expect(next.soloRanges).toEqual([{ slotIndex: 2, start: 250, end: 500 }]);
  });

  it('同一片段内不能把同一音色配到两个槽位', () => {
    const project = composition([clipWith([[0, 5]])]);
    const result = setSlotMode(project, 'clip-a', 1, 'set', 5);
    expect(result.accepted).toBe(false);
    expect(result.issues[0]!.code).toBe('icon-duplicate');
  });

  it('「撤下」的槽位不能加静音区间', () => {
    const clip = emptyClip('空', 'clip-a');
    for (const slot of clip.slots) slot.mode = 'clear';
    const project = composition([clip]);
    const result = addMuteRange(project, 'clip-a', 1, { start: 0, end: 100 });
    expect(result.accepted).toBe(false);
    expect(result.issues[0]!.code).toBe('mute-on-empty');
  });

  it('「沿用」的槽位可以加静音区间（作用于继承来的音色）', () => {
    const project = composition([emptyClip('沿用', 'clip-a')]);
    const result = addMuteRange(project, 'clip-a', 1, { start: 0, end: 100 });
    expect(result.accepted).toBe(true);
    expect(result.composition.clips[0]!.slots[1]).toMatchObject({
      mode: 'hold',
      muteRanges: [{ start: 0, end: 100 }],
    });
  });

  it('一次写入整个区间集合会合并重叠/相邻区间', () => {
    const project = composition([clipWith([[0, 0]])]);
    const result = setSlotMuteRanges(project, 'clip-a', 0, [
      { start: 0, end: 250 },
      { start: 250, end: 500 },
      { start: 700, end: 800 },
    ]);
    expect(result.composition.clips[0]!.slots[0]!.muteRanges).toEqual([
      { start: 0, end: 500 },
      { start: 700, end: 800 },
    ]);
  });

  it('越界区间被拒绝，不静默 clamp', () => {
    const project = composition([clipWith([[0, 0]])]);
    const result = setSlotMuteRanges(project, 'clip-a', 0, [{ start: 900, end: 1200 }]);
    expect(result.accepted).toBe(false);
    expect(result.issues[0]!.code).toBe('range-bounds');
  });

  it('整轮静音写 [0,1000)', () => {
    const project = composition([clipWith([[0, 0]])]);
    const result = muteWholeCycle(project, 'clip-a', 0);
    expect(result.composition.clips[0]!.slots[0]!.muteRanges).toEqual([{ start: 0, end: 1000 }]);
  });
});

describe('v2 序列化往返（严格解析）', () => {
  it('导出再导入，顺序 / 状态 / 效果 / 重复次数 / 总时长一致', () => {
    const project = composition([
      clipWith([[0, 0], [1, 2]], { mutes: { 0: [{ start: 500, end: 750 }] }, repeat: 2, id: 'a', name: 'A' }),
      clipWith([[2, 10]], { id: 'b', name: 'B' }),
    ]);
    const withSolo = setSoloRanges(project, 'b', [{ start: 100, end: 200, slotIndex: 2 }]).composition;
    const json = serializeComposition(withSolo);
    const parsed = parseComposition(JSON.parse(json));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(serializeComposition(parsed.project)).toBe(json);
    expect(totalCycleCount(parsed.project)).toBe(3);
    expect(parsed.project.clips[1]!.soloRanges).toEqual([{ start: 100, end: 200, slotIndex: 2 }]);
  });

  it('更高 schemaVersion 被拒绝，不退回空作品', () => {
    const result = parseComposition({ schemaVersion: 3, title: 'x', versionId: 'V5_Brazil', timing: {}, clips: [] });
    expect(result).toMatchObject({ ok: false, kind: 'future-version' });
  });

  it('非法区间不会被 clamp 成合法值', () => {
    const clip = clipWith([[0, 0]]);
    const project = composition([clip]);
    const json = JSON.parse(serializeComposition(project)) as {
      clips: Array<{ slots: Array<{ muteRanges: Array<{ start: number; end: number }> }> }>;
    };
    json.clips[0]!.slots[0]!.muteRanges = [{ start: 900, end: 1200 }];
    const result = parseComposition(json);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('invalid');
    expect(result.issues.some((i) => i.code === 'range-bounds')).toBe(true);
  });

  it('损坏的 JSON 不破坏当前草稿（解析只返回失败原因）', () => {
    expect(parseComposition('not json').ok).toBe(false);
    expect(parseComposition(null).ok).toBe(false);
    expect(parseComposition({ schemaVersion: 2 }).ok).toBe(false);
  });

  it('没有 mode 的旧作品按「绝对快照」解释：null 是撤下，不是沿用', () => {
    const project = composition([clipWith([[0, 0], [1, 2]], { id: 'a', name: 'A' })]);
    const json = JSON.parse(serializeComposition(project)) as {
      clips: Array<{ slots: Array<Record<string, unknown>> }>;
    };
    for (const slot of json.clips[0]!.slots) delete slot.mode;
    const result = parseComposition(json);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const slots = result.project.clips[0]!.slots;
    expect(slots[0]).toMatchObject({ mode: 'set', iconId: 0 });
    expect(slots[3]).toMatchObject({ mode: 'clear', iconId: null });
  });

  it('「沿用」槽位往返后仍然是沿用', () => {
    const project = composition([emptyClip('沿用', 'h')]);
    const json = serializeComposition(project);
    const parsed = parseComposition(JSON.parse(json));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.project.clips[0]!.slots.every((s) => s.mode === 'hold')).toBe(true);
    expect(serializeComposition(parsed.project)).toBe(json);
  });

  it('非法 mode 被拒绝而不是猜一个', () => {
    const project = composition([clipWith([[0, 0]])]);
    const json = JSON.parse(serializeComposition(project)) as {
      clips: Array<{ slots: Array<Record<string, unknown>> }>;
    };
    json.clips[0]!.slots[0]!.mode = 'inherit';
    const result = parseComposition(json);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.some((i) => i.code === 'slot-mode')).toBe(true);
  });
});

describe('独奏区间编辑', () => {
  it('写入独奏区间并序列化往返', () => {
    const project = composition([clipWith([[0, 0], [1, 2]])]);
    const result = setSoloRanges(project, 'clip-a', [{ start: 250, end: 500, slotIndex: 1 }]);
    expect(result.accepted).toBe(true);
    expect(result.composition.clips[0]!.soloRanges).toEqual([{ start: 250, end: 500, slotIndex: 1 }]);
    const json = serializeComposition(result.composition);
    const parsed = parseComposition(JSON.parse(json));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.project.clips[0]!.soloRanges).toEqual([{ start: 250, end: 500, slotIndex: 1 }]);
  });

  it('不同目标的独奏区间重叠被拒绝', () => {
    const project = composition([clipWith([[0, 0], [1, 2]])]);
    const result = setSoloRanges(project, 'clip-a', [
      { start: 0, end: 300, slotIndex: 0 },
      { start: 200, end: 400, slotIndex: 1 },
    ]);
    expect(result.accepted).toBe(false);
    expect(result.issues[0]?.code).toBe('solo-overlap');
  });

  it('撤下槽位时清理指向它的独奏区间', () => {
    const project = composition([clipWith([[1, 2]])]);
    const withSolo = setSoloRanges(project, 'clip-a', [{ start: 0, end: 500, slotIndex: 1 }]);
    const cleared = setSlotMode(withSolo.composition, 'clip-a', 1, 'clear');
    expect(cleared.composition.clips[0]!.soloRanges).toHaveLength(0);
  });
});
