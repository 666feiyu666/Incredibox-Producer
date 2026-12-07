import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addProject,
  adoptReferenceDuration,
  cloneComposition,
  commitLibrary,
  duplicateProject as duplicateProjectRecord,
  emptyComposition,
  emptyLibrary,
  getCurrentProject,
  getProject,
  inspectLibrary,
  libraryFromComposition,
  listRecoveries,
  loadLibraryFrom,
  normalizeComposition,
  parseComposition,
  readRecovery,
  recoveryReasonLabel,
  removeProject as removeProjectRecord,
  renameProject as renameProjectRecord,
  reorderProjects as reorderProjectRecords,
  sameCompositionContent,
  serializeComposition,
  serializeLibrary,
  setCurrentProject,
  setTitle,
  updateProject,
  writeRecovery,
  writeRecoveryRaw,
  LIBRARY_KEY,
  type CycleComposition,
  type LibraryProjectIssue,
  type ProjectLibrary,
  type RecoveryMeta,
  type StorageLike,
} from '@ic/shared';

export { LIBRARY_KEY };

const HISTORY_LIMIT = 120;
/** 连续编辑的合并窗口（docs/music-project.md「自动保存与提交」） */
export const SAVE_DEBOUNCE_MS = 400;
const LIBRARY_WRITE_LOCK = 'ib-composer:library-write';
/** 空库时的占位作品：只用于渲染保护，不会写进库 */
const EMPTY_COMPOSITION = emptyComposition();

// ---------------------------------------------------------------------------
// 对外类型
// ---------------------------------------------------------------------------

/** 保存状态覆盖作品内容与库操作（docs/editor.md「保存、恢复与导入反馈」） */
export type SaveState = 'clean' | 'pending' | 'saving' | 'saved' | 'failed' | 'conflict' | 'blocked';

export interface ActionResult {
  ok: boolean;
  message: string;
}

export interface ProjectSummary {
  projectId: string;
  title: string;
  versionId: string;
  updatedAt: number;
}

export type ImportOutcome = ActionResult;

/** 项目库读取问题：读取失败时保护原文、暂停自动写入 */
export interface ReadIssue {
  kind: 'unreadable' | 'future-version' | 'invalid';
  message: string;
  /** 原始文本是否可下载（存储读不出时为 false） */
  hasRaw: boolean;
  issues: LibraryProjectIssue[];
  recoverableCount: number;
}

export interface ConflictState {
  message: string;
  storedRevision: number;
}

export interface LibraryImportPreview {
  fileName: string;
  projectCount: number;
  titles: string[];
  currentTitle: string | null;
  /** 将被替换的现有项目数 */
  replacedCount: number;
  /** 解析结果；确认后按它提交 */
  library: ProjectLibrary;
}

export type LibraryImportOutcome =
  | { status: 'cancelled'; message: string }
  | { status: 'invalid'; message: string; issues: LibraryProjectIssue[] }
  | { status: 'preview'; message: string; preview: LibraryImportPreview };

export interface RecoveryPreview {
  id: string;
  reasonLabel: string;
  createdAt: number;
  projectCount: number;
  titles: string[];
  revision: number;
}

export type RecoveryPreviewOutcome =
  | { ok: true; message: string; preview: RecoveryPreview }
  | { ok: false; message: string };

export interface StorageLocation {
  key: string;
  origin: string;
  path: string;
  /** 入口说明：开发入口 / Bridge 托管入口 / 其他来源 */
  label: string;
}

export interface CycleProjectStore {
  project: CycleComposition;
  /** 项目库列表（当前项目的标题取实时草稿） */
  projects: ProjectSummary[];
  currentProjectId: string | null;
  /** 空库：没有可编辑作品（隐藏编辑区与播放操作） */
  isEmpty: boolean;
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
  /** 读取问题与恢复入口 */
  readIssue: ReadIssue | null;
  downloadRawData: () => ActionResult;
  exportRecoverableProjects: () => ActionResult;
  rebuildEmptyLibrary: () => Promise<ActionResult>;
  /** 多页面冲突 */
  conflict: ConflictState | null;
  mergeDraftIntoLatest: () => Promise<ActionResult>;
  reloadLatest: () => Promise<ActionResult>;
  /** 导入导出 */
  importFromFile: () => Promise<ImportOutcome>;
  exportJson: () => void;
  exportLibrary: () => void;
  libraryImport: LibraryImportPreview | null;
  importLibraryFromFile: () => Promise<LibraryImportOutcome>;
  confirmLibraryImport: () => Promise<ActionResult>;
  cancelLibraryImport: () => void;
  /** 恢复点 */
  recoveries: RecoveryMeta[];
  refreshRecoveries: () => void;
  previewRecovery: (id: string) => RecoveryPreviewOutcome;
  restoreRecovery: (id: string) => Promise<ActionResult>;
  /** 采用实测/手填的循环时长（保留区间相对位置） */
  adoptDuration: (durationSec: number, source?: 'measured' | 'manual') => void;
  /** 项目库操作 */
  createProject: () => void;
  openProject: (projectId: string) => void;
  deleteProject: (projectId: string) => ActionResult;
  duplicateProject: (projectId: string) => void;
  reorderProjects: (fromIndex: number, toIndex: number) => void;
  renameProject: (projectId: string, title: string) => void;
  /** 库操作撤销窗口（删除 / 排序 / 非当前项目改名） */
  libraryUndo: { label: string } | null;
  undoLibraryOp: () => void;
  /** 显示保存位置，避免把来源变化误认作数据丢失 */
  storage: StorageLocation;
}

// ---------------------------------------------------------------------------
// 内部状态
// ---------------------------------------------------------------------------

interface DraftState {
  /** 内存准据：始终包含最新草稿（含尚未提交的变更） */
  library: ProjectLibrary;
  /** 已成功写入的修订号，提交时作为并发基准 */
  baseRevision: number;
  /** 变更序号；每次内存变更 +1 */
  seq: number;
  /** 已经写入存储的变更序号 */
  savedSeq: number;
}

interface StackState {
  items: CycleComposition[];
  index: number;
  labels: string[];
}

interface Bootstrap {
  draft: DraftState;
  stack: StackState;
  issue: ReadIssue | null;
  raw: string | null;
  recovered: ProjectLibrary | null;
}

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

function browserStorage(): StorageLike {
  return {
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
    removeItem: (key) => window.localStorage.removeItem(key),
  };
}

/** 同一项目库的提交串行执行；不支持 Web Locks 时退化为同步提交 */
async function withLibraryLock<T>(task: () => T): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks?.request) return task();
  return locks.request(LIBRARY_WRITE_LOCK, () => task()) as Promise<T>;
}

function describeStorageLocation(): StorageLocation {
  const { origin, pathname, port } = window.location;
  const label = port === '9451' ? 'Bridge 托管入口' : port === '5173' ? '开发入口（Vite）' : '其他来源';
  return { key: LIBRARY_KEY, origin, path: pathname, label };
}

function bootstrap(): Bootstrap {
  const load = loadLibraryFrom(browserStorage());
  if (load.status === 'ready') {
    return {
      draft: { library: load.library, baseRevision: load.library.revision, seq: 0, savedSeq: 0 },
      stack: stackFor(load.library, '初始'),
      issue: null,
      raw: null,
      recovered: null,
    };
  }
  if (load.status === 'empty') {
    // 只有确认键不存在才初始化：一个项目（「未命名作品」），不预置示例内容
    const library = libraryFromComposition(emptyComposition()).library;
    return {
      draft: { library, baseRevision: 0, seq: 1, savedSeq: 0 },
      stack: stackFor(library, '初始'),
      issue: null,
      raw: null,
      recovered: null,
    };
  }
  const issue: ReadIssue = {
    kind: load.status === 'invalid' ? 'invalid' : load.status === 'future-version' ? 'future-version' : 'unreadable',
    message: load.message,
    hasRaw: load.raw !== null,
    issues: load.status === 'invalid' ? load.issues : [],
    recoverableCount: load.status === 'invalid' ? load.recovered.projects.length : 0,
  };
  // 读取失败：原文保持不动，内存进入空库保护态，暂停任何自动写入
  return {
    draft: { library: emptyLibrary(), baseRevision: 0, seq: 0, savedSeq: 0 },
    stack: { items: [], index: 0, labels: [] },
    issue,
    raw: load.raw,
    recovered: load.status === 'invalid' ? load.recovered : null,
  };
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

export function useCycleProject(): CycleProjectStore {
  const [initial] = useState(bootstrap);
  const [draft, setDraft] = useState<DraftState>(initial.draft);
  const [stack, setStack] = useState<StackState>(initial.stack);
  const [saveState, setSaveState] = useState<SaveState>(
    initial.issue ? 'blocked' : initial.draft.seq > initial.draft.savedSeq ? 'pending' : 'clean',
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [readIssue, setReadIssue] = useState<ReadIssue | null>(initial.issue);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [libraryImport, setLibraryImport] = useState<LibraryImportPreview | null>(null);
  const [libraryUndo, setLibraryUndo] = useState<{ label: string; library: ProjectLibrary } | null>(null);
  const [recoveries, setRecoveries] = useState<RecoveryMeta[]>(() => listRecoveries(browserStorage()).entries);
  const [storage] = useState<StorageLocation>(describeStorageLocation);

  // 事件回调读取最新值
  const draftRef = useRef(draft);
  const stackRef = useRef(stack);
  const readIssueRef = useRef(readIssue);
  const conflictRef = useRef(conflict);
  const libraryImportRef = useRef(libraryImport);
  const libraryUndoRef = useRef(libraryUndo);
  const rawRef = useRef(initial.raw);
  const recoveredRef = useRef(initial.recovered);
  const timerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  /** 提交完成后用于重新安排下一次提交（写入期间产生的新编辑） */
  const scheduleRef = useRef<(delay?: number) => void>(() => {});

  const applyDraft = useCallback((next: DraftState) => {
    draftRef.current = next;
    setDraft(next);
  }, []);
  const applyStack = useCallback((next: StackState) => {
    stackRef.current = next;
    setStack(next);
  }, []);
  const setIssue = useCallback((next: ReadIssue | null) => {
    readIssueRef.current = next;
    setReadIssue(next);
  }, []);
  const setConflictState = useCallback((next: ConflictState | null) => {
    conflictRef.current = next;
    setConflict(next);
  }, []);
  const setImport = useCallback((next: LibraryImportPreview | null) => {
    libraryImportRef.current = next;
    setLibraryImport(next);
  }, []);
  const setUndo = useCallback((next: { label: string; library: ProjectLibrary } | null) => {
    libraryUndoRef.current = next;
    setLibraryUndo(next);
  }, []);

  const refreshRecoveries = useCallback(() => {
    setRecoveries(listRecoveries(browserStorage()).entries);
  }, []);

  const project = useMemo(() => getCurrentProject(draft.library)?.composition ?? EMPTY_COMPOSITION, [draft.library]);
  const projectRef = useRef(project);
  projectRef.current = project;

  const currentComposition = useCallback((): CycleComposition | null => {
    const current = getCurrentProject(draftRef.current.library);
    return current?.composition ?? null;
  }, []);

  // ---- 提交：按修订写入，只有对应修订成功写清掉待保存标记 ----
  const runSave = useCallback(async () => {
    if (readIssueRef.current || conflictRef.current || savingRef.current) return;
    const snapshot = draftRef.current;
    if (snapshot.seq === snapshot.savedSeq) {
      setSaveState('clean');
      return;
    }
    savingRef.current = true;
    setSaveState('saving');
    const outcome = await withLibraryLock(() =>
      commitLibrary(browserStorage(), snapshot.library, { baseRevision: snapshot.baseRevision }),
    );
    savingRef.current = false;

    if (outcome.ok) {
      const current = draftRef.current;
      const upToDate = current.seq === snapshot.seq;
      applyDraft({
        ...current,
        library: { ...current.library, revision: outcome.revision },
        baseRevision: outcome.revision,
        savedSeq: upToDate ? snapshot.seq : current.savedSeq,
      });
      setSaveError(null);
      setSaveState(upToDate ? 'saved' : 'pending');
      refreshRecoveries();
      // 写入期间又有新编辑：这些变更仍待保存，立刻再提交一次
      if (!upToDate) scheduleRef.current();
      return;
    }
    if (outcome.reason === 'conflict') {
      setConflictState({ message: outcome.message, storedRevision: outcome.storedRevision });
      setSaveState('conflict');
      return;
    }
    setSaveState('failed');
    setSaveError(`${outcome.message}（草稿仍在内存里，可重试或导出备份）`);
  }, [applyDraft, refreshRecoveries, setConflictState]);

  const scheduleSave = useCallback(
    (delay = SAVE_DEBOUNCE_MS) => {
      if (readIssueRef.current || conflictRef.current) return;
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
    (nextLibrary: ProjectLibrary) => {
      const current = draftRef.current;
      if (nextLibrary === current.library) return;
      applyDraft({ ...current, library: nextLibrary, seq: current.seq + 1 });
      setSaveState((prev) => (prev === 'blocked' || prev === 'conflict' ? prev : savingRef.current ? prev : 'pending'));
      if (!savingRef.current) scheduleSave();
    },
    [applyDraft, scheduleSave],
  );

  const adoptLibrary = useCallback(
    (library: ProjectLibrary) => {
      applyDraft({ library, baseRevision: library.revision, seq: 0, savedSeq: 0 });
      setSaveState('clean');
      setSaveError(null);
      setConflictState(null);
    },
    [applyDraft, setConflictState],
  );

  // 首次初始化也要落盘（键不存在时才可能走到这里）
  useEffect(() => {
    if (initial.draft.seq > initial.draft.savedSeq) scheduleSave(0);
  }, [initial, scheduleSave]);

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

  // ---- 生命周期补写：转入后台或关闭前立即提交去抖队列 ----
  useEffect(() => {
    const flush = () => {
      if (readIssueRef.current || conflictRef.current) return;
      const state = draftRef.current;
      if (state.seq === state.savedSeq) return;
      if (savingRef.current) return;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const outcome = commitLibrary(browserStorage(), state.library, { baseRevision: state.baseRevision });
      if (!outcome.ok) return;
      applyDraft({
        library: { ...state.library, revision: outcome.revision },
        baseRevision: outcome.revision,
        seq: state.seq,
        savedSeq: state.seq,
      });
      setSaveState('saved');
      setSaveError(null);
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
  }, [applyDraft]);

  // ---- 多页面：其他会话写入时重新加载或进入冲突 ----
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== LIBRARY_KEY || event.newValue === null) return;
      if (readIssueRef.current) return;
      const load = loadLibraryFrom(browserStorage());
      if (load.status !== 'ready') return;
      if (load.library.revision === draftRef.current.baseRevision) return;
      const state = draftRef.current;
      if (state.seq === state.savedSeq) {
        // 干净状态：直接采用最新库
        adoptLibrary(load.library);
        applyStack(stackFor(load.library));
        return;
      }
      // 有本地待保存变更：保留草稿、暂停自动覆盖
      setConflictState({
        message: `另一个页面已修改项目库（存储修订 ${load.library.revision}）：本地草稿未提交，自动保存已暂停`,
        storedRevision: load.library.revision,
      });
      setSaveState('conflict');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [adoptLibrary, applyStack, setConflictState]);

  // ---- 导出 ----
  const exportJson = useCallback(() => {
    const current = projectRef.current;
    downloadJson(serializeComposition(current), `${safeFileName(current.title)}.v2.json`);
  }, []);

  const exportLibrary = useCallback(() => {
    downloadJson(serializeLibrary(draftRef.current.library), 'ib-composer-library.json');
  }, []);

  // ---- 载入 ----
  const loadCompositionFile = async (): Promise<
    { ok: true; project: CycleComposition } | { ok: false; message: string } | null
  > => {
    const file = await pickJsonFile();
    if (!file) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text);
    } catch (err) {
      return { ok: false, message: `导入失败：不是合法 JSON（${String(err)}）` };
    }
    const result = parseComposition(parsed);
    if (!result.ok) return { ok: false, message: result.message };
    return { ok: true, project: result.project };
  };

  const importFromFile = useCallback(async (): Promise<ImportOutcome> => {
    const loaded = await loadCompositionFile();
    if (!loaded) return { ok: false, message: '没有选择文件' };
    if (!loaded.ok) return { ok: false, message: loaded.message };
    // 单个 JSON 作为新项目入库，不替换当前草稿
    const { library, projectId } = addProject(draftRef.current.library, loaded.project);
    applyStack(stackFor(library, '导入作品'));
    applyChange(library);
    return { ok: true, message: `已把「${loaded.project.title}」加入项目库（草稿已加入，等待保存）` };
  }, [applyChange, applyStack]);

  const importLibraryFromFile = useCallback(async (): Promise<LibraryImportOutcome> => {
    const file = await pickJsonFile();
    if (!file) return { status: 'cancelled', message: '没有选择文件，项目库未改变' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text);
    } catch (err) {
      return { status: 'invalid', message: `导入失败：不是合法 JSON（${String(err)}）`, issues: [] };
    }
    const inspection = inspectLibrary(parsed);
    if (inspection.kind !== 'ok' || !inspection.library) {
      return {
        status: 'invalid',
        message: `导入失败：${inspection.message ?? '项目库不合法'}（现有项目库与草稿未改变）`,
        issues: inspection.issues,
      };
    }
    const library = inspection.library;
    const preview: LibraryImportPreview = {
      fileName: file.name,
      projectCount: library.projects.length,
      titles: library.projects.slice(0, 5).map((p) => p.composition.title || '未命名作品'),
      currentTitle: getCurrentProject(library)?.composition.title ?? null,
      replacedCount: draftRef.current.library.projects.length,
      library,
    };
    setImport(preview);
    return {
      status: 'preview',
      message: `已校验「${file.name}」：${library.projects.length} 个项目，确认后将替换当前 ${preview.replacedCount} 个项目`,
      preview,
    };
  }, [setImport]);

  const confirmLibraryImport = useCallback(async (): Promise<ActionResult> => {
    const preview = libraryImportRef.current;
    if (!preview) return { ok: false, message: '没有待确认的整库导入' };
    const storageLike = browserStorage();
    // 替换前建立包含最新草稿的恢复点；失败则中止替换
    const point = writeRecovery(storageLike, draftRef.current.library, 'before-replace');
    if (!point.ok) {
      return { ok: false, message: `${point.message ?? '建立恢复记录失败'}：已取消替换，原库与草稿保持不变` };
    }
    const protectedMode = readIssueRef.current !== null;
    const outcome = await withLibraryLock(() =>
      commitLibrary(storageLike, preview.library, { baseRevision: draftRef.current.baseRevision, force: protectedMode }),
    );
    if (!outcome.ok) {
      return { ok: false, message: `整库替换未提交：${outcome.message}（原库与草稿保持不变）` };
    }
    setImport(null);
    setIssue(null);
    adoptLibrary(outcome.library);
    applyStack(stackFor(outcome.library, '导入项目库'));
    setUndo(null);
    refreshRecoveries();
    return { ok: true, message: `已替换为「${preview.fileName}」的 ${preview.library.projects.length} 个项目` };
  }, [adoptLibrary, applyStack, refreshRecoveries, setImport, setIssue, setUndo]);

  const cancelLibraryImport = useCallback(() => setImport(null), [setImport]);

  // ---- 读取失败后的保护动作 ----
  const downloadRawData = useCallback((): ActionResult => {
    if (!rawRef.current) return { ok: false, message: '没有可下载的原始数据（读取本身失败）' };
    downloadJson(rawRef.current, 'ib-composer-library.raw.json');
    return { ok: true, message: '已下载存储里的原始项目库文本' };
  }, []);

  const exportRecoverableProjects = useCallback((): ActionResult => {
    const recovered = recoveredRef.current;
    if (!recovered || recovered.projects.length === 0) return { ok: false, message: '没有能独立通过校验的作品' };
    downloadJson(serializeLibrary(recovered), 'ib-composer-library-recovered.json');
    return { ok: true, message: `已导出 ${recovered.projects.length} 个可读作品（原存储未被改写）` };
  }, []);

  const rebuildEmptyLibrary = useCallback(async (): Promise<ActionResult> => {
    const storageLike = browserStorage();
    const raw = rawRef.current;
    if (raw) {
      const point = writeRecoveryRaw(storageLike, raw, 'before-replace');
      if (!point.ok) return { ok: false, message: `${point.message ?? '建立恢复记录失败'}：已取消重建` };
    }
    const library = libraryFromComposition(emptyComposition()).library;
    const outcome = await withLibraryLock(() => commitLibrary(storageLike, library, { baseRevision: 0, force: true }));
    if (!outcome.ok) return { ok: false, message: `重建项目库失败：${outcome.message}` };
    rawRef.current = null;
    recoveredRef.current = null;
    setIssue(null);
    adoptLibrary(outcome.library);
    applyStack(stackFor(outcome.library, '新建项目'));
    refreshRecoveries();
    return { ok: true, message: '已放弃原数据并建立新的空项目库（原文已存入恢复点）' };
  }, [adoptLibrary, applyStack, refreshRecoveries, setIssue]);

  // ---- 冲突处理 ----
  const mergeDraftIntoLatest = useCallback(async (): Promise<ActionResult> => {
    const storageLike = browserStorage();
    const load = loadLibraryFrom(storageLike);
    if (load.status !== 'ready') {
      return { ok: false, message: load.status === 'empty' ? '存储里的项目库已被移除' : load.message };
    }
    const composition = projectRef.current;
    const { library, projectId } = addProject(load.library, composition);
    const outcome = await withLibraryLock(() =>
      commitLibrary(storageLike, library, { baseRevision: load.library.revision }),
    );
    if (!outcome.ok) return { ok: false, message: `合并未提交：${outcome.message}` };
    adoptLibrary(outcome.library);
    applyStack(stackFor(outcome.library, '合入草稿'));
    refreshRecoveries();
    return { ok: true, message: `本地草稿已作为新项目保存到最新项目库（${getProject(outcome.library, projectId)?.composition.title ?? ''}）` };
  }, [adoptLibrary, applyStack, refreshRecoveries]);

  const reloadLatest = useCallback(async (): Promise<ActionResult> => {
    const load = loadLibraryFrom(browserStorage());
    if (load.status === 'ready') {
      adoptLibrary(load.library);
      applyStack(stackFor(load.library));
      return { ok: true, message: '已重新加载最新项目库，本地未提交的变更已放弃' };
    }
    if (load.status === 'empty') return { ok: false, message: '存储里的项目库已不存在' };
    setIssue({
      kind: load.status === 'invalid' ? 'invalid' : load.status === 'future-version' ? 'future-version' : 'unreadable',
      message: load.message,
      hasRaw: load.raw !== null,
      issues: load.status === 'invalid' ? load.issues : [],
      recoverableCount: load.status === 'invalid' ? load.recovered.projects.length : 0,
    });
    setSaveState('blocked');
    return { ok: false, message: load.message };
  }, [adoptLibrary, applyStack, setIssue]);

  // ---- 恢复点 ----
  const previewRecovery = useCallback((id: string): RecoveryPreviewOutcome => {
    const read = readRecovery(browserStorage(), id);
    if (!read.ok) return { ok: false, message: read.message };
    return {
      ok: true,
      message: `恢复点包含 ${read.library.projects.length} 个项目`,
      preview: {
        id,
        reasonLabel: recoveryReasonLabel(read.meta.reason),
        createdAt: read.meta.createdAt,
        projectCount: read.library.projects.length,
        titles: read.library.projects.slice(0, 5).map((p) => p.composition.title || '未命名作品'),
        revision: read.library.revision,
      },
    };
  }, []);

  const restoreRecovery = useCallback(
    async (id: string): Promise<ActionResult> => {
      const storageLike = browserStorage();
      const read = readRecovery(storageLike, id);
      if (!read.ok) return { ok: false, message: read.message };
      const point = writeRecovery(storageLike, draftRef.current.library, 'before-restore');
      if (!point.ok) return { ok: false, message: `${point.message ?? '建立恢复记录失败'}：已取消恢复` };
      const protectedMode = readIssueRef.current !== null;
      const outcome = await withLibraryLock(() =>
        commitLibrary(storageLike, read.library, { baseRevision: draftRef.current.baseRevision, force: protectedMode }),
      );
      if (!outcome.ok) return { ok: false, message: `恢复未提交：${outcome.message}（现有数据保持不变）` };
      setIssue(null);
      adoptLibrary(outcome.library);
      applyStack(stackFor(outcome.library, '恢复项目库'));
      setImport(null);
      refreshRecoveries();
      return {
        ok: true,
        message: `已恢复 ${recoveryReasonLabel(read.meta.reason)}（${new Date(read.meta.createdAt).toLocaleString('zh-CN')}）的 ${outcome.library.projects.length} 个项目`,
      };
    },
    [adoptLibrary, applyStack, refreshRecoveries, setImport, setIssue],
  );

  const retrySave = useCallback(() => {
    if (readIssueRef.current || conflictRef.current) return;
    setSaveError(null);
    setSaveState('pending');
    scheduleSave(0);
  }, [scheduleSave]);

  const adoptDuration = useCallback(
    (durationSec: number, source: 'measured' | 'manual' = 'manual') => {
      update((p) => adoptReferenceDuration(p, durationSec, source), `采用循环时长 ${durationSec.toFixed(2)}s`);
    },
    [update],
  );

  // ---- 项目库操作 ----
  const createProject = useCallback(() => {
    const library = draftRef.current.library;
    const current = getCurrentProject(library);
    const { library: next } = addProject(
      library,
      emptyComposition({
        versionId: current?.composition.versionId ?? 'SIM_Test',
        ...(current ? { timing: current.composition.timing } : {}),
      }),
    );
    applyStack(stackFor(next, '新建项目'));
    applyChange(next);
    setUndo(null);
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
      // 删除前另存包含最新草稿的恢复点；失败则不改动任何数据
      const point = writeRecovery(browserStorage(), library, 'before-delete');
      if (!point.ok) return { ok: false, message: `${point.message ?? '建立恢复记录失败'}：已取消删除` };
      const next = removeProjectRecord(library, projectId);
      setUndo({ label: `删除「${record.composition.title || '未命名作品'}」`, library });
      if (next.currentProjectId !== library.currentProjectId) applyStack(stackFor(next, '删除项目'));
      applyChange(next);
      refreshRecoveries();
      return { ok: true, message: `已删除「${record.composition.title || '未命名作品'}」，可在项目面板撤销` };
    },
    [applyChange, applyStack, refreshRecoveries, setUndo],
  );

  const duplicateProjectCb = useCallback(
    (projectId: string) => {
      const library = draftRef.current.library;
      const { library: next, projectId: newId } = duplicateProjectRecord(library, projectId);
      if (newId === projectId) return;
      applyStack(stackFor(next, '复制项目'));
      applyChange(next);
      setUndo(null);
    },
    [applyChange, applyStack, setUndo],
  );

  const reorderProjectsCb = useCallback(
    (fromIndex: number, toIndex: number) => {
      const library = draftRef.current.library;
      const next = reorderProjectRecords(library, fromIndex, toIndex);
      if (next === library) return;
      setUndo({ label: '调整项目顺序', library });
      applyChange(next);
    },
    [applyChange, setUndo],
  );

  const renameProject = useCallback(
    (projectId: string, title: string) => {
      const library = draftRef.current.library;
      if (projectId === library.currentProjectId) {
        // 当前项目改名进入作品撤销栈
        update((p) => setTitle(p, title), '改名');
        return;
      }
      const next = renameProjectRecord(library, projectId, title);
      if (next === library) return;
      setUndo({ label: `改名「${title}」`, library });
      applyChange(next);
    },
    [applyChange, setUndo, update],
  );

  const undoLibraryOp = useCallback(() => {
    const undoState = libraryUndoRef.current;
    if (!undoState) return;
    setUndo(null);
    const restored = undoState.library;
    const before = getCurrentProject(draftRef.current.library);
    const after = getCurrentProject(restored);
    if (!before || !after || before.projectId !== after.projectId) {
      applyStack(stackFor(restored));
    }
    applyChange(restored);
  }, [applyChange, applyStack, setUndo]);

  const projects = useMemo<ProjectSummary[]>(
    () =>
      draft.library.projects.map((p) => ({
        projectId: p.projectId,
        title: p.composition.title,
        versionId: p.composition.versionId,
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
      readIssue,
      downloadRawData,
      exportRecoverableProjects,
      rebuildEmptyLibrary,
      conflict,
      mergeDraftIntoLatest,
      reloadLatest,
      importFromFile,
      exportJson,
      exportLibrary,
      libraryImport,
      importLibraryFromFile,
      confirmLibraryImport,
      cancelLibraryImport,
      recoveries,
      refreshRecoveries,
      previewRecovery,
      restoreRecovery,
      adoptDuration,
      createProject,
      openProject,
      deleteProject,
      duplicateProject: duplicateProjectCb,
      reorderProjects: reorderProjectsCb,
      renameProject,
      libraryUndo: libraryUndo ? { label: libraryUndo.label } : null,
      undoLibraryOp,
      storage,
    }),
    [
      project,
      projects,
      draft.library.currentProjectId,
      draft.library.projects.length,
      update,
      commit,
      replace,
      undo,
      redo,
      stack,
      saveState,
      saveError,
      retrySave,
      readIssue,
      downloadRawData,
      exportRecoverableProjects,
      rebuildEmptyLibrary,
      conflict,
      mergeDraftIntoLatest,
      reloadLatest,
      importFromFile,
      exportJson,
      exportLibrary,
      libraryImport,
      importLibraryFromFile,
      confirmLibraryImport,
      cancelLibraryImport,
      recoveries,
      refreshRecoveries,
      previewRecovery,
      restoreRecovery,
      adoptDuration,
      createProject,
      openProject,
      deleteProject,
      duplicateProjectCb,
      reorderProjectsCb,
      renameProject,
      libraryUndo,
      undoLibraryOp,
      storage,
    ],
  );
}

function pickJsonFile(): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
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
