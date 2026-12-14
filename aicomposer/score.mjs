// aicomposer/score.mjs —— 编排描述（score）解析 + 编译成 schemaVersion 2 作品 + 自动补换装静音
import {
  ICONS,
  SLOT_COUNT,
  compileComposition,
  planExecution,
  blockingIssues,
  serializeComposition,
  validateComposition,
  DEFAULT_DEVICE_CAPABILITIES,
} from '@ic/shared';

/** 换装静音窗口：本圈结尾 [TAIL_START, 1000) 静音 */
const TAIL_START = 875; // 默认提前一轮的 1/8 开始换装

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
  if (typeof score.durationSec !== 'number' || !(score.durationSec > 0)) fail('score.durationSec 必须是正数（秒）');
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
  const tail = new Set(Array.isArray(clip.tailMute) ? clip.tailMute : []);
  const slots = clip.slots.map((value, slotIndex) => {
    const iconId = parseIcon(value);
    const mode = iconId === null ? 'clear' : 'set';
    const muteRanges = iconId !== null && tail.has(slotIndex) ? [{ start: TAIL_START, end: 1000 }] : [];
    return { slotIndex, mode, iconId, muteRanges };
  });
  return {
    id: `ac-${String(index + 1).padStart(2, '0')}`,
    name: clip.name,
    repeat: 1,
    slots,
    focusRanges: [],
    soloRanges: [],
    bonus: clip.bonus === true,
  };
}

export function scoreToComposition(score) {
  validateScore(score);
  const clips = score.clips.map(buildClip);
  return {
    schemaVersion: 2,
    title: score.title,
    versionId: score.versionId,
    timing: {
      referenceDurationSec: score.durationSec,
      source: score.timingSource ?? 'manual',
      confirmed: true,
    },
    clips,
  };
}

function hasTailMute(slot) {
  return slot.muteRanges.some((r) => r.start <= TAIL_START && r.end >= 1000);
}

/**
 * 自动补换装静音：凡是「上一圈某槽位直接换成另一音色、且结尾没有静音」的转场，
 * 给上一圈该槽位补 [TAIL_START,1000)，避免 planExecution 因换装窗口不足而阻塞。
 * 返回补了哪些位置，供命令行报告。
 */
export function autoTailMute(clips) {
  const added = [];
  for (let i = 1; i < clips.length; i += 1) {
    const prev = clips[i - 1];
    const next = clips[i];
    for (let s = 0; s < SLOT_COUNT; s += 1) {
      const prevSlot = prev.slots[s];
      if (!prevSlot) continue;
      const before = prevSlot.iconId;
      const after = next.slots[s]?.iconId ?? null;
      if (before === null || after === null || before === after) continue;
      if (hasTailMute(prevSlot)) continue;
      prevSlot.muteRanges.push({ start: TAIL_START, end: 1000 });
      added.push({ clipIndex: i - 1, clipName: prev.name, slotIndex: s });
    }
  }
  return added;
}

export function composeFromScore(score) {
  const project = scoreToComposition(score);
  const added = autoTailMute(project.clips);

  const issues = validateComposition(project);
  const errors = blockingIssues(issues);
  if (errors.length > 0) {
    return { ok: false, project, added, issues };
  }
  const plan = compileComposition(project);
  const execution = planExecution(plan, DEFAULT_DEVICE_CAPABILITIES, { mode: 'arrange' });
  const blocking = blockingIssues(execution.issues);
  if (blocking.length > 0) {
    return { ok: false, project, added, issues: execution.issues };
  }
  return { ok: true, project, added, issues: execution.issues, plan, execution };
}

export function compositionToJson(project) {
  return serializeComposition(project);
}
