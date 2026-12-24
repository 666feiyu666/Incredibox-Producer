import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { composeFromScore, scoreToComposition } from './score.mjs';

const source = 'review/fixtures/change.score.json';
const cwd = new URL('./', import.meta.url);
const sample = () => JSON.parse(readFileSync(new URL(source, cwd), 'utf8'));
const cli = (...args) => spawnSync(process.execPath, ['cli.mjs', ...args], { cwd, encoding: 'utf8' });

test('同槽替换及跨槽互换均由设备规划，写入的静音只来自 tailMute', t => {
  const score = sample();
  const expected = scoreToComposition(score);
  const result = composeFromScore(score);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.deepEqual(result.project, expected);
  assert.deepEqual(score, sample());
  assert.deepEqual(result.project.clips.flatMap(c => c.slots.flatMap(s => s.muteRanges)), [
    { start: 875, end: 1000 },
  ]);
  assert.deepEqual(result.project.clips[1].slots[1].muteRanges, [{ start: 875, end: 1000 }]);
  assert.deepEqual([...result.execution.prepareAt.keys()], [1, 2]);

  const output = join(tmpdir(), 'compose-' + randomUUID() + '.json');
  t.after(() => rmSync(output, { force: true }));
  const composed = cli('compose', source, '-o', output);
  assert.equal(composed.status, 0, composed.stderr);
  assert.doesNotMatch(composed.stdout, /自动补/);
  assert.match(composed.stdout, /Bonus 已选 0 轮/);
  const duration = /过场额外时长 0\.00s · 预计总时长 16\.00s/;
  assert.match(composed.stdout, duration);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), expected);
  const checked = cli('check', output);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, duration);
});

test('同轮重复使用音色仍然阻塞，失败也不修改任何静音区间', () => {
  const score = sample();
  score.clips[1].slots[1] = 'B2';
  const result = composeFromScore(score);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some(issue => issue.code === 'icon-duplicate'));
  assert.deepEqual(result.project, scoreToComposition(score));
});
