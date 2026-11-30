/**
 * 旧格式（v1 CompositionProject）→ 循环片段作品（v2）的显式迁移（design.md §5.5）。
 *
 * 原则：
 *  · 不静默修复。冲突、缺少结束语义的事件一律进报告并标记阻塞；
 *  · 迁移结果（`project`）始终给出，作为「预览」，但 `blocking = true` 时不得直接采用；
 *  · 旧 BPM/拍数推算值只作为 `legacy-estimate` 候选，必须由用户确认后才成为参考时长。
 */

import { SLOT_COUNT } from './types.ts';
import {
  CYCLE_UNITS,
  MAX_TOTAL_CYCLES,
  emptyClip,
  validateComposition,
  type CycleClip,
  type CycleComposition,
  type CycleRange,
  type FocusRange,
  type ValidationIssue,
} from './cycle-project.ts';
import { looksLikeLegacyProject } from './serialize.ts';

const LEGACY_ACTIONS = new Set(['EQUIP', 'MUTE', 'UNMUTE', 'SOLO', 'CLEAR']);

/** 与旧调度器一致的同位置动作顺序 */
const ACTION_ORDER: Record<string, number> = { CLEAR: 0, EQUIP: 1, UNMUTE: 2, MUTE: 3, SOLO: 4 };

interface LegacyEvent {
  sourceId: string;
  bar: number;
  beat: number;
  slotIndex: number;
  action: string;
  iconId?: number;
  /** 原始数组顺序（同位置事件的稳定次序） */
  index: number;
}

export interface MigrationReport {
  /** 没有阻塞问题，可以直接采用 */
  ok: boolean;
  blocking: boolean;
  project: CycleComposition;
  issues: ValidationIssue[];
  legacy: {
    title: string;
    versionId: string;
    bpm: number;
    beatsPerBar: number;
    totalBars: number;
    eventCount: number;
  };
  /** 旧 BPM/拍数推算出的单循环时长（未确认的候选值） */
  estimatedDurationSec: number | null;
}

export { looksLikeLegacyProject };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded <= 0) return null;
  return rounded;
}

/**
 * 迁移旧作品。`raw` 可以是旧 JSON 对象，也可以是字符串。
 * 返回的 `project` 是可供预览/编辑的 v2 作品；阻塞项必须由用户处理后才能正式演奏。
 */
export function migrateLegacyProject(raw: unknown): MigrationReport {
  const issues: ValidationIssue[] = [];
  const push = (severity: ValidationIssue['severity'], code: string, message: string, extra: Partial<ValidationIssue> = {}) =>
    issues.push({ severity, code, message, ...extra });

  let input: unknown = raw;
  if (typeof raw === 'string') {
    try {
      input = JSON.parse(raw);
    } catch (err) {
      return {
        ok: false,
        blocking: true,
        project: {
          schemaVersion: 2,
          title: '迁移失败',
          versionId: 'SIM_Test',
          timing: { referenceDurationSec: null, source: 'unknown', confirmed: false },
          clips: [],
        },
        issues: [{ severity: 'error', code: 'migrate-unreadable', message: `旧谱无法解析：${String(err)}` }],
        legacy: { title: '', versionId: '', bpm: 120, beatsPerBar: 8, totalBars: 0, eventCount: 0 },
        estimatedDurationSec: null,
      };
    }
  }
  if (!isRecord(input)) {
    return {
      ok: false,
      blocking: true,
      project: {
        schemaVersion: 2,
        title: '迁移失败',
        versionId: 'SIM_Test',
        timing: { referenceDurationSec: null, source: 'unknown', confirmed: false },
        clips: [],
      },
      issues: [{ severity: 'error', code: 'migrate-unreadable', message: '旧谱不是一个 JSON 对象' }],
      legacy: { title: '', versionId: '', bpm: 120, beatsPerBar: 8, totalBars: 0, eventCount: 0 },
      estimatedDurationSec: null,
    };
  }

  const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : '迁移作品';
  const versionId = typeof input.versionId === 'string' && input.versionId ? input.versionId : 'SIM_Test';

  let bpm = typeof input.bpm === 'number' && Number.isFinite(input.bpm) && input.bpm > 0 ? input.bpm : 120;
  if (bpm !== input.bpm) push('warning', 'migrate-bpm', `旧谱 BPM 非法（${JSON.stringify(input.bpm)}），候选值按 120 处理，需重新确认`);

  const beatsRaw = positiveInt(input.beatsPerBar);
  let beatsPerBar = 8;
  if (beatsRaw !== null && beatsRaw <= 64) beatsPerBar = beatsRaw;
  else push('error', 'migrate-beats', `旧谱 beatsPerBar 非法（${JSON.stringify(input.beatsPerBar)}）：无法换算拍位置`);

  const rawEvents = Array.isArray(input.events) ? input.events : [];
  const events: LegacyEvent[] = [];
  rawEvents.forEach((item, index) => {
    if (!isRecord(item)) {
      push('warning', 'migrate-event-shape', `第 ${index + 1} 条事件不是对象，已跳过`, {});
      return;
    }
    const sourceId = typeof item.id === 'string' && item.id ? item.id : `#${index + 1}`;
    const action = typeof item.action === 'string' ? item.action.toUpperCase() : '';
    if (!LEGACY_ACTIONS.has(action)) {
      push('error', 'migrate-event-action', `事件 ${sourceId} 的动作非法或未知：${JSON.stringify(item.action)}`);
      return;
    }
    const bar = positiveInt(item.bar);
    if (bar === null) {
      push('error', 'migrate-event-time', `事件 ${sourceId} 的小节号非法：${JSON.stringify(item.bar)}`);
      return;
    }
    const beat = typeof item.beat === 'number' && Number.isFinite(item.beat) && item.beat >= 1 ? item.beat : null;
    if (beat === null) {
      push('error', 'migrate-event-time', `事件 ${sourceId} 的拍位置非法：${JSON.stringify(item.beat)}`);
      return;
    }
    const slotIndex = typeof item.slotIndex === 'number' ? Math.round(item.slotIndex) : Number.NaN;
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= SLOT_COUNT) {
      push('error', 'migrate-event-slot', `事件 ${sourceId} 的槽位非法：${JSON.stringify(item.slotIndex)}`);
      return;
    }
    let iconId: number | undefined;
    if (action === 'EQUIP') {
      const icon = typeof item.iconId === 'number' ? Math.round(item.iconId) : Number.NaN;
      if (!Number.isInteger(icon) || icon < 0 || icon >= 20) {
        push('error', 'migrate-event-icon', `事件 ${sourceId} 的音色编号非法：${JSON.stringify(item.iconId)}`);
        return;
      }
      iconId = icon;
    }
    events.push({ sourceId, bar, beat, slotIndex, action, ...(iconId === undefined ? {} : { iconId }), index });
  });

  const declaredBars = positiveInt(input.totalBars);
  const maxEventBar = events.reduce((max, event) => Math.max(max, event.bar), 0);
  const totalBars = Math.max(1, declaredBars ?? maxEventBar ?? 1);
  if (totalBars > MAX_TOTAL_CYCLES) {
    push('error', 'migrate-too-long', `旧谱共 ${totalBars} 轮，超过 ${MAX_TOTAL_CYCLES} 轮上限`);
  }

  // ---- 生成每个旧循环一张独立卡片 ----
  const clips: CycleClip[] = [];
  for (let bar = 1; bar <= totalBars; bar += 1) {
    clips.push(emptyClip(`循环 ${bar}`));
  }

  interface SlotState {
    iconId: number | null;
    muted: boolean;
    muteStart: number | null;
    equippedInCycle: boolean;
  }
  const state: SlotState[] = Array.from({ length: SLOT_COUNT }, () => ({
    iconId: null,
    muted: false,
    muteStart: null,
    equippedInCycle: false,
  }));

  const byCycle = new Map<number, LegacyEvent[]>();
  for (const event of events) {
    const rawUnit = Math.round(((event.beat - 1) / beatsPerBar) * CYCLE_UNITS);
    let cycleBar = event.bar;
    let unit = rawUnit;
    if (rawUnit >= CYCLE_UNITS) {
      // 即时事件落在 u=1000：归入下一轮起点（§5.5-3）
      cycleBar = event.bar + Math.floor(rawUnit / CYCLE_UNITS);
      unit = rawUnit % CYCLE_UNITS;
      push(
        'warning',
        'migrate-unit-overflow',
        `事件 ${event.sourceId} 落在第 ${event.bar} 轮的 u=1000，已归入第 ${cycleBar} 轮起点`,
        { at: unit },
      );
    }
    if (cycleBar > totalBars) {
      push(
        'error',
        'migrate-out-of-range',
        `事件 ${event.sourceId} 落在第 ${cycleBar} 轮，超出旧谱声明的 ${totalBars} 轮：需要先处理，不能静默扩容或删除`,
      );
      continue;
    }
    const list = byCycle.get(cycleBar);
    if (list) list.push({ ...event, beat: unit });
    else byCycle.set(cycleBar, [{ ...event, beat: unit }]);
  }

  const focusByCycle = new Map<number, FocusRange[]>();

  for (let bar = 1; bar <= totalBars; bar += 1) {
    const clip = clips[bar - 1]!;
    for (const slot of state) slot.equippedInCycle = false;
    // 上一轮持续的静音需要实体化为本片段的区间（§5.5-2）
    for (const slot of state) {
      if (slot.muted && slot.muteStart === null) slot.muteStart = 0;
    }

    const cycleEvents = (byCycle.get(bar) ?? []).slice();
    // 同位置事件：按旧调度器的动作顺序处理；若与原始顺序结果不同则报告冲突
    cycleEvents.sort((a, b) => a.beat - b.beat || ACTION_ORDER[a.action]! - ACTION_ORDER[b.action]! || a.index - b.index);

    const groups = new Map<string, LegacyEvent[]>();
    for (const event of cycleEvents) {
      const key = `${event.beat}:${event.slotIndex}`;
      const list = groups.get(key);
      if (list) list.push(event);
      else groups.set(key, [event]);
    }
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const rawOrder = [...list].sort((a, b) => a.index - b.index);
      const seeded = rawOrder.map((e) => `${e.action}${e.iconId ?? ''}`).join('→');
      const ordered = [...list].sort((a, b) => ACTION_ORDER[a.action]! - ACTION_ORDER[b.action]!).map((e) => `${e.action}${e.iconId ?? ''}`).join('→');
      if (seeded !== ordered) {
        push(
          'warning',
          'migrate-event-order',
          `第 ${bar} 轮位置 ${list[0]!.beat}/1000 槽位 ${list[0]!.slotIndex + 1} 有多条同位置事件，` +
            `原始顺序（${seeded}）与调度顺序（${ordered}）不一致，需要确认采用哪一种`,
          { slotIndex: list[0]!.slotIndex, at: list[0]!.beat },
        );
      }
    }

    const muteRanges: CycleRange[][] = Array.from({ length: SLOT_COUNT }, () => []);
    const closeMute = (slotIndex: number, unit: number) => {
      const slot = state[slotIndex]!;
      const start = slot.muteStart ?? 0;
      if (unit > start) muteRanges[slotIndex]!.push({ start, end: unit });
      slot.muted = false;
      slot.muteStart = null;
    };

    for (const event of cycleEvents) {
      const slot = state[event.slotIndex]!;
      const unit = Math.round(event.beat);
      switch (event.action) {
        case 'EQUIP': {
          const iconId = event.iconId!;
          if (unit > 0) {
            push(
              'error',
              'migrate-equip-midcycle',
              `事件 ${event.sourceId}：循环内换装（第 ${bar} 轮位置 ${unit}/1000）在游戏里无法精确落位。` +
                `建议前移到第 ${bar + 1 <= totalBars ? bar + 1 : bar} 轮起点，或保持循环内音色不变`,
              { at: unit, slotIndex: event.slotIndex },
            );
          }
          if (slot.equippedInCycle && slot.iconId !== null && slot.iconId !== iconId) {
            push(
              'error',
              'migrate-slot-conflict',
              `第 ${bar} 轮槽位 ${event.slotIndex + 1} 在同一轮内更换了两次音色（#${slot.iconId} → #${iconId}），` +
                '一个片段每槽只能有一个音色',
              { at: unit, slotIndex: event.slotIndex },
            );
          }
          slot.iconId = iconId;
          slot.equippedInCycle = true;
          break;
        }
        case 'CLEAR':
          if (slot.muted) closeMute(event.slotIndex, unit);
          slot.iconId = null;
          break;
        case 'MUTE':
          if (!slot.muted) {
            slot.muted = true;
            slot.muteStart = unit;
          }
          break;
        case 'UNMUTE':
          if (slot.muted) closeMute(event.slotIndex, unit);
          break;
        case 'SOLO': {
          push(
            'error',
            'migrate-solo',
            `事件 ${event.sourceId}：旧 SOLO 没有结束位置，无法等价表达。` +
              `预览已改写为「槽位 ${event.slotIndex + 1} 从 ${unit}/1000 到循环末的突出区间」，请确认后再接受迁移`,
            { at: unit, slotIndex: event.slotIndex },
          );
          const list = focusByCycle.get(bar) ?? [];
          list.push({ start: unit, end: CYCLE_UNITS, slotIndex: event.slotIndex });
          focusByCycle.set(bar, list);
          break;
        }
        default:
          break;
      }
    }

    // 轮末仍在静音的槽位：区间延到 1000，下一轮从自己的 0 重新开始
    for (let slotIndex = 0; slotIndex < SLOT_COUNT; slotIndex += 1) {
      const slot = state[slotIndex]!;
      if (slot.muted && slot.muteStart !== null) {
        if (CYCLE_UNITS > slot.muteStart) muteRanges[slotIndex]!.push({ start: slot.muteStart, end: CYCLE_UNITS });
        slot.muteStart = 0;
      }
    }

    clip.slots = clip.slots.map((slot) => ({
      slotIndex: slot.slotIndex,
      // 旧谱是「绝对快照」语义：没登台的槽位就是撤下，迁移后不能变成「沿用」
      mode: state[slot.slotIndex]!.iconId === null ? 'clear' : 'set',
      iconId: state[slot.slotIndex]!.iconId,
      muteRanges: muteRanges[slot.slotIndex] ?? [],
    }));
    clip.focusRanges = focusByCycle.get(bar) ?? [];
  }

  const perCycleSec = (60 / bpm) * beatsPerBar;
  const project: CycleComposition = {
    schemaVersion: 2,
    title,
    versionId,
    timing: {
      referenceDurationSec: Number(perCycleSec.toFixed(4)),
      source: 'legacy-estimate',
      confirmed: false,
    },
    clips,
  };

  const validation = validateComposition(project);
  for (const item of validation) {
    // 迁移自身已经报告过的同类问题不重复刷屏
    if (item.code === 'timing-unconfirmed') continue;
    issues.push(item);
  }

  const blocking = issues.some((i) => i.severity === 'error');
  return {
    ok: !blocking,
    blocking,
    project,
    issues,
    legacy: {
      title,
      versionId,
      bpm,
      beatsPerBar,
      totalBars,
      eventCount: rawEvents.length,
    },
    estimatedDurationSec: Number(perCycleSec.toFixed(4)),
  };
}
