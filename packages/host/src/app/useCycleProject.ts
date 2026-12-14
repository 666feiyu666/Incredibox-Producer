import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addProject,
  adoptReferenceDuration,
  cloneComposition,
  duplicateProject as duplicateProjectRecord,
  emptyComposition,
  emptyLibrary,
  getCurrentProject,
  getProject,
  inspectLibrary,
  normalizeComposition,
  parseComposition,
  removeProject as removeProjectRecord,
  renameProject as renameProjectRecord,
  reorderProjects as reorderProjectRecords,
  sameCompositionContent,
  serializeComposition,
  serializeLibrary,
  setCurrentProject,
  compositionDurationSec,
  totalCycleCount,
  updateProject,
  type CheckpointReason,
  type CycleComposition,
  type LibraryProjectPayload,
  type LibrarySnapshotResponse,
  type ProjectLibrary,
  type RecoveryEntry,
} from '@ic/shared';
import { createLibraryClient, newOperationId, type LibraryUnavailable } from './library-client.ts';
import { createDraftStore, currentSessionId, draftLibrary, libraryToDraft } from './draft-store.ts';

export const SAVE_DEBOUNCE_MS = 400;
/** 浏览器草稿的写入去抖：比目录提交更早落盘 */
const DRAFT_DEBOUNCE_MS = 120;
const HISTORY_LIMIT = 120;
const EMPTY_COMPOSITION = emptyComposition();

// ---------------------------------------------------------------------------
// 对外类型
// ---------------------------------------------------------------------------

/** 保存状态覆盖作品内容与库操作（docs/editor.md「保存与恢复」） */
export type SaveState = 'clean' | 'pending' | 'saving' | 'saved' | 'draft' | 'failed' | 'conflict' | 'blocked';

/** 首屏读取项目库的状态 */
export type LoadState = 'loading' | 'ready' | 'unavailable';

export interface ActionResult {
  ok: boolean;
  message: string;
}

export interface ProjectSummary {
  projectId: string;
  title: string;
  versionId: string;
  clipCount: number;
  cycles: number;
  durationSec: number | null;
  updatedAt: number;
}

/** 目录主库不可用：展示原因并允许重试，不当作空库 */
export interface LibraryAvailability {
  reason: string;
  message: string;
  root: string | null;
  /** 清单可读但内容不完整时，恢复仍须校验该清单的修订。 */
  revision?: number;
}

export function needsRepair(availability: { reason: string }) {
  return ['invalid-manifest', 'incomplete-library', 'needs-recovery'].includes(availability.reason);
}

export interface ConflictState {
  message: string;
  storedRevision: number;
}

/** 草稿与目录内容的逐项目差异（恢复草稿时展示） */
export interface DraftDiff {
  /** 草稿里有、目录里没有 */
  added: string[];
  /** 目录里有、草稿里没有 */
  removed: string[];
  /** 两边都有但内容不同 */
  changed: string[];
  /** 内容一致的项目数 */
  sameCount: number;
}

/** 主库位置：Bridge 返回的库身份与绝对根目录（Host 不推断库位置） */
export interface LibraryLocation {
  kind: 'directory';
  root: string;
  libraryId: string;
  revision: number;
  label: string;
}

export interface CycleProjectStore {
  project: CycleComposition;
  /** 项目库列表（当前项目的标题取实时草稿） */
  projects: ProjectSummary[];
  currentProjectId: string | null;
  /** 空库：没有可编辑作品（隐藏编辑区与播放操作） */
  isEmpty: boolean;
  loadState: LoadState;
  /** 库不可用时的原因；只影响读写，不影响游戏控制 */
  availability: LibraryAvailability | null;
  retryLoad: () => Promise<ActionResult>;
  /** 本机草稿（IndexedDB）是否可用，以及最近一次写入失败的原因 */
  draftAvailable: boolean;
  draftError: string | null;
  /** 是否允许编辑：读到过项目库即可，即使 Bridge 暂时不可用（浏览器草稿兜底） */
  canEdit: boolean;
  /** 以「一次用户动作」为粒度记录历史 */
  update: (updater: (project: CycleComposition) => CycleComposition, label?: string) => void;
  commit: (next: CycleComposition, label: string) => void;
  replace: (next: CycleComposition, options?: { record?: boolean }) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  lastLabel: string | null;
  /** 保存状态 */
  saveState: SaveState;
  saveError: string | null;
  retrySave: () => void;
  /** 多页面 / 多来源冲突 */
  conflict: ConflictState | null;
  mergeDraftIntoLatest: () => Promise<ActionResult>;
  reloadLatest: () => Promise<ActionResult>;
  /** 导入导出 */
  importFromFile: () => Promise<ActionResult | null>;
  exportJson: () => void;
  exportProject: (id: string) => void;
  exportLibrary: () => void;
  /** 恢复点 */
  recoveries: RecoveryEntry[];
  previewRecovery: (id: string) => Promise<ActionResult>;
  restoreRecovery: (id: string) => Promise<ActionResult>;
  /** 下载目录里的清单原文（读取失败时的人工备份） */
  downloadManifestRaw: () => Promise<ActionResult>;
  /** 读取失败后的受控重建：原清单先备份，作品文件保持不动 */
  rebuildEmptyLibrary: () => Promise<ActionResult>;
  /** 草稿与目录内容的差异（恢复草稿且目录已前进时给出） */
  draftDiff: DraftDiff | null;
  /** 最近几次自己发起的提交标识（调试与集成测试用） */
  ownOperationIds: string[];
  /** 采用实测/手填的循环时长（保留区间相对位置） */
  adoptDuration: (durationSec: number, source?: 'measured' | 'manual') => void;
  /** 项目库操作 */
  createProject: (gameVersionId?: string, title?: string) => string;
  openProject: (projectId: string) => void;
  deleteProject: (projectId: string) => ActionResult;
  duplicateProject: (projectId: string) => void;
  reorderProjects: (fromIndex: number, toIndex: number) => void;
  renameProject: (projectId: string, title: string) => void;
  /** 库操作撤销窗口（删除 / 排序 / 改名） */
  libraryUndo: { label: string } | null;
  undoLibraryOp: () => void;
  /** 主库位置（绝对目录 + 库身份） */
  location: LibraryLocation | null;
}

// ---------------------------------------------------------------------------
// 内部状态
// ---------------------------------------------------------------------------

interface DraftState {
  /** 内存准据：始终包含最新草稿（含尚未提交的变更） */
  library: ProjectLibrary;
  /** Bridge 返回的库身份；未读到库时为空字符串 */
  libraryId: string;
  /** 已成功提交的修订号，提交时作为并发基准 */
  baseRevision: number;
  /** 变更序号；每次内存变更 +1 */
  seq: number;
  /** 已经提交成功的变更序号 */
  savedSeq: number;
  /** 下一次提交要写的恢复点（删除前） */
  pendingCheckpoint: CheckpointReason | null;
}

interface LibraryUndo {
  label: string;
  revert: (latest: ProjectLibrary) => ProjectLibrary;
}

interface StackState {
  items: CycleComposition[];
  index: number;
  labels: string[];
}

const EMPTY_DRAFT: DraftState = {
  library: emptyLibrary(),
  libraryId: '',
  baseRevision: 0,
  seq: 0,
  savedSeq: 0,
  pendingCheckpoint: null,
};

const EMPTY_STACK: StackState = { items: [], index: 0, labels: [] };

function stackFor(library: ProjectLibrary, label = '打开项目'): StackState {
  const current = getCurrentProject(library);
  return current ? { items: [current.composition], index: 0, labels: [label] } : { items: [], index: 0, labels: [] };
}

function pushStack(prev: StackState, next: CycleComposition, label: string): StackState {
  const current = prev.items[prev.index];
  if (current && sameCompositionContent(current, next)) return prev;
  const items = [...prev.items.slice(0, prev.index + 1), next].slice(-HISTORY_LIMIT);
  const labels = [...prev.labels.slice(0, prev.index + 1), label].slice(-HISTORY_LIMIT);
  return { items, index: items.length - 1, labels };
}

/** 清单快照 → 内存库（作品内容以清单指定的版本为准） */
function libraryFromSnapshot(snapshot: LibrarySnapshotResponse): ProjectLibrary {
  return {
    schemaVersion: 1,
    revision: snapshot.revision,
    currentProjectId: snapshot.currentProjectId,
    projects: snapshot.projects.map((project: LibraryProjectPayload) => ({
      projectId: project.projectId,
      composition: project.composition,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    })),
  };
}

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

/** 草稿与目录内容是否完全一致（提交成功但草稿没来得及清的情况） */
function libraryContentEquals(a: ProjectLibrary, b: ProjectLibrary): boolean {
  if (a.currentProjectId !== b.currentProjectId) return false;
  if (a.projects.length !== b.projects.length) return false;
  return a.projects.every((project, index) => {
    const other = b.projects[index];
    return other !== undefined && project.projectId === other.projectId && sameCompositionContent(project.composition, other.composition);
  });
}

function diffLibraries(draft: ProjectLibrary, directory: ProjectLibrary): DraftDiff {
  const remaining = new Map(directory.projects.map((project) => [project.projectId, project]));
  const added: string[] = [];
  const changed: string[] = [];
  let sameCount = 0;
  for (const project of draft.projects) {
    const other = remaining.get(project.projectId);
    if (!other) {
      added.push(project.composition.title || '未命名作品');
      continue;
    }
    if (sameCompositionContent(project.composition, other.composition)) sameCount += 1;
    else changed.push(project.composition.title || '未命名作品');
    remaining.delete(project.projectId);
  }
  const removed = [...remaining.values()].map((project) => project.composition.title || '未命名作品');
  return { added, removed, changed, sameCount };
}

function downloadJson(text: string, fileName: string): void {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function safeFileName(title: string): string {
  return title.replace(/[\\/:*?"<>|]/g, '_') || 'composition';
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/** Bridge 广播的库变更（同一库的其他会话提交后，本页要么重载要么进入冲突） */
export interface LibraryChangeEvent {
  libraryId: string;
  revision: number;
  operationId: string;
  source: 'commit' | 'restore' | 'rebuild';
}

export function useCycleProject(changeEvent?: LibraryChangeEvent | null): CycleProjectStore {
  const [client] = useState(() => createLibraryClient());
  const [draftStore] = useState(() => createDraftStore());
  const sessionIdRef = useRef(currentSessionId());
  const draftTimerRef = useRef<number | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftAvailable] = useState(draftStore.available);
  const [draftDiff, setDraftDiff] = useState<DraftDiff | null>(null);
  const [draft, setDraft] = useState<DraftState>(EMPTY_DRAFT);
  const [stack, setStack] = useState<StackState>(EMPTY_STACK);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [availability, setAvailability] = useState<LibraryAvailability | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('clean');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [libraryUndo, setLibraryUndo] = useState<LibraryUndo | null>(null);
  const [recoveries, setRecoveries] = useState<RecoveryEntry[]>([]);
  const [location, setLocation] = useState<LibraryLocation | null>(null);

  // 事件回调读取最新值
  const draftRef = useRef(draft);
  const stackRef = useRef(stack);
  const availabilityRef = useRef(availability);
  const conflictRef = useRef(conflict);
  const libraryUndoRef = useRef(libraryUndo);
  const loadStateRef = useRef(loadState);
  const timerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const scheduleRef = useRef<(delay?: number) => void>(() => {});
  /**
   * 最近自己发起的操作标识：Bridge 的提交广播可能先于 HTTP 回执到达，
   * 命中这里的广播是自己的提交，不能当成其他会话的冲突。
   */
  const ownOperationsRef = useRef<string[]>([]);
  const [ownOperationIds, setOwnOperationIds] = useState<string[]>([]);
  const rememberOperation = useCallback((operationId: string) => {
    ownOperationsRef.current = [...ownOperationsRef.current.slice(-19), operationId];
    setOwnOperationIds(ownOperationsRef.current.slice(-5));
  }, []);
  /** 已提交过的作品内容：内容没变的项目只传标识，不重复上传正文 */
  const savedContentRef = useRef(new Map<string, string>());

  const applyDraft = useCallback((next: DraftState) => {
    draftRef.current = next;
    setDraft(next);
  }, []);
  const applyStack = useCallback((next: StackState) => {
    stackRef.current = next;
    setStack(next);
  }, []);
  const setAvailabilityState = useCallback((next: LibraryAvailability | null) => {
    availabilityRef.current = next;
    setAvailability(next);
  }, []);
  const setLoadStateState = useCallback((next: LoadState) => {
    loadStateRef.current = next;
    setLoadState(next);
  }, []);
  const setConflictState = useCallback((next: ConflictState | null) => {
    conflictRef.current = next;
    setConflict(next);
  }, []);
  const setUndo = useCallback((next: LibraryUndo | null) => {
    libraryUndoRef.current = next;
    setLibraryUndo(next);
  }, []);

  /** 编辑先落浏览器草稿：刷新 / 关闭后还能找回最后一次编辑 */
  const persistDraft = useCallback(
    (state: DraftState) => {
      if (!draftAvailable) return;
      if (draftTimerRef.current !== null) window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = window.setTimeout(() => {
        draftTimerRef.current = null;
        void (async () => {
          const result = await draftStore.save(
            libraryToDraft(state.library, {
              libraryId: state.libraryId,
              sessionId: sessionIdRef.current,
              baseRevision: state.baseRevision,
              localRevision: state.seq,
            }),
          );
          setDraftError(result.ok ? null : (result.message ?? '写本机草稿失败'));
        })();
      }, DRAFT_DEBOUNCE_MS);
    },
    [draftAvailable, draftStore],
  );

  /** 只有拿到对应修订的目录回执（或明确放弃本地变更）才清草稿 */
  const clearDraft = useCallback(
    (libraryId: string) => {
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      void draftStore.remove(libraryId, sessionIdRef.current);
    },
    [draftStore],
  );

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

  const project = useMemo(() => getCurrentProject(draft.library)?.composition ?? EMPTY_COMPOSITION, [draft.library]);
  const projectRef = useRef(project);
  projectRef.current = project;

  const currentComposition = useCallback((): CycleComposition | null => {
    const current = getCurrentProject(draftRef.current.library);
    return current?.composition ?? null;
  }, []);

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
    const operationId = newOperationId();
    rememberOperation(operationId);
    const request = {
      libraryId: snapshot.libraryId,
      baseRevision: snapshot.baseRevision,
      operationId,
      currentProjectId: snapshot.library.currentProjectId,
      projects: snapshot.library.projects.map((project) => {
        const raw = serializeComposition(project.composition);
        return savedContentRef.current.get(project.projectId) === raw
          ? { projectId: project.projectId }
          : { projectId: project.projectId, composition: project.composition };
      }),
      ...(snapshot.pendingCheckpoint ? { checkpoint: snapshot.pendingCheckpoint } : {}),
    };
    const outcome = await client.commit(request);
    savingRef.current = false;

    if (outcome.ok === true) {
      const current = draftRef.current;
      const upToDate = current.seq === snapshot.seq;
      // 记下这次提交过的内容，下次只传变化的项目
      savedContentRef.current.clear();
      for (const project of snapshot.library.projects) {
        savedContentRef.current.set(project.projectId, serializeComposition(project.composition));
      }
      applyDraft({
        ...current,
        library: { ...current.library, revision: outcome.revision ?? current.baseRevision },
        baseRevision: outcome.revision ?? current.baseRevision,
        savedSeq: upToDate ? snapshot.seq : current.savedSeq,
        pendingCheckpoint: upToDate ? null : current.pendingCheckpoint,
      });
      setLocation((prev) =>
        prev ? { ...prev, revision: outcome.revision ?? prev.revision } : prev,
      );
      // runSave 开头的守卫已把 conflictRef 收窄为 null，这里按当前值重新读取
      const pendingConflict = conflictRef.current as ConflictState | null;
      if (pendingConflict && pendingConflict.storedRevision <= (outcome.revision ?? 0)) {
        // 自己的提交已经落盘：之前基于广播的误判冲突可以解除
        setConflictState(null);
      }
      setSaveError(null);
      setSaveState(upToDate ? 'saved' : 'pending');
      // 拿到对应修订的回执后才清草稿
      if (upToDate) clearDraft(snapshot.libraryId);
      // 提交期间又有新编辑：这些变更仍待提交，立刻再排一次
      if (!upToDate) scheduleRef.current();
      return { ok: true, message: outcome.maintenance ?? `已提交修订 ${outcome.revision}` };
    }

    const reason = outcome.reason ?? 'write-failed';
    if (reason === 'conflict') {
      setConflictState({
        message: outcome.message ?? '项目库已被其他会话修改',
        storedRevision: 'storedRevision' in outcome ? (outcome.storedRevision ?? 0) : 0,
      });
      setSaveState('conflict');
      return { ok: false, message: outcome.message ?? '提交冲突' };
    }
    if (UNAVAILABLE_REASONS.has(reason)) {
      const unavailable = outcome as LibraryUnavailable;
      setAvailabilityState({
        reason,
        message: unavailable.message,
        root: unavailable.root ?? null,
      });
      setLoadStateState('unavailable');
      setSaveState(draftRef.current.libraryId ? 'draft' : 'blocked');
      return { ok: false, message: unavailable.message };
    }
    setSaveState('failed');
    const message = `${outcome.message ?? '提交失败'}（草稿仍在内存里，可重试或导出备份）`;
    setSaveError(message);
    return { ok: false, message };
  }, [applyDraft, clearDraft, client, setAvailabilityState, setConflictState, setLoadStateState]);

  const scheduleSave = useCallback(
    (delay = SAVE_DEBOUNCE_MS) => {
      if (availabilityRef.current || conflictRef.current) return;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void runSave();
      }, delay);
    },
    [runSave],
  );
  scheduleRef.current = scheduleSave;

  /** 所有内存变更的唯一出口：改库 + 标脏 + 安排提交 */
  const applyChange = useCallback(
    (nextLibrary: ProjectLibrary, options?: { checkpoint?: CheckpointReason }) => {
      const current = draftRef.current;
      if (nextLibrary === current.library && !options?.checkpoint) return;
      const nextState: DraftState = {
        ...current,
        library: nextLibrary,
        seq: current.seq + 1,
        ...(options?.checkpoint ? { pendingCheckpoint: options.checkpoint } : {}),
      };
      applyDraft(nextState);
      // 先落浏览器草稿，再安排目录提交
      persistDraft(nextState);
      setSaveState((prev) => {
        if (prev === 'blocked' || prev === 'conflict') return prev;
        // 库不可用时编辑只可能落在浏览器草稿里，不能显示「待提交」
        if (availabilityRef.current) return 'draft';
        return savingRef.current ? prev : 'pending';
      });
      if (!savingRef.current) scheduleSave();
    },
    [applyDraft, persistDraft, scheduleSave],
  );

  const adoptSnapshot = useCallback(
    (snapshot: LibrarySnapshotResponse) => {
      const library = libraryFromSnapshot(snapshot);
      setUndo(null);
      applyDraft({
        library,
        libraryId: snapshot.libraryId,
        baseRevision: snapshot.revision,
        seq: 0,
        savedSeq: 0,
        pendingCheckpoint: null,
      });
      applyStack(stackFor(library, '打开项目'));
      savedContentRef.current = new Map(library.projects.map((p) => [p.projectId, serializeComposition(p.composition)]));
      setLocation({
        kind: 'directory',
        root: snapshot.root,
        libraryId: snapshot.libraryId,
        revision: snapshot.revision,
        label: '项目目录',
      });
      setSaveState('clean');
      setSaveError(null);
      setConflictState(null);
      setDraftDiff(null);
      // 目录内容已经采纳，本机草稿不再需要
      clearDraft(snapshot.libraryId);
      // 记下最近一次的库内容：Bridge 不可用时首屏还能打开它
      void draftStore.saveLibrary({
        libraryId: snapshot.libraryId,
        root: snapshot.root,
        revision: snapshot.revision,
        updatedAt: Date.now(),
        library,
      });
    },
    [applyDraft, applyStack, clearDraft, draftStore, setConflictState, setUndo],
  );

  const loadLibrary = useCallback(async (): Promise<ActionResult> => {
    const result = await client.load();
    if (!result.ok) {
      // S5：Bridge 不可用时用最近一次读到的库打开界面，编辑继续落在浏览器草稿里
      // 清单损坏或缺失时直接展示恢复入口，不能用其他目录的缓存掩盖故障。
      const cached = needsRepair(result) ? null : await draftStore.loadLatestLibrary();
      if (cached) {
        applyDraft({
          library: cached.library,
          libraryId: cached.libraryId,
          baseRevision: cached.revision,
          seq: 0,
          savedSeq: 0,
          pendingCheckpoint: null,
        });
        applyStack(stackFor(cached.library, '本机缓存'));
        setLocation({
          kind: 'directory',
          root: cached.root,
          libraryId: cached.libraryId,
          revision: cached.revision,
          label: '本机缓存（Bridge 不可用）',
        });
        setAvailabilityState({ reason: result.reason, message: result.message, root: cached.root });
        setLoadStateState('unavailable');
        setSaveState('draft');
        return {
          ok: false,
          message: `${result.message}（已用本机缓存打开 ${cached.library.projects.length} 个项目，编辑会保存在浏览器草稿）`,
        };
      }
      setAvailabilityState({ reason: result.reason, message: result.message, root: result.root ?? null });
      setLoadStateState('unavailable');
      setSaveState(draftRef.current.libraryId ? 'draft' : 'blocked');
      return { ok: false, message: result.message };
    }
    // S2：部分作品无法校验时不能采纳不完整列表，否则下一次普通提交会把它们从清单移除
    if (result.snapshot.issues.length > 0) {
      const first = result.snapshot.issues[0]!;
      setAvailabilityState({
        reason: 'incomplete-library',
        message: `有 ${result.snapshot.issues.length} 个工程无法读取，${first.message}`,
        root: result.snapshot.root,
        revision: result.snapshot.revision,
      });
      setLoadStateState('unavailable');
      setSaveState('blocked');
      return { ok: false, message: `项目库读取不完整：${result.snapshot.issues.length} 个作品无法校验` };
    }
    setAvailabilityState(null);
    setLoadStateState('ready');

    // 本机草稿：目录里没有对应提交时优先恢复，避免刷新丢掉最后一次编辑
    const draftRecord = await draftStore.load(result.snapshot.libraryId, sessionIdRef.current);
    const directoryLib = libraryFromSnapshot(result.snapshot);
    if (draftRecord && draftRecord.localRevision > 0 && libraryContentEquals(draftLibrary(draftRecord), directoryLib)) {
      // 目录里已经是草稿内容（提交成功但草稿没清干净）：采纳目录即可，不再当成待同步草稿
      await draftStore.remove(result.snapshot.libraryId, sessionIdRef.current);
    } else if (draftRecord && draftRecord.localRevision > 0) {
      const draftLib = draftLibrary(draftRecord);
      setLocation({
        kind: 'directory',
        root: result.snapshot.root,
        libraryId: result.snapshot.libraryId,
        revision: result.snapshot.revision,
        label: '项目目录',
      });
      savedContentRef.current = new Map(
        result.snapshot.projects.map((project) => [project.projectId, serializeComposition(project.composition)]),
      );
      applyDraft({
        library: draftLib,
        libraryId: draftRecord.libraryId,
        baseRevision: draftRecord.baseRevision,
        seq: draftRecord.localRevision,
        savedSeq: 0,
        pendingCheckpoint: null,
      });
      applyStack(stackFor(draftLib, '恢复草稿'));

      if (draftRecord.baseRevision === result.snapshot.revision) {
        // 目录没前进：草稿的基准仍然有效，直接提交
        setConflictState(null);
        setSaveState('draft');
        void runSave();
        return { ok: true, message: '已恢复浏览器草稿，正在同步到项目目录' };
      }
      setDraftDiff(diffLibraries(draftLib, directoryLib));
      setConflictState({
        message: `浏览器草稿基于修订 ${draftRecord.baseRevision}，目录已是修订 ${result.snapshot.revision}：草稿已保留，自动提交已暂停`,
        storedRevision: result.snapshot.revision,
      });
      setSaveState('conflict');
      return { ok: true, message: '已恢复浏览器草稿（目录已前进，需要处理冲突）' };
    }

    adoptSnapshot(result.snapshot);
    return { ok: true, message: `已读取项目库（修订 ${result.snapshot.revision}）` };
  }, [
    adoptSnapshot,
    applyDraft,
    applyStack,
    client,
    draftStore,
    runSave,
    setAvailabilityState,
    setConflictState,
    setLoadStateState,
  ]);

  // 首屏读取：只在挂载时读一次，之后的读取由冲突处理 / 广播 / 重试入口触发。
  // 注意不能依赖 loadLibrary 本身，否则每次依赖变化都会重新读取。
  useEffect(() => {
    loadLibrary().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- 作品编辑 ----
  const applyContent = useCallback(
    (next: CycleComposition, label: string, options?: { push?: boolean }) => {
      const state = draftRef.current;
      const currentId = state.library.currentProjectId;
      if (!currentId) return;
      const record = getProject(state.library, currentId);
      if (!record) return;
      const normalized = normalizeComposition(next);
      if (sameCompositionContent(record.composition, normalized)) return;
      if (options?.push !== false) applyStack(pushStack(stackRef.current, normalized, label));
      applyChange(updateProject(state.library, currentId, normalized));
    },
    [applyChange, applyStack],
  );

  const update = useCallback(
    (updater: (project: CycleComposition) => CycleComposition, label = '编辑') => {
      const current = currentComposition();
      if (!current) return;
      applyContent(updater(current), label);
    },
    [applyContent, currentComposition],
  );

  const commit = useCallback(
    (next: CycleComposition, label: string) => {
      applyContent(cloneComposition(next), label);
    },
    [applyContent],
  );

  const replace = useCallback(
    (next: CycleComposition, options?: { record?: boolean }) => {
      applyContent(cloneComposition(next), '替换作品', { push: options?.record !== false });
    },
    [applyContent],
  );

  const undo = useCallback(() => {
    const prev = stackRef.current;
    if (prev.index <= 0) return;
    const index = prev.index - 1;
    const composition = prev.items[index];
    applyStack({ ...prev, index });
    if (composition) applyContent(composition, prev.labels[index] ?? '撤销', { push: false });
  }, [applyContent, applyStack]);

  const redo = useCallback(() => {
    const prev = stackRef.current;
    if (prev.index >= prev.items.length - 1) return;
    const index = prev.index + 1;
    const composition = prev.items[index];
    applyStack({ ...prev, index });
    if (composition) applyContent(composition, prev.labels[index] ?? '重做', { push: false });
  }, [applyContent, applyStack]);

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
      const operationId = newOperationId();
      rememberOperation(operationId);
      void client.commit(
        {
          libraryId: state.libraryId,
          baseRevision: state.baseRevision,
          operationId,
          currentProjectId: state.library.currentProjectId,
          projects: state.library.projects.map((project) => ({
            projectId: project.projectId,
            composition: project.composition,
          })),
          ...(state.pendingCheckpoint ? { checkpoint: state.pendingCheckpoint } : {}),
        },
        { keepalive: true },
      );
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
  }, [client]);

  // ---- 其他会话提交：干净状态重载，有草稿则进入冲突 ----
  useEffect(() => {
    if (!changeEvent) return;
    if (ownOperationsRef.current.includes(changeEvent.operationId)) {
      // 自己的提交：广播只是比回执先到，推进基准修订并解除可能的误判冲突
      const state = draftRef.current;
      if (changeEvent.revision > state.baseRevision) {
        applyDraft({
          ...state,
          baseRevision: changeEvent.revision,
          library: { ...state.library, revision: changeEvent.revision },
        });
        setLocation((prev) => (prev ? { ...prev, revision: changeEvent.revision } : prev));
      }
      if (conflictRef.current && conflictRef.current.storedRevision <= changeEvent.revision) {
        setConflictState(null);
        setSaveState((prev) => (prev === 'conflict' ? 'pending' : prev));
        scheduleRef.current();
      }
      return;
    }
    if (changeEvent.libraryId !== draftRef.current.libraryId) {
      // 目录被重建或换成另一个库：干净状态直接跟随，本地草稿保留并提示
      if (draftRef.current.libraryId === '') return;
      const state = draftRef.current;
      if (state.seq === state.savedSeq) {
        void loadLibrary();
        return;
      }
      setConflictState({
        message: '项目库已被重建或换成另一个库：本地草稿保留，请先导出再决定是否导入',
        storedRevision: changeEvent.revision,
      });
      setSaveState('conflict');
      return;
    }
    if (changeEvent.revision <= draftRef.current.baseRevision) return;
    const state = draftRef.current;
    if (state.seq === state.savedSeq) {
      void loadLibrary();
      return;
    }
    setConflictState({
      message: `另一个会话已提交修订 ${changeEvent.revision}：本地草稿尚未提交，自动保存已暂停`,
      storedRevision: changeEvent.revision,
    });
    setSaveState('conflict');
  }, [changeEvent, loadLibrary, setConflictState]);

  // ---- 导出 ----
  const exportProject = useCallback((id: string) => {
    const item = getProject(draftRef.current.library, id);
    if (item) downloadJson(serializeComposition(item.composition), `${safeFileName(item.composition.title)}.v2.json`);
  }, []);

  const exportJson = useCallback(() => {
    const id = draftRef.current.library.currentProjectId;
    if (id) exportProject(id);
  }, [exportProject]);

  const exportLibrary = useCallback(() => {
    downloadJson(serializeLibrary(draftRef.current.library), 'ib-composer-library.json');
  }, []);

  // 单工程与旧库文件共用导入入口。先完整校验，再一次性追加为新工程。
  const importFromFile = useCallback(async (): Promise<ActionResult | null> => {
    const libraryId = draftRef.current.libraryId;
    const file = await pickJsonFile();
    if (!file) return null;
    if (draftRef.current.libraryId !== libraryId || !libraryId || (availabilityRef.current && needsRepair(availabilityRef.current))) {
      return { ok: false, message: '工程库已切换，请重新导入' };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(file.text);
    } catch {
      return { ok: false, message: `无法读取「${file.name}」，请检查 JSON 格式` };
    }
    let library = draftRef.current.library;
    let message: string;
    if (raw && typeof raw === 'object' && 'projects' in raw) {
      const result = inspectLibrary(raw);
      if (result.kind !== 'ok' || !result.library) {
        return { ok: false, message: result.issues[0]?.message ?? result.message ?? '工程文件无效' };
      }
      const source = result.library;
      if (!source.projects.length) return { ok: false, message: '文件中没有可导入的工程' };
      for (const item of source.projects) {
        library = addProject(library, item.composition, { makeCurrent: item.projectId === source.currentProjectId }).library;
      }
      message = `已导入 ${source.projects.length} 个工程`;
    } else {
      const result = parseComposition(raw);
      if (!result.ok) return { ok: false, message: result.message };
      library = addProject(library, result.project).library;
      message = `已导入「${result.project.title || '未命名作品'}」`;
    }
    setUndo(null);
    applyStack(stackFor(library, '导入工程'));
    applyChange(library);
    return { ok: true, message };
  }, [applyChange, applyStack, setUndo]);

  // ---- 冲突处理 ----
  const mergeDraftIntoLatest = useCallback(async (): Promise<ActionResult> => {
    const loaded = await client.load();
    if (!loaded.ok) return { ok: false, message: loaded.message };
    const latest = libraryFromSnapshot(loaded.snapshot);
    const composition = projectRef.current;
    const { library } = addProject(latest, composition);
    // 合入也是自己的一次提交：登记操作标识，广播先到时不会误判成冲突
    const operationId = newOperationId();
    rememberOperation(operationId);
    const outcome = await client.commit({
      libraryId: loaded.snapshot.libraryId,
      baseRevision: loaded.snapshot.revision,
      operationId,
      currentProjectId: library.currentProjectId,
      projects: library.projects.map((project) => ({
        projectId: project.projectId,
        composition: project.composition,
      })),
    });
    if (outcome.ok !== true) {
      return {
        ok: false,
        message: `合入未提交：${outcome.message ?? '未知原因'}（本地草稿仍在内存里）`,
      };
    }
    const reloaded = await client.load();
    if (reloaded.ok) {
      adoptSnapshot(reloaded.snapshot);
      setLoadStateState('ready');
    } else {
      return { ok: false, message: `合入已提交到目录，但重新读取失败：${reloaded.message}` };
    }
    return { ok: true, message: '本地草稿已作为新项目保存到最新项目库' };
  }, [adoptSnapshot, client, rememberOperation, setLoadStateState]);

  const reloadLatest = useCallback(async (): Promise<ActionResult> => {
    // 明确放弃本地变更：先等草稿删完，否则重新加载会把草稿又恢复回来
    const libraryId = draftRef.current.libraryId;
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    if (libraryId) await draftStore.remove(libraryId, sessionIdRef.current);
    const result = await loadLibrary();
    if (!result.ok) return result;
    return { ok: true, message: '已重新读取项目目录，本地未提交的变更已放弃' };
  }, [draftStore, loadLibrary]);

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
    const operationId = newOperationId();
    rememberOperation(operationId);
    const baseRevision = availabilityRef.current.revision ?? draft.baseRevision;
    const result = await client.restore({ recoveryId, baseRevision, operationId });
    if (!result.ok) return { ok: false, message: result.message ?? '恢复失败' };
    const loaded = await loadLibrary();
    return loaded.ok ? { ok: true, message: '工程库已恢复' } : loaded;
  }, [client, loadLibrary, rememberOperation]);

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
    if (previousLibraryId) clearDraft(previousLibraryId);
    const loaded = await loadLibrary();
    return {
      ok: true,
      message: loaded.ok ? `${result.message}（已读取新库）` : `${result.message}，但重新读取失败：${loaded.message}`,
    };
  }, [clearDraft, client, loadLibrary]);

  const retrySave = useCallback(() => {
    if (availabilityRef.current) {
      void loadLibrary();
      return;
    }
    if (conflictRef.current) return;
    setSaveError(null);
    setSaveState('pending');
    scheduleSave(0);
  }, [loadLibrary, scheduleSave]);

  const retryLoad = useCallback(async (): Promise<ActionResult> => {
    setLoadStateState('loading');
    return loadLibrary();
  }, [loadLibrary, setLoadStateState]);

  const adoptDuration = useCallback(
    (durationSec: number, source: 'measured' | 'manual' = 'manual') => {
      update((p) => adoptReferenceDuration(p, durationSec, source), `采用循环时长 ${durationSec.toFixed(2)}s`);
    },
    [update],
  );

  // ---- 项目库操作 ----
  const createProject = useCallback((gameVersionId?: string, title?: string) => {
    const library = draftRef.current.library;
    const current = getCurrentProject(library);
    const versionId = gameVersionId ?? current?.composition.versionId ?? 'SIM_Test';
    const { library: next, projectId } = addProject(
      library,
      emptyComposition({
        versionId,
        ...(title?.trim() ? { title: title.trim() } : {}),
        ...(current?.composition.versionId === versionId ? { timing: current.composition.timing } : {}),
      }),
    );
    applyStack(stackFor(next, '新建项目'));
    applyChange(next);
    setUndo(null);
    return projectId;
  }, [applyChange, applyStack, setUndo]);

  const openProject = useCallback(
    (projectId: string) => {
      const library = draftRef.current.library;
      if (projectId === library.currentProjectId) return;
      if (!getProject(library, projectId)) return;
      // 当前项目内容已在内存库中，指针切换本身就是一次库变更
      const next = setCurrentProject(library, projectId);
      applyStack(stackFor(next, '打开项目'));
      applyChange(next);
    },
    [applyChange, applyStack],
  );

  const deleteProject = useCallback(
    (projectId: string): ActionResult => {
      const library = draftRef.current.library;
      const record = getProject(library, projectId);
      if (!record) return { ok: false, message: '项目不存在' };
      const next = removeProjectRecord(library, projectId);
      const index = library.projects.indexOf(record);
      setUndo({
        label: `删除「${record.composition.title || '未命名作品'}」`,
        revert: latest => {
          if (getProject(latest, projectId)) return latest;
          const projects = [...latest.projects];
          projects.splice(index, 0, record);
          return { ...latest, projects, currentProjectId: latest.currentProjectId ?? projectId };
        },
      });
      if (next.currentProjectId !== library.currentProjectId) applyStack(stackFor(next, '删除项目'));
      // 提交时由 Bridge 在事务里先写「删除前」恢复点
      applyChange(next, { checkpoint: 'before-delete' });
      return { ok: true, message: `已删除「${record.composition.title || '未命名作品'}」，可撤销` };
    },
    [applyChange, applyStack, setUndo],
  );

  const duplicateProjectCb = useCallback(
    (projectId: string) => {
      const library = draftRef.current.library;
      const { library: next, projectId: newId } = duplicateProjectRecord(library, projectId);
      if (newId === projectId) return;
      const name = getProject(library, projectId)!.composition.title || '未命名作品';
      const titles = new Set(library.projects.map(p => p.composition.title));
      let title = name + ' 副本';
      for (let n = 2; titles.has(title); n++) title = name + ' 副本 ' + n;
      const copy = renameProjectRecord(next, newId, title);
      applyStack(stackFor(copy, '复制项目'));
      applyChange(copy);
      setUndo(null);
    },
    [applyChange, applyStack, setUndo],
  );

  const reorderProjectsCb = useCallback(
    (fromIndex: number, toIndex: number) => {
      const library = draftRef.current.library;
      const next = reorderProjectRecords(library, fromIndex, toIndex);
      if (next === library) return;
      const moved = library.projects[fromIndex]!.projectId;
      setUndo({ label: '调整工程顺序', revert: latest =>
        reorderProjectRecords(latest, latest.projects.findIndex(p => p.projectId === moved), fromIndex) });
      applyChange(next);
    },
    [applyChange, setUndo],
  );

  // 库操作只改变自己的目标。编辑历史中的作品名称同步更新，避免撤销片段时改回旧名。
  const applyLibraryEdit = useCallback((next: ProjectLibrary) => {
    const before = getCurrentProject(draftRef.current.library);
    const after = getCurrentProject(next);
    if (before?.projectId !== after?.projectId) {
      applyStack(stackFor(next));
    } else if (after && before?.composition.title !== after.composition.title) {
      const history = stackRef.current;
      applyStack({ ...history, items: history.items.map(item => ({ ...item, title: after.composition.title })) });
    }
    applyChange(next);
  }, [applyChange, applyStack]);

  const renameProject = useCallback((projectId: string, title: string) => {
    const library = draftRef.current.library;
    const previous = getProject(library, projectId)?.composition.title;
    if (!title.trim() || previous === undefined || previous === title.trim()) return;
    setUndo({ label: `改名为「${title.trim()}」`,
      revert: latest => renameProjectRecord(latest, projectId, previous) });
    applyLibraryEdit(renameProjectRecord(library, projectId, title.trim()));
  }, [applyLibraryEdit, setUndo]);

  const undoLibraryOp = useCallback(() => {
    const op = libraryUndoRef.current;
    if (!op) return;
    setUndo(null);
    applyLibraryEdit(op.revert(draftRef.current.library));
  }, [applyLibraryEdit, setUndo]);

  /** 读到过项目库就允许继续编辑：Bridge 暂时不可用时由浏览器草稿兜底 */
  const canEdit = !!draft.libraryId && saveState !== 'blocked';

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
      draftAvailable,
      draftError,
      canEdit,
      update,
      commit,
      replace,
      undo,
      redo,
      canUndo: stack.index > 0,
      canRedo: stack.index < stack.items.length - 1,
      lastLabel: stack.labels[stack.index] ?? null,
      saveState,
      saveError,
      retrySave,
      conflict,
      mergeDraftIntoLatest,
      reloadLatest,
      importFromFile,
      exportJson,
      exportProject,
      exportLibrary,
      recoveries,
      previewRecovery,
      restoreRecovery,
      downloadManifestRaw,
      rebuildEmptyLibrary,
      draftDiff,
      ownOperationIds,
      adoptDuration,
      createProject,
      openProject,
      deleteProject,
      duplicateProject: duplicateProjectCb,
      reorderProjects: reorderProjectsCb,
      renameProject,
      libraryUndo: libraryUndo ? { label: libraryUndo.label } : null,
      undoLibraryOp,
      location,
    }),
    [
      project,
      projects,
      draft.library.currentProjectId,
      draft.library.projects.length,
      loadState,
      availability,
      retryLoad,
      draftAvailable,
      draftError,
      canEdit,
      update,
      commit,
      replace,
      undo,
      redo,
      stack,
      saveState,
      saveError,
      retrySave,
      conflict,
      mergeDraftIntoLatest,
      reloadLatest,
      importFromFile,
      exportJson,
      exportProject,
      exportLibrary,
      recoveries,
      previewRecovery,
      restoreRecovery,
      downloadManifestRaw,
      rebuildEmptyLibrary,
      draftDiff,
      ownOperationIds,
      adoptDuration,
      createProject,
      openProject,
      deleteProject,
      duplicateProjectCb,
      reorderProjectsCb,
      renameProject,
      libraryUndo,
      undoLibraryOp,
      location,
    ],
  );
}

function pickJsonFile(): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.oncancel = () => resolve(null);
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, text: String(reader.result) });
      reader.onerror = () => resolve(null);
      reader.readAsText(file);
    };
    input.click();
  });
}
