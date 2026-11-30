import type { CueEvent, CompositionProject } from './types.ts';
import { ICON_COUNT, SLOT_COUNT } from './types.ts';
import { cloneProject, emptyProject, newEventId, sortEvents } from './state.ts';
import {
  normalizeComposition,
  validateComposition,
  type CycleClip,
  type CycleComposition,
  type CycleRange,
  type CycleSlot,
  type CycleSlotMode,
  type FocusRange,
  type ValidationIssue,
} from './cycle-project.ts';

const ACTIONS = new Set(['EQUIP', 'MUTE', 'UNMUTE', 'SOLO', 'CLEAR']);

function num(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(num(value, fallback));
  return Math.min(max, Math.max(min, n));
}

/** 严格取整范围：超出范围直接判定非法（槽位 / 图标 ID 不能靠 clamp 救回来） */
function intInRange(value: unknown, min: number, max: number): number | null {
  const n = Math.round(num(value, Number.NaN));
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

/**
 * 宽松解析 + 归一化：导入任意 JSON（手工编辑、旧版本、第三方工具生成）都尽量救回来。
 * 无法修复的字段回退到默认值，并在 events 里丢弃非法项。
 */
export function parseProject(raw: unknown): CompositionProject {
  const base = emptyProject();
  if (typeof raw !== 'object' || raw === null) return base;
  const obj = raw as Record<string, unknown>;
  const beatsPerBar = clampInt(obj.beatsPerBar, 1, 64, base.beatsPerBar);
  const project: CompositionProject = {
    title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : base.title,
    versionId: typeof obj.versionId === 'string' && obj.versionId ? obj.versionId : base.versionId,
    bpm: Math.min(400, Math.max(20, num(obj.bpm, base.bpm))),
    beatsPerBar,
    totalBars: clampInt(obj.totalBars, 1, 1024, base.totalBars),
    events: [],
  };

  const rawEvents = Array.isArray(obj.events) ? obj.events : [];
  const events: CueEvent[] = [];
  for (const item of rawEvents) {
    if (typeof item !== 'object' || item === null) continue;
    const e = item as Record<string, unknown>;
    const action = typeof e.action === 'string' ? e.action.toUpperCase() : '';
    if (!ACTIONS.has(action)) continue;
    const bar = clampInt(e.bar, 1, 1024, 1);
    const beat = Math.min(beatsPerBar + 1, Math.max(1, num(e.beat, 1)));
    const slotIndex = intInRange(e.slotIndex, 0, SLOT_COUNT - 1);
    if (slotIndex === null) continue;
    if (action === 'EQUIP') {
      const iconId = intInRange(e.iconId, 0, ICON_COUNT - 1);
      if (iconId === null) continue;
      events.push({ id: typeof e.id === 'string' && e.id ? e.id : newEventId(), bar, beat, slotIndex, action: 'EQUIP', iconId });
    } else {
      events.push({
        id: typeof e.id === 'string' && e.id ? e.id : newEventId(),
        bar,
        beat,
        slotIndex,
        action: action as CueEvent['action'],
      });
    }
  }

  project.events = sortEvents(events);
  const maxBar = project.events.reduce((m, e) => Math.max(m, e.bar), 0);
  project.totalBars = Math.max(project.totalBars, maxBar);
  return project;
}

export function serializeProject(project: CompositionProject): string {
  return JSON.stringify(cloneProject(project), null, 2);
}

// ---------------------------------------------------------------------------
// schemaVersion 2：循环片段作品
// ---------------------------------------------------------------------------

/**
 * 稳定序列化：固定键序、槽位按 slotIndex 排序、区间已规范化。
 * 只保存创作内容与参考时钟；播放状态、编译结果、设备延迟都不写进作品。
 */
export function serializeComposition(project: CycleComposition): string {
  const normalized = normalizeComposition(project);
  return JSON.stringify(
    {
      schemaVersion: 2,
      title: normalized.title,
      versionId: normalized.versionId,
      timing: {
        referenceDurationSec: normalized.timing.referenceDurationSec,
        source: normalized.timing.source,
        confirmed: normalized.timing.confirmed,
      },
      clips: normalized.clips.map((clip) => ({
        id: clip.id,
        name: clip.name,
        repeat: clip.repeat,
        slots: clip.slots.map((slot) => ({
          slotIndex: slot.slotIndex,
          mode: slot.mode,
          iconId: slot.iconId,
          muteRanges: slot.muteRanges.map((range) => ({ start: range.start, end: range.end })),
        })),
        focusRanges: clip.focusRanges.map((range) => ({
          start: range.start,
          end: range.end,
          slotIndex: range.slotIndex,
        })),
      })),
    },
    null,
    2,
  );
}

export type CompositionParseResult =
  | { ok: true; project: CycleComposition }
  | {
      ok: false;
      /** legacy = 旧格式（需显式迁移）；future-version = 未知更高版本（保留原文件）；invalid = 内容不合法 */
      kind: 'legacy' | 'future-version' | 'invalid' | 'unreadable';
      message: string;
      issues: ValidationIssue[];
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 是否看起来是旧的 CompositionProject（v1：有 events、没有 schemaVersion） */
export function looksLikeLegacyProject(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (raw.schemaVersion !== undefined) return false;
  return Array.isArray(raw.events) || typeof raw.totalBars === 'number';
}

/**
 * 严格解析 v2 作品：不裁剪、不修复、不退回空作品。
 * 任何结构性错误都会作为 issue 返回，调用方必须保留原文件并把原因展示给用户。
 */
export function parseComposition(raw: unknown): CompositionParseResult {
  if (!isRecord(raw)) {
    return { ok: false, kind: 'unreadable', message: '作品文件不是一个 JSON 对象', issues: [] };
  }
  if (raw.schemaVersion !== undefined) {
    if (typeof raw.schemaVersion !== 'number' || !Number.isFinite(raw.schemaVersion)) {
      return {
        ok: false,
        kind: 'invalid',
        message: `schemaVersion 非法：${JSON.stringify(raw.schemaVersion)}`,
        issues: [],
      };
    }
    if (raw.schemaVersion > 2) {
      return {
        ok: false,
        kind: 'future-version',
        message: `作品使用了更高的 schemaVersion ${raw.schemaVersion}：本版本无法打开，原文件已保留`,
        issues: [],
      };
    }
    if (raw.schemaVersion !== 2) {
      return {
        ok: false,
        kind: 'invalid',
        message: `未知的 schemaVersion ${raw.schemaVersion}`,
        issues: [],
      };
    }
  } else {
    if (looksLikeLegacyProject(raw)) {
      return {
        ok: false,
        kind: 'legacy',
        message: '这是旧格式乐谱（v1）：需要显式迁移，不能直接交给宽松解析器静默修复',
        issues: [],
      };
    }
    return { ok: false, kind: 'invalid', message: '缺少 schemaVersion，且不是已知的旧格式', issues: [] };
  }

  const issues: ValidationIssue[] = [];
  const fail = (code: string, message: string): CompositionParseResult => ({
    ok: false,
    kind: 'invalid',
    message,
    issues: [...issues, { severity: 'error', code, message }],
  });

  if (typeof raw.title !== 'string') return fail('title', 'title 必须是字符串');
  if (typeof raw.versionId !== 'string' || raw.versionId === '') {
    return fail('version-missing', '必须固定一个 Incredibox 版本（versionId）');
  }

  const rawTiming = raw.timing;
  if (!isRecord(rawTiming)) return fail('timing-missing', '缺少 timing 参考时钟信息');
  const reference = rawTiming.referenceDurationSec;
  if (reference !== null && (typeof reference !== 'number' || !Number.isFinite(reference))) {
    return fail('timing-value', 'timing.referenceDurationSec 必须是数字或 null');
  }
  const source = rawTiming.source;
  if (source !== 'measured' && source !== 'manual' && source !== 'legacy-estimate' && source !== 'unknown') {
    return fail('timing-source', `timing.source 非法：${JSON.stringify(source)}`);
  }
  if (typeof rawTiming.confirmed !== 'boolean') return fail('timing-confirmed', 'timing.confirmed 必须是布尔值');

  if (!Array.isArray(raw.clips)) return fail('clips-missing', 'clips 必须是数组（它就是排列）');

  const clips: CycleClip[] = [];
  for (const [index, rawClip] of raw.clips.entries()) {
    if (!isRecord(rawClip)) return fail('clip-shape', `第 ${index + 1} 张卡片不是对象`);
    if (typeof rawClip.id !== 'string' || rawClip.id === '') {
      return fail('clip-id', `第 ${index + 1} 张卡片缺少稳定 ID`);
    }
    if (typeof rawClip.name !== 'string') return fail('clip-name', `片段 ${rawClip.id} 的 name 必须是字符串`);
    if (typeof rawClip.repeat !== 'number') return fail('clip-repeat', `片段 ${rawClip.id} 的 repeat 必须是数字`);
    if (!Array.isArray(rawClip.slots)) return fail('slot-count', `片段 ${rawClip.id} 缺少 slots 数组`);
    if (!Array.isArray(rawClip.focusRanges)) return fail('focus-missing', `片段 ${rawClip.id} 缺少 focusRanges 数组`);

    const slots: CycleSlot[] = [];
    for (const rawSlot of rawClip.slots) {
      if (!isRecord(rawSlot)) return fail('slot-shape', `片段 ${rawClip.id} 里有非对象的槽位`);
      if (typeof rawSlot.slotIndex !== 'number') return fail('slot-index', `片段 ${rawClip.id} 的槽位缺少 slotIndex`);
      const iconId = rawSlot.iconId;
      if (iconId !== null && typeof iconId !== 'number') {
        return fail('icon-range', `片段 ${rawClip.id} 槽位 ${rawSlot.slotIndex} 的 iconId 必须是数字或 null`);
      }
      const rawMode = rawSlot.mode;
      if (rawMode !== undefined && rawMode !== 'hold' && rawMode !== 'set' && rawMode !== 'clear') {
        return fail('slot-mode', `片段 ${rawClip.id} 槽位 ${rawSlot.slotIndex} 的 mode 非法：${JSON.stringify(rawMode)}`);
      }
      // 旧作品没有 mode：按当年的「绝对快照」语义解释 —— iconId 为 null 就是撤下，而不是沿用
      const mode: CycleSlotMode = rawMode ?? (iconId === null ? 'clear' : 'set');
      if (!Array.isArray(rawSlot.muteRanges)) {
        return fail('mute-ranges-missing', `片段 ${rawClip.id} 槽位 ${rawSlot.slotIndex} 缺少 muteRanges`);
      }
      const muteRanges: CycleRange[] = [];
      for (const rawRange of rawSlot.muteRanges) {
        if (!isRecord(rawRange) || typeof rawRange.start !== 'number' || typeof rawRange.end !== 'number') {
          return fail('range-bounds', `片段 ${rawClip.id} 槽位 ${rawSlot.slotIndex} 的静音区间格式非法`);
        }
        muteRanges.push({ start: rawRange.start, end: rawRange.end });
      }
      slots.push({ slotIndex: rawSlot.slotIndex, mode, iconId, muteRanges });
    }

    const focusRanges: FocusRange[] = [];
    for (const rawRange of rawClip.focusRanges) {
      if (
        !isRecord(rawRange) ||
        typeof rawRange.start !== 'number' ||
        typeof rawRange.end !== 'number' ||
        typeof rawRange.slotIndex !== 'number'
      ) {
        return fail('focus-bounds', `片段 ${rawClip.id} 的突出区间格式非法`);
      }
      focusRanges.push({ start: rawRange.start, end: rawRange.end, slotIndex: rawRange.slotIndex });
    }

    clips.push({ id: rawClip.id, name: rawClip.name, repeat: rawClip.repeat, slots, focusRanges });
  }

  const project: CycleComposition = {
    schemaVersion: 2,
    title: raw.title,
    versionId: raw.versionId,
    timing: {
      referenceDurationSec: reference,
      source,
      confirmed: rawTiming.confirmed,
    },
    clips,
  };

  const validation = validateComposition(project);
  const blocking = validation.filter((i) => i.severity === 'error');
  if (blocking.length > 0) {
    return {
      ok: false,
      kind: 'invalid',
      message: `作品内容不合法（${blocking.length} 个阻塞问题）：${blocking[0]?.message ?? ''}`,
      issues: validation,
    };
  }

  return { ok: true, project: normalizeComposition(project) };
}

