import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { parseComposition, serializeComposition, VERSION_PRESETS } from '@ic/shared';

const root = realpathSync(new URL('../../', import.meta.url));

// 独立导出文件不含工程库 projectId。实际路径用于区分同名作品。
export function projectSource(path) {
  return relative(root, realpathSync(path)).split(sep).join('/');
}

function versionReference(versionId) {
  // 仅允许 shared 列出的游戏版本。忽略模拟器、未知版本和工作记录中的旧链接。
  if (!VERSION_PRESETS.some(({ id }) => id === versionId && /^V\d+_/.test(id))) return null;
  const path = `.agents/skills/aicomposer/references/versions/${versionId}.md`;
  return lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() ? path : null;
}

const usage = `用法：node aicomposer/review/context.mjs <composition.json> [--notes <notes.json>]
只读生成单曲工作记录，输出 JSON。将结果另存后填写 brief 和 current 的观察与决策。
续作时提供同路径同版本的记录。内容变化后旧观察归入 history。
请勿将输出重定向至工程或正在读取的记录。`;

function stringList(value) {
  return Array.isArray(value) && value.every((s) => typeof s === 'string');
}

function validSnapshot(snapshot) {
  return typeof snapshot?.title === 'string' &&
    typeof snapshot.sha256 === 'string' && /^[0-9a-f]{64}$/.test(snapshot.sha256) &&
    stringList(snapshot.observations) && stringList(snapshot.decisions);
}

function checkNotes(notes, source, versionId) {
  if (notes?.notesVersion !== 1) throw new Error('不支持的工作记录格式');
  if (notes.versionId !== versionId) throw new Error('版本不符，不能复用其他版本的记录');
  if (notes.source !== source) throw new Error('工程路径不符，请核实工作记录所属作品');
  const { brief, current, history } = notes;
  if (typeof brief?.theme !== 'string' ||
      ![brief.priorities, brief.constraints, brief.feedback, brief.hypotheses].every(stringList) ||
      !validSnapshot(current) || !Array.isArray(history) || !history.every(validSnapshot)) {
    throw new Error('工作记录字段无效，请检查 brief、current 和 history。列表项应为字符串');
  }
}

export function buildContext(raw, source, notes) {
  const parsed = parseComposition(raw);
  if (!parsed.ok) throw new Error(parsed.message);
  const { versionId, title } = parsed.project;
  if (notes !== undefined) checkNotes(notes, source, versionId);

  // 与工程库沿用同一份稳定序列化。空格和键序变化不会导致观察过期。
  const sha256 = createHash('sha256').update(serializeComposition(parsed.project)).digest('hex');
  const old = notes?.current;
  const history = notes?.history ?? [];
  const changed = old && old.sha256 !== sha256;
  return {
    notesVersion: 1,
    source,
    versionId,
    reference: versionReference(versionId),
    brief: notes?.brief ?? {
      theme: '',
      priorities: ['耐听', '技巧丰富', '主题可感知即可'],
      constraints: [],
      feedback: [],
      hypotheses: [],
    },
    current: old && !changed ? old : { title, sha256, observations: [], decisions: [] },
    history: changed ? [...history, old] : history,
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { notes: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) return console.log(usage);
  if (positionals.length !== 1) throw new Error(usage);
  const source = projectSource(positionals[0]);
  const notes = values.notes === undefined ? undefined : readJson(values.notes);
  console.log(JSON.stringify(buildContext(readJson(positionals[0]), source, notes), null, 2));
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
