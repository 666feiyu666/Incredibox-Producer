import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { VERSION_PRESETS } from '@ic/shared';
import { buildContext, projectSource } from './context.mjs';

const root = new URL('../../', import.meta.url);
const source = 'aicomposer/review/fixtures/review.v2.json';
const project = JSON.parse(readFileSync(new URL(source, root), 'utf8'));
const alphaReference = '.agents/skills/aicomposer/references/versions/V1_Alpha.md';

test('来源统一为仓库相对路径，CLI 可从其他目录运行', () => {
  assert.equal(projectSource(new URL(source, root)), source);
  const result = spawnSync(process.execPath, ['../context.mjs', './review.v2.json'], {
    encoding: 'utf8', cwd: new URL('./fixtures/', import.meta.url),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), buildContext(project, source));
});

test('CLI 输出可直接复用，空白和键序变化不让记录过期', () => {
  const result = spawnSync(process.execPath, ['aicomposer/review/context.mjs', source], {
    encoding: 'utf8', cwd: root,
  });
  assert.equal(result.status, 0, result.stderr);
  const template = JSON.parse(result.stdout);
  assert.equal(template.source, source);
  assert.equal(template.reference, alphaReference);
  assert.equal(template.brief.theme, '');
  template.current.observations.push('测试观测');
  const reordered = Object.fromEntries(Object.entries(project).reverse());
  assert.deepEqual(buildContext(reordered, source, template), template);
});

test('修订保留目标，过期观察和决策只归档一次', () => {
  const previous = buildContext(project, source);
  previous.current.observations.push('上次核对');
  previous.current.decisions.push('上次结论');
  previous.brief.feedback.push('用户反馈');
  const changed = { ...project, title: project.title + ' 修订' };
  const next = buildContext(changed, source, previous);
  assert.notEqual(next.current.sha256, previous.current.sha256);
  assert.deepEqual(next.brief, previous.brief);
  assert.deepEqual(next.history, [previous.current]);
  assert.deepEqual(next.current.observations, []);
  assert.deepEqual(next.current.decisions, []);
  assert.deepEqual(buildContext(changed, source, next), next);
});

test('拒绝跨作品、跨版本套用', () => {
  const notes = buildContext(project, source);
  const other = { ...project, versionId: 'V5_Brazil' };
  assert.throws(() => buildContext(project, 'other.json', notes), /路径不符/);
  assert.throws(() => buildContext(other, source, notes), /版本不符/);
});

test('游戏预设按当前版本目录查找，缺少资料时返回 null', () => {
  const directory = '.agents/skills/aicomposer/references/versions/';
  const files = readdirSync(new URL(directory, root), { withFileTypes: true });
  for (const { id } of VERSION_PRESETS) {
    const expected = id !== 'SIM_Test' && files.some(f => f.isFile() && f.name === id + '.md')
      ? directory + id + '.md' : null;
    assert.equal(buildContext({ ...project, versionId: id }, source).reference, expected, id);
  }
});

test('旧资料路径重新计算，既有观察不丢失', () => {
  const notes = buildContext(project, source);
  notes.reference = '.agents/skills/aicomposer/references/alpha.md';
  notes.current.observations.push('已核对');
  assert.deepEqual(buildContext(project, source, notes), { ...notes, reference: alphaReference });
});

test('只有精确匹配的游戏版本可查资料，不沿用过时引用', () => {
  for (const versionId of ['SIM_Test', 'v1_alpha', 'V1_Alpha ', '../versions/V1_Alpha', 'V1_Alpha_copy']) {
    const other = { ...project, versionId };
    const notes = buildContext(other, source);
    notes.reference = alphaReference;
    assert.equal(buildContext(other, source, notes).reference, null, versionId);
  }
});

test('拒绝无效工程和损坏的记录', () => {
  assert.throws(() => buildContext({}, source), /schemaVersion/);
  assert.throws(() => buildContext(project, source, null), /记录格式/);
  const notes = buildContext(project, source);
  notes.current.sha256 = 'invalid';
  assert.throws(() => buildContext(project, source, notes), /记录字段/);
});
