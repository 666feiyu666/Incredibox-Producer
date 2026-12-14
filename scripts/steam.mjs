#!/usr/bin/env node
// 对已经打开的 Steam 混音舞台执行静音验收，不写项目库。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { playComposition } from '../aicomposer/play.mjs';
import { emptyClip, emptyComposition, gameVersionPreset } from '../packages/shared/src/index.ts';

const host = '127.0.0.1:' + Number(process.env.IC_WS_PORT ?? 9451);
const read = async () => {
  const response = await fetch('http://' + host + '/eval', {
    method: 'POST', signal: AbortSignal.timeout(3000),
    body: `(() => {
      const a = window.__INCREDIBOX_AGENT__.agent;
      return { info: a.getInfo(), mode: a.transport.currentMode, stage: a.adapter.observeStage() };
    })()`,
  });
  const { ok, value, error } = await response.json();
  assert.ok(ok, error);
  return value;
};

let current = await read();
const deadline = Date.now() + 15000;
while (current.info.adapterKind === 'dom' && (!current.info.gameReady || !current.info.hasLoopClock)
    && Date.now() < deadline) {
  await sleep(250);
  current = await read();
}
const { info, mode, stage } = current;
assert.equal(info.adapterKind, 'dom', '需要 Steam 游戏');
assert.ok(info.gameReady, info.gameBlocker ?? '请进入混音舞台并关闭菜单');
assert.equal(info.clockSource, 'hook', '需等待游戏音频时钟就绪');
assert.ok(mode === 'idle' || mode === 'error', '请先停止演奏');
assert.ok(stage?.some(s => s.iconId !== null) && stage.every(s => !s.solo && (s.iconId === null || s.muted)),
  '请先在游戏中装载至少一个角色，关闭独奏并将所有角色静音');
const version = gameVersionPreset(info.gameVersion);
assert.ok(version);
const clip = emptyClip('舞台核对');
for (const slot of clip.slots) {
  const { iconId } = stage[slot.slotIndex];
  if (iconId !== null) Object.assign(slot, { iconId, mode: 'set', muteRanges: [{ start: 0, end: 1000 }] });
}
const composition = emptyComposition({
  versionId: version.id, clips: [clip],
  timing: { confirmed: true, referenceDurationSec: info.loopDuration, source: 'measured' },
});
const url = 'ws://' + host + '/host';
const refused = await playComposition({ ...composition, versionId: 'SIM_Test' }, { url, timeoutMs: 3000, log: () => {} });
assert.ok(!refused.ok && refused.errors > 0 && refused.reason.includes('SIM_Test'), refused.reason);
assert.deepEqual((await read()).stage, stage);
const ws = new WebSocket(url);
const send = command => ws.send(JSON.stringify(command));
let runId;
let states = [];
let errors = [];
ws.on('message', raw => {
  const event = JSON.parse(String(raw));
  if (event.type === 'tick') states.push(event.state);
  if (event.type === 'issues' && event.runId === runId) errors = event.issues.filter(i => i.severity === 'error');
});
const start = (project, mode = 'once') => {
  states = [];
  errors = [];
  runId = crypto.randomUUID();
  send({ type: 'composition:play', mode, composition: project, runId });
};
const waitFor = async (label, condition) => {
  const until = Date.now() + (info.loopDuration * 3 + 5) * 1000;
  while (!condition()) {
    if (Date.now() > until || errors.length) throw Error(label + ' ' + JSON.stringify({ errors, mode: states.at(-1)?.mode, bar: states.at(-1)?.bar }));
    await sleep(40);
  }
};
const saw = mode => states.some(s => s.mode === mode && s.cursor?.runId === runId);
try {
  await once(ws, 'open');
  start({ ...composition, timing: { ...composition.timing, referenceDurationSec: 1 + info.loopDuration } });
  await waitFor('错误时长应拒绝', () => errors.some(i => i.code === 'duration-mismatch'));
  assert.deepEqual((await read()).stage, stage);
  start(composition);
  await waitFor('等待起播', () => saw('waitingBoundary'));
  send({ type: 'composition:stop', runId });
  await waitFor('停止', () => states.at(-1)?.mode === 'idle');
  assert.deepEqual(states.at(-1).completion, { runId, reason: 'stop' });
  const stopped = runId;
  start(composition);
  await waitFor('进入第一轮', () => saw('playing'));
  send({ type: 'composition:stop', runId: stopped });
  const audioStart = (await read()).info.audioTime;
  const started = performance.now();
  await waitFor('自然结束', () => states.at(-1)?.mode === 'idle');
  assert.deepEqual(states.at(-1).completion, { runId, reason: 'end' });
  const wallSec = (performance.now() - started) / 1000;
  const after = await read();
  const audioSec = after.info.audioTime - audioStart;
  assert.ok(Math.abs(audioSec - info.loopDuration) < 0.25, '游戏音频轮长 ' + audioSec);
  assert.deepEqual(after.stage, stage);
  console.log(version.label, '版本与时长拦截、停止、整轮静音、舞台回读通过，音频时钟',
    audioSec.toFixed(3), '秒，实际耗时', wallSec.toFixed(3), '秒');
  if (Math.abs(wallSec - audioSec) >= 0.25) console.warn('游戏音频时钟与系统计时偏差较大，请检查音频设备和窗口状态');

  if (process.argv.includes('--gestures')) {
    const occupied = stage.filter(s => s.iconId !== null);
    assert.ok(occupied.length >= 2, '撤下测试需要至少两个已静音的角色');
    const { slotIndex, iconId } = occupied.at(-1);
    const clear = structuredClone(clip);
    clear.id += '-clear';
    Object.assign(clear.slots[slotIndex], { mode: 'clear', iconId: null, muteRanges: [] });
    const back = { ...clip, id: clip.id + '-back' };
    start({ ...composition, clips: [clip, clear, back] }, 'arrange');
    const observed = (bar, from, to, id) => states.some(s => s.cursor?.runId === runId &&
      s.playing && s.bar === bar && s.progress >= from && s.progress <= to &&
      s.observedStage?.[slotIndex]?.iconId === id && (id === null || s.observedStage[slotIndex].muted));
    await waitFor('保留第一轮末尾', () => observed(1, 0.9, 0.99, iconId));
    await waitFor('第二轮撤下', () => observed(2, 0.2, 0.7, null));
    await waitFor('第三轮装回', () => observed(3, 0, 0.2, iconId));
    await waitFor('三轮结束', () => states.at(-1)?.mode === 'idle');
    assert.deepEqual((await read()).stage, stage);
    console.log('三轮撤下和装回通过，舞台与测试前一致');
  }
} finally {
  if (ws.readyState === WebSocket.OPEN && runId) send({ type: 'composition:stop', runId });
  ws.close();
}
