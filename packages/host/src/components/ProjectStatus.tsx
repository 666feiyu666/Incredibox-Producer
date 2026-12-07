import { useState } from 'react';
import type { RecoveryMeta } from '@ic/shared';
import { Badge, Button, Panel, cx } from './ui.tsx';
import {
  type ActionResult,
  type ConflictState,
  type LibraryImportPreview,
  type ReadIssue,
  type RecoveryPreviewOutcome,
  type SaveState,
  type StorageLocation,
} from '../app/useCycleProject.ts';

const SAVE_LABEL: Record<SaveState, string> = {
  clean: '无修改',
  pending: '待保存',
  saving: '保存中…',
  saved: '已保存',
  failed: '保存失败',
  conflict: '保存冲突',
  blocked: '需要恢复',
};

export function saveStateLabel(state: SaveState): string {
  return SAVE_LABEL[state];
}

export function saveStateTone(state: SaveState): 'slate' | 'cyan' | 'amber' | 'rose' {
  if (state === 'failed' || state === 'conflict' || state === 'blocked') return 'rose';
  if (state === 'pending' || state === 'saving') return 'amber';
  if (state === 'saved') return 'cyan';
  return 'slate';
}

/** 存储位置说明：不同来源是各自独立的项目库（docs/music-project.md「存储与标识」） */
export function StorageLocationLine({ storage }: { storage: StorageLocation }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-2 py-1.5 text-[10px] leading-relaxed text-slate-500">
      <div className="text-slate-400">保存位置：{storage.label}</div>
      <div className="break-all font-mono text-[9.5px]">
        {storage.origin}
        {storage.path} · localStorage
      </div>
      <div className="break-all font-mono text-[9.5px]">{storage.key}</div>
      <div className="mt-1 text-slate-600">换浏览器或换来源（端口不同）会看到另一份项目库；用导出/导入交换作品。</div>
    </div>
  );
}

/** 恢复点列表：先预览再恢复，恢复提交失败时保留现有数据 */
export function RecoveryList({
  entries,
  onPreview,
  onRestore,
  onResult,
  compact,
}: {
  entries: RecoveryMeta[];
  onPreview: (id: string) => RecoveryPreviewOutcome;
  onRestore: (id: string) => Promise<ActionResult>;
  onResult?: (result: ActionResult) => void;
  compact?: boolean;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (entries.length === 0) {
    return <div className="px-1 py-1 text-[10.5px] text-slate-600">还没有恢复记录（自动快照随每次保存滚动更新）</div>;
  }

  return (
    <div className="space-y-1">
      {entries.map((entry) => {
        const preview = expanded === entry.id ? onPreview(entry.id) : null;
        return (
          <div key={entry.id} className="rounded border border-slate-800 bg-slate-950/50 px-1.5 py-1 text-[10.5px]">
            <div className="flex items-center gap-1.5">
              <Badge tone={entry.id === 'auto' ? 'slate' : 'cyan'}>{reasonOf(entry)}</Badge>
              <span className="text-slate-400">{new Date(entry.createdAt).toLocaleString('zh-CN', { hour12: false })}</span>
              <span className="text-slate-600">{entry.projectCount} 个项目</span>
              <span className="ml-auto flex gap-1">
                <button
                  type="button"
                  className="text-slate-500 hover:text-slate-200"
                  onClick={() => {
                    setExpanded(expanded === entry.id ? null : entry.id);
                    setPending(null);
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
                    {busy && pending === entry.id ? '恢复中…' : '确认恢复'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="text-cyan-300 hover:text-cyan-200"
                    onClick={() => {
                      setExpanded(entry.id);
                      setPending(entry.id);
                    }}
                  >
                    恢复
                  </button>
                )}
              </span>
            </div>
            {preview && (
              <div className={cx('mt-1 space-y-0.5 text-[10px]', preview.ok ? 'text-slate-500' : 'text-rose-300')}>
                {preview.ok ? (
                  <>
                    <div>
                      修订 {preview.preview.revision} · {preview.preview.titles.join('、') || '（空库）'}
                      {preview.preview.projectCount > preview.preview.titles.length ? ' …' : ''}
                    </div>
                    {!compact && <div className="text-slate-600">恢复会先为当前数据建立恢复点，再按并发规则提交。</div>}
                  </>
                ) : (
                  preview.message
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function reasonOf(entry: RecoveryMeta): string {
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

/** 读取失败：保护原文、暂停自动写入，提供下载 / 提取 / 恢复 / 重建 */
export function ReadIssuePanel({
  issue,
  recoveries,
  onDownloadRaw,
  onExportRecoverable,
  onRebuild,
  onPreviewRecovery,
  onRestoreRecovery,
  onResult,
}: {
  issue: ReadIssue;
  recoveries: RecoveryMeta[];
  onDownloadRaw: () => ActionResult;
  onExportRecoverable: () => ActionResult;
  onRebuild: () => Promise<ActionResult>;
  onPreviewRecovery: (id: string) => RecoveryPreviewOutcome;
  onRestoreRecovery: (id: string) => Promise<ActionResult>;
  onResult: (result: ActionResult) => void;
}) {
  const [rebuilding, setRebuilding] = useState(false);
  return (
    <div className="m-2.5 space-y-2">
      <Panel title="读取失败 · 需要恢复" bodyClassName="p-3 space-y-2">
        <div className="text-[11px] leading-relaxed text-rose-200">{issue.message}</div>
        <div className="text-[10.5px] leading-relaxed text-slate-500">
          存储里的原始数据保持不动，自动保存已暂停。可以下载原文、单独导出能读的作品，或从恢复点恢复；确认放弃后才会重建空库。
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button className="px-2 py-1 text-[10.5px]" disabled={!issue.hasRaw} onClick={() => onResult(onDownloadRaw())}>
            下载原始数据
          </Button>
          <Button
            className="px-2 py-1 text-[10.5px]"
            disabled={issue.recoverableCount === 0}
            onClick={() => onResult(onExportRecoverable())}
          >
            导出可读作品（{issue.recoverableCount}）
          </Button>
          <Button
            variant="danger"
            className="px-2 py-1 text-[10.5px]"
            disabled={rebuilding}
            onClick={async () => {
              setRebuilding(true);
              const result = await onRebuild();
              setRebuilding(false);
              onResult(result);
            }}
          >
            {rebuilding ? '重建中…' : '放弃原数据并重建空库'}
          </Button>
        </div>
        {issue.issues.length > 0 && (
          <div className="max-h-32 space-y-0.5 overflow-auto rounded border border-slate-800 bg-slate-950/60 p-1.5 text-[10px] text-rose-200">
            {issue.issues.map((item, index) => (
              <div key={`${item.projectId ?? 'x'}-${index}`}>
                {item.projectId ? `项目 ${item.projectId}：` : ''}
                {item.message}
              </div>
            ))}
          </div>
        )}
      </Panel>
      <Panel title="恢复点" bodyClassName="overflow-auto p-2">
        <RecoveryList entries={recoveries} onPreview={onPreviewRecovery} onRestore={onRestoreRecovery} onResult={onResult} />
      </Panel>
    </div>
  );
}

/** 保存冲突：旧页面不能覆盖新结果，草稿可以导出或作为新项目合入 */
export function ConflictPanel({
  conflict,
  onExportDraft,
  onMerge,
  onReload,
  onResult,
}: {
  conflict: ConflictState;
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
  storage,
  onCreate,
  onImportComposition,
  onImportLibrary,
  onExportLibrary,
}: {
  storage: StorageLocation;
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
          新建一份作品，或导入 `.v2.json` 单作品 / 整库备份。空库已保存，刷新后仍会是空库。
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
        <StorageLocationLine storage={storage} />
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
          <div className="text-[10.5px] text-slate-600">替换前会为当前项目库建立恢复点；提交失败时原库与草稿保持不变。</div>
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
