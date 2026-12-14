import { useState } from 'react';
import { Badge, Button } from './ui.tsx';
import { needsRepair, type ActionResult, type CycleProjectStore, type ConflictState, type DraftDiff, type SaveState } from '../app/useCycleProject.ts';

const SAVE_LABEL: Record<SaveState, string> = {
  clean: '无修改',
  pending: '待保存',
  saving: '保存中…',
  saved: '已保存',
  draft: '待同步',
  failed: '保存失败',
  conflict: '保存冲突',
  blocked: '读取失败',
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

export function LibraryUnavailablePanel({ store, onResult }: {
  store: CycleProjectStore;
  onResult: (result: ActionResult) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const [preview, setPreview] = useState<ActionResult | null>(null);
  const [rebuild, setRebuild] = useState(false);
  const { availability, recoveries } = store;
  const run = async (action: () => Promise<ActionResult>) => {
    setBusy(true);
    try {
      onResult(await action());
    } finally {
      setBusy(false);
    }
  };
  const damaged = availability && needsRepair(availability);
  return <section className="library-repair">
    <h1>无法打开工程库</h1>
    <p role="alert">{damaged ? '部分文件缺失或损坏。请检查工程目录，或选择可用的记录恢复。' : availability?.message}</p>
    <Button disabled={busy} onClick={() => run(store.retryLoad)}>重新读取</Button>
    {damaged && <>
      {recoveries.length > 0 && <div>
        <h2>恢复工程库</h2>
        <select aria-label="选择恢复时间" disabled={busy} value={selected} onChange={async e => {
          const id = e.target.value;
          setSelected(id);
          setRebuild(false);
          setPreview(null);
          if (!id) return;
          setBusy(true);
          try {
            setPreview(await store.previewRecovery(id));
          } finally {
            setBusy(false);
          }
        }}>
          <option value="">选择恢复时间</option>
          {recoveries.map(entry => <option key={entry.id} value={entry.id}>
            {new Date(entry.createdAt).toLocaleString('zh-CN', { hour12: false })} · {entry.projectCount} 个工程
          </option>)}
        </select>
        {preview && <p role="status">{preview.ok ? preview.message : '这份记录无法恢复，请选择其他时间。'}</p>}
        {preview?.ok && <Button disabled={busy} onClick={() => run(() => store.restoreRecovery(selected))}>确认恢复</Button>}
      </div>}
      <details>
        <summary>其他选项</summary>
        <p>{availability.message}</p>
        <Button disabled={busy} onClick={() => run(store.downloadManifestRaw)}>下载原清单</Button>
        {rebuild ? <>
          <Button variant="danger" disabled={busy} onClick={() => run(store.rebuildEmptyLibrary)}>确认重建空库</Button>
          <Button disabled={busy} onClick={() => setRebuild(false)}>取消</Button>
        </> : <Button disabled={busy} onClick={() => setRebuild(true)}>重建空库</Button>}
      </details>
    </>}
  </section>;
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
          {busy === 'merge' ? '合入中…' : '将当前工程另存为副本'}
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

export function WorkspaceStatus({ store, banner, onResult, onClose }: {
  store: CycleProjectStore;
  banner: { tone: 'rose' | 'cyan' | 'amber'; text: string } | null;
  onResult: (result: ActionResult) => void;
  onClose: () => void;
}) {
  return <>
      {store.conflict && (
        <ConflictPanel
          conflict={store.conflict}
          draftDiff={store.draftDiff}
          onExportDraft={store.exportLibrary}
          onMerge={store.mergeDraftIntoLatest}
          onReload={store.reloadLatest}
          onResult={onResult}
        />
      )}

      {(store.saveError || store.draftError || (store.availability && store.canEdit) || (store.saveState === 'draft' && !store.saveError) || banner) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 bg-slate-900/70 px-3 py-1.5 text-[13px]">
          {store.availability && store.canEdit && (
            <span className="flex items-center gap-2">
              <Badge tone="rose">项目库</Badge>
              <span className="text-rose-200">{store.availability.message}</span>
              <Button variant="ghost" onClick={store.retrySave}>
                重连
              </Button>
            </span>
          )}
          {store.draftError && (
            <span className="flex items-center gap-2">
              <Badge tone="rose">草稿</Badge>
              <span className="text-rose-200">{store.draftError}</span>
            </span>
          )}
          {store.saveState === 'draft' && !store.saveError && (
            <span className="flex items-center gap-2">
              <Badge tone="amber">草稿</Badge>
              <span className="text-slate-300">
                {store.draftAvailable
                  ? '本机草稿待同步'
                  : '请在关闭页面前导出工程'}
              </span>
            </span>
          )}
          {store.saveError && (
            <span className="flex items-center gap-2">
              <Badge tone="rose">保存</Badge>
              <span className="text-rose-200">{store.saveError}</span>
              <Button variant="ghost" onClick={store.retrySave}>
                重试
              </Button>
              <Button variant="ghost" onClick={store.exportLibrary}>
                导出本地草稿
              </Button>
            </span>
          )}
          {banner && (
            <span className="flex items-center gap-2">
              <Badge tone={banner.tone}>{banner.tone === 'rose' ? '错误' : banner.tone === 'amber' ? '提示' : '完成'}</Badge>
              <span className="text-slate-300">{banner.text}</span>
              <Button variant="ghost" onClick={onClose}>
                关闭
              </Button>
            </span>
          )}
        </div>
      )}

  </>;
}
