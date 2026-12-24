#!/usr/bin/env node
// aicomposer/cli.mjs —— AI 辅助创作命令行入口：review / compose / check / play
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import {
  parseComposition,
  compileComposition,
  planExecution,
  blockingIssues,
  describeIssueLocation,
  DEFAULT_DEVICE_CAPABILITIES,
} from '@ic/shared';
import { composeFromScore, compositionToJson } from './score.mjs';
import { formatBonuses } from './bonuses.mjs';
import { playComposition } from './play.mjs';

function fail(message) {
  const err = new Error(message);
  err.isUserError = true;
  throw err;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    fail(`读取 ${path} 失败：${String(err.message ?? err)}`);
  }
  return null;
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-o' || a === '--out') {
      flags.out = argv[++i];
    } else if (a === '--timeout') {
      flags.timeout = Number(argv[++i]);
    } else if (a === '--url') {
      flags.url = argv[++i];
    } else if (a === '--help' || a === '-h') {
      flags.help = true;
    } else if (a.startsWith('--')) {
      fail(`未知参数：${a}`);
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function defaultOut(input) {
  const dir = dirname(input);
  const base = basename(input);
  if (base.endsWith('.score.json')) return resolve(dir, base.slice(0, -'.score.json'.length) + '.json');
  if (base.endsWith('.json')) return resolve(dir, base.slice(0, -'.json'.length) + '.out.json');
  return resolve(dir, base + '.json');
}

function printHelp() {
  console.log(`aicomposer —— AI 辅助创作工具

用法：
  node aicomposer/cli.mjs review <工程.json> [--cycles 6,27] [--compare 新版.json] [--notes 记录.json]
      只读复核当前工作记录与工程，输出 JSON。查看具体参数用 review --help
  node aicomposer/cli.mjs compose <score.json> [-o <out.json>]
      编排描述 → schemaVersion 2 作品（保留指定的静音区间，自动规划换装）
  node aicomposer/cli.mjs check <composition.json>
      解析 + 逻辑编译 + 设备执行规划，报告 Bonus、预计时长、阻塞与提示（有阻塞时退出码非零）
  node aicomposer/cli.mjs play <composition.json> [--timeout <ms>] [--url <ws>]
      连 Bridge 整曲播放并回报结果

命令与 score 格式见 docs/handbook.md 的「AI 辅助混音」。`);
}

function formatIssues(issues, project, onlyErrors) {
  const list = onlyErrors ? issues.filter((i) => i.severity === 'error') : issues;
  for (const issue of list.slice(0, 12)) {
    const where = describeIssueLocation(issue, project);
    console.log(`    ${issue.severity === 'error' ? '✗' : '·'} ${issue.code}${where ? ` [${where}]` : ''}：${issue.message}`);
  }
  if (list.length > 12) console.log(`    … 还有 ${list.length - 12} 条`);
}

function runCompose(args) {
  const input = args.positional[0];
  if (!input) fail('用法：compose <score.json> [-o <out.json>]');
  const score = readJson(input);
  const result = composeFromScore(score);

  if (!result.ok) {
    console.error(`✗ compose 失败：工程校验或执行规划有阻塞`);
    formatIssues(result.issues, result.project, true);
    process.exitCode = 1;
    return;
  }

  const out = args.flags.out ?? defaultOut(input);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, compositionToJson(result.project), 'utf8');

  console.log(`✓ 生成 ${out}`);
  console.log(`  ${result.plan.cycles.length} 轮 · ${result.plan.instructions.length} 条派生指令 · 基础时长 ${result.execution.totalDurationSec?.toFixed(2) ?? '?'}s`);
  console.log(formatBonuses(result.plan));
  const warnings = result.issues.filter((i) => i.severity === 'warning');
  if (warnings.length > 0) {
    console.log(`  非阻塞提示 ${warnings.length} 条：`);
    formatIssues(warnings, result.project, false);
  }
}

function runCheck(args) {
  const input = args.positional[0];
  if (!input) fail('用法：check <composition.json>');
  const parsed = parseComposition(readJson(input));
  if (!parsed.ok) {
    console.error(`✗ 解析失败（${parsed.kind}）：${parsed.message}`);
    process.exitCode = 1;
    return;
  }
  const plan = compileComposition(parsed.project);
  const execution = planExecution(plan, DEFAULT_DEVICE_CAPABILITIES, { mode: 'arrange' });
  const blocking = blockingIssues(execution.issues);
  const warnings = execution.issues.filter((i) => i.severity === 'warning');

  console.log(
    `作品「${parsed.project.title}」：${parsed.project.clips.length} 个片段 · ${plan.cycles.length} 轮 · ${plan.instructions.length} 条逻辑指令 · 基础时长 ` +
      `${execution.totalDurationSec?.toFixed(2) ?? '?'}s`,
  );
  console.log(formatBonuses(plan));
  if (blocking.length > 0) {
    console.error(`✗ ${blocking.length} 个阻塞：`);
    formatIssues(blocking, parsed.project, true);
    process.exitCode = 1;
  } else {
    console.log('✓ 无阻塞');
  }
  if (warnings.length > 0) {
    console.log(`  提示 ${warnings.length} 条：`);
    formatIssues(warnings, parsed.project, false);
  }
}

async function runPlay(args) {
  const input = args.positional[0];
  if (!input) fail('用法：play <composition.json> [--timeout <ms>]');
  const parsed = parseComposition(readJson(input));
  if (!parsed.ok) {
    console.error(`✗ 解析失败（${parsed.kind}）：${parsed.message}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.project.clips.some(clip => clip.bonus)) console.log(formatBonuses(compileComposition(parsed.project)));
  const result = await playComposition(parsed.project, {
    timeoutMs: args.flags.timeout ?? 0,
    url: args.flags.url,
  });
  if (result.ok) {
    console.log(`✓ 播放完成：${result.cues} 条 cue，迟到 ${result.lateCues}，错误 ${result.errors}`);
  } else {
    console.error(`✗ 播放未完成（${result.reason}）：${result.cues} 条 cue，错误 ${result.errors}`);
    process.exitCode = 1;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const [cmd, ...rest] = argv;
  if (cmd === 'review') {
    const { runReview } = await import('./review/project.mjs');
    try {
      return runReview(rest, { withContext: true });
    } catch (error) {
      fail(error.message);
    }
  }
  const args = parseArgs(rest);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h' || args.flags.help) {
    printHelp();
    return;
  }
  switch (cmd) {
    case 'compose':
      runCompose(args);
      break;
    case 'check':
      runCheck(args);
      break;
    case 'play':
      await runPlay(args);
      break;
    default:
      console.error(`未知子命令：${cmd}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`✗ ${err?.message ?? String(err)}`);
  if (!err?.isUserError && err?.stack) console.error(err.stack);
  process.exitCode = 1;
});
