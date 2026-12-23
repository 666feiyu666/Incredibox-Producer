import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { emptyClip, emptyComposition } from '@ic/shared';
import { review } from './project.mjs';
import { buildContext } from './context.mjs';

const root = new URL('../../', import.meta.url);
const source = 'aicomposer/review/fixtures/review.v2.json';
const cli = (...args) => spawnSync(process.execPath, ['aicomposer/cli.mjs', ...args], {
  cwd: root, encoding: 'utf8',
});

function temporaryJson(t, value) {
  const path = join(tmpdir(), 'review-' + randomUUID() + '.json');
  writeFileSync(path, JSON.stringify(value), { flag: 'wx' });
  t.after(() => unlinkSync(path));
  return path;
}

// 技术样本始终静音，避免测试依赖作品中的特定编排。
function silent(id, repeat = 1, bonus = false) {
  const clip = emptyClip(id, id);
  Object.assign(clip.slots[0], { mode: 'set', iconId: 0, muteRanges: [{ start: 0, end: 1000 }] });
  return { ...clip, repeat, bonus };
}

test('原生独奏指向静音目标时，独奏仍在，逻辑可听时长为零', () => {
  const clip = silent('solo');
  clip.soloRanges.push({ slotIndex: 0, start: 100, end: 500 });
  const result = review(emptyComposition({ clips: [clip] }), { cycles: [1] });
  assert.deepEqual(result.coverage.B1, {
    presentCycles: 1, audibleUnits: 0, soloTargetUnits: 400, audiblePercent: 0,
  });
  assert.equal(result.silentUnits, 1000);
  assert.equal(result.soloRanges, 1);
  assert.equal(result.details[0].windows[1].solo, 'B1');
  assert.deepEqual(result.details[0].windows[1].audible, []);
  assert.equal(result.nominalSec, null);
});

test('重复轮按实际继承状态分组，独奏和 Bonus 分别区分', () => {
  const held = silent('held');
  Object.assign(held.slots[0], { mode: 'hold', iconId: null });
  const solo = silent('solo');
  solo.soloRanges.push({ slotIndex: 0, start: 0, end: 1000 });
  const result = review(emptyComposition({ clips: [silent('a', 2), held, solo, silent('b', 2, true)] }));
  assert.deepEqual(result.repeated, [[1, 2, 3], [5, 6]]);
  assert.deepEqual(result.variants[0].patterns, [[1, 2, 3], [4]]);
  assert.deepEqual(result.bonusCycles, [5, 6]);
});

test('比较展开轮次时区分重复序号、增删、移位和内容变化', () => {
  const base = emptyComposition({ clips: [silent('a', 2), silent('b')] });
  const other = emptyComposition({ clips: [silent('b', 1, true), silent('a'), silent('c')] });
  const diff = review(base, { other }).comparison;
  assert.deepEqual(diff.added, [{ cycle: 3, clipId: 'c', repeat: 1 }]);
  assert.deepEqual(diff.removed, [{ cycle: 2, clipId: 'a', repeat: 2 }]);
  assert.deepEqual(diff.moved.map(c => [c.from, c.to]), [[1, 2], [3, 1]]);
  assert.deepEqual(diff.changed, [{ clipId: 'b', repeat: 1, from: 3, to: 1, fields: ['bonus'] }]);
});

test('拒绝无效输入、跨版本和越界轮号', () => {
  const base = emptyComposition({ clips: [silent('a')] });
  assert.throws(() => review({}), /schemaVersion/);
  assert.throws(() => review(base, { cycles: [0] }), /轮号/);
  assert.throws(() => review(base, { other: { ...base, versionId: 'V1_Alpha' } }), /版本/);
});

test('测试工程只读复核，逐窗覆盖整轮，统计时长一致', () => {
  const json = readFileSync(new URL(source, root), 'utf8');
  const raw = JSON.parse(json);
  const count = raw.clips.reduce((total, clip) => total + clip.repeat, 0);
  const report = review(raw, { cycles: Array.from({ length: count }, (_, i) => i + 1) });
  assert.deepEqual(raw, JSON.parse(json));
  let audibleUnits = 0;
  for (const row of report.details) {
    let cursor = 0;
    for (const { start, end, audible } of row.windows) {
      assert.equal(start, cursor);
      assert.ok(end > start);
      cursor = end;
      audibleUnits += (end - start) * audible.length;
    }
    assert.equal(cursor, 1000);
  }
  assert.equal(Object.values(report.coverage).reduce((sum, v) => sum + v.audibleUnits, 0), audibleUnits);
});

test('review 从同一工程输出当前记录和指定轮次，比较参数与独立报告一致', () => {
  const raw = JSON.parse(readFileSync(new URL(source, root), 'utf8'));
  const result = cli('review', source, '--cycles', '1,2', '--compare', source);
  assert.equal(result.status, 0, result.stderr);
  const { history, ...current } = buildContext(raw, source);
  assert.deepEqual(JSON.parse(result.stdout), {
    context: { ...current, historyCount: 0 },
    project: review(raw, { cycles: [1, 2], other: raw }),
  });
});

test('review 保留反馈，隐藏归档和刚过期的观察，拒绝套用其他作品记录', t => {
  const raw = JSON.parse(readFileSync(new URL(source, root), 'utf8'));
  const previous = buildContext({ ...raw, title: '旧快照' }, source);
  previous.current.observations.push('旧观察');
  const notes = buildContext({ ...raw, title: '上次快照' }, source, previous);
  notes.current.decisions.push('旧决策');
  notes.brief.feedback.push('用户反馈');
  const path = temporaryJson(t, notes);
  const result = cli('review', source, '--notes', path);
  assert.equal(result.status, 0, result.stderr);
  const { context } = JSON.parse(result.stdout);
  assert.equal(context.historyCount, 2);
  assert.equal('history' in context, false);
  assert.deepEqual(context.brief, notes.brief);
  assert.doesNotMatch(result.stdout, /旧观察|旧决策/);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), notes);
  const mismatch = cli('review', temporaryJson(t, raw), '--notes', path);
  assert.notEqual(mismatch.status, 0);
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /路径不符/);
});

test('review 参数和输入错误不输出部分报告', t => {
  const other = temporaryJson(t, emptyComposition({ versionId: 'V5_Brazil', clips: [silent('other')] }));
  for (const extra of [['--cycles', '0'], ['--compare', other], ['--notes'], ['--out', 'x']]) {
    const result = cli('review', source, ...extra);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.trim());
    if (extra[0] === '--compare') assert.match(result.stderr, /同一游戏版本/);
  }
});
