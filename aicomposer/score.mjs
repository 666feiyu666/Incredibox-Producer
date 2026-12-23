// aicomposer/score.mjs —— 编排描述（score）解析 + 编译成 schemaVersion 2 作品
import {
  ICONS,
  CYCLE_UNITS,
  emptyClip,
  emptyComposition,
  SLOT_COUNT,
  compileComposition,
  planExecution,
  serializeComposition,
  DEFAULT_DEVICE_CAPABILITIES,
} from '@ic/shared';

// 仅显式指定 tailMute 时，轮尾八分之一静音。
const TAIL_START = CYCLE_UNITS * 7 / 8;

const PREFIX_TO_GROUP = { B: 'beats', E: 'effects', M: 'melodies', V: 'voices' };

function fail(message) {
  const err = new Error(message);
  err.isUserError = true;
  throw err;
}

/** 解析单个 slots 项：null → clear；数字 0-19 → iconId；"B1".."V5" → iconId */
export function parseIcon(value) {
  if (value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value >= 20) fail(`iconId 必须是 0-19 的整数，收到 ${value}`);
    return value;
  }
  if (typeof value === 'string') {
    const m = /^([BEMV])([1-5])$/i.exec(value.trim());
    if (!m) fail(`无法识别音色符号「${value}」：应为 B1-B5 / E1-E5 / M1-M5 / V1-V5，或数字 0-19`);
    const group = PREFIX_TO_GROUP[m[1].toUpperCase()];
    const inGroup = ICONS.filter((i) => i.group === group).sort((a, b) => a.id - b.id);
    const icon = inGroup[Number(m[2]) - 1];
    if (!icon) fail(`音色「${value}」超出 ${group} 分组范围`);
    return icon.id;
  }
  fail(`slots 项必须是 null / 数字 / 符号名，收到 ${JSON.stringify(value)}`);
  return null;
}

function validateScore(score) {
  if (!score || typeof score !== 'object') fail('score 必须是一个 JSON 对象');
  if (typeof score.title !== 'string' || score.title.trim() === '') fail('score.title 必填');
  if (typeof score.versionId !== 'string' || score.versionId === '') fail('score.versionId 必填');
  if (!Number.isFinite(score.durationSec) || score.durationSec <= 0) fail('score.durationSec 必须是正数（秒）');
  const source = score.timingSource ?? 'manual';
  if (!['measured', 'manual', 'legacy-estimate', 'unknown'].includes(source)) {
    fail(`score.timingSource 非法：${JSON.stringify(score.timingSource)}`);
  }
  if (!Array.isArray(score.clips) || score.clips.length === 0) fail('score.clips 必须是非空数组');
  score.clips.forEach((clip, i) => {
    if (!clip || typeof clip !== 'object') fail(`第 ${i + 1} 张卡不是对象`);
    if (typeof clip.name !== 'string' || clip.name.trim() === '') fail(`第 ${i + 1} 张卡缺少 name`);
    if (!Array.isArray(clip.slots) || clip.slots.length !== SLOT_COUNT) {
      fail(`第 ${i + 1} 张卡的 slots 必须是长度 ${SLOT_COUNT} 的数组`);
    }
    if (clip.tailMute !== undefined) {
      if (!Array.isArray(clip.tailMute)) fail(`第 ${i + 1} 张卡的 tailMute 必须是数组`);
      for (const s of clip.tailMute) {
        if (!Number.isInteger(s) || s < 0 || s >= SLOT_COUNT) fail(`第 ${i + 1} 张卡的 tailMute 含非法槽位 ${s}`);
      }
    }
  });
}

function buildClip(clip, index) {
  const result = emptyClip(clip.name, `ac-${String(index + 1).padStart(2, '0')}`);
  const tail = new Set(clip.tailMute);
  for (const slot of result.slots) {
    slot.iconId = parseIcon(clip.slots[slot.slotIndex]);
    slot.mode = slot.iconId === null ? 'clear' : 'set';
    if (slot.iconId !== null && tail.has(slot.slotIndex)) {
      slot.muteRanges.push({ start: TAIL_START, end: CYCLE_UNITS });
    }
  }
  result.bonus = clip.bonus === true;
  return result;
}

export function scoreToComposition(score) {
  validateScore(score);
  return emptyComposition({
    title: score.title,
    versionId: score.versionId,
    timing: {
      referenceDurationSec: score.durationSec,
      source: score.timingSource ?? 'manual',
      confirmed: true,
    },
    clips: score.clips.map(buildClip),
  });
}

export function composeFromScore(score) {
  const project = scoreToComposition(score);
  const plan = compileComposition(project);
  const execution = planExecution(plan, DEFAULT_DEVICE_CAPABILITIES, { mode: 'arrange' });
  return { ok: !execution.blocking, project, issues: execution.issues, plan, execution };
}

export function compositionToJson(project) {
  return serializeComposition(project);
}
