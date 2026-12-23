import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addProject,
  compositionDurationSec,
  emptyComposition,
  emptyLibrary,
  getCurrentProject,
  totalCycleCount,
  type CheckpointReason,
  type LibrarySnapshotResponse,
  type ProjectLibrary,
  type RecoveryEntry,
} from '@ic/shared';
import { createLibraryClient, newOperationId, type LibraryUnavailable } from './library-client.ts';
import {
  acknowledgeDraft,
  advanceRevision,
  commitRequest,
  editDraft,
  libraryFromSnapshot,
  locationFor,
  newDraft,
  restoreDraft,
  savedContent,
} from './project/draft.ts';
import { downloadJson } from './project/files.ts';
import {
  needsRepair,
  type ActionResult,
  type ConflictState,
  type CycleProjectStore,
  type DraftDiff,
  type LibraryAvailability,
  type LibraryChangeEvent,
  type LibraryLocation,
  type LoadState,
  type ProjectSummary,
  type SaveState,
} from './project/types.ts';
import { useCurrentState } from './project/useCurrentState.ts';
import { useLocalDraft } from './project/useLocalDraft.ts';
import { useProjectActions } from './project/useProjectActions.ts';

export * from './project/types.ts';
export const SAVE_DEBOUNCE_MS = 400;
const EMPTY_COMPOSITION = emptyComposition();
const EMPTY_DRAFT = newDraft('', emptyLibrary());

/** 库级失败（Bridge 未连接、目录占用、清单损坏…）：不是本次提交的内容问题 */
const UNAVAILABLE_REASONS = new Set([
  'unreachable',
  'incomplete-library',
  'locked',
  'access-denied',
  'needs-recovery',
  'unsupported-version',
  'invalid-manifest',
  'unavailable',
]);

/** 协调目录读取、提交与外部变更。内存草稿是唯一编辑源，所有编辑都经 applyChange 进入同一保存队列。 */
export function useCycleProject(changeEvent?: LibraryChangeEvent | null): CycleProjectStore {
  const [client] = useState(() => createLibraryClient());
  const { local, draftError } = useLocalDraft();
  const [draft, draftRef, applyDraft] = useCurrentState(EMPTY_DRAFT);
  const [availability, availabilityRef, setAvailability] = useCurrentState<LibraryAvailability | null>(null);
  const [loadState, loadStateRef, setLoadState] = useCurrentState<LoadState>('loading');
  const [conflict, conflictRef, setConflict] = useCurrentState<ConflictState | null>(null);
  const [draftDiff, setDraftDiff] = useState<DraftDiff | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('clean');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [recoveries, setRecoveries] = useState<RecoveryEntry[]>([]);
  const [location, setLocation] = useState<LibraryLocation | null>(null);

  const timerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const scheduleRef = useRef<(delay?: number) => void>(() => {});
  const savedContentRef = useRef(new Map<string, string>());

  // Bridge 的广播可能先于 HTTP 回执到达，提交前登记操作标识，避免把自己的广播当成冲突。
  const ownOperationsRef = useRef<string[]>([]);
  const [ownOperationIds, setOwnOperationIds] = useState<string[]>([]);
  const startOperation = useCallback(() => {
    const operationId = newOperationId();
    ownOperationsRef.current = [...ownOperationsRef.current.slice(-19), operationId];
    setOwnOperationIds(ownOperationsRef.current.slice(-5));
    return operationId;
  }, []);

  // 故障时才读取可恢复的记录，日常打开和保存只访问工程本身。
  useEffect(() => {
    if (saveState !== 'blocked' || !availability || !needsRepair(availability)) return;
    let active = true;
    setRecoveries([]);
    void client.recoveries().then(result => {
      if (active && result.ok) setRecoveries(result.list.entries);
    });
    return () => { active = false; };
  }, [client, saveState, availability]);

  // ---- 提交：内容没变的项目只传标识，只有对应修订成功才清掉待保存标记 ----
  const runSave = useCallback(async (): Promise<ActionResult> => {
    if (availabilityRef.current) {
      setSaveState(draftRef.current.libraryId ? 'draft' : 'blocked');
      return { ok: false, message: '项目库不可用，提交已暂停（编辑保存在浏览器草稿）' };
    }
    if (conflictRef.current) return { ok: false, message: '存在保存冲突，先处理冲突再提交' };
    if (loadStateRef.current !== 'ready') return { ok: false, message: '项目库尚未就绪' };
    if (savingRef.current) return { ok: false, message: '正在提交上一条变更' };

    const snapshot = draftRef.current;
    if (snapshot.seq === snapshot.savedSeq) {
      setSaveState('clean');
      return { ok: true, message: '没有需要提交的变更' };
    }

    savingRef.current = true;
    setSaveState('saving');
    const request = commitRequest(snapshot, startOperation(), savedContentRef.current);
    const outcome = await client.commit(request);
    savingRef.current = false;

    if (outcome.ok === true) {
      const current = draftRef.current;
      const upToDate = current.seq === snapshot.seq;
      savedContentRef.current = savedContent(snapshot.library);
      applyDraft(acknowledgeDraft(current, snapshot, outcome.revision));
      setLocation((prev) =>
        prev ? { ...prev, revision: outcome.revision ?? prev.revision } : prev,
      );
      // runSave 开头的守卫已把 conflictRef 收窄为 null，这里按当前值重新读取
      const pendingConflict = conflictRef.current as ConflictState | null;
      if (pendingConflict && pendingConflict.storedRevision <= (outcome.revision ?? 0)) {
        // 自己的提交已经落盘：之前基于广播的误判冲突可以解除
        setConflict(null);
      }
      setSaveError(null);
      setSaveState(upToDate ? 'saved' : 'pending');
      if (upToDate) void local.clear(snapshot.libraryId);
      else scheduleRef.current(); // 提交期间又有新编辑
      return { ok: true, message: outcome.maintenance ?? `已提交修订 ${outcome.revision}` };
    }

    const reason = outcome.reason ?? 'write-failed';
    if (reason === 'conflict') {
      setConflict({
        message: outcome.message ?? '项目库已被其他会话修改',
        storedRevision: 'storedRevision' in outcome ? (outcome.storedRevision ?? 0) : 0,
      });
      setSaveState('conflict');
      return { ok: false, message: outcome.message ?? '提交冲突' };
    }
    if (UNAVAILABLE_REASONS.has(reason)) {
      const unavailable = outcome as LibraryUnavailable;
      setAvailability({
        reason,
        message: unavailable.message,
        root: unavailable.root ?? null,
      });
      setLoadState('unavailable');
      setSaveState(draftRef.current.libraryId ? 'draft' : 'blocked');
      return { ok: false, message: unavailable.message };
    }
    setSaveState('failed');
    const message = `${outcome.message ?? '提交失败'}（草稿仍在内存里，可重试或导出备份）`;
    setSaveError(message);
    return { ok: false, message };
  }, [
    applyDraft, availabilityRef, client, conflictRef, draftRef, loadStateRef, local,
    setAvailability, setConflict, setLoadState, startOperation,
  ]);

  const scheduleSave = useCallback(
    (delay = SAVE_DEBOUNCE_MS) => {
      if (availabilityRef.current || conflictRef.current) return;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void runSave();
      }, delay);
    },
    [availabilityRef, conflictRef, runSave],
  );
  scheduleRef.current = scheduleSave;

  const applyChange = useCallback(
    (library: ProjectLibrary, checkpoint?: CheckpointReason) => {
      const current = draftRef.current;
      const next = editDraft(current, library, checkpoint);
      if (next === current) return;
      applyDraft(next);
      local.persist(next);
      setSaveState((prev) => {
        if (prev === 'blocked' || prev === 'conflict') return prev;
        // 库不可用时编辑只可能落在浏览器草稿里，不能显示「待提交」
        if (availabilityRef.current) return 'draft';
        return savingRef.current ? prev : 'pending';
      });
      if (!savingRef.current) scheduleSave();
    },
    [applyDraft, availabilityRef, draftRef, local, scheduleSave],
  );

  const { actions, history, libraryUndo, resetHistory } = useProjectActions(draftRef, availabilityRef, applyChange);

  const adoptSnapshot = useCallback(
    async (snapshot: LibrarySnapshotResponse, library = libraryFromSnapshot(snapshot), staleDraft = false) => {
      const clearing = local.clear(snapshot.libraryId);
      if (staleDraft) await clearing;
      const location = locationFor(snapshot);
      applyDraft(newDraft(snapshot.libraryId, library));
      resetHistory(library);
      savedContentRef.current = savedContent(library);
      setLocation(location);
      setSaveState('clean');
      setSaveError(null);
      setConflict(null);
      setDraftDiff(null);
      void local.cacheLibrary(location, library);
    },
    [applyDraft, local, resetHistory, setConflict],
  );

  const loadLibrary = useCallback(async (): Promise<ActionResult> => {
    const result = await client.load();
    if (!result.ok) {
      // 清单损坏时直接展示恢复入口，不能用其他目录的缓存掩盖故障。
      const cached = needsRepair(result) ? null : await local.loadLatestLibrary();
      if (cached) {
        applyDraft(newDraft(cached.libraryId, cached.library));
        resetHistory(cached.library, '本机缓存', true);
        setLocation(locationFor(cached, '本机缓存（Bridge 不可用）'));
        setAvailability({ reason: result.reason, message: result.message, root: cached.root });
        setLoadState('unavailable');
        setSaveState('draft');
        return {
          ok: false,
          message: `${result.message}（已用本机缓存打开 ${cached.library.projects.length} 个项目，编辑会保存在浏览器草稿）`,
        };
      }
      setAvailability({ reason: result.reason, message: result.message, root: result.root ?? null });
      setLoadState('unavailable');
      setSaveState(draftRef.current.libraryId ? 'draft' : 'blocked');
      return { ok: false, message: result.message };
    }
    // 部分作品无法校验时不能采纳不完整列表，否则下一次普通提交会把它们从清单移除
    if (result.snapshot.issues.length > 0) {
      const first = result.snapshot.issues[0]!;
      setAvailability({
        reason: 'incomplete-library',
        message: `有 ${result.snapshot.issues.length} 个工程无法读取，${first.message}`,
        root: result.snapshot.root,
        revision: result.snapshot.revision,
      });
      setLoadState('unavailable');
      setSaveState('blocked');
      return { ok: false, message: `项目库读取不完整：${result.snapshot.issues.length} 个作品无法校验` };
    }
    setAvailability(null);
    setLoadState('ready');

    const { snapshot } = result;
    const directory = libraryFromSnapshot(snapshot);
    const record = await local.load(snapshot.libraryId);
    const restored = restoreDraft(record, directory);
    if (!restored) {
      await adoptSnapshot(snapshot, directory, !!record && record.localRevision > 0);
      return { ok: true, message: `已读取项目库（修订 ${snapshot.revision}）` };
    }

    const { draft, conflictDiff } = restored;
    setLocation(locationFor(snapshot));
    savedContentRef.current = savedContent(directory);
    applyDraft(draft);
    resetHistory(draft.library, '恢复草稿', true);
    if (!conflictDiff) {
      setConflict(null);
      setSaveState('draft');
      void runSave();
      return { ok: true, message: '已恢复浏览器草稿，正在同步到项目目录' };
    }
    setDraftDiff(conflictDiff);
    setConflict({
      message: `浏览器草稿基于修订 ${draft.baseRevision}，目录已是修订 ${snapshot.revision}：草稿已保留，自动提交已暂停`,
      storedRevision: snapshot.revision,
    });
    setSaveState('conflict');
    return { ok: true, message: '已恢复浏览器草稿（目录已前进，需要处理冲突）' };
  }, [
    adoptSnapshot, applyDraft, client, draftRef, local, resetHistory, runSave,
    setAvailability, setConflict, setLoadState,
  ]);

  // 首屏读取：只在挂载时读一次，之后的读取由冲突处理 / 广播 / 重试入口触发。
  // 注意不能依赖 loadLibrary 本身，否则每次依赖变化都会重新读取。
  useEffect(() => {
    loadLibrary().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- 生命周期补写：尽力而为，不把退出回调当唯一保存途径 ----
  useEffect(() => {
    const flush = () => {
      if (availabilityRef.current || conflictRef.current) return;
      const state = draftRef.current;
      if (state.seq === state.savedSeq || savingRef.current) return;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      // 页面可能马上卸载：keepalive 只保证“尽力发出”，结果不可依赖
      void client.commit(commitRequest(state, startOperation()), { keepalive: true });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [availabilityRef, client, conflictRef, draftRef, startOperation]);

  // ---- 其他会话提交：干净状态重载，有草稿则进入冲突 ----
  useEffect(() => {
    if (!changeEvent) return;
    if (ownOperationsRef.current.includes(changeEvent.operationId)) {
      // 自己的提交：广播只是比回执先到，推进基准修订并解除可能的误判冲突
      const state = draftRef.current;
      if (changeEvent.revision > state.baseRevision) {
        applyDraft(advanceRevision(state, changeEvent.revision));
        setLocation((prev) => (prev ? { ...prev, revision: changeEvent.revision } : prev));
      }
      if (conflictRef.current && conflictRef.current.storedRevision <= changeEvent.revision) {
        setConflict(null);
        setSaveState((prev) => (prev === 'conflict' ? 'pending' : prev));
        scheduleRef.current();
      }
      return;
    }
    const state = draftRef.current;
    const switched = changeEvent.libraryId !== state.libraryId;
    if (switched ? !state.libraryId : changeEvent.revision <= state.baseRevision) return;
    if (state.seq === state.savedSeq) {
      void loadLibrary();
      return;
    }
    setConflict({
      message: switched
        ? '项目库已被重建或换成另一个库：本地草稿保留，请先导出再决定是否导入'
        : `另一个会话已提交修订 ${changeEvent.revision}：本地草稿尚未提交，自动保存已暂停`,
      storedRevision: changeEvent.revision,
    });
    setSaveState('conflict');
  }, [applyDraft, changeEvent, conflictRef, draftRef, loadLibrary, setConflict]);

  // ---- 冲突处理 ----
  const mergeDraftIntoLatest = useCallback(async (): Promise<ActionResult> => {
    const loaded = await client.load();
    if (!loaded.ok) return { ok: false, message: loaded.message };
    const latest = libraryFromSnapshot(loaded.snapshot);
    const composition = getCurrentProject(draftRef.current.library)?.composition ?? EMPTY_COMPOSITION;
    const { library } = addProject(latest, composition);
    const merged = newDraft(loaded.snapshot.libraryId, library);
    const outcome = await client.commit(commitRequest(merged, startOperation()));
    if (outcome.ok !== true) {
      return {
        ok: false,
        message: `合入未提交：${outcome.message ?? '未知原因'}（本地草稿仍在内存里）`,
      };
    }
    const reloaded = await client.load();
    if (reloaded.ok) {
      await adoptSnapshot(reloaded.snapshot);
      setLoadState('ready');
    } else {
      return { ok: false, message: `合入已提交到目录，但重新读取失败：${reloaded.message}` };
    }
    return { ok: true, message: '本地草稿已作为新项目保存到最新项目库' };
  }, [adoptSnapshot, client, draftRef, startOperation, setLoadState]);

  const reloadLatest = useCallback(async (): Promise<ActionResult> => {
    // 明确放弃本地变更：先等草稿删完，否则重新加载会把草稿又恢复回来
    const libraryId = draftRef.current.libraryId;
    if (libraryId) await local.clear(libraryId);
    const result = await loadLibrary();
    if (!result.ok) return result;
    return { ok: true, message: '已重新读取项目目录，本地未提交的变更已放弃' };
  }, [draftRef, loadLibrary, local]);

  // ---- 恢复点 ----
  const previewRecovery = useCallback(async (id: string): Promise<ActionResult> => {
    const result = await client.recovery(id);
    if (!result.ok) return result;
    const { projects, issues } = result.detail;
    if (issues.length) return { ok: false, message: issues[0]!.message };
    const names = projects.slice(0, 5).map(p => p.title || '未命名作品').join('、');
    return { ok: true, message: projects.length > 5 ? names + '…' : names || '空工程库' };
  }, [client]);

  const restoreRecovery = useCallback(async (recoveryId: string): Promise<ActionResult> => {
    const draft = draftRef.current;
    if (!availabilityRef.current || draft.seq !== draft.savedSeq || savingRef.current || conflictRef.current) {
      return { ok: false, message: '工程库状态已变化，请重新读取' };
    }
    const operationId = startOperation();
    const baseRevision = availabilityRef.current.revision ?? draft.baseRevision;
    const result = await client.restore({ recoveryId, baseRevision, operationId });
    if (!result.ok) return { ok: false, message: result.message ?? '恢复失败' };
    const loaded = await loadLibrary();
    return loaded.ok ? { ok: true, message: '工程库已恢复' } : loaded;
  }, [availabilityRef, client, conflictRef, draftRef, loadLibrary, startOperation]);

  const downloadManifestRaw = useCallback(async (): Promise<ActionResult> => {
    const result = await client.manifestRaw();
    if (!result.ok) return { ok: false, message: result.message };
    downloadJson(result.raw, 'ib-composer-library.manifest.json');
    return { ok: true, message: '已下载目录里的库清单原文' };
  }, [client]);

  const rebuildEmptyLibrary = useCallback(async (): Promise<ActionResult> => {
    const previousLibraryId = draftRef.current.libraryId;
    const result = await client.rebuild();
    if (!result.ok) return { ok: false, message: result.message };
    // 旧库的草稿不再指向新库：清掉，避免下次打开又被恢复
    if (previousLibraryId) void local.clear(previousLibraryId);
    const loaded = await loadLibrary();
    return {
      ok: true,
      message: loaded.ok ? `${result.message}（已读取新库）` : `${result.message}，但重新读取失败：${loaded.message}`,
    };
  }, [client, draftRef, loadLibrary, local]);

  const retrySave = useCallback(() => {
    if (availabilityRef.current) {
      void loadLibrary();
      return;
    }
    if (conflictRef.current) return;
    setSaveError(null);
    setSaveState('pending');
    scheduleSave(0);
  }, [availabilityRef, conflictRef, loadLibrary, scheduleSave]);

  const retryLoad = useCallback(async (): Promise<ActionResult> => {
    setLoadState('loading');
    return loadLibrary();
  }, [loadLibrary, setLoadState]);

  const project = getCurrentProject(draft.library)?.composition ?? EMPTY_COMPOSITION;
  const projects = useMemo<ProjectSummary[]>(
    () =>
      draft.library.projects.map((p) => ({
        projectId: p.projectId,
        title: p.composition.title,
        versionId: p.composition.versionId,
        clipCount: p.composition.clips.length,
        cycles: totalCycleCount(p.composition),
        durationSec: compositionDurationSec(p.composition),
        updatedAt: p.updatedAt,
      })),
    [draft.library],
  );

  return useMemo(
    () => ({
      project,
      projects,
      currentProjectId: draft.library.currentProjectId,
      isEmpty: draft.library.projects.length === 0,
      loadState,
      availability,
      retryLoad,
      draftAvailable: local.available,
      draftError,
      canEdit: !!draft.libraryId && saveState !== 'blocked',
      ...actions,
      canUndo: history.index > 0,
      canRedo: history.index < history.entries.length - 1,
      lastLabel: history.entries[history.index]?.label ?? null,
      libraryUndo: libraryUndo ? { label: libraryUndo.label } : null,
      saveState,
      saveError,
      retrySave,
      conflict,
      mergeDraftIntoLatest,
      reloadLatest,
      recoveries,
      previewRecovery,
      restoreRecovery,
      downloadManifestRaw,
      rebuildEmptyLibrary,
      draftDiff,
      ownOperationIds,
      location,
    }),
    [
      project, projects, draft.library, draft.libraryId, loadState, availability, retryLoad,
      local, draftError, actions, history, libraryUndo, saveState, saveError, retrySave, conflict,
      mergeDraftIntoLatest, reloadLatest, recoveries, previewRecovery, restoreRecovery,
      downloadManifestRaw, rebuildEmptyLibrary, draftDiff, ownOperationIds, location,
    ],
  );
}
