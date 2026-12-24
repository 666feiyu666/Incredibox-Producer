import { analyzeBonuses } from '@ic/shared';

// 工程摘要仅保留有意义的轮号。完整候选留给 --cycles 指定的轮次。
export function bonusOverview(plan) {
  const { cycles, selectedCount, extraSec, unknownCount, estimatedTotalSec } = analyzeBonuses(plan);
  const available = new Map();
  const incompleteCycles = [], unknownCycles = [];
  for (const { cycleIndex, match, selected, status } of cycles) {
    const n = cycleIndex + 1;
    if (selected && status === 'incomplete') incompleteCycles.push(n);
    if (selected && match?.extraSec == null) unknownCycles.push(n);
    if (!match) continue;
    if (!available.has(match.name)) {
      available.set(match.name, { name: match.name, extraSec: match.extraSec, cycles: [], selectedCycles: [] });
    }
    const group = available.get(match.name);
    group.cycles.push(n);
    if (selected) group.selectedCycles.push(n);
  }
  return {
    cycles,
    summary: {
      catalogKnown: cycles.length ? cycles[0].status !== 'unknown' : null,
      available: [...available.values()], selectedCount, incompleteCycles, unknownCycles,
      extraSec, unknownCount, estimatedTotalSec,
    },
  };
}

function rounds(numbers) {
  const ranges = [];
  for (let i = 0; i < numbers.length; i++) {
    const first = numbers[i];
    while (numbers[i + 1] === numbers[i] + 1) i++;
    ranges.push(first === numbers[i] ? first : `${first}–${numbers[i]}`);
  }
  return `第 ${ranges.join('、')} 轮`;
}

const seconds = n => n == null ? '未知' : `${n.toFixed(2)}s`;

export function formatBonuses(plan) {
  const { summary } = bonusOverview(plan);
  const { catalogKnown, available, incompleteCycles, unknownCycles, selectedCount, unknownCount } = summary;
  if (catalogKnown === null) return '  Bonus 暂无片段';
  const lines = [`  Bonus 已选 ${selectedCount} 轮`];
  if (!catalogKnown) lines.push('    当前版本的组合未知，保留手动选择');
  else if (!available.length) lines.push('    暂无可用组合');
  for (const { name, cycles, selectedCycles, extraSec } of available) {
    const selected = selectedCycles.length ? `已选${rounds(selectedCycles)}` : '未选';
    lines.push(`    ${name} 可用${rounds(cycles)} · ${selected} · 单次增加 ${seconds(extraSec)}`);
  }
  if (incompleteCycles.length) lines.push(`    已选但组合不完整：${rounds(incompleteCycles)}`);
  if (unknownCount) lines.push(`    已选但无法估时：${rounds(unknownCycles)}`);
  const extra = unknownCount === 0 ? seconds(summary.extraSec)
    : unknownCount === selectedCount ? '未知' : `已知 ${seconds(summary.extraSec)}，另有 ${unknownCount} 轮未知`;
  lines.push(`  过场额外时长 ${extra} · 预计总时长 ${seconds(summary.estimatedTotalSec)}`);
  return lines.join('\n');
}
