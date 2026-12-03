import { useMemo, useRef, useState } from 'react';
import {
  CYCLE_UNITS,
  DEFAULT_SNAP_SEC,
  ICONS,
  formatSec,
  iconDisplayLabel,
  iconMeta,
  normalizeRanges,
  secToUnits,
  slotOf,
  type CycleClip,
  type CycleRange,
  type CycleSlotMode,
  type FocusRange,
  type SoloRange,
  type ValidationIssue,
} from '@ic/shared';
import { Badge, Button, Panel, Select, cx } from './ui.tsx';
import { ClipMetaLine } from './Arrangement.tsx';

export type EditorTool = 'select' | 'mute' | 'focus' | 'solo';

interface DragState {
  target: 'mute' | 'focus' | 'solo';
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
  durationSec: number | null;
  snap: boolean;
  tool: EditorTool;
  onTool: (tool: EditorTool) => void;
  onToggleSnap: () => void;
  /** 槽位三态：沿用上一轮 / 指定音色 / 撤下 */
  onSetSlotMode: (slotIndex: number, mode: CycleSlotMode, iconId?: number | null) => void;
  onSetMutes: (slotIndex: number, ranges: CycleRange[]) => void;
  onSetFocus: (ranges: FocusRange[]) => void;
  onSetSolo: (ranges: SoloRange[]) => void;
  onToggleBonus: (bonus: boolean) => void;
  issues: ValidationIssue[];
}

const LANE_HEIGHT = 'h-8';

function clampUnit(unit: number): number {
  return Math.max(0, Math.min(CYCLE_UNITS, Math.round(unit)));
}

export function CycleEditor({
  clip,
  durationSec,
  snap,
  tool,
  onTool,
  onToggleSnap,
  onSetSlotMode,
  onSetMutes,
  onSetFocus,
  onSetSolo,
  onToggleBonus,
  issues,
}: CycleEditorProps) {
  const [selectedSlot, setSelectedSlot] = useState(0);
  const [selection, setSelection] = useState<{ target: 'mute' | 'focus' | 'solo'; slotIndex: number; index: number } | null>(
    null,
  );
  const [drag, setDrag] = useState<DragState | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const focusLane = useRef<HTMLDivElement | null>(null);
  const soloLane = useRef<HTMLDivElement | null>(null);
  const slotLanes = useRef<Map<number, HTMLDivElement | null>>(new Map());

  const snapStep = durationSec ? Math.max(1, Math.round((DEFAULT_SNAP_SEC / durationSec) * CYCLE_UNITS)) : 10;

  const snapUnit = (unit: number): number => {
    if (!snap) return clampUnit(unit);
    return clampUnit(Math.round(unit / snapStep) * snapStep);
  };

  const unitFromPointer = (event: React.PointerEvent<HTMLDivElement>, el: HTMLDivElement | null): number => {
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return snapUnit(((event.clientX - rect.left) / rect.width) * CYCLE_UNITS);
  };

  const previewRange = (state: DragState): CycleRange | null => {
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

  const finishDrag = () => {
    if (!drag) return;
    const range = previewRange(drag);
    if (!range) {
      setDrag(null);
      setHint('区间过短：拖动至少跨过一个吸附格');
      return;
    }
    if (drag.target === 'mute') {
      const slot = slotOf(clip, drag.slotIndex);
      if (!slot || slot.mode === 'clear') {
        setDrag(null);
        setHint('「撤下」的槽位不能加静音区间，请先选择音色或设为沿用');
        return;
      }
      const kept = slot.muteRanges.filter((_, i) => i !== drag.index);
      onSetMutes(drag.slotIndex, [...kept, range]);
      if (drag.mode === 'create') {
        setSelection(null);
      }
    } else if (drag.target === 'focus') {
      const kept = clip.focusRanges.filter((_, i) => i !== drag.index);
      const slotIndex = clip.focusRanges[drag.index]?.slotIndex ?? selectedSlot;
      onSetFocus([...kept, { ...range, slotIndex }]);
    } else {
      const kept = clip.soloRanges.filter((_, i) => i !== drag.index);
      const slotIndex = clip.soloRanges[drag.index]?.slotIndex ?? selectedSlot;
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

  const focusRanges = (): FocusRange[] => {
    if (!drag || drag.target !== 'focus') return clip.focusRanges;
    const preview = previewRange(drag);
    const kept = clip.focusRanges.filter((_, i) => i !== drag.index);
    const slotIndex = clip.focusRanges[drag.index]?.slotIndex ?? selectedSlot;
    return preview ? [...kept, { ...preview, slotIndex }] : kept;
  };

  const soloRanges = (): SoloRange[] => {
    if (!drag || drag.target !== 'solo') return clip.soloRanges;
    const preview = previewRange(drag);
    const kept = clip.soloRanges.filter((_, i) => i !== drag.index);
    const slotIndex = clip.soloRanges[drag.index]?.slotIndex ?? selectedSlot;
    return preview ? [...kept, { ...preview, slotIndex }] : kept;
  };

  const selectedRange: CycleRange | null = useMemo(() => {
    if (!selection) return null;
    if (selection.target === 'mute') {
      const slot = slotOf(clip, selection.slotIndex);
      return slot?.muteRanges[selection.index] ?? null;
    }
    if (selection.target === 'focus') return clip.focusRanges[selection.index] ?? null;
    return clip.soloRanges[selection.index] ?? null;
  }, [clip, selection]);

  const commitSeconds = (edge: 'start' | 'end', raw: string) => {
    if (!selection || !selectedRange) return;
    const value = Number(raw);
    const converted = secToUnits(value, durationSec);
    if (!converted.ok) {
      setHint(
        converted.reason === 'no-reference'
          ? '循环时长未确认：只能用相对位置编辑'
          : converted.reason === 'not-a-number'
            ? '请输入数字'
            : `秒数必须在 0–${durationSec?.toFixed(2) ?? '?'}s 之间`,
      );
      return;
    }
    const next: CycleRange = {
      start: edge === 'start' ? converted.unit : selectedRange.start,
      end: edge === 'end' ? converted.unit : selectedRange.end,
    };
    if (next.end <= next.start) {
      setHint('区间过短：开始与结束换算到同一个位置，请调整数值');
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
      onSetMutes(
        selection.slotIndex,
        slot.muteRanges.map((range, i) => (i === selection.index ? next : range)),
      );
      return;
    }
    if (selection.target === 'focus') {
      onSetFocus(clip.focusRanges.map((range, i) => (i === selection.index ? { ...next, slotIndex: range.slotIndex } : range)));
      return;
    }
    onSetSolo(clip.soloRanges.map((range, i) => (i === selection.index ? { ...next, slotIndex: range.slotIndex } : range)));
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
    } else if (selection.target === 'focus') {
      onSetFocus(clip.focusRanges.filter((_, i) => i !== selection.index));
    } else {
      onSetSolo(clip.soloRanges.filter((_, i) => i !== selection.index));
    }
    setSelection(null);
  };

  const removeFocus = (index: number) => {
    onSetFocus(clip.focusRanges.filter((_, i) => i !== index));
    setSelection(null);
  };

  const removeSolo = (index: number) => {
    onSetSolo(clip.soloRanges.filter((_, i) => i !== index));
    setSelection(null);
  };

  const ticks = [0, 0.25, 0.5, 0.75, 1];

  const startDragOnLane = (target: 'mute' | 'focus' | 'solo', slotIndex: number) => (event: React.PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const el = event.currentTarget;
    el.setPointerCapture(event.pointerId);
    const unit = unitFromPointer(event, el);
    // 普通单击 / 工具不匹配只选择，绝不顺带创建区间（editor.md「编辑操作」）
    if (tool !== target) {
      setSelectedSlot(slotIndex);
      return;
    }
    if (target === 'focus' || target === 'solo') {
      setSelectedSlot(slotIndex);
      const slot = slotOf(clip, slotIndex);
      if (!slot || slot.mode === 'clear') {
        setHint(target === 'focus' ? '突出需要先给该槽位选择音色（或设为沿用）' : '独奏需要先给该槽位选择音色（或设为沿用）');
        return;
      }
    }
    setDrag({ target, mode: 'create', slotIndex, index: -1, anchor: unit, unit, original: null });
  };

  const startDragOnRange =
    (target: 'mute' | 'focus' | 'solo', slotIndex: number, index: number, mode: 'move' | 'start' | 'end') =>
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.stopPropagation();
      const el =
        target === 'mute' ? slotLanes.current.get(slotIndex) : target === 'focus' ? focusLane.current : soloLane.current;
      const range =
        target === 'mute'
          ? slotOf(clip, slotIndex)?.muteRanges[index]
          : target === 'focus'
            ? clip.focusRanges[index]
            : clip.soloRanges[index];
      if (!range) return;
      event.currentTarget.setPointerCapture(event.pointerId);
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
    const el =
      drag.target === 'mute'
        ? slotLanes.current.get(drag.slotIndex)
        : drag.target === 'focus'
          ? focusLane.current
          : soloLane.current;
    setDrag({ ...drag, unit: unitFromPointer(event, el ?? null) });
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    event.stopPropagation();
    finishDrag();
  };

  const slotIssues = (slotIndex: number) => issues.filter((i) => i.slotIndex === slotIndex);

  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          编辑「{clip.name || '未命名'}」
          <Badge tone="slate">× {clip.repeat} 轮</Badge>
        </span>
      }
      actions={
        <span className="flex items-center gap-1.5">
          <span className="text-[10px] text-slate-600">工具</span>
          {(
            [
              { id: 'select', label: '选择' },
              { id: 'mute', label: '静音' },
              { id: 'focus', label: '突出' },
              { id: 'solo', label: '独奏' },
            ] as Array<{ id: EditorTool; label: string }>
          ).map((item) => (
            <Button
              key={item.id}
              variant={tool === item.id ? 'active' : 'default'}
              className="px-2 py-1 text-[11px]"
              onClick={() => onTool(item.id)}
            >
              {item.label}
            </Button>
          ))}
          <Button variant={snap ? 'active' : 'default'} className="px-2 py-1 text-[11px]" onClick={onToggleSnap}>
            吸附 {snap ? `0.1s` : '关'}
          </Button>
          <Button
            variant={clip.bonus ? 'active' : 'default'}
            className="px-2 py-1 text-[11px]"
            title="该片段播完后触发游戏 bonus（如 Santa）"
            onClick={() => onToggleBonus(!clip.bonus)}
          >
            Bonus
          </Button>
        </span>
      }
      bodyClassName="overflow-y-auto"
    >
      <div className="px-2.5 pt-2">
        <ClipMetaLine clip={clip} durationSec={durationSec} />
      </div>

      {/* 时间标尺 */}
      <div className="mt-1 flex items-end gap-2 px-2.5 pb-1">
        <div className="w-[196px] shrink-0 text-[10px] text-slate-600">角色 / 音色</div>
        <div className="relative h-4 flex-1">
          {ticks.map((tick) => (
            <span
              key={tick}
              className="absolute top-0 -translate-x-1/2 text-[9.5px] text-slate-600"
              style={{ left: `${tick * 100}%` }}
            >
              {durationSec !== null ? `${(tick * durationSec).toFixed(2)}s` : `${Math.round(tick * 100)}%`}
            </span>
          ))}
        </div>
      </div>

      <div className="space-y-1 px-2.5 pb-2">
        {Array.from({ length: 7 }, (_, slotIndex) => {
          const slot = slotOf(clip, slotIndex);
          const iconId = slot?.iconId ?? null;
          const ranges = mutedRangesFor(slotIndex);
          const isSelected = selectedSlot === slotIndex;
          const errors = slotIssues(slotIndex).filter((i) => i.severity === 'error').length;
          return (
            <div
              key={slotIndex}
              className={cx(
                'flex items-center gap-2 rounded-lg border px-1.5 py-1',
                isSelected ? 'border-cyan-600/50 bg-cyan-500/5' : 'border-transparent',
              )}
            >
              <div className="flex w-[196px] shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setSelectedSlot(slotIndex)}
                  className={cx(
                    'w-4 shrink-0 text-left text-[10px]',
                    isSelected ? 'text-cyan-300' : 'text-slate-500',
                  )}
                  title={`选择槽位 ${slotIndex + 1}`}
                >
                  {slotIndex + 1}
                </button>
                <span
                  className="h-3 w-1.5 shrink-0 rounded-sm"
                  style={{
                    background:
                      slot?.mode === 'hold' ? '#0ea5e9' : iconId === null ? '#1e293b' : iconMeta(iconId)?.color,
                  }}
                />
                <Select
                  className="w-[150px] px-1 py-0.5 text-[10.5px]"
                  value={slot?.mode === 'set' && iconId !== null ? String(iconId) : slot?.mode === 'hold' ? '__hold' : ''}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === '__hold') onSetSlotMode(slotIndex, 'hold');
                    else if (value === '') onSetSlotMode(slotIndex, 'clear');
                    else onSetSlotMode(slotIndex, 'set', Number(value));
                  }}
                >
                  <option value="__hold">沿用上一轮</option>
                  <option value="">撤下</option>
                  {ICONS.map((icon) => (
                    <option key={icon.id} value={icon.id}>
                      {iconDisplayLabel(icon.id)}
                    </option>
                  ))}
                </Select>
                {errors > 0 && <Badge tone="rose">!</Badge>}
              </div>

              <div
                ref={(el) => {
                  slotLanes.current.set(slotIndex, el);
                }}
                onPointerDown={startDragOnLane('mute', slotIndex)}
                onPointerMove={drag?.target === 'mute' && drag.slotIndex === slotIndex ? moveDrag : undefined}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                className={cx(
                  'relative flex-1 cursor-crosshair overflow-hidden rounded',
                  LANE_HEIGHT,
                  slot?.mode === 'clear'
                    ? 'bg-slate-950/40'
                    : slot?.mode === 'hold'
                      ? 'bg-sky-950/40'
                      : 'bg-slate-800/60',
                )}
              >
                {(slot?.mode === 'hold' || iconId !== null) && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[9px] text-slate-500">
                    {slot?.mode === 'hold' ? '沿用上一轮' : iconDisplayLabel(iconId)}
                  </div>
                )}
                {ranges.map((range, index) => (
                  <div
                    key={`${range.start}-${range.end}-${index}`}
                    onPointerDown={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      const offset = (event.clientX - rect.left) / Math.max(1, rect.width);
                      const mode = offset < 0.22 ? 'start' : offset > 0.78 ? 'end' : 'move';
                      startDragOnRange('mute', slotIndex, index, mode)(event);
                    }}
                    onPointerMove={moveDrag}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                    className={cx(
                      'absolute top-0 z-10 cursor-grab border border-rose-500/60 bg-rose-600/50',
                      LANE_HEIGHT,
                      selection?.target === 'mute' &&
                        selection.slotIndex === slotIndex &&
                        selection.index === index &&
                        'ring-1 ring-rose-300',
                    )}
                    style={{
                      left: `${(range.start / CYCLE_UNITS) * 100}%`,
                      width: `${((range.end - range.start) / CYCLE_UNITS) * 100}%`,
                    }}
                    title={`静音 ${formatRangeLabel(range, durationSec)}`}
                  >
                    <span className="pointer-events-none absolute inset-y-0 left-0 w-1.5 bg-rose-300/60" />
                    <span className="pointer-events-none absolute inset-y-0 right-0 w-1.5 bg-rose-300/60" />
                  </div>
                ))}
              </div>
            </div>
          );
        })}

        {/* 突出轨道 */}
        <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/40 px-1.5 py-1">
          <div className="w-[196px] shrink-0 text-[10px] text-slate-400">
            突出（槽位 {selectedSlot + 1}）
            {clip.focusRanges.length > 0 && <span className="ml-1 text-slate-600">· {clip.focusRanges.length} 段</span>}
          </div>
          <div
            ref={focusLane}
            onPointerDown={startDragOnLane('focus', selectedSlot)}
            onPointerMove={drag?.target === 'focus' ? moveDrag : undefined}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            className={cx('relative flex-1 cursor-crosshair overflow-hidden rounded bg-slate-800/40', LANE_HEIGHT)}
          >
            {focusRanges().map((range, index) => (
              <div
                key={`${range.start}-${range.end}-${range.slotIndex}-${index}`}
                onPointerDown={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  const offset = (event.clientX - rect.left) / Math.max(1, rect.width);
                  const mode = offset < 0.22 ? 'start' : offset > 0.78 ? 'end' : 'move';
                  startDragOnRange('focus', range.slotIndex, index, mode)(event);
                }}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                className={cx(
                  'absolute top-0 z-10 flex items-center justify-center border border-cyan-500/60 bg-cyan-500/30 text-[9px] text-cyan-100',
                  LANE_HEIGHT,
                  selection?.target === 'focus' && selection.index === index && 'ring-1 ring-cyan-300',
                )}
                style={{
                  left: `${(range.start / CYCLE_UNITS) * 100}%`,
                  width: `${((range.end - range.start) / CYCLE_UNITS) * 100}%`,
                }}
                title={`突出槽位 ${range.slotIndex + 1} · ${formatRangeLabel(range, durationSec)}`}
              >
                <span className="pointer-events-none truncate px-1">S{range.slotIndex + 1}</span>
              </div>
            ))}
          </div>
          {selection?.target === 'focus' && (
            <Button variant="ghost" className="px-1 py-0.5 text-[10px]" onClick={() => removeFocus(selection.index)}>
              删除
            </Button>
          )}
        </div>

        {/* 独奏轨道 */}
        <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/40 px-1.5 py-1">
          <div className="w-[196px] shrink-0 text-[10px] text-slate-400">
            独奏（槽位 {selectedSlot + 1}）
            {clip.soloRanges.length > 0 && <span className="ml-1 text-slate-600">· {clip.soloRanges.length} 段</span>}
          </div>
          <div
            ref={soloLane}
            onPointerDown={startDragOnLane('solo', selectedSlot)}
            onPointerMove={drag?.target === 'solo' ? moveDrag : undefined}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            className={cx('relative flex-1 cursor-crosshair overflow-hidden rounded bg-slate-800/40', LANE_HEIGHT)}
          >
            {soloRanges().map((range, index) => (
              <div
                key={`${range.start}-${range.end}-${range.slotIndex}-${index}`}
                onPointerDown={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  const offset = (event.clientX - rect.left) / Math.max(1, rect.width);
                  const mode = offset < 0.22 ? 'start' : offset > 0.78 ? 'end' : 'move';
                  startDragOnRange('solo', range.slotIndex, index, mode)(event);
                }}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                className={cx(
                  'absolute top-0 z-10 flex items-center justify-center border border-fuchsia-500/60 bg-fuchsia-500/30 text-[9px] text-fuchsia-100',
                  LANE_HEIGHT,
                  selection?.target === 'solo' && selection.index === index && 'ring-1 ring-fuchsia-300',
                )}
                style={{
                  left: `${(range.start / CYCLE_UNITS) * 100}%`,
                  width: `${((range.end - range.start) / CYCLE_UNITS) * 100}%`,
                }}
                title={`独奏槽位 ${range.slotIndex + 1} · ${formatRangeLabel(range, durationSec)}`}
              >
                <span className="pointer-events-none truncate px-1">S{range.slotIndex + 1}</span>
              </div>
            ))}
          </div>
          {selection?.target === 'solo' && (
            <Button variant="ghost" className="px-1 py-0.5 text-[10px]" onClick={() => removeSolo(selection.index)}>
              删除
            </Button>
          )}
        </div>
      </div>

      {/* 选区数值编辑 */}
      <div className="mx-2.5 mb-2.5 rounded-lg border border-slate-800 bg-slate-950/50 px-2 py-1.5 text-[10.5px] text-slate-400">
        {selection && selectedRange ? (
          <div className="flex flex-wrap items-center gap-2">
            <span>
              {selection.target === 'mute'
                ? `静音 · 槽位 ${selection.slotIndex + 1}`
                : selection.target === 'focus'
                  ? '突出'
                  : '独奏'}{' '}
              选区
            </span>
            <label className="flex items-center gap-1">
              开始
              <input
                type="number"
                step={0.01}
                min={0}
                max={durationSec ?? undefined}
                disabled={durationSec === null}
                defaultValue={(selectedRange.start / CYCLE_UNITS) * (durationSec ?? 100)}
                key={`start-${selection.target}-${selection.index}-${selectedRange.start}`}
                onBlur={(event) => commitSeconds('start', event.target.value)}
                className="w-16 rounded border border-slate-700 bg-slate-950/70 px-1 py-0.5 text-right text-[10.5px] text-slate-100 focus:border-cyan-500 focus:outline-none disabled:opacity-40"
              />
              s
            </label>
            <label className="flex items-center gap-1">
              结束
              <input
                type="number"
                step={0.01}
                min={0}
                max={durationSec ?? undefined}
                disabled={durationSec === null}
                defaultValue={(selectedRange.end / CYCLE_UNITS) * (durationSec ?? 100)}
                key={`end-${selection.target}-${selection.index}-${selectedRange.end}`}
                onBlur={(event) => commitSeconds('end', event.target.value)}
                className="w-16 rounded border border-slate-700 bg-slate-950/70 px-1 py-0.5 text-right text-[10.5px] text-slate-100 focus:border-cyan-500 focus:outline-none disabled:opacity-40"
              />
              s
            </label>
            <span className="text-slate-600">
              = [{selectedRange.start}, {selectedRange.end}) / 1000
            </span>
            <Button variant="ghost" className="ml-auto px-1.5 py-0.5 text-[10px]" onClick={deleteSelected}>
              删除选区
            </Button>
          </div>
        ) : (
          <span>
            {tool === 'focus'
              ? `突出工具：在「突出」轨道上拖出区间（目标 = 当前槽位 ${selectedSlot + 1}）`
              : tool === 'solo'
                ? `独奏工具：在「独奏」轨道上拖出区间（目标 = 当前槽位 ${selectedSlot + 1}）`
                : tool === 'mute'
                  ? '静音工具：在角色行上拖出区间；拖边缘调整，拖中间移动'
                  : '选择工具：点击区间查看/编辑数值（单击只选择，不会改动内容）'}
          </span>
        )}
        {hint && <span className="ml-2 text-amber-400">{hint}</span>}
      </div>
    </Panel>
  );
}

function formatRangeLabel(range: CycleRange, durationSec: number | null): string {
  return `${formatSec(range.start, durationSec)}–${formatSec(range.end, durationSec)}`;
}
