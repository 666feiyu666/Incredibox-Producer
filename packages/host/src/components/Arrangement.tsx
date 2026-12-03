import { useRef, useState } from 'react';
import {
  SLOT_COUNT,
  clipSummary,
  iconDisplayLabel,
  totalCycleCount,
  type CycleClip,
  type CycleComposition,
  type ValidationIssue,
} from '@ic/shared';
import { Badge, Button, NumberInput, Panel, cx } from './ui.tsx';

export interface ArrangementProps {
  project: CycleComposition;
  selectedClipId: string | null;
  issues: ValidationIssue[];
  durationSec: number | null;
  onSelect: (clipId: string) => void;
  onAdd: () => void;
  onDuplicate: (clipId: string) => void;
  onDelete: (clipId: string) => void;
  onRename: (clipId: string, name: string) => void;
  onRepeat: (clipId: string, repeat: number) => void;
  onExpand: (clipId: string) => void;
  onMove: (fromIndex: number, toIndex: number) => void;
}

function issueCountFor(issues: ValidationIssue[], clipId: string): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    if (issue.clipId !== clipId) continue;
    if (issue.severity === 'error') errors += 1;
    else warnings += 1;
  }
  return { errors, warnings };
}

/**
 * 单条横向卡片序列（editor.md「编辑操作」）：拖动改变顺序，点击只切换编辑对象，
 * 位置序号由排列派生、不保存为片段身份。
 */
export function Arrangement({
  project,
  selectedClipId,
  issues,
  durationSec,
  onSelect,
  onAdd,
  onDuplicate,
  onDelete,
  onRename,
  onRepeat,
  onExpand,
  onMove,
}: ArrangementProps) {
  const dragIndex = useRef<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const totalCycles = totalCycleCount(project);

  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          排列
          <span className="text-[10px] font-normal tracking-normal text-slate-600">
            {project.clips.length} 张卡片 · 共 {totalCycles} 轮
            {durationSec !== null && ` · ${(totalCycles * durationSec).toFixed(2)}s`}
          </span>
        </span>
      }
      actions={
        <Button onClick={onAdd} title="新建空片段（七个空槽位、repeat=1）">
          ＋ 新建片段
        </Button>
      }
      bodyClassName="overflow-x-auto"
    >
      <div className="flex min-h-[112px] items-stretch gap-2 p-2.5">
        {project.clips.length === 0 && (
          <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-slate-700 px-3 py-6 text-[11px] text-slate-500">
            空作品：先「新建片段」。空作品可以保存，但播放被禁用。
          </div>
        )}

        {project.clips.map((clip, index) => {
          const selected = clip.id === selectedClipId;
          const summary = clipSummary(clip);
          const counts = issueCountFor(issues, clip.id);
          return (
            <div
              key={clip.id}
              draggable
              onDragStart={(event) => {
                dragIndex.current = index;
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(event) => {
                event.preventDefault();
                setDropIndex(index);
              }}
              onDragLeave={() => setDropIndex((prev) => (prev === index ? null : prev))}
              onDrop={(event) => {
                event.preventDefault();
                const from = dragIndex.current;
                dragIndex.current = null;
                setDropIndex(null);
                if (from !== null && from !== index) onMove(from, index);
              }}
              onDragEnd={() => {
                dragIndex.current = null;
                setDropIndex(null);
              }}
              className={cx(
                'flex w-[178px] shrink-0 cursor-grab flex-col rounded-lg border p-2 transition-colors',
                selected
                  ? 'border-cyan-500/70 bg-cyan-500/10'
                  : 'border-slate-800 bg-slate-950/60 hover:border-slate-600',
                dropIndex === index && 'border-dashed border-cyan-400/70',
              )}
            >
              <button type="button" onClick={() => onSelect(clip.id)} className="flex-1 text-left">
                <div className="flex items-center justify-between text-[10px] text-slate-500">
                  <span>#{index + 1}</span>
                  <span className="flex items-center gap-1">
                    {counts.errors > 0 && <Badge tone="rose">{counts.errors} 阻塞</Badge>}
                    {counts.errors === 0 && counts.warnings > 0 && <Badge tone="amber">{counts.warnings} 提示</Badge>}
                    {counts.errors === 0 && counts.warnings === 0 && <Badge tone="slate">无问题</Badge>}
                  </span>
                </div>
                <div className={cx('mt-1 truncate text-[12px]', selected ? 'text-cyan-200' : 'text-slate-200')}>
                  {clip.name || '（未命名）'}
                </div>
                <div className="mt-1 space-y-0.5 text-[10px] leading-tight text-slate-500">
                  <div>
                    指定 {summary.setSlots.length > 0 ? summary.setSlots.map((s) => s + 1).join('/') : '—'}
                    {summary.holdSlots.length > 0 && ` · 沿用 ${summary.holdSlots.length}`}
                  </div>
                  <div>
                    静音 {summary.muteRangeCount} 段 · 突出 {summary.focusRangeCount} 段
                  </div>
                  <div>× {clip.repeat} 轮</div>
                </div>
              </button>

              <div className="mt-1.5 flex items-center gap-1">
                <NumberInput
                  value={clip.repeat}
                  min={1}
                  max={64}
                  step={1}
                  className="w-12 px-1 py-0.5 text-[10px]"
                  title="重复轮数 1–64"
                  onChange={(event) => onRepeat(clip.id, Number(event.target.value))}
                />
                <Button
                  variant="ghost"
                  className="px-1 py-0.5 text-[10px]"
                  title="复制为独立卡片"
                  onClick={() => onDuplicate(clip.id)}
                >
                  ⧉
                </Button>
                <Button
                  variant="ghost"
                  className="px-1 py-0.5 text-[10px]"
                  title="展开重复为多张卡片"
                  disabled={clip.repeat <= 1}
                  onClick={() => onExpand(clip.id)}
                >
                  ⇥
                </Button>
                <Button
                  variant="ghost"
                  className="px-1 py-0.5 text-[10px]"
                  title="删除卡片"
                  onClick={() => onDelete(clip.id)}
                >
                  ✕
                </Button>
              </div>

              {selected && (
                <input
                  className="mt-1 w-full rounded border border-slate-700 bg-slate-950/70 px-1 py-0.5 text-[10px] text-slate-100 focus:border-cyan-500 focus:outline-none"
                  value={clip.name}
                  placeholder="片段名称"
                  onChange={(event) => onRename(clip.id, event.target.value)}
                />
              )}
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

/** 单张卡片的内容摘要（面板用） */
export function ClipMetaLine({ clip, durationSec }: { clip: CycleClip; durationSec: number | null }) {
  const summary = clipSummary(clip);
  const setPart =
    summary.setSlots.length > 0
      ? `指定 ${summary.setSlots
          .map((s) => iconDisplayLabel(clip.slots.find((slot) => slot.slotIndex === s)?.iconId ?? null))
          .join(' / ')}`
      : null;
  const holdPart = summary.holdSlots.length > 0 ? `沿用 ${summary.holdSlots.map((s) => s + 1).join('/')}` : null;
  const clearPart = summary.clearedSlots.length === SLOT_COUNT ? '全部撤下' : null;
  return (
    <span className="text-[10px] text-slate-500">
      本片段 1 个循环，每次重复均使用以下内容
      {durationSec !== null ? ` · 单循环 ${durationSec.toFixed(2)}s` : ' · 单循环时长未确认（相对标尺）'} ·{' '}
      {[setPart, holdPart, clearPart].filter(Boolean).join(' · ') || '全空'}
    </span>
  );
}
