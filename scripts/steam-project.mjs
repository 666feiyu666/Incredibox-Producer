#!/usr/bin/env node
// 只读现有工程，走与 CLI 相同的播放通道，逐轮核对稳定区间的实际舞台。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { compileComposition, gameVersionPreset, parseComposition } from '@ic/shared';
import { playComposition } from '../aicomposer/play.mjs';

const path = process.argv[2];
assert.ok(path, '请指定 schemaVersion 2 工程文件');
const parsed = parseComposition(JSON.parse(readFileSync(path, 'utf8')));
assert.ok(parsed.ok, parsed.message);
const project = parsed.project;
const plan = compileComposition(project);
const host = '127.0.0.1:' + Number(process.env.IC_WS_PORT ?? 9451);
async function state() {
  const response = await fetch('http://' + host + '/state', { signal: AbortSignal.timeout(3000) });
  assert.ok(response.ok);
  return response.json();
}
const { guest, lastTick } = await state();
assert.ok(guest?.adapterKind === 'dom' && guest.gameReady, guest?.gameBlocker ?? '请打开 Steam 混音舞台');
assert.equal(gameVersionPreset(guest.gameVersion)?.id, project.versionId, '工程与游戏版本不一致');
assert.ok(!lastTick || ['idle', 'error'].includes(lastTick.mode), '请先停止原有演奏');

const verified = new Set();
const problems = new Set();
const starts = new Map();
let end = 0;
const result = await playComposition(project, {
  url: 'ws://' + host + '/host',
  onTick(s) {
    if (!s.playing) return;
    if (!starts.has(s.bar)) starts.set(s.bar, performance.now());
    end = performance.now();
    const cycle = plan.cycles[s.bar - 1];
    if (!cycle || !s.observedStage || s.progress < 0.12 || s.progress > 0.75) return;
    const point = cycle.points.findLast(p => p.unit <= s.progress * 1000);
    if (!point || (s.progress - point.unit / 1000) * plan.durationSec < 0.4) return;
    const solo = point.stage.find(slot => slot.solo && slot.audible);
    const mismatch = point.stage.filter(slot => {
      const actual = s.observedStage[slot.slotIndex];
      return actual?.iconId !== slot.iconId || (slot.iconId !== null &&
        (actual.muted === slot.audible || actual.solo !== (slot === solo)));
    });
    if (mismatch.length) {
      problems.add('第 ' + s.bar + ' 轮，槽位 ' + mismatch.map(slot => slot.slotIndex + 1).join(','));
    } else verified.add(s.bar);
  },
});
assert.ok(result.ok, result.reason);
assert.equal(result.reason, 'end');
assert.deepEqual([...problems], [], '游戏回读与作品不符');
assert.deepEqual([...verified], plan.cycles.map((_, i) => i + 1), '未完整观测所有轮次');
await sleep(850);
const final = (await state()).lastTick;
assert.equal(final?.mode, 'idle');
assert.equal(final.completion?.reason, 'end');
assert.ok(final.observedStage?.every(s => !s.solo && (s.iconId === null || s.muted)), '演奏结束后舞台仍有未静音角色');
console.log(project.title, '已核对', verified.size, '轮，首末播放状态间隔',
  ((end - starts.get(1)) / 1000).toFixed(3), '秒，结束后舞台已静音');
