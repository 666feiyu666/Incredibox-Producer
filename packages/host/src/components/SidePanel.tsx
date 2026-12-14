import { Glyph } from './Glyph.tsx';
import { useEffect, useRef, useState } from 'react';
import {
  type LogEntry,
  type ProbeReport,
  type RecoveryEntry,
  type RuntimeOptions,
  type GuestInfo,
} from '@ic/shared';
import { Badge, Button, Field, NumberInput, Panel, Select, TextInput, cx } from './ui.tsx';
import {
  type ActionResult,
  type CleanupPreview,
  type LibraryLocation,
  type ProjectSummary,
  type RecoveryPreviewOutcome,
} from '../app/useCycleProject.ts';
import { CleanupControls, LibraryLocationLine, RecoveryList } from './ProjectStatus.tsx';

export type SideTab = 'projects' | 'inspect' | 'settings' | 'log' | 'probe';

const TABS: Array<{ id: SideTab; label: string }> = [
  { id: 'projects', label: '项目' },
  { id: 'inspect', label: '检视' },
  { id: 'settings', label: '校准' },
  { id: 'log', label: '日志' },
  { id: 'probe', label: '探测' },
];

export function SidePanel({
  tab,
  onTab,
  onClose,
  onStop,
  notice,
  children,
}: {
  tab: SideTab;
  onTab: (tab: SideTab) => void;
  onClose: () => void;
  onStop?: () => void;
  notice?: string;
  children: React.ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog ref={dialog} aria-label="项目与设置" className="studio-drawer" onCancel={onClose}
      onClick={e => { if (e.target === e.currentTarget && e.clientX < e.currentTarget.getBoundingClientRect().left) onClose(); }}>
      <div className="drawer-tabs">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={tab === item.id}
            onClick={() => onTab(item.id)}
            className={cx(
              'flex-1 rounded-lg px-2 py-1.5 text-[11px] transition-colors',
              tab === item.id ? 'bg-cyan-500/15 text-cyan-200' : 'text-slate-500 hover:text-slate-300',
            )}
          >
            {item.label}
          </button>
        ))}
        <Button variant="ghost" aria-label="关闭面板" onClick={onClose}><Glyph name="close" /></Button>
      </div>
      {notice && <div role="status">{notice}</div>}
      {onStop && <Button variant="danger" onClick={onStop}><Glyph name="stop" />停止</Button>}
      <div className="drawer-body">{children}</div>
    </dialog>
  );
}

export function ProjectsPanel({
  projects,
  currentProjectId,
  onCreate,
  onOpen,
  onDelete,
  onDuplicate,
  onRename,
  onReorder,
  onExportLibrary,
  onImportLibrary,
  location,
  recoveries,
  onPreviewRecovery,
  onRestoreRecovery,
  libraryUndo,
  onUndoLibraryOp,
  onResult,
  onPreviewCleanup,
  onCleanup,
  otherDraftCount,
  onDeleteRecovery,
  onClearLocalDrafts,
}: {
  projects: ProjectSummary[];
  currentProjectId: string | null;
  onCreate: () => void;
  onOpen: (id: string) => void;
  onDelete: (id: string) => ActionResult;
  onDuplicate: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onReorder: (from: number, to: number) => void;
  onExportLibrary: () => void;
  onImportLibrary: () => void;
  location: LibraryLocation | null;
  recoveries: RecoveryEntry[];
  onPreviewRecovery: (id: string) => Promise<RecoveryPreviewOutcome>;
  onRestoreRecovery: (id: string) => Promise<ActionResult>;
  libraryUndo: { label: string } | null;
  onUndoLibraryOp: () => void;
  onResult: (result: ActionResult) => void;
  onPreviewCleanup: () => Promise<CleanupPreview>;
  onCleanup: () => Promise<ActionResult>;
  otherDraftCount: number;
  onDeleteRecovery: (id: string) => Promise<ActionResult>;
  onClearLocalDrafts: () => Promise<ActionResult>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const commitRename = (id: string) => {
    const title = draft.trim();
    if (title) onRename(id, title);
    setEditing(null);
  };
  return (
    <Panel
      title={`项目库 · ${projects.length}`}
      bodyClassName="overflow-auto p-2"
      actions={
        <Button className="px-1.5 py-0.5 text-[10px]" onClick={onCreate}>
          <Glyph name="add" />新建
        </Button>
      }
    >
      <div className="space-y-1.5">
        {projects.map((p, index) => (
          <div
            key={p.projectId}
            className={cx(
              'flex items-center gap-1 rounded px-1.5 py-1',
              p.projectId === currentProjectId ? 'bg-cyan-500/15' : 'bg-slate-800/40',
            )}
          >
            {editing === p.projectId ? (
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => commitRename(p.projectId)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitRename(p.projectId);
                  if (e.key === 'Escape') setEditing(null);
                }}
                className="min-w-0 flex-1 rounded border border-slate-600 bg-slate-950 px-1 py-0.5 text-[11px] text-slate-100"
              />
            ) : (
              <button
                type="button"
                onClick={() => onOpen(p.projectId)}
                className="min-w-0 flex-1 truncate text-left text-[11px] text-slate-200"
                title={`${p.title}（${p.versionId}）`}
              >
                {p.title || '未命名作品'}
              </button>
            )}
            <Badge tone="slate">{p.versionId.replace(/^V\d+_/, '')}</Badge>
            <button type="button" title="上移" disabled={!index} onClick={() => onReorder(index, index - 1)} className="text-[10px] text-slate-500 hover:text-slate-200"><Glyph name="up" /></button>
            <button type="button" title="下移" disabled={index === projects.length - 1} onClick={() => onReorder(index, index + 1)} className="text-[10px] text-slate-500 hover:text-slate-200"><Glyph name="down" /></button>
            <button type="button" title="改名" onClick={() => { setEditing(p.projectId); setDraft(p.title); }} className="text-[10px] text-slate-500 hover:text-slate-200"><Glyph name="edit" /></button>
            <button type="button" title="复制" onClick={() => onDuplicate(p.projectId)} className="text-[10px] text-slate-500 hover:text-slate-200"><Glyph name="copy" /></button>
            <button
              type="button"
              title="删除"
              onClick={() => onResult(onDelete(p.projectId))}
              className="text-[10px] text-slate-500 hover:text-rose-300"
            >
              <Glyph name="trash" />
            </button>
          </div>
        ))}
        {projects.length === 0 && <div className="text-[11px] text-slate-600">还没有项目，点「＋ 新建」创建第一份作品</div>}

        {otherDraftCount > 0 && (
          <div className="space-y-1 rounded border border-amber-900/60 bg-amber-950/30 px-2 py-1 text-[10.5px] leading-relaxed text-amber-200">
            <div>另一个页面还有 {otherDraftCount} 份未同步草稿：这里只提示，不会自动应用；需要时到那个页面导出后导入。</div>
            <button
              type="button"
              className="text-cyan-300 hover:text-cyan-200"
              onClick={() => void onClearLocalDrafts().then(onResult)}
            >
              清除本机草稿
            </button>
          </div>
        )}

        {libraryUndo && (
          <div className="flex items-center gap-2 rounded border border-amber-900/60 bg-amber-950/30 px-2 py-1 text-[10.5px] text-amber-200">
            <span className="truncate">库操作：{libraryUndo.label}</span>
            <button type="button" onClick={onUndoLibraryOp} className="ml-auto text-cyan-300 hover:text-cyan-200">
              撤销
            </button>
          </div>
        )}

        <div className="flex gap-1 border-t border-slate-800 pt-2">
          <Button variant="ghost" className="px-1.5 py-0.5 text-[10px]" onClick={onExportLibrary}>
            <Glyph name="download" />导出整库
          </Button>
          <Button variant="ghost" className="px-1.5 py-0.5 text-[10px]" onClick={onImportLibrary}>
            <Glyph name="upload" />导入整库
          </Button>
        </div>

        <div className="border-t border-slate-800 pt-2">
          <div className="mb-1 text-[10px] uppercase tracking-[0.14em] text-slate-600">存储位置</div>
          <LibraryLocationLine location={location} />
        </div>

        <div className="border-t border-slate-800 pt-2">
          <div className="mb-1 text-[10px] uppercase tracking-[0.14em] text-slate-600">历史版本</div>
          <CleanupControls onPreview={onPreviewCleanup} onCleanup={onCleanup} onResult={onResult} />
        </div>

        <div className="border-t border-slate-800 pt-2">
          <div className="mb-1 text-[10px] uppercase tracking-[0.14em] text-slate-600">恢复点</div>
          <RecoveryList
            entries={recoveries}
            onPreview={onPreviewRecovery}
            onRestore={onRestoreRecovery}
            onDelete={onDeleteRecovery}
            onResult={onResult}
          />
        </div>
      </div>
    </Panel>
  );
}

export function Settings({
  options,
  onOptions,
  guest,
  onProbe,
}: {
  options: RuntimeOptions;
  onOptions: (patch: Partial<RuntimeOptions>) => void;
  guest: GuestInfo | null;
  onProbe: () => void;
}) {
  return (
    <Panel title="校准与运行时" bodyClassName="overflow-auto p-3">
      <div className="space-y-1">
        <Field label="全局偏移" hint="−50 ~ +50ms">
          <span className="flex items-center gap-2">
            <input
              type="range"
              min={-50}
              max={50}
              value={options.offsetMs}
              onChange={(e) => onOptions({ offsetMs: Number(e.target.value) })}
              className="w-28 accent-cyan-400"
            />
            <span className="w-12 text-right text-[11px] text-slate-300">{options.offsetMs}ms</span>
          </span>
        </Field>
        <Field label="换装提前量" hint="拍">
          <NumberInput
            value={options.equipLeadBeats}
            min={0}
            max={4}
            step={0.25}
            onChange={(e) => onOptions({ equipLeadBeats: Number(e.target.value) })}
          />
        </Field>
        <Field label="前瞻窗口" hint="ms">
          <NumberInput
            value={options.lookaheadMs}
            min={10}
            max={300}
            step={5}
            onChange={(e) => onOptions({ lookaheadMs: Number(e.target.value) })}
          />
        </Field>
        <Field label="调度轮询" hint="ms">
          <NumberInput
            value={options.tickMs}
            min={4}
            max={100}
            step={1}
            onChange={(e) => onOptions({ tickMs: Number(e.target.value) })}
          />
        </Field>
        <Field label="适配层">
          <Select
            value={options.adapterMode}
            onChange={(e) => onOptions({ adapterMode: e.target.value as RuntimeOptions['adapterMode'] })}
          >
            <option value="auto">auto（自动）</option>
            <option value="sim">sim（模拟器）</option>
            <option value="api">api（游戏高层 API）</option>
            <option value="dom">dom（Steam 真机）</option>
          </Select>
        </Field>
        <Field label="自动接 bonus" hint="按钮跳起时自动点">
          <label className="flex items-center gap-1.5 text-[11px] text-slate-300">
            <input
              type="checkbox"
              checked={options.autoBonus}
              onChange={(e) => onOptions({ autoBonus: e.target.checked })}
              className="accent-cyan-400"
            />
            {options.autoBonus ? '开（动画期间会吞输入）' : '关'}
          </label>
        </Field>
        <Field label="循环时长覆盖" hint="秒，0=自动">
          <NumberInput
            value={options.loopOverrideSec ?? 0}
            min={0}
            max={60}
            step={0.05}
            onChange={(e) => {
              const value = Number(e.target.value);
              onOptions({ loopOverrideSec: value > 0 ? value : null });
            }}
          />
        </Field>
      </div>

      <div className="mt-3 border-t border-slate-800 pt-2">
        <div className="mb-1.5 text-[10px] uppercase tracking-[0.16em] text-slate-600">DOM 选择器画像</div>
        <div className="space-y-1">
          <Field label="槽位">
            <TextInput
              value={options.domProfile?.slotSelector ?? ''}
              placeholder=".polo[data-polo-id]"
              onChange={(e) =>
                onOptions({ domProfile: { ...(options.domProfile ?? {}), slotSelector: e.target.value || undefined } })
              }
              className="w-40"
            />
          </Field>
          <Field label="音色">
            <TextInput
              value={options.domProfile?.iconSelector ?? ''}
              placeholder="[data-picto-num]"
              onChange={(e) =>
                onOptions({ domProfile: { ...(options.domProfile ?? {}), iconSelector: e.target.value || undefined } })
              }
              className="w-40"
            />
          </Field>
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between border-t border-slate-800 pt-2 text-[10.5px] text-slate-500">
        <span>
          {guest
            ? `${guest.adapterKind} · ${guest.clockSource} · ${guest.loopDuration.toFixed(2)}s`
            : 'Guest 离线'}
        </span>
        <Button onClick={onProbe}>重新探测</Button>
      </div>
    </Panel>
  );
}

export function LogPanel({ logs }: { logs: LogEntry[] }) {
  return (
    <Panel title="运行日志" bodyClassName="overflow-auto p-2 font-mono text-[10px]" actions={<span className="text-[10px] text-slate-600">{logs.length}</span>}>
      <div className="space-y-0.5">
        {logs.map((entry) => (
          <div key={entry.id} className="flex gap-1.5">
            <span className="shrink-0 text-slate-700">{new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false })}</span>
            <span
              className={cx(
                'shrink-0',
                entry.source === 'guest' ? 'text-fuchsia-400/80' : 'text-slate-600',
              )}
            >
              {entry.source}
            </span>
            <span
              className={cx(
                'break-all',
                entry.level === 'error'
                  ? 'text-rose-400'
                  : entry.level === 'warn'
                    ? 'text-amber-400'
                    : entry.level === 'success'
                      ? 'text-emerald-400'
                      : 'text-slate-400',
              )}
            >
              {entry.message}
            </span>
          </div>
        ))}
        {logs.length === 0 && <div className="text-slate-600">暂无日志</div>}
      </div>
    </Panel>
  );
}

export function ProbePanel({ report, onRefresh }: { report: ProbeReport | null; onRefresh: () => void }) {
  return (
    <Panel
      title="游戏内探测"
      bodyClassName="overflow-auto p-2 text-[10.5px]"
      actions={<Button onClick={onRefresh}>探测</Button>}
    >
      {!report ? (
        <div className="text-slate-600">点「探测」读取游戏结构（槽位 / 图标 / 循环候选 / 全局对象），用于真实游戏适配时定位选择器。</div>
      ) : (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-1">
            <Badge tone="cyan">{report.adapterKind}</Badge>
            <Badge tone="slate">{report.clockSource}</Badge>
            <Badge tone="slate">ctx × {report.audioContexts}</Badge>
            <Badge tone={report.loopDuration > 0 ? 'cyan' : 'rose'}>loop {report.loopDuration}s</Badge>
          </div>
          <div>
            <div className="mb-1 text-slate-600">槽位 {report.slots.length}/7 · 图标 {report.icons.length}/20</div>
            <div className="max-h-28 space-y-0.5 overflow-auto font-mono text-[9.5px] text-slate-500">
              {report.slots.map((slot) => (
                <div key={`s${slot.index}`} className="truncate">S{slot.index}: {slot.selector}</div>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1 text-slate-600">循环候选</div>
            <div className="space-y-0.5 font-mono text-[9.5px] text-slate-500">
              {report.loopCandidates.map((candidate, index) => (
                <div key={index}>
                  {candidate.duration}s · {candidate.playing ? 'playing' : 'idle'} · age {candidate.ageSec}s
                </div>
              ))}
              {report.loopCandidates.length === 0 && <div className="text-rose-400/80">未捕获 loop source</div>}
            </div>
          </div>
          <div>
            <div className="mb-1 text-slate-600">全局对象</div>
            <div className="max-h-24 overflow-auto font-mono text-[9.5px] text-slate-500">
              {report.globals.map((global) => (
                <div key={global.name}>
                  {global.name}: {global.type}
                </div>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1 text-slate-600">备注</div>
            <ul className="list-disc pl-4 text-[10px] leading-relaxed text-slate-500">
              {report.notes.map((note, index) => (
                <li key={index}>{note}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </Panel>
  );
}
