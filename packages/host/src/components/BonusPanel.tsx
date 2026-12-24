import { iconDisplayLabel, type BonusCycle, type BonusReport, type CycleClip, type CycleOccurrence } from '@ic/shared';
import { Button } from './ui.tsx';
import { Glyph } from './Glyph.tsx';
import { trackColor } from './Arrangement.tsx';
import './bonus.css';

interface BonusPanelProps {
  report: BonusReport;
  occurrences: CycleOccurrence[];
  clip: CycleClip;
  current?: BonusCycle;
  onLocate: (id: string) => void;
  onToggleClip: () => void;
  onToggleCycle: (cycle: BonusCycle) => void;
}

const seconds = (value: number) => `${Number(value.toFixed(2))} 秒`;

function Combinations({ current }: { current?: BonusCycle }) {
  if (!current) return <p>无法读取当前轮次，请检查片段排列。</p>;
  if (current.status === 'unknown') return <p>此版本的组合未知，可手动标记过场。</p>;
  return <ul className="bonus-combinations">
    {current.candidates.map(({ name, icons, missing, extraSec }) => (
      <li key={name}>
        <h4>
          {name}
          {missing.length ? <span>还缺 {missing.length} 个音色</span> :
            <strong><Glyph name="check" size={15} />已匹配{extraSec !== null && ` · +${seconds(extraSec)}`}</strong>}
        </h4>
        <div aria-label={missing.length ? '缺少音色' : '组合音色'}>
          {(missing.length ? missing : icons).map(id => <span key={id}>
            <i style={{ background: trackColor(id) }} />{iconDisplayLabel(id)}
          </span>)}
        </div>
      </li>
    ))}
  </ul>;
}

function Timing({ report }: { report: BonusReport }) {
  const { selectedCount, extraSec, unknownCount, estimatedTotalSec } = report;
  const added = unknownCount === 0 ? `约增加 ${seconds(extraSec)}`
    : selectedCount > unknownCount ? `已知增加 ${seconds(extraSec)}` : '增加时长未知';
  return <div className="bonus-timing" role="status">
    <h3>全曲已选 {selectedCount} 轮</h3>
    {selectedCount > 0 && <span>{added}</span>}
    <span>{estimatedTotalSec === null ? '总时长未知' : `总时长约 ${seconds(estimatedTotalSec)}`}</span>
  </div>;
}

export function BonusPanel({ report, occurrences, clip, current, onLocate, onToggleClip, onToggleCycle }: BonusPanelProps) {
  const selected = report.cycles.filter(c => c.selected);
  const unknown = selected.filter(c => c.match?.extraSec == null);
  const known = selected.filter(c => c.match?.extraSec != null);
  const available = report.cycles.filter(c => !c.selected && c.status === 'matched');
  const manual = report.cycles.filter(c => !c.selected &&
    (c.status === 'unknown' || (c.clipId === clip.id && c.status === 'incomplete')));
  const repeated = occurrences.some(o => o.repeatCount > 1);

  function rows(title: string, cycles: BonusCycle[]) {
    if (!cycles.length) return null;
    return <section aria-label={title} className="bonus-rounds">
      <h4>{title} · {cycles.length} 轮</h4>
      {cycles.map(cycle => {
        const { cycleIndex, repeatIndex, clipId, match, status } = cycle;
        const { clipName, repeatCount } = occurrences[cycleIndex]!;
        const label = `第 ${cycleIndex + 1} 轮`;
        const detail = match?.name ?? (status === 'incomplete' ? '组合不完整' : '组合未知');
        return <div className="bonus-round" key={cycleIndex}>
          <button type="button" className="bonus-locate" aria-label={`定位${label} · ${clipName}`}
            title={`定位片段 · ${clipName}`} onClick={() => onLocate(clipId)}>
            <span>{label}</span>
            <span className="truncate">{clipName || '未命名'}</span>
            {repeatCount > 1 && <span>{repeatIndex + 1}/{repeatCount}</span>}
            <span className="bonus-round-detail" data-status={status}>
              {detail}{match?.extraSec != null && ` · +${seconds(match.extraSec)}`}
            </span>
          </button>
          <Button aria-label={`${cycle.selected ? '取消' : '标记'}${label} Bonus`} aria-pressed={cycle.selected}
            title={repeatCount > 1 ? '展开重复片段，只修改本轮' : '切换本轮 Bonus'} onClick={() => onToggleCycle(cycle)}>
            {cycle.selected ? '取消' : '标记'}
          </Button>
        </div>;
      })}
    </section>;
  }

  return <div className="bonus-panel">
    <section aria-label="当前片段组合">
      <header>
        <h3 className="truncate" title={clip.name}>{clip.name || '未命名片段'}</h3>
        <Button aria-pressed={!!clip.bonus} onClick={onToggleClip}>
          {clip.bonus ? '取消' : '标记'}{clip.repeat > 1 ? `全部 ${clip.repeat} 轮` : '本轮'}
        </Button>
      </header>
      <Combinations current={current} />
    </section>
    <Timing report={report} />
    <p>仅在已选轮尾请求过场，演奏时以游戏就绪状态为准。</p>
    {repeated && <p>单独标记或取消某一轮会展开重复片段，可一步撤销。</p>}
    {rows('已选 · 无法估时', unknown)}
    {rows('已选过场', known)}
    {rows('可选过场', available)}
    {rows('手动标记', manual)}
  </div>;
}
