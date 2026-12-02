import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addProject,
  adoptReferenceDuration,
  cloneComposition,
  emptyClip,
  emptyComposition,
  getCurrentProject,
  getProject,
  libraryFromComposition,
  migrateLegacyProject,
  parseComposition,
  parseLibrary,
  removeProject as removeProjectRecord,
  renameProject as renameProjectRecord,
  reorderProjects as reorderProjectRecords,
  duplicateProject as duplicateProjectRecord,
  serializeLibrary,
  serializeComposition,
  setCurrentProject,
  setTitle,
  updateProject,
  type CycleComposition,
  type MigrationReport,
  type ProjectLibrary,
} from '@ic/shared';

/** v2 单作品 key（首次启动迁移源）；v1 数据原样保留，绝不覆盖 */
export const V2_KEY = 'ib-composer:project:v2';
export const V1_KEY = 'ib-composer:project:v1';
/** 项目库 key：多作品的容器 */
export const LIBRARY_KEY = 'ib-composer:library:v1';
const HISTORY_LIMIT = 120;

export type SaveState = 'idle' | 'saving' | 'saved' | 'failed';

export interface ImportOutcome {
  ok: boolean;
  message: string;
  /** 需要用户检查并接受的旧谱迁移报告 */
  migration?: MigrationReport;
}

export interface ProjectSummary {
  projectId: string;
  title: string;
  versionId: string;
  updatedAt: number;
}

/** 首次打开时的示例作品：§8.1 的最小验收安排 A → B → C */
function demoComposition(): CycleComposition {
  const project = emptyComposition({
    title: '示例 · A→B→C',
    versionId: 'SIM_Test',
    timing: { referenceDurationSec: 8, source: 'manual', confirmed: true },
  });

  const a = emptyClip('A', 'demo-a');
  a.repeat = 2;
  a.slots[0]!.iconId = 0;
  a.slots[1]!.iconId = 2;

  const b = emptyClip('B', 'demo-b');
  b.slots[0]!.iconId = 0;
  b.slots[1]!.iconId = 2;
  b.slots[2]!.iconId = 10;
  b.slots[2]!.muteRanges = [{ start: 0, end: 500 }];
  b.slots[0]!.muteRanges = [{ start: 750, end: 1000 }];
  b.focusRanges = [{ start: 500, end: 625, slotIndex: 2 }];

  const c = emptyClip('C', 'demo-c');

  return { ...project, clips: [a, b, c] };
}

function demoLibrary(): ProjectLibrary {
  return libraryFromComposition(demoComposition()).library;
}

interface LoadResult {
  library: ProjectLibrary;
  pendingMigration: MigrationReport | null;
  loadError: string | null;
}

function loadInitial(): LoadResult {
  // 1. 优先读项目库
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(LIBRARY_KEY);
  } catch {
    raw = null;
  }
  if (raw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return {
        library: demoLibrary(),
        pendingMigration: null,
        loadError: `已保存的项目库无法解析（${String(err)}）：原文件保留在 ${LIBRARY_KEY}`,
      };
    }
    const result = parseLibrary(parsed);
    if (result.ok) return { library: result.library, pendingMigration: null, loadError: null };
    return { library: demoLibrary(), pendingMigration: null, loadError: `${result.message}（原文件保留在 ${LIBRARY_KEY}）` };
  }

  // 2. 从旧单作品 key 迁移成项目库的第一个项目
  let single: string | null = null;
  try {
    single = localStorage.getItem(V2_KEY);
  } catch {
    single = null;
  }
  if (single) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(single);
    } catch (err) {
      return { library: demoLibrary(), pendingMigration: null, loadError: `已保存的作品无法解析（${String(err)}）：原文件保留在 ${V2_KEY}` };
    }
    const result = parseComposition(parsedJson);
    if (result.ok) return { library: libraryFromComposition(result.project).library, pendingMigration: null, loadError: null };
    if (result.kind === 'legacy') {
      const report = migrateLegacyProject(parsedJson);
      return { library: libraryFromComposition(report.project).library, pendingMigration: report, loadError: null };
    }
    return { library: demoLibrary(), pendingMigration: null, loadError: `${result.message}（原文件保留在 ${V2_KEY}，未被覆盖）` };
  }

  // 3. v1 旧谱
  let legacy: string | null = null;
  try {
    legacy = localStorage.getItem(V1_KEY);
  } catch {
    legacy = null;
  }
  if (legacy) {
    try {
      const report = migrateLegacyProject(JSON.parse(legacy));
      return { library: libraryFromComposition(report.project).library, pendingMigration: report, loadError: null };
    } catch (err) {
      return { library: demoLibrary(), pendingMigration: null, loadError: `旧谱读取失败：${String(err)}` };
    }
  }

  return { library: demoLibrary(), pendingMigration: null, loadError: null };
}

export interface CycleProjectStore {
  project: CycleComposition;
  /** 项目库列表（当前项目的标题取实时草稿） */
  projects: ProjectSummary[];
  currentProjectId: string | null;
  /** 以「一次用户动作」为粒度记录历史 */
  update: (updater: (project: CycleComposition) => CycleComposition, label?: string) => void;
  commit: (next: CycleComposition, label: string) => void;
  replace: (next: CycleComposition, options?: { record?: boolean }) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  lastLabel: string | null;
  saveState: SaveState;
  saveError: string | null;
  pendingMigration: MigrationReport | null;
  acceptMigration: () => void;
  dismissMigration: () => void;
  loadError: string | null;
  clearLoadError: () => void;
  importFromFile: () => Promise<ImportOutcome>;
  exportJson: () => void;
  /** 采用实测/手填的循环时长（保留区间相对位置） */
  adoptDuration: (durationSec: number, source?: 'measured' | 'manual') => void;
  /** 项目库操作 */
  createProject: () => void;
  openProject: (projectId: string) => void;
  deleteProject: (projectId: string) => void;
  duplicateProject: (projectId: string) => void;
  reorderProjects: (fromIndex: number, toIndex: number) => void;
  renameProject: (projectId: string, title: string) => void;
}

export function useCycleProject(): CycleProjectStore {
  const [initial] = useState<LoadResult>(loadInitial);
  const [library, setLibrary] = useState<ProjectLibrary>(initial.library);
  const [stack, setStack] = useState<{ items: CycleComposition[]; index: number; labels: string[] }>(() => {
    const current = getCurrentProject(initial.library);
    return { items: [current?.composition ?? emptyComposition()], index: 0, labels: ['初始'] };
  });
  const [pendingMigration, setPendingMigration] = useState<MigrationReport | null>(initial.pendingMigration);
  const [loadError, setLoadError] = useState<string | null>(initial.loadError);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);

  const project = stack.items[stack.index] ?? emptyComposition();

  // 供事件回调读取最新值，避免嵌套 setState
  const libraryRef = useRef(library);
  libraryRef.current = library;
  const projectRef = useRef(project);
  projectRef.current = project;

  const commit = useCallback((next: CycleComposition, label: string) => {
    setStack((prev) => {
      const current = prev.items[prev.index];
      if (current && JSON.stringify(current) === JSON.stringify(next)) return prev;
      const items = [...prev.items.slice(0, prev.index + 1), next].slice(-HISTORY_LIMIT);
      const labels = [...prev.labels.slice(0, prev.index + 1), label].slice(-HISTORY_LIMIT);
      return { items, index: items.length - 1, labels };
    });
  }, []);

  const update = useCallback(
    (updater: (project: CycleComposition) => CycleComposition, label = '编辑') => {
      setStack((prev) => {
        const current = prev.items[prev.index];
        if (!current) return prev;
        const next = updater(current);
        if (JSON.stringify(current) === JSON.stringify(next)) return prev;
        const items = [...prev.items.slice(0, prev.index + 1), next].slice(-HISTORY_LIMIT);
        const labels = [...prev.labels.slice(0, prev.index + 1), label].slice(-HISTORY_LIMIT);
        return { items, index: items.length - 1, labels };
      });
    },
    [],
  );

  const replace = useCallback(
    (next: CycleComposition, options?: { record?: boolean }) => {
      if (options?.record === false) {
        setStack((prev) => {
          const items = [...prev.items];
          items[prev.index] = next;
          return { ...prev, items };
        });
        return;
      }
      commit(cloneComposition(next), '替换作品');
    },
    [commit],
  );

  const undo = useCallback(() => {
    setStack((prev) => (prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev));
  }, []);
  const redo = useCallback(() => {
    setStack((prev) => (prev.index < prev.items.length - 1 ? { ...prev, index: prev.index + 1 } : prev));
  }, []);

  // 切换项目前，把当前编辑写回库
  const syncCurrent = useCallback((lib: ProjectLibrary): ProjectLibrary => {
    const currentId = lib.currentProjectId;
    return currentId ? updateProject(lib, currentId, projectRef.current) : lib;
  }, []);

  // ---- 自动保存：迁移未确认前不落盘，避免覆盖旧备份 ----
  const timer = useRef<number | null>(null);
  useEffect(() => {
    if (pendingMigration) {
      setSaveState('idle');
      return;
    }
    setSaveState('saving');
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const lib = libraryRef.current;
      const currentId = lib.currentProjectId;
      if (!currentId) {
        setSaveState('idle');
        return;
      }
      const next = updateProject(lib, currentId, projectRef.current);
      try {
        localStorage.setItem(LIBRARY_KEY, serializeLibrary(next));
        setSaveState('saved');
        setSaveError(null);
      } catch (err) {
        setSaveState('failed');
        setSaveError(`保存失败：${String(err)}（草稿仍在内存里，请用「导出 JSON」备份）`);
      }
      setLibrary(next);
    }, 400);
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, [project, pendingMigration]);

  const acceptMigration = useCallback(() => {
    const report = pendingMigration;
    setPendingMigration(null);
    setLoadError(null);
    if (!report) return;
    // 旧谱作为新项目入库，而不是替换当前草稿
    const { library: withProject, projectId } = addProject(libraryRef.current, report.project);
    setLibrary(withProject);
    setStack({ items: [getProject(withProject, projectId)!.composition], index: 0, labels: ['接受迁移'] });
    try {
      localStorage.setItem(LIBRARY_KEY, serializeLibrary(withProject));
      setSaveState('saved');
    } catch (err) {
      setSaveState('failed');
      setSaveError(`保存失败：${String(err)}（草稿仍在内存里，请用「导出 JSON」备份）`);
    }
  }, [pendingMigration]);

  const dismissMigration = useCallback(() => {
    setPendingMigration(null);
    // 放弃后回到一份空项目：旧数据仍留在旧 key，绝不把「未接受的迁移预览」当作项目落盘
    const empty = emptyComposition();
    const { library: fresh, projectId } = addProject(
      { schemaVersion: 1, projects: [], currentProjectId: null },
      empty,
    );
    setLibrary(fresh);
    setStack({ items: [getProject(fresh, projectId)!.composition], index: 0, labels: ['初始'] });
    setLoadError('已放弃旧谱迁移：旧数据仍保留在旧 key，可随时重新导入');
  }, []);

  const exportJson = useCallback(() => {
    const blob = new Blob([serializeComposition(project)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.title.replace(/[\\/:*?"<>|]/g, '_') || 'composition'}.v2.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  }, [project]);

  const importFromFile = useCallback(async (): Promise<ImportOutcome> => {
    const file = await pickJsonFile();
    if (!file) return { ok: false, message: '没有选择文件' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text);
    } catch (err) {
      return { ok: false, message: `导入失败：不是合法 JSON（${String(err)}）` };
    }
    const result = parseComposition(parsed);
    if (result.ok) {
      // 导入作为新项目入库，不替换当前草稿
      const { library: withProject, projectId } = addProject(libraryRef.current, result.project);
      setLibrary(withProject);
      setStack({ items: [getProject(withProject, projectId)!.composition], index: 0, labels: ['导入作品'] });
      return { ok: true, message: `已导入「${result.project.title}」` };
    }
    if (result.kind === 'legacy') {
      const report = migrateLegacyProject(parsed);
      setPendingMigration(report);
      return {
        ok: false,
        message: report.blocking
          ? `旧谱有 ${report.issues.filter((i) => i.severity === 'error').length} 个阻塞项，请检查迁移报告`
          : '旧谱可无冲突迁移，请确认后接受',
        migration: report,
      };
    }
    return { ok: false, message: result.message };
  }, []);

  const adoptDuration = useCallback(
    (durationSec: number, source: 'measured' | 'manual' = 'manual') => {
      update((p) => adoptReferenceDuration(p, durationSec, source), `采用循环时长 ${durationSec.toFixed(2)}s`);
    },
    [update],
  );

  // ---- 项目库操作 ----
  const createProject = useCallback(() => {
    const synced = syncCurrent(libraryRef.current);
    const next = addProject(synced, emptyComposition({ versionId: projectRef.current.versionId, timing: projectRef.current.timing }));
    setLibrary(next.library);
    setStack({ items: [getProject(next.library, next.projectId)!.composition], index: 0, labels: ['新建项目'] });
  }, [syncCurrent]);

  const openProject = useCallback(
    (projectId: string) => {
      if (projectId === libraryRef.current.currentProjectId) return;
      const synced = syncCurrent(libraryRef.current);
      const target = getProject(synced, projectId);
      if (!target) return;
      setLibrary(setCurrentProject(synced, projectId));
      setStack({ items: [target.composition], index: 0, labels: ['打开项目'] });
    },
    [syncCurrent],
  );

  const deleteProject = useCallback((projectId: string) => {
    const lib = libraryRef.current;
    const synced = lib.currentProjectId && lib.currentProjectId !== projectId ? syncCurrent(lib) : lib;
    const next = removeProjectRecord(synced, projectId);
    setLibrary(next);
    if (next.currentProjectId !== lib.currentProjectId) {
      const target = getCurrentProject(next);
      setStack({ items: [target?.composition ?? emptyComposition()], index: 0, labels: ['删除项目'] });
    }
  }, [syncCurrent]);

  const duplicateProjectCb = useCallback((projectId: string) => {
    const synced = syncCurrent(libraryRef.current);
    const { library: next, projectId: newId } = duplicateProjectRecord(synced, projectId);
    if (newId === projectId) return;
    setLibrary(next);
    setStack({ items: [getProject(next, newId)!.composition], index: 0, labels: ['复制项目'] });
  }, [syncCurrent]);

  const reorderProjectsCb = useCallback((fromIndex: number, toIndex: number) => {
    setLibrary((prev) => reorderProjectRecords(prev, fromIndex, toIndex));
  }, []);

  const renameProject = useCallback(
    (projectId: string, title: string) => {
      if (projectId === libraryRef.current.currentProjectId) {
        update((p) => setTitle(p, title), '改名');
        return;
      }
      setLibrary((prev) => renameProjectRecord(prev, projectId, title));
    },
    [update],
  );

  const projects = useMemo<ProjectSummary[]>(() => {
    return library.projects.map((p) => {
      const isCurrent = p.projectId === library.currentProjectId;
      const composition = isCurrent ? project : p.composition;
      return {
        projectId: p.projectId,
        title: composition.title,
        versionId: composition.versionId,
        updatedAt: p.updatedAt,
      };
    });
  }, [library, project]);

  return useMemo(
    () => ({
      project,
      projects,
      currentProjectId: library.currentProjectId,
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
      pendingMigration,
      acceptMigration,
      dismissMigration,
      loadError,
      clearLoadError: () => setLoadError(null),
      importFromFile,
      exportJson,
      adoptDuration,
      createProject,
      openProject,
      deleteProject,
      duplicateProject: duplicateProjectCb,
      reorderProjects: reorderProjectsCb,
      renameProject,
    }),
    [
      project,
      projects,
      library.currentProjectId,
      update,
      commit,
      replace,
      undo,
      redo,
      stack,
      saveState,
      saveError,
      pendingMigration,
      acceptMigration,
      dismissMigration,
      loadError,
      importFromFile,
      exportJson,
      adoptDuration,
      createProject,
      openProject,
      deleteProject,
      duplicateProjectCb,
      reorderProjectsCb,
      renameProject,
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
