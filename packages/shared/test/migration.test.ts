import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  migrateLegacyProject,
  looksLikeLegacyProject,
  parseComposition,
  serializeComposition,
  totalCycleCount,
  type MigrationReport,
} from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const brazilPath = resolve(here, '../../../compositions/brazil-one.json');

interface LegacySpec {
  title?: string;
  versionId?: string;
  bpm?: number;
  beatsPerBar?: number;
  totalBars?: number;
  events: Array<Record<string, unknown>>;
}

function legacy(spec: LegacySpec): Record<string, unknown> {
  return {
    title: spec.title ?? '旧谱',
    versionId: spec.versionId ?? 'V5_Brazil',
    bpm: spec.bpm ?? 60,
    beatsPerBar: spec.beatsPerBar ?? 8,
    totalBars: spec.totalBars ?? 2,
    events: spec.events,
  };
}

function event(id: string, bar: number, beat: number, slotIndex: number, action: string, iconId?: number) {
  return { id, bar, beat, slotIndex, action, ...(iconId === undefined ? {} : { iconId }) };
}

function codes(report: MigrationReport): string[] {
  return report.issues.map((i) => i.code);
}

describe('旧谱识别', () => {
  it('有 events、没有 schemaVersion 的是 v1', () => {
    expect(looksLikeLegacyProject(legacy({ events: [] }))).toBe(true);
    expect(looksLikeLegacyProject({ schemaVersion: 2, clips: [] })).toBe(false);
    expect(looksLikeLegacyProject('x')).toBe(false);
  });
});

describe('无冲突旧谱：完整往返', () => {
  const spec = legacy({
    title: '两轮律动',
    totalBars: 2,
    events: [
      event('e1', 1, 1, 0, 'EQUIP', 0),
      event('e2', 1, 1, 1, 'EQUIP', 2),
      event('e3', 2, 1, 0, 'MUTE'),
      event('e4', 2, 5, 0, 'UNMUTE'),
    ],
  });

  it('迁移没有阻塞项，每个旧循环生成一张独立卡片', () => {
    const report = migrateLegacyProject(spec);
    expect(report.blocking).toBe(false);
    expect(report.ok).toBe(true);
    expect(report.project.clips).toHaveLength(2);
    expect(report.project.clips.every((c) => c.repeat === 1)).toBe(true);
    expect(totalCycleCount(report.project)).toBe(2);
  });

  it('每轮完整音色与静音状态被实体化到各自片段', () => {
    const report = migrateLegacyProject(spec);
    const [first, second] = report.project.clips;
    expect(first!.slots[0]).toMatchObject({ iconId: 0, muteRanges: [] });
    expect(first!.slots[1]).toMatchObject({ iconId: 2 });
    expect(second!.slots[0]!.iconId).toBe(0);
    expect(second!.slots[0]!.muteRanges).toEqual([{ start: 0, end: 500 }]);
    // 旧谱是绝对快照语义：迁移结果里不能出现「沿用」，没登台的槽位必须是「撤下」
    expect(report.project.clips.every((clip) => clip.slots.every((slot) => slot.mode !== 'hold'))).toBe(true);
    expect(first!.slots[3]).toMatchObject({ mode: 'clear', iconId: null });
  });

  it('参考时长只作为未确认的候选值', () => {
    const report = migrateLegacyProject(spec);
    expect(report.estimatedDurationSec).toBeCloseTo(8, 4);
    expect(report.project.timing).toMatchObject({
      referenceDurationSec: 8,
      source: 'legacy-estimate',
      confirmed: false,
    });
  });

  it('迁移结果可以导出再导入（v2 严格解析通过）', () => {
    const report = migrateLegacyProject(spec);
    const json = serializeComposition(report.project);
    const parsed = parseComposition(JSON.parse(json));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(serializeComposition(parsed.project)).toBe(json);
    expect(parsed.project.clips[1]!.slots[0]!.muteRanges).toEqual([{ start: 0, end: 500 }]);
  });
});

describe('持续静音与边界复位', () => {
  it('跨轮持续的静音被实体化为下一片段从 0 开始的区间', () => {
    const report = migrateLegacyProject(
      legacy({
        totalBars: 2,
        events: [
          event('e1', 1, 1, 3, 'EQUIP', 15),
          event('e2', 1, 5, 3, 'MUTE'),
          event('e3', 2, 5, 3, 'UNMUTE'),
        ],
      }),
    );
    const [first, second] = report.project.clips;
    expect(first!.slots[3]!.muteRanges).toEqual([{ start: 500, end: 1000 }]);
    expect(second!.slots[3]!.muteRanges).toEqual([{ start: 0, end: 500 }]);
    expect(second!.slots[3]!.iconId).toBe(15);
  });

  it('beat 落在 beatsPerBar+1（u=1000）时归入下一轮起点', () => {
    const report = migrateLegacyProject(
      legacy({
        beatsPerBar: 8,
        totalBars: 2,
        events: [event('e1', 1, 1, 0, 'EQUIP', 0), event('e2', 1, 9, 0, 'MUTE')],
      }),
    );
    expect(codes(report)).toContain('migrate-unit-overflow');
    expect(report.project.clips[0]!.slots[0]!.muteRanges).toEqual([]);
    expect(report.project.clips[1]!.slots[0]!.muteRanges).toEqual([{ start: 0, end: 1000 }]);
  });

  it('事件超出旧谱声明的末尾时要求处理，不静默扩容', () => {
    const report = migrateLegacyProject(
      legacy({ totalBars: 2, events: [event('e1', 5, 1, 0, 'EQUIP', 0)] }),
    );
    expect(report.blocking).toBe(true);
    expect(codes(report)).toContain('migrate-out-of-range');
    expect(report.project.clips).toHaveLength(2);
  });
});

describe('阻塞级迁移项', () => {
  it('循环内换装（beat > 1）被标出并给出源位置', () => {
    const report = migrateLegacyProject(
      legacy({
        totalBars: 2,
        events: [event('e1', 1, 1, 0, 'EQUIP', 0), event('e2', 1, 5, 2, 'EQUIP', 10)],
      }),
    );
    expect(report.blocking).toBe(true);
    const issue = report.issues.find((i) => i.code === 'migrate-equip-midcycle')!;
    expect(issue.severity).toBe('error');
    expect(issue.message).toContain('e2');
    expect(issue.at).toBe(500);
  });

  it('旧 SOLO 没有结束位置：阻塞 + 突出区间预览', () => {
    const report = migrateLegacyProject(
      legacy({ totalBars: 1, events: [event('e1', 1, 1, 0, 'EQUIP', 0), event('e2', 1, 5, 0, 'SOLO')] }),
    );
    expect(report.blocking).toBe(true);
    expect(codes(report)).toContain('migrate-solo');
    expect(report.project.clips[0]!.focusRanges).toEqual([{ start: 500, end: 1000, slotIndex: 0 }]);
  });

  it('同槽位一轮内两次换不同音色被标为冲突', () => {
    const report = migrateLegacyProject(
      legacy({
        totalBars: 1,
        events: [
          event('e1', 1, 1, 0, 'EQUIP', 0),
          event('e2', 1, 1, 0, 'EQUIP', 4),
        ],
      }),
    );
    expect(report.blocking).toBe(true);
    expect(codes(report)).toContain('migrate-slot-conflict');
  });

  it('同位置事件在原始顺序与调度顺序下结果不同时列为待处理冲突', () => {
    const report = migrateLegacyProject(
      legacy({
        totalBars: 1,
        events: [
          event('e1', 1, 1, 0, 'EQUIP', 0),
          event('e2', 1, 5, 0, 'MUTE'),
          event('e3', 1, 5, 0, 'UNMUTE'),
        ],
      }),
    );
    const order = report.issues.find((i) => i.code === 'migrate-event-order')!;
    expect(order.severity).toBe('warning');
    expect(order.message).toContain('MUTE→UNMUTE');
    expect(order.at).toBe(500);
  });

  it('重复 iconId、非法时间同样进入报告', () => {
    const report = migrateLegacyProject(
      legacy({
        totalBars: 1,
        events: [
          event('e1', 1, 1, 0, 'EQUIP', 5),
          event('e2', 1, 1, 1, 'EQUIP', 5),
          event('e3', 0, 1, 2, 'MUTE'),
        ],
      }),
    );
    expect(report.blocking).toBe(true);
    expect(codes(report)).toContain('migrate-event-time');
    expect(codes(report)).toContain('icon-duplicate');
  });
});

describe('compositions/brazil-one.json 的迁移报告', () => {
  const raw = JSON.parse(readFileSync(brazilPath, 'utf8')) as Record<string, unknown>;
  const report = migrateLegacyProject(raw);

  it('识别为 14 轮旧谱并生成 14 张卡片', () => {
    expect(report.legacy.totalBars).toBe(14);
    expect(report.legacy.eventCount).toBe(35);
    expect(report.project.clips).toHaveLength(14);
    expect(report.project.clips.every((c) => c.slots.length === 7)).toBe(true);
  });

  it('推算的单循环时长是未确认候选值（8 秒）', () => {
    expect(report.estimatedDurationSec).toBeCloseTo(8, 3);
    expect(report.project.timing.source).toBe('legacy-estimate');
    expect(report.project.timing.confirmed).toBe(false);
  });

  it('循环内换装被列为阻塞项，报告里给出可定位的信息', () => {
    expect(report.blocking).toBe(true);
    const midCycle = report.issues.filter((i) => i.code === 'migrate-equip-midcycle');
    expect(midCycle.length).toBeGreaterThan(0);
    expect(midCycle.every((i) => typeof i.at === 'number' && typeof i.slotIndex === 'number')).toBe(true);
  });

  it('不要求该文件无损通过：报告保留所有未决项而不是静默丢弃', () => {
    expect(report.issues.length).toBeGreaterThan(0);
    expect(report.issues.every((i) => typeof i.message === 'string' && i.message.length > 0)).toBe(true);
  });
});
