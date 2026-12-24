import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { CYCLE_UNITS, SLOT_COUNT, iconMeta, type BonusReport, type CyclePlan, type CycleComposition, type ValidationIssue } from '@ic/shared';
import { Glyph } from './Glyph.tsx';
import { Button, cx } from './ui.tsx';

export function trackColor(id: number | null) {
  const group = iconMeta(id)?.group;
  return group ? `var(--${group})` : 'var(--empty)';
}

interface ArrangementProps {
  project: CycleComposition;
  cycles: CyclePlan[];
  selectedClipId: string | null;
  playingId?: string;
  issues: ValidationIssue[];
  onSelect: (clipId: string) => void;
  onAdd: () => void;
  onMove: (fromIndex: number, toIndex: number) => void;
}

export function Arrangement({ project, cycles, selectedClipId, playingId, issues, onSelect, onAdd, onMove }: ArrangementProps) {
  const dragIndex = useRef<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [filter, setFilter] = useState('');
  const selected = useRef<HTMLButtonElement>(null);
  const selectedIndex = project.clips.findIndex(c => c.id === selectedClipId);
  const firstCycles = useMemo(() => new Map(cycles.filter(c => !c.occurrence.repeatIndex)
    .map(c => [c.occurrence.clipId, c])), [cycles]);
  const matches = project.clips.map((clip, index) => ({ clip, index })).filter(({ clip, index }) =>
    `${String(index + 1).padStart(2, '0')} ${clip.name}`.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  useEffect(() => {
    // 从概览跳转、复制或删除后，不让过滤条件遮住新选中的片段。
    if (selectedClipId && !selected.current) setFilter('');
  }, [selectedClipId]);
  useEffect(() => {
    selected.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [selectedClipId, selectedIndex, filter]);

  return (
    <nav className="arrangement" aria-label="片段排列">
      <div className="rail-head">
        <h2>片段 <span>{project.clips.length}</span></h2>
        <Button onClick={() => { setFilter(''); onAdd(); }} title="新建片段"><Glyph name="add" />新建片段</Button>
      </div>
      <label className="search-clips">
        <Glyph name="search" />
        <input type="search" aria-label="查找片段" placeholder="查找片段或序号" value={filter}
          onChange={e => setFilter(e.target.value)} />
      </label>
      <div className="clip-list">
        {matches.map(({ clip, index }) => {
          const current = clip.id === selectedClipId;
          const cycle = firstCycles.get(clip.id);
          const problem = issues.find(i => i.clipId === clip.id && i.severity === 'error')
            ?? issues.find(i => i.clipId === clip.id);
          const num = String(index + 1).padStart(2, '0');
          const label = clip.name.startsWith(num + ' · ') ? clip.name.slice(num.length + 3) : clip.name;
          return (
            <button type="button" key={clip.id} ref={current ? selected : undefined}
              className={cx('clip-item', current && 'is-current', dropIndex === index && 'drop-target')}
              aria-current={current ? 'true' : undefined}
              title={problem?.message ?? `${clip.name} · ${clip.repeat} 轮 · 静音 ${clip.slots.reduce((n, slot) => n + slot.muteRanges.length, 0)} 段 · 独奏 ${clip.soloRanges.length} 段`}
              onClick={() => onSelect(clip.id)} draggable
              onDragStart={e => {
                dragIndex.current = index;
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', clip.id);
              }}
              onDragOver={e => { e.preventDefault(); setDropIndex(index); }}
              onDragLeave={() => setDropIndex(null)}
              onDrop={e => {
                e.preventDefault();
                const from = dragIndex.current;
                if (from !== null && from !== index) onMove(from, index);
                dragIndex.current = null;
                setDropIndex(null);
              }}
              onDragEnd={() => { dragIndex.current = null; setDropIndex(null); }}
              onKeyDown={e => {
                if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                e.preventDefault();
                const down = e.key === 'ArrowDown';
                if (e.altKey) {
                  const to = index + (down ? 1 : -1);
                  if (project.clips[to]) onMove(index, to);
                } else {
                  const next = down ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
                  if (next instanceof HTMLButtonElement) { next.focus(); next.click(); }
                }
              }}>
              <span className="clip-num">{playingId === clip.id ? <Glyph name="play" size={14} /> : num}</span>
              <span className="clip-name">{label || '未命名'}</span>
              {clip.repeat > 1 && <small>×{clip.repeat}</small>}
              {clip.bonus && <Glyph name="bonus" size={13} />}
              {problem && <span className={problem.severity === 'error' ? 'text-rose-300' : 'text-amber-300'}>!</span>}
              <span className="cast" aria-label={`已装载 ${cycle?.startStage.filter(s => s.iconId !== null).length ?? 0} 个角色`}>
                {cycle?.startStage.map(s => <i key={s.slotIndex} style={{ background: trackColor(s.iconId) }} />)}
              </span>
            </button>
          );
        })}
        {!matches.length && <div className="rail-empty">{filter ? '没有匹配的片段' : '新建片段开始编排'}</div>}
      </div>
      <div className="rail-help"><Glyph name="grip" />拖动排序，或按 Alt + ↑ / ↓</div>
    </nav>
  );
}

// 缩略图直接读取编译出的可听区间，保留轮内的静音与独奏变化。
export const CyclePreview = memo(function Preview({ cycle }: { cycle: CyclePlan }) {
  return <svg viewBox={`0 0 ${CYCLE_UNITS} ${SLOT_COUNT * 10}`} preserveAspectRatio="none" aria-hidden="true">
    {cycle.points.map((point, index) => {
      const width = (cycle.points[index + 1]?.unit ?? CYCLE_UNITS) - point.unit;
      return point.stage.map(s => s.audible && <rect key={point.unit + '-' + s.slotIndex} x={point.unit}
        y={s.slotIndex * 10 + 1} width={width} height="8" fill={trackColor(s.iconId)} />);
    })}
  </svg>;
});

export function SongMap({ cycles, selectedClipId, playingId, onSelect, bonuses, onOpenBonus, repeatIndex, progress }: Pick<
  ArrangementProps, 'cycles' | 'selectedClipId' | 'playingId' | 'onSelect'> & {
  bonuses: BonusReport; onOpenBonus: () => void; repeatIndex?: number; progress?: number;
}) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    first.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [selectedClipId]);
  if (!cycles.length) return null;
  const seconds = bonuses.estimatedTotalSec === null ? null : Math.round(bonuses.estimatedTotalSec);
  const matched = bonuses.cycles.filter(c => c.status === 'matched').length;
  const incomplete = bonuses.cycles.filter(c => c.selected && c.status === 'incomplete').length;
  return <section className="song-map" aria-label="全曲概览">
    <div className="map-caption">
      <h2>全曲概览</h2>
      <span>{cycles.length} 轮</span>
      {seconds !== null ? <span title={bonuses.selectedCount ? '预计总时长（含已选过场）' : '全曲时长'}>
        {bonuses.selectedCount > 0 && '约 '}{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
      </span> : bonuses.selectedCount > 0 && <span>总时长未知</span>}
      {(matched > 0 || bonuses.selectedCount > 0) &&
        <button type="button" className="map-bonus" aria-haspopup="dialog" onClick={onOpenBonus}>
          <Glyph name="bonus" size={14} />Bonus
          {bonuses.selectedCount ? ` 已选 ${bonuses.selectedCount} 轮` : ` 可选 ${matched} 轮`}
          {incomplete > 0 && <strong>{incomplete} 轮组合不完整</strong>}
        </button>}
      <div className="map-key">
        {['Beats', 'Effects', 'Melodies', 'Voices'].map(name => <span key={name}>
          <i style={{ background: `var(--${name.toLowerCase()})` }} />{name}
        </span>)}
      </div>
    </div>
    <div className="map-scroll">
      {cycles.map((cycle, i) => {
        const { clipId, clipName, repeatIndex: repeat } = cycle.occurrence;
        const playing = playingId === clipId && repeat === repeatIndex;
        const current = selectedClipId === clipId;
        const label = `第 ${i + 1} 轮 · ${clipName}`;
        return <button type="button" key={clipId + '-' + repeat} title={label} aria-label={label}
          ref={current && !repeat ? first : undefined} onClick={() => onSelect(clipId)}
          className={cx('map-cycle', current && 'is-current', playing && 'is-playing')}>
          <CyclePreview cycle={cycle} />
          <span>{i + 1}</span>
          {playing && <i style={{ left: `${(progress ?? 0) * 100}%` }} />}
        </button>;
      })}
    </div>
  </section>;
}
