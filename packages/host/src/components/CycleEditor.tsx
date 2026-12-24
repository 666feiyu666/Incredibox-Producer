import { type CSSProperties, useMemo, useRef, useState } from 'react';
import {
  CYCLE_UNITS,
  SLOT_COUNT,
  type BonusCycle,
  type CyclePlan,
  ICONS,
  beatToUnits,
  formatSec,
  iconDisplayLabel,
  normalizeRanges,
  normalizeSoloRanges,
  slotOf,
  unitsToBeat,
  type CycleClip,
  type CycleRange,
  type CycleSlotMode,
  type SoloRange,
  type ValidationIssue,
} from '@ic/shared';
import { Button, Select, cx } from './ui.tsx';
import { Glyph } from './Glyph.tsx';
import { trackColor } from './Arrangement.tsx';

export type EditorTool = 'select' | 'mute' | 'solo';

interface DragState {
  target: 'mute' | 'solo';
  mode: 'create' | 'move' | 'start' | 'end';
  /** 静音拖动的目标槽位 */
  slotIndex: number;
  /** 已存在区间的下标（create 时为 -1） */
  index: number;
  anchor: number;
  unit: number;
  original: CycleRange | null;
}

export interface CycleEditorProps {
  clip: CycleClip;
  cycle?: CyclePlan;
  progress?: number | null;
  durationSec: number | null;
  /** 时间轴拍数基准：1 循环 = beatsPerCycle 拍（版本预设） */
  beatsPerCycle: number;
  snap: boolean;
  tool: EditorTool;
  onTool: (tool: EditorTool) => void;
  onToggleSnap: () => void;
  /** 槽位三态：沿用上一轮 / 指定音色（加入或替换）/ 撤下 */
  onSetSlotMode: (slotIndex: number, mode: CycleSlotMode, iconId?: number | null) => void;
  onSetMutes: (slotIndex: number, ranges: CycleRange[]) => void;
  onSetSolo: (ranges: SoloRange[]) => boolean;
  bonus?: BonusCycle;
  onOpenBonus: () => void;
  onToggleBonus: () => void;
  issues: ValidationIssue[];
}

function clampUnit(unit: number): number {
  return Math.max(0, Math.min(CYCLE_UNITS, Math.round(unit)));
}

function formatBeat(beat: number): string {
  return `${Number(beat.toFixed(4))}`;
}

export function CycleEditor({
  clip,
  cycle,
  progress,
  durationSec,
  beatsPerCycle,
  snap,
  tool,
  onTool,
  onToggleSnap,
  onSetSlotMode,
  onSetMutes,
  onSetSolo,
  bonus,
  onOpenBonus,
  onToggleBonus,
  issues,
}: CycleEditorProps) {
  const [selectedSlot, setSelectedSlot] = useState(() => clip.soloRanges[0]?.slotIndex
    ?? cycle?.startStage.find(s => s.audible)?.slotIndex
    ?? cycle?.startStage.find(s => s.iconId !== null)?.slotIndex ?? 0);
  const [selection, setSelection] = useState<{ target: 'mute' | 'solo'; slotIndex: number; index: number } | null>(
    null,
  );
  const [drag, setDrag] = useState<DragState | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const soloLane = useRef<HTMLDivElement | null>(null);
  const slotLanes = useRef<Map<number, HTMLDivElement | null>>(new Map());

  const chooseSlot = (slotIndex: number) => {
    setSelectedSlot(slotIndex);
    setSelection(null);
    setHint(null);
  };

  const snapUnit = (unit: number) => snap
    ? beatToUnits(Math.round(unitsToBeat(unit, beatsPerCycle)), beatsPerCycle)
    : clampUnit(unit);

  const unitFromPointer = (event: React.PointerEvent<HTMLDivElement>, el: HTMLDivElement | null): number => {
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return snapUnit(((event.clientX - rect.left) / rect.width) * CYCLE_UNITS);
  };

  const previewRange = (state: DragState): CycleRange | null => {
    if (state.anchor === state.unit) return state.original;
    if (state.mode === 'create') {
      const start = Math.min(state.anchor, state.unit);
      const end = Math.max(state.anchor, state.unit);
      return end > start ? { start, end } : null;
    }
    if (!state.original) return null;
    const length = state.original.end - state.original.start;
    if (state.mode === 'move') {
      const delta = state.unit - state.anchor;
      let start = state.original.start + delta;
      start = Math.max(0, Math.min(CYCLE_UNITS - length, start));
      return { start, end: start + length };
    }
    if (state.mode === 'start') {
      const start = Math.min(state.unit, state.original.end - 1);
      return { start: Math.max(0, start), end: state.original.end };
    }
    const end = Math.max(state.unit, state.original.start + 1);
    return { start: state.original.start, end: Math.min(CYCLE_UNITS, end) };
  };

  const finishDrag = (drag: DragState) => {
    if (drag.anchor === drag.unit) {
      setDrag(null);
      return;
    }
    const range = previewRange(drag);
    if (!range) {
      setDrag(null);
      setHint('区间过短：拖动至少跨过一拍');
      return;
    }
    setSelection(null);
    if (drag.target === 'mute') {
      const slot = slotOf(clip, drag.slotIndex);
      if (!slot || slot.mode === 'clear') {
        setDrag(null);
        setHint('「撤下」的槽位不能加静音区间，请先加入音色或设为沿用');
        return;
      }
      const kept = slot.muteRanges.filter((_, i) => i !== drag.index);
      onSetMutes(drag.slotIndex, [...kept, range]);
    } else {
      const kept = clip.soloRanges.filter((_, i) => i !== drag.index);
      const slotIndex = drag.slotIndex;
      onSetSolo([...kept, { ...range, slotIndex }]);
    }
    setDrag(null);
  };

  const mutedRangesFor = (slotIndex: number): CycleRange[] => {
    const slot = slotOf(clip, slotIndex);
    if (!slot) return [];
    if (!drag || drag.target !== 'mute' || drag.slotIndex !== slotIndex) return slot.muteRanges;
    const preview = previewRange(drag);
    const kept = slot.muteRanges.filter((_, i) => i !== drag.index);
    return preview ? normalizeRanges([...kept, preview]) : kept;
  };

  const soloRanges = (): SoloRange[] => {
    if (!drag || drag.target !== 'solo') return clip.soloRanges;
    const preview = previewRange(drag);
    const kept = clip.soloRanges.filter((_, i) => i !== drag.index);
    const slotIndex = drag.slotIndex;
    return preview ? [...kept, { ...preview, slotIndex }] : kept;
  };

  const selectedRange: CycleRange | null = useMemo(() => {
    if (!selection) return null;
    if (selection.target === 'mute') {
      const slot = slotOf(clip, selection.slotIndex);
      return slot?.muteRanges[selection.index] ?? null;
    }
    return clip.soloRanges[selection.index] ?? null;
  }, [clip, selection]);

  const commitBeats = (edge: 'start' | 'end', raw: string) => {
    if (!selection || !selectedRange) return;
    const value = Number(raw);
    if (!raw.trim() || !Number.isFinite(value) || value < 0 || value > beatsPerCycle) {
      setHint(`拍数必须在 0–${beatsPerCycle} 拍之间`);
      return;
    }
    const unit = beatToUnits(value, beatsPerCycle);
    const next: CycleRange = {
      start: edge === 'start' ? unit : selectedRange.start,
      end: edge === 'end' ? unit : selectedRange.end,
    };
    if (next.end <= next.start) {
      setHint('区间过短：开始与结束换算到同一拍，请调整数值');
      return;
    }
    setHint(null);
    applyRangeEdit(next);
  };

  const applyRangeEdit = (next: CycleRange) => {
    if (!selection) return;
    if (selection.target === 'mute') {
      const slot = slotOf(clip, selection.slotIndex);
      if (!slot) return;
      const ranges = normalizeRanges(slot.muteRanges.map((r, i) => i === selection.index ? next : r));
      onSetMutes(selection.slotIndex, ranges);
      setSelection({ ...selection, index: ranges.findIndex(r => r.start <= next.start && r.end >= next.end) });
      return;
    }
    const ranges = normalizeSoloRanges(clip.soloRanges.map((r, i) => i === selection.index ? { ...r, ...next } : r));
    if (onSetSolo(ranges) !== false) {
      setSelection({ ...selection, index: ranges.findIndex(r => r.slotIndex === selection.slotIndex &&
        r.start <= next.start && r.end >= next.end) });
    }
  };

  const deleteSelected = () => {
    if (!selection) return;
    if (selection.target === 'mute') {
      const slot = slotOf(clip, selection.slotIndex);
      if (!slot) return;
      onSetMutes(
        selection.slotIndex,
        slot.muteRanges.filter((_, i) => i !== selection.index),
      );
    } else {
      onSetSolo(clip.soloRanges.filter((_, i) => i !== selection.index));
    }
    setSelection(null);
  };

  /** 整轮静音（切换）：已有 [0,1000) 时取消，否则设为整轮静音 */
  const toggleWholeMute = (slotIndex: number) => {
    const slot = slotOf(clip, slotIndex);
    if (!slot || slot.mode === 'clear') {
      setHint('「撤下」的槽位不能静音，请先加入音色或设为沿用');
      return;
    }
    const whole = slot.muteRanges.some((r) => r.start === 0 && r.end === CYCLE_UNITS);
    onSetMutes(slotIndex, whole ? [] : [{ start: 0, end: CYCLE_UNITS }]);
  };

  /** 整轮独奏（切换）：已有整轮独奏时取消，否则把当前槽位整轮独奏 */
  const toggleWholeSolo = (slotIndex: number) => {
    const slot = slotOf(clip, slotIndex);
    if (!slot || slot.mode === 'clear') {
      setHint('独奏需要先给该槽位加入音色（或设为沿用）');
      return;
    }
    const whole = clip.soloRanges.some(
      (r) => r.slotIndex === slotIndex && r.start === 0 && r.end === CYCLE_UNITS,
    );
    onSetSolo(
      whole
        ? clip.soloRanges.filter((r) => !(r.slotIndex === slotIndex && r.start === 0 && r.end === CYCLE_UNITS))
        : [...clip.soloRanges, { start: 0, end: CYCLE_UNITS, slotIndex }],
    );
  };

  const beats = Array.from({ length: beatsPerCycle + 1 }, (_, i) => i);

  const startDragOnLane = (target: 'mute' | 'solo', slotIndex: number) => (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.stopPropagation();
    chooseSlot(slotIndex);
    if (tool !== target) return;
    if (cycle?.startStage[slotIndex]?.iconId === null) {
      setHint('请先为这个角色选择音色');
      return;
    }
    const el = event.currentTarget;
    el.setPointerCapture(event.pointerId);
    const unit = unitFromPointer(event, el);
    setDrag({ target, mode: 'create', slotIndex, index: -1, anchor: unit, unit, original: null });
  };

  const startDragOnRange =
    (target: 'mute' | 'solo', slotIndex: number, index: number, mode: 'move' | 'start' | 'end') =>
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.stopPropagation();
      const el = target === 'mute' ? slotLanes.current.get(slotIndex) : soloLane.current;
      const range =
        target === 'mute' ? slotOf(clip, slotIndex)?.muteRanges[index] : clip.soloRanges[index];
      if (!range) return;
      if (!el || event.button !== 0 || !event.isPrimary) return;
      // 捕获在稳定的轨道上，区间预览合并、拆分时仍能收到 pointerup。
      el.setPointerCapture(event.pointerId);
      setHint(null);
      setSelection({ target, slotIndex, index });
      setSelectedSlot(slotIndex);
      setDrag({
        target,
        mode,
        slotIndex,
        index,
        anchor: unitFromPointer(event, el ?? null),
        unit: unitFromPointer(event, el ?? null),
        original: { start: range.start, end: range.end },
      });
    };

  const moveDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    event.stopPropagation();
    const el = drag.target === 'mute' ? slotLanes.current.get(drag.slotIndex) : soloLane.current;
    setDrag({ ...drag, unit: unitFromPointer(event, el ?? null) });
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    event.stopPropagation();
    const el = drag.target === 'mute' ? slotLanes.current.get(drag.slotIndex) : soloLane.current;
    finishDrag({ ...drag, unit: unitFromPointer(event, el ?? null) });
  };

  const slotIssues = (slotIndex: number) => issues.filter((i) => i.slotIndex === slotIndex);

  const rangeBlock = (target: 'mute' | 'solo', slotIndex: number, range: CycleRange, index: number) => {
    const selected = selection?.target === target && selection.slotIndex === slotIndex && selection.index === index;
    const label = `${target === 'mute' ? '静音' : '独奏'} · 角色 ${slotIndex + 1} · ${formatRangeLabel(range, beatsPerCycle, durationSec)}`;
    return (
      <div key={index} role="button" tabIndex={0} title={label} aria-label={label} aria-pressed={selected}
        className={cx('interval', target, selected && 'is-selected')}
        style={{ left: `${range.start / 10}%`, width: `${(range.end - range.start) / 10}%` }}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setSelection({ target, slotIndex, index });
            setSelectedSlot(slotIndex);
          }
        }}
        onPointerDown={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          const x = event.clientX - rect.left;
          const edge = Math.min(9, rect.width / 4);
          startDragOnRange(target, slotIndex, index, x < edge ? 'start' : x > rect.width - edge ? 'end' : 'move')(event);
        }}>
        <span>{target === 'mute' ? '静音' : `独奏 · ${slotIndex + 1}`}</span>
      </div>
    );
  };

  const ruler = <div className="ruler">
    {beats.map(beat => (
      <span key={beat} style={{ left: `${beat / beatsPerCycle * 100}%` }}
        title={durationSec === null ? undefined : `${(beat / beatsPerCycle * durationSec).toFixed(3)}s`}>
        {beat}
      </span>
    ))}
  </div>;
  const tools = [
    { id: 'select', label: '选择' }, { id: 'mute', label: '静音' }, { id: 'solo', label: '独奏' },
  ] as const;
  const bonusLabel = bonus?.match?.name ?? (bonus?.status === 'unknown' ? '手动标记' : clip.bonus ? '组合不完整' : '查看组合');
  const pointerEvents = {
    onPointerMove: moveDrag, onPointerUp: endDrag, onPointerCancel: () => setDrag(null),
  };
  const playhead = progress !== null && progress !== undefined &&
    <i className="playhead" style={{ left: `${progress * 100}%` }} />;
  const dragging = drag && previewRange(drag);

  return (
    <section className="cycle-editor" aria-label="片段时间轴">
      <div className="tool-row">
        <div className="tool-switch" role="group" aria-label="区间工具">
          {tools.map(({ id, label }) => (
            <Button key={id} aria-pressed={tool === id} variant={tool === id ? 'active' : 'ghost'}
              onClick={() => { onTool(id); setSelection(null); setHint(null); }}>
              <Glyph name={id} />{label}
            </Button>
          ))}
        </div>
        <Button variant="ghost" className="snap" aria-pressed={snap} onClick={onToggleSnap}>
          <Glyph name="snap" />吸附 {snap ? '1 拍' : '关'}
        </Button>
        <span className="tool-meta">{beatsPerCycle} 拍{durationSec !== null && ` · ${durationSec.toFixed(2)} 秒`}</span>
        <div className="bonus-tools" role="group" aria-label="片段 Bonus">
          <Button variant={clip.bonus ? 'active' : 'ghost'} aria-pressed={!!clip.bonus} className="bonus"
            title={clip.repeat > 1 ? `为本片段全部 ${clip.repeat} 轮切换 Bonus` : '在本轮尾部请求游戏播放 Bonus'}
            onClick={onToggleBonus}>
            <Glyph name="bonus" />Bonus{clip.repeat > 1 && ` ×${clip.repeat}`}
          </Button>
          <Button variant="ghost" aria-haspopup="dialog" aria-label={`查看 Bonus 组合与轮次，${bonusLabel}`}
            title="查看组合、缺失音色与全曲轮次" data-status={bonus?.status} onClick={onOpenBonus}>
            {bonusLabel}<Glyph name="down" size={14} />
          </Button>
        </div>
      </div>
      <div className="tracks" style={{ '--step': `${100 / beatsPerCycle}%` } as CSSProperties}>
        <div className="track ruler-row">
          <div className="track-head"><span>角色 / 音色</span><span>整轮</span></div>
          {ruler}
        </div>
        {Array.from({ length: SLOT_COUNT }, (_, slotIndex) => {
          const slot = slotOf(clip, slotIndex);
          const iconId = cycle?.startStage[slotIndex]?.iconId ?? slot?.iconId ?? null;
          const ranges = mutedRangesFor(slotIndex);
          const errors = slotIssues(slotIndex).filter(i => i.severity === 'error');
          const selected = selectedSlot === slotIndex;
          const wholeMute = ranges.some(r => r.start === 0 && r.end === CYCLE_UNITS);
          const wholeSolo = clip.soloRanges.some(r => r.slotIndex === slotIndex && r.start === 0 && r.end === CYCLE_UNITS);
          const slotNumber = slotIndex + 1;
          return <div key={slotIndex} className={cx('track', selected && 'is-selected', iconId === null && 'is-empty')}
            style={{ '--ink': trackColor(iconId) } as CSSProperties}>
            <div className="track-head">
              <button type="button" className="slot-number" aria-label={`选择角色 ${slotNumber}`}
                aria-pressed={selected} onClick={() => chooseSlot(slotIndex)}>{slotNumber}</button>
              <Select aria-label={`角色 ${slotNumber} 音色`} onFocus={() => chooseSlot(slotIndex)}
                value={slot?.mode === 'set' && iconId !== null ? String(iconId) : slot?.mode === 'hold' ? '__hold' : ''}
                onChange={event => {
                  const value = event.target.value;
                  if (value === '__hold') onSetSlotMode(slotIndex, 'hold');
                  else if (value === '') onSetSlotMode(slotIndex, 'clear');
                  else onSetSlotMode(slotIndex, 'set', Number(value));
                }}>
                <option value="__hold">沿用{slot?.mode === 'hold' && iconId !== null ? ` #${iconId}` : '上一轮'}</option>
                <option value="">撤下</option>
                {ICONS.map(icon => {
                  const owner = cycle?.startStage.find(s => s.iconId === icon.id && s.slotIndex !== slotIndex);
                  const action = owner && (iconId === null
                    ? ` · 从角色 ${owner.slotIndex + 1} 移入`
                    : ` · 与角色 ${owner.slotIndex + 1} 互换`);
                  return <option key={icon.id} value={icon.id}>{iconDisplayLabel(icon.id)}{action}</option>;
                })}
              </Select>
              {errors.length > 0 && <span className="track-error" title={errors[0]?.message}>!</span>}
              <button type="button" className="quick mute" title="整轮静音 / 取消整轮静音"
                aria-label={`角色 ${slotNumber} 整轮静音`} aria-pressed={wholeMute}
                disabled={iconId === null} onClick={() => { chooseSlot(slotIndex); toggleWholeMute(slotIndex); }}>M</button>
              <button type="button" className="quick solo" title="整轮独奏 / 取消整轮独奏"
                aria-label={`角色 ${slotNumber} 整轮独奏`} aria-pressed={wholeSolo}
                disabled={iconId === null} onClick={() => { chooseSlot(slotIndex); toggleWholeSolo(slotIndex); }}>S</button>
            </div>
            <div className={cx('lane', tool === 'mute' && iconId !== null && 'draw')}
              ref={el => { slotLanes.current.set(slotIndex, el); }}
              onPointerDown={startDragOnLane('mute', slotIndex)} {...pointerEvents}>
              {iconId !== null && !ranges.some(r => r.start < 160) && <span className="sound-name">{slot?.mode === 'hold' && '沿用 · '}{iconDisplayLabel(iconId)}</span>}
              {ranges.map((r, i) => rangeBlock('mute', slotIndex, r, i))}
              {playhead}
            </div>
          </div>;
        })}
        <div className="track solo-track">
          <div className="track-head"><Glyph name="solo" />独奏<span>角色 {selectedSlot + 1}</span></div>
          <div className={cx('lane', tool === 'solo' && 'draw')} ref={soloLane}
            onPointerDown={startDragOnLane('solo', selectedSlot)} {...pointerEvents}>
            {soloRanges().map((r, i) => rangeBlock('solo', r.slotIndex, r, i))}
            {playhead}
          </div>
        </div>
      </div>
      <div className="range-edit">
        {dragging ?
          <span>{formatRangeLabel(dragging, beatsPerCycle, durationSec)}</span> :
          selection && selectedRange ? <>
            <strong>角色 {selection.slotIndex + 1} · {selection.target === 'mute' ? '静音' : '独奏'}</strong>
            {(['start', 'end'] as const).map(edge => {
              const value = formatBeat(unitsToBeat(selectedRange[edge], beatsPerCycle));
              return <label key={edge}>{edge === 'start' ? '开始' : '结束'}
                <input type="number" step="any" min={0} max={beatsPerCycle} defaultValue={value}
                  key={`${selection.slotIndex}-${selection.index}-${value}`}
                  onBlur={event => {
                    const input = event.currentTarget;
                    if (input.value !== value) commitBeats(edge, input.value);
                    input.value = value;
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Escape') e.currentTarget.value = value;
                    if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
                  }} /> 拍
              </label>;
            })}
            <Button variant="ghost" onClick={deleteSelected}><Glyph name="trash" />删除选区</Button>
          </> :
          !hint && <span>{tool === 'solo' ? `在独奏轨拖动，为角色 ${selectedSlot + 1} 添加独奏`
            : tool === 'mute' ? '在角色轨道上拖动以添加静音，拖动区间边缘调整长度'
              : '点击区间精确编辑，拖动中间移动，拖动两端缩放'}</span>}
        {hint && <span role="status" className="text-amber-300">{hint}</span>}
        <span className="range-key">M 整轮静音　 S 整轮独奏</span>
      </div>
    </section>
  );
}

function formatRangeLabel(range: CycleRange, beatsPerCycle: number, durationSec: number | null): string {
  const beat = `${formatBeat(unitsToBeat(range.start, beatsPerCycle))}–${formatBeat(unitsToBeat(range.end, beatsPerCycle))} 拍`;
  if (durationSec === null) return beat;
  return `${beat}（${formatSec(range.start, durationSec)}–${formatSec(range.end, durationSec)}）`;
}
