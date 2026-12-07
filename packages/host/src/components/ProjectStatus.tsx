import { useState } from 'react';
import type { RecoveryEntry } from '@ic/shared';
import { Badge, Button, Panel, cx } from './ui.tsx';
import {
  type ActionResult,
  type CleanupPreview,
  type ConflictState,
  type DraftDiff,
  type LibraryAvailability,
  type LibraryImportPreview,
  type LibraryLocation,
  type RecoveryPreviewOutcome,
  type SaveState,
} from '../app/useCycleProject.ts';

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const SAVE_LABEL: Record<SaveState, string> = {
  clean: '无修改',
  pending: '待提交',
  saving: '提交中…',
  saved: '已保存到项目目录',
  draft: '草稿已保存在浏览器，待同步',
  failed: '保存失败',
  conflict: '保存冲突',
  blocked: '项目库不可用',
};

export function saveStateLabel(state: SaveState): string {
  return SAVE_LABEL[state];
}

export function saveStateTone(state: SaveState): 'slate' | 'cyan' | 'amber' | 'rose' {
  if (state === 'failed' || state === 'conflict' || state === 'blocked') return 'rose';
  if (state === 'pending' || state === 'saving' || state === 'draft') return 'amber';
  if (state === 'saved') return 'cyan';
  return 'slate';
}

/** 主库位置：Bridge 返回的库身份与绝对目录；来源（端口 / 浏览器）不再决定库位置 */
export function LibraryLocationLine({ location }: { location: LibraryLocation | null }) {
  const [copied, setCopied] = useState(false);
  if (!location) {
    return (
      <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-2 py-1.5 text-[10px] text-slate-500">
        还没有读取到项目库位置（等待 Bridge 返回）
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-2 py-1.5 text-[10px] leading-relaxed text-slate-500">
      <div className="text-slate-400">
        保存位置：{location.label}（Bridge 文件主库）
      </div>
      <div className="break-all font-mono text-[9.5px] text-slate-400">{location.root}</div>
      <div className="break-all font-mono text-[9.5px]">
        库 {location.libraryId} · 修订 {location.revision}
      </div>
      <div className="mt-1 flex items-center gap-1.5">
        <Button
          className="px-1.5 py-0.5 text-[10px]"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(location.root);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            } catch {
              setCopied(false);
            }
          }}
        >
          {copied ? '已复制' : '复制路径'}
        </Button>
        <span className="text-slate-600">换浏览器也读写同一目录；导出文件是独立备份。</span>
      </div>
    </div>
  );
}

/** 恢复点列表：先预览再恢复；恢复同样按目录修订提交 */
export function RecoveryList({
  entries,
  onPreview,
  onRestore,
  onDelete,
  onResult,
}: {
  entries: RecoveryEntry[];
  onPreview: (id: string) => Promise<RecoveryPreviewOutcome>;
  onRestore: (id: string) => Promise<ActionResult>;
  onDelete?: (id: string) => Promise<ActionResult>;
  onResult?: (result: ActionResult) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ id: string; result: RecoveryPreviewOutcome } | null>(null);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (entries.length === 0) {
    return <div className="px-1 py-1 text-[10.5px] text-slate-600">还没有恢复记录（自动快照随每次提交滚动更新）</div>;
  }

  return (
    <div className="space-y-1">
      {entries.map((entry) => {
        const shown = preview?.id === entry.id ? preview.result : null;
        return (
          <div key={entry.id} className="rounded border border-slate-800 bg-slate-950/50 px-1.5 py-1 text-[10.5px]">
            <div className="flex items-center gap-1.5">
              <Badge tone={entry.kind === 'auto' ? 'slate' : 'cyan'}>{reasonOf(entry)}</Badge>
              <span className="text-slate-400">{new Date(entry.createdAt).toLocaleString('zh-CN', { hour12: false })}</span>
              <span className="text-slate-600">{entry.projectCount} 个项目</span>
              <span className="ml-auto flex gap-1">
                <button
                  type="button"
                  className="text-slate-500 hover:text-slate-200"
                  onClick={async () => {
                    if (expanded === entry.id) {
                      setExpanded(null);
                      setPreview(null);
                      return;
                    }
                    setExpanded(entry.id);
                    setPending(null);
                    setLoading(true);
                    const result = await onPreview(entry.id);
                    setPreview({ id: entry.id, result });
                    setLoading(false);
                  }}
                >
                  {expanded === entry.id ? '收起' : '预览'}
                </button>
                {pending === entry.id ? (
                  <button
                    type="button"
                    disabled={busy}
                    className="text-rose-300 hover:text-rose-200 disabled:opacity-40"
                    onClick={async () => {
                      setBusy(true);
                      const result = await onRestore(entry.id);
                      setBusy(false);
                      setPending(null);
                      onResult?.(result);
                    }}
                  >
                    {busy ? '恢复中…' : '确认恢复'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="text-cyan-300 hover:text-cyan-200"
                    onClick={async () => {
                      setExpanded(entry.id);
                      setPending(entry.id);
                      setLoading(true);
                      const result = await onPreview(entry.id);
                      setPreview({ id: entry.id, result });
                      setLoading(false);
                    }}
                  >
                    恢复
                  </button>
                )}
                {onDelete &&
                  (pendingDelete === entry.id ? (
                    <button
                      type="button"
                      disabled={busy}
                      className="text-rose-300 hover:text-rose-200 disabled:opacity-40"
                      onClick={async () => {
                        setBusy(true);
                        const result = await onDelete(entry.id);
                        setBusy(false);
                        setPendingDelete(null);
                        onResult?.(result);
                      }}
                    >
                      {busy ? '删除中…' : '确认删除'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="text-slate-500 hover:text-rose-300"
                      onClick={() => {
                        setPendingDelete(entry.id);
                        setPending(null);
                      }}
                    >
                      删除
                    </button>
                  ))}
              </span>
            </div>
            {expanded === entry.id && (
              <div className={cx('mt-1 space-y-0.5 text-[10px]', !shown || shown.ok ? 'text-slate-500' : 'text-rose-300')}>
                {loading && !shown ? (
                  '读取恢复记录…'
                ) : shown && shown.ok ? (
                  <div>
                    修订 {shown.preview.revision} · {shown.preview.titles.join('、') || '（空库）'}
                    {shown.preview.projectCount > shown.preview.titles.length ? ' …' : ''}
                  </div>
                ) : (
                  (shown && !shown.ok ? shown.message : '')
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function reasonOf(entry: RecoveryEntry): string {
  switch (entry.reason) {
    case 'auto':
      return '自动快照';
    case 'before-delete':
      return '删除前';
    case 'before-replace':
      return '整库替换前';
    case 'before-restore':
      return '恢复前';
    default:
      return entry.reason;
  }
}

/** 历史版本清理：先统计再确认；当前清单与任何恢复记录引用的文件都不会被删 */
export function CleanupControls({
  onPreview,
  onCleanup,
  onResult,
}: {
  onPreview: () => Promise<CleanupPreview>;
  onCleanup: () => Promise<ActionResult>;
  onResult: (result: ActionResult) => void;
}) {
  const [preview, setPreview] = useState<CleanupPreview | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          className="px-1.5 py-0.5 text-[10px]"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const result = await onPreview();
            setBusy(false);
            setPreview(result);
            if (!result.ok) onResult({ ok: false, message: result.message });
          }}
        >
          {busy ? '统计中…' : '统计历史版本'}
        </Button>
        {preview && preview.ok && preview.count > 0 && (
          <Button
            variant="danger"
            className="px-1.5 py-0.5 text-[10px]"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const result = await onCleanup();
              setBusy(false);
              setPreview(null);
              onResult(result);
            }}
          >
            确认清理 {preview.count} 个
          </Button>
        )}
      </div>
      {preview && <div className={cx('text-[10px]', preview.ok ? 'text-slate-500' : 'text-rose-300')}>{preview.message}</div>}
      {preview && preview.ok && preview.items.length > 0 && (
        <div className="max-h-24 space-y-0.5 overflow-auto rounded border border-slate-800 bg-slate-950/60 p-1.5 font-mono text-[9.5px] text-slate-500">
          {preview.items.slice(0, 8).map((item) => (
            <div key={`${item.projectId}-${item.contentRevision}`}>
              {item.projectId} · v{item.contentRevision} · {formatSize(item.bytes)}
            </div>
          ))}
          {preview.items.length > 8 && <div>…共 {preview.items.length} 个</div>}
        </div>
      )}
    </div>
  );
}

/** 首屏读取中：暂不开放作品编辑（docs/editor.md「读取中」） */
export function LibraryLoadingPanel() {
  return (
    <div className="flex flex-1 items-center justify-center p-4">
      <div className="space-y-1 text-center">
        <div className="text-[12px] text-slate-300">正在读取项目库…</div>
        <div className="text-[10.5px] text-slate-500">从 Bridge 读取目录清单与作品，完成后才能编辑</div>
      </div>
    </div>
  );
}

/** 项目库不可用：Bridge 未连接、目录被占用、目录非空缺清单、清单损坏… */
export function LibraryUnavailablePanel({
  availability,
  recoveries,
  onRetry,
  onDownloadRaw,
  onRebuild,
  onPreviewRecovery,
  onRestoreRecovery,
  onDeleteRecovery,
  onResult,
}: {
  availability: LibraryAvailability;
  recoveries: RecoveryEntry[];
  onRetry: () => Promise<ActionResult>;
  onDownloadRaw: () => Promise<ActionResult>;
  onRebuild: () => Promise<ActionResult>;
  onPreviewRecovery: (id: string) => Promise<RecoveryPreviewOutcome>;
  onRestoreRecovery: (id: string) => Promise<ActionResult>;
  onDeleteRecovery: (id: string) => Promise<ActionResult>;
  onResult: (result: ActionResult) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  return (
    <div className="m-2.5 space-y-2 overflow-auto">
      <Panel title="项目库不可用 · 需要恢复" bodyClassName="p-3 space-y-2">
        <div className="text-[11px] leading-relaxed text-rose-200">{availability.message}</div>
        <div className="text-[10.5px] leading-relaxed text-slate-500">
          原因：<code className="text-slate-400">{availability.reason}</code>
          {availability.root ? (
            <>
              {' '}· 目录 <code className="break-all text-slate-400">{availability.root}</code>
            </>
          ) : null}
        </div>
        <div className="text-[10.5px] leading-relaxed text-slate-500">
          Host 不会自动改用其他目录：先处理目录问题（另一个 Bridge 正在使用、清单缺失或损坏），再用恢复点或文件备份找回内容；确实无法修复时，可以下载清单原文留档后重建空库。作品文件与恢复记录不会被删除。游戏控制不受影响。
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button
            className="px-2 py-1 text-[10.5px]"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const result = await onRetry();
              setBusy(false);
              onResult(result);
            }}
          >
            {busy ? '重试中…' : '重试读取'}
          </Button>
          <Button
            className="px-2 py-1 text-[10.5px]"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const result = await onDownloadRaw();
              setBusy(false);
              onResult(result);
            }}
          >
            下载清单原文
          </Button>
          {confirmRebuild ? (
            <Button
              variant="danger"
              className="px-2 py-1 text-[10.5px]"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                const result = await onRebuild();
                setBusy(false);
                setConfirmRebuild(false);
                onResult(result);
              }}
            >
              {busy ? '重建中…' : '确认放弃并重建空库'}
            </Button>
          ) : (
            <Button className="px-2 py-1 text-[10.5px]" onClick={() => setConfirmRebuild(true)}>
              放弃原数据并重建空库
            </Button>
          )}
        </div>
      </Panel>
      <Panel title="恢复点" bodyClassName="overflow-auto p-2">
        <RecoveryList
          entries={recoveries}
          onPreview={onPreviewRecovery}
          onRestore={onRestoreRecovery}
          onDelete={onDeleteRecovery}
          onResult={onResult}
        />
      </Panel>
    </div>
  );
}

/** 保存冲突：旧页面不能覆盖新结果，草稿可以导出或作为新项目合入 */
export function ConflictPanel({
  conflict,
  draftDiff,
  onExportDraft,
  onMerge,
  onReload,
  onResult,
}: {
  conflict: ConflictState;
  draftDiff?: DraftDiff | null;
  onExportDraft: () => void;
  onMerge: () => Promise<ActionResult>;
  onReload: () => Promise<ActionResult>;
  onResult: (result: ActionResult) => void;
}) {
  const [busy, setBusy] = useState<'merge' | 'reload' | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-rose-900/60 bg-rose-950/30 px-3 py-1.5 text-[11px]">
      <Badge tone="rose">冲突</Badge>
      <span className="text-rose-200">{conflict.message}</span>
      {draftDiff && (
        <span className="w-full text-[10.5px] text-slate-400">
          草稿相对目录：修改 {draftDiff.changed.length} · 草稿新增 {draftDiff.added.length} · 目录独有{' '}
          {draftDiff.removed.length} · 相同 {draftDiff.sameCount}
          {draftDiff.changed.length + draftDiff.added.length > 0 && (
            <span className="text-slate-500">
              （{draftDiff.changed.concat(draftDiff.added).slice(0, 4).join('、')}
              {draftDiff.removed.length > 0 ? `；目录独有：${draftDiff.removed.slice(0, 3).join('、')}` : ''}）
            </span>
          )}
        </span>
      )}
      <span className="ml-auto flex flex-wrap gap-1.5">
        <Button className="px-2 py-1 text-[10.5px]" onClick={onExportDraft}>
          导出本地草稿
        </Button>
        <Button
          className="px-2 py-1 text-[10.5px]"
          disabled={busy !== null}
          onClick={async () => {
            setBusy('merge');
            const result = await onMerge();
            setBusy(null);
            onResult(result);
          }}
        >
          {busy === 'merge' ? '合入中…' : '草稿作为新项目合入最新库'}
        </Button>
        {confirmReload ? (
          <Button
            variant="danger"
            className="px-2 py-1 text-[10.5px]"
            disabled={busy !== null}
            onClick={async () => {
              setBusy('reload');
              const result = await onReload();
              setBusy(null);
              setConfirmReload(false);
              onResult(result);
            }}
          >
            {busy === 'reload' ? '加载中…' : '确认放弃本地变更'}
          </Button>
        ) : (
          <Button className="px-2 py-1 text-[10.5px]" onClick={() => setConfirmReload(true)}>
            放弃本地变更并重新加载
          </Button>
        )}
      </span>
    </div>
  );
}

/** 空库：没有可编辑作品，只留新建与导入入口 */
export function EmptyLibraryPanel({
  location,
  onCreate,
  onImportComposition,
  onImportLibrary,
  onExportLibrary,
}: {
  location: LibraryLocation | null;
  onCreate: () => void;
  onImportComposition: () => void;
  onImportLibrary: () => void;
  onExportLibrary: () => void;
}) {
  return (
    <div className="flex flex-1 items-center justify-center p-4">
      <div className="w-full max-w-md space-y-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="text-[12px] font-semibold text-slate-200">项目库是空的</div>
        <div className="text-[11px] leading-relaxed text-slate-500">
          新建一份作品，或导入 `.v2.json` 单作品 / 整库备份。空库已提交到项目目录，刷新后仍会是空库。
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button variant="primary" className="px-2.5 py-1 text-[11px]" onClick={onCreate}>
            ＋ 新建作品
          </Button>
          <Button className="px-2.5 py-1 text-[11px]" onClick={onImportComposition}>
            ⇩ 导入作品
          </Button>
          <Button className="px-2.5 py-1 text-[11px]" onClick={onImportLibrary}>
            ⇩ 导入整库
          </Button>
          <Button variant="ghost" className="px-2.5 py-1 text-[11px]" onClick={onExportLibrary}>
            ⇧ 导出整库
          </Button>
        </div>
        <LibraryLocationLine location={location} />
      </div>
    </div>
  );
}

/** 整库导入预览：先看项目数量与替换范围，确认后才提交 */
export function LibraryImportDialog({
  preview,
  onConfirm,
  onCancel,
}: {
  preview: LibraryImportPreview;
  onConfirm: () => Promise<ActionResult>;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4">
      <div className="w-full max-w-md space-y-3 rounded-xl border border-slate-700 bg-slate-900 p-4 shadow-2xl">
        <div className="text-[12px] font-semibold text-slate-100">整库导入预览</div>
        <div className="space-y-1 text-[11px] leading-relaxed text-slate-400">
          <div>
            文件：<span className="text-slate-200">{preview.fileName}</span>
          </div>
          <div>
            导入内容：<span className="text-slate-200">{preview.projectCount}</span> 个项目
            {preview.currentTitle ? `，当前项目「${preview.currentTitle}」` : '，空指针'}
          </div>
          <div>
            替换范围：现有 <span className="text-slate-200">{preview.replacedCount}</span> 个项目将被整体替换
          </div>
          <div className="max-h-24 overflow-auto rounded border border-slate-800 bg-slate-950/60 p-1.5 text-[10.5px] text-slate-500">
            {preview.titles.join('、') || '（空库）'}
            {preview.projectCount > preview.titles.length ? ' …' : ''}
          </div>
          <div className="text-[10.5px] text-slate-600">替换前 Bridge 会为当前项目库建立恢复点；提交失败时原库与草稿保持不变。</div>
        </div>
        {error && <div className="text-[10.5px] text-rose-300">{error}</div>}
        <div className="flex justify-end gap-1.5">
          <Button className="px-2.5 py-1 text-[11px]" onClick={onCancel} disabled={busy}>
            取消
          </Button>
          <Button
            variant="primary"
            className="px-2.5 py-1 text-[11px]"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const result = await onConfirm();
              setBusy(false);
              if (!result.ok) setError(result.message);
            }}
          >
            {busy ? '提交中…' : '确认替换'}
          </Button>
        </div>
      </div>
    </div>
  );
}
