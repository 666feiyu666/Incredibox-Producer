import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { bonusOverview } from '../bonuses.mjs';
import { buildContext, projectSource } from './context.mjs';
import {
  beatsPerCycleFor, blockingIssues, compileComposition, CYCLE_UNITS,
  DEFAULT_DEVICE_CAPABILITIES, parseComposition, planExecution,
} from '@ic/shared';

const help = withContext => `用法：node aicomposer/${withContext ? 'cli.mjs review' : 'review/project.mjs'} <工程.json> [--cycles 6,27] [--compare 另一工程.json]${withContext ? ' [--notes 记录.json]' : ''}
只读分析。轮号和重复序号从 1 开始，窗口为 [start,end)，一轮 1000 单位。
--cycles 查看主工程指定轮的逻辑窗口与 bonusInfo。candidates[].missing 列出每组 Bonus 仍缺的音色。audible 表示允许发声，solo 表示原生独奏目标。
--compare 以主工程为基准，比较同版本工程。moved 表示展开位置改变，含前文增删导致的顺移。
${withContext ? '--notes 读取同一作品的工作记录。context 仅含当前记录与历史条数，project 为工程报告。\n' : ''}nominalSec 不含预热与 Bonus。bonuses.extraSec 仅合计已知增量，unknownCycles 列出无法估时的已选轮次。
bonuses.estimatedTotalSec 含已选过场，缺少估时依据时为 null。设备阻塞见工程报告中的 execution.blocking。
操作说明见 docs/handbook.md 的「AI 辅助混音」。`;

const code = id => id === null ? null : 'BEMV'[Math.floor(id / 5)] + String(id % 5 + 1);
const voices = slots => slots.filter(s => s.iconId !== null).map(s => code(s.iconId)).sort();

function bonusDetail({ status, match, candidates }) {
  return {
    status, match: match?.name ?? null,
    candidates: candidates.map(({ name, missing, extraSec }) => ({ name, missing: missing.map(code), extraSec })),
  };
}

function expand(raw, requested = new Set()) {
  const parsed = parseComposition(raw);
  if (!parsed.ok) throw new Error(parsed.message);
  const { project } = parsed;
  const plan = compileComposition(project);
  const [failure] = blockingIssues(plan.issues);
  if (failure) throw new Error(failure.message);
  const execution = planExecution(plan, DEFAULT_DEVICE_CAPABILITIES, { mode: 'arrange' });
  const { cycles, summary: bonuses } = bonusOverview(plan);
  const rows = plan.cycles.map(({ occurrence, startStage, points }) => {
    const { cycleIndex, clipId, repeatIndex } = occurrence;
    const windows = points.map(({ unit, stage }, i) => ({
      start: unit,
      end: points[i + 1]?.unit ?? CYCLE_UNITS,
      audible: voices(stage.filter(s => s.audible)),
      muted: voices(stage.filter(s => s.muted)),
      solo: code(stage.find(s => s.solo)?.iconId ?? null),
    }));
    return {
      cycle: cycleIndex + 1, clipId, repeat: repeatIndex + 1, bonus: cycles[cycleIndex].selected,
      ...(requested.has(cycleIndex + 1) && { bonusInfo: bonusDetail(cycles[cycleIndex]) }),
      slots: startStage.map(s => code(s.iconId)), roster: voices(startStage), windows,
    };
  });
  return {
    title: project.title, versionId: project.versionId, grid: beatsPerCycleFor(project.versionId),
    totalCycles: rows.length, cycleSec: plan.durationSec, nominalSec: execution.totalDurationSec, bonuses,
    execution: { blocking: execution.blocking, issues: execution.issues }, rows,
  };
}

// 同阵容按音色识别，换槽不影响重复组。比较工程内容时另行检查槽位。
function groupPatterns(rows) {
  const repeated = [], variants = [];
  const groups = Map.groupBy(rows, r => JSON.stringify([r.roster, r.bonus]));
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const patterns = Map.groupBy(group, r => JSON.stringify(r.windows));
    const cycles = [...patterns.values()].map(members => members.map(r => r.cycle));
    repeated.push(...cycles.filter(list => list.length > 1));
    if (cycles.length > 1) variants.push({ roster: group[0].roster, bonus: group[0].bonus, patterns: cycles });
  }
  return { repeated, variants };
}

function summarize(rows) {
  const coverage = {};
  const bonusCycles = [], soloCycles = [], silentCycles = [];
  let silentUnits = 0, soloRanges = 0;
  for (const { cycle, bonus, roster, windows } of rows) {
    if (bonus) bonusCycles.push(cycle);
    for (const voice of roster) {
      coverage[voice] ??= { presentCycles: 0, audibleUnits: 0, soloTargetUnits: 0 };
      coverage[voice].presentCycles++;
    }
    let previousSolo = null;
    for (const { start, end, audible, solo } of windows) {
      const width = end - start;
      for (const voice of audible) coverage[voice].audibleUnits += width;
      if (!audible.length) {
        silentUnits += width;
        if (silentCycles.at(-1) !== cycle) silentCycles.push(cycle);
      }
      if (solo) {
        if (solo !== previousSolo) soloRanges++;
        coverage[solo].soloTargetUnits += width;
        if (soloCycles.at(-1) !== cycle) soloCycles.push(cycle);
      }
      previousSolo = solo;
    }
  }
  for (const stats of Object.values(coverage)) {
    stats.audiblePercent = +(100 * stats.audibleUnits / (rows.length * CYCLE_UNITS)).toFixed(2);
  }
  return { coverage, bonusCycles, soloCycles, soloRanges, silentUnits, silentCycles, ...groupPatterns(rows) };
}

function compare(rows, other) {
  const index = list => new Map(list.map(row => [JSON.stringify([row.clipId, row.repeat]), row]));
  const before = index(rows), after = index(other);
  const added = [], removed = [], moved = [], changed = [];
  for (const [key, { cycle, clipId, repeat }] of after) {
    if (!before.has(key)) added.push({ cycle, clipId, repeat });
  }
  for (const [key, row] of before) {
    const next = after.get(key);
    const { cycle, clipId, repeat } = row;
    if (!next) {
      removed.push({ cycle, clipId, repeat });
      continue;
    }
    const location = { clipId, repeat, from: cycle, to: next.cycle };
    if (cycle !== next.cycle) moved.push(location);
    const fields = ['slots', 'windows', 'bonus'].filter(f => JSON.stringify(row[f]) !== JSON.stringify(next[f]));
    if (fields.length) changed.push({ ...location, fields });
  }
  return { added, removed, moved, changed };
}

export function review(raw, { cycles = [], other } = {}) {
  const requested = new Set(cycles);
  const { rows, ...summary } = expand(raw, requested);
  const report = { ...summary, ...summarize(rows) };
  if (requested.size) {
    report.details = [...requested].map(n => {
      if (!Number.isInteger(n) || n < 1 || n > rows.length) throw new Error(`轮号超出范围：${n}`);
      return rows[n - 1];
    });
  }
  if (other !== undefined) {
    const { rows: next, ...target } = expand(other);
    if (target.versionId !== summary.versionId) throw new Error('仅可比较同一游戏版本');
    report.comparison = { target, ...compare(rows, next) };
  }
  return report;
}

export function runReview(args, { withContext = false } = {}) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      cycles: { type: 'string' }, compare: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      ...(withContext && { notes: { type: 'string' } }),
    },
  });
  if (values.help) return console.log(help(withContext));
  if (positionals.length !== 1) throw new Error(help(withContext));
  const load = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  const [path] = positionals;
  const source = projectSource(path);
  const raw = load(path);
  let other;
  if (values.compare !== undefined) {
    other = projectSource(values.compare) === source ? raw : load(values.compare);
  }
  const cycles = values.cycles?.split(',').map(Number);
  const project = review(raw, { cycles, other });
  if (!withContext) return console.log(JSON.stringify(project, null, 2));
  const notes = values.notes === undefined ? undefined : load(values.notes);
  const { history, ...current } = buildContext(raw, source, notes);
  const context = { ...current, historyCount: history.length };
  console.log(JSON.stringify({ context, project }, null, 2));
}

if (import.meta.main) {
  try {
    runReview(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
