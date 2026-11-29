import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  adoptReferenceDuration,
  cloneComposition,
  emptyClip,
  emptyComposition,
  migrateLegacyProject,
  parseComposition,
  serializeComposition,
  type CycleComposition,
  type MigrationReport,
} from '@ic/shared';

/** v2 作品 key；v1 数据原样保留，绝不覆盖 */
export const V2_KEY = 'ib-composer:project:v2';
export const V1_KEY = 'ib-composer:project:v1';
const HISTORY_LIMIT = 120;

export type SaveState = 'idle' | 'saving' | 'saved' | 'failed';

export interface ImportOutcome {
  ok: boolean;
  message: string;
  /** 需要用户检查并接受的旧谱迁移报告 */
  migration?: MigrationReport;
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

interface LoadResult {
  project: CycleComposition;
  pendingMigration: MigrationReport | null;
  loadError: string | null;
}

function loadInitial(): LoadResult {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(V2_KEY);
  } catch {
    raw = null;
  }
  if (raw) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      // 损坏的 JSON：不覆盖原文件，也不退回空作品
      return {
        project: demoComposition(),
        pendingMigration: null,
        loadError: `已保存的作品无法解析（${String(err)}）：原文件保留在 ${V2_KEY}`,
      };
    }
    const result = parseComposition(parsedJson);
    if (result.ok) return { project: result.project, pendingMigration: null, loadError: null };
    if (result.kind === 'legacy') {
      const report = migrateLegacyProject(parsedJson);
      return { project: report.project, pendingMigration: report, loadError: null };
    }
    return {
      project: demoComposition(),
      pendingMigration: null,
      loadError: `${result.message}（原文件保留在 ${V2_KEY}，未被覆盖）`,
    };
  }

  let legacy: string | null = null;
  try {
    legacy = localStorage.getItem(V1_KEY);
  } catch {
    legacy = null;
  }
  if (legacy) {
    try {
      const report = migrateLegacyProject(JSON.parse(legacy));
      return { project: report.project, pendingMigration: report, loadError: null };
    } catch (err) {
      return { project: demoComposition(), pendingMigration: null, loadError: `旧谱读取失败：${String(err)}` };
    }
  }

  return { project: demoComposition(), pendingMigration: null, loadError: null };
}

export interface CycleProjectStore {
  project: CycleComposition;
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
}

export function useCycleProject(): CycleProjectStore {
  const [initial] = useState<LoadResult>(loadInitial);
  const [stack, setStack] = useState<{ items: CycleComposition[]; index: number; labels: string[] }>(() => ({
    items: [initial.project],
    index: 0,
    labels: ['初始'],
  }));
  const [pendingMigration, setPendingMigration] = useState<MigrationReport | null>(initial.pendingMigration);
  const [loadError, setLoadError] = useState<string | null>(initial.loadError);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);

  const project = stack.items[stack.index] ?? emptyComposition();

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
      try {
        localStorage.setItem(V2_KEY, serializeComposition(project));
        setSaveState('saved');
        setSaveError(null);
      } catch (err) {
        // 写入失败绝不宣称已保存：保留内存草稿，界面提供 JSON 导出
        setSaveState('failed');
        setSaveError(`保存失败：${String(err)}（草稿仍在内存里，请用「导出 JSON」备份）`);
      }
    }, 400);
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, [project, pendingMigration]);

  const acceptMigration = useCallback(() => {
    setPendingMigration(null);
    setLoadError(null);
    try {
      localStorage.setItem(V2_KEY, serializeComposition(project));
      setSaveState('saved');
    } catch (err) {
      setSaveState('failed');
      setSaveError(`保存失败：${String(err)}（草稿仍在内存里，请用「导出 JSON」备份）`);
    }
  }, [project]);

  const dismissMigration = useCallback(() => {
    setPendingMigration(null);
    // 放弃后回到一份空作品：旧数据仍留在 v1 键，绝不把「未接受的迁移预览」当作作品落盘
    setStack({ items: [emptyComposition()], index: 0, labels: ['初始'] });
    setLoadError('已放弃旧谱迁移：旧数据仍保留在 ib-composer:project:v1，可随时重新导入');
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
      commit(result.project, '导入作品');
      return { ok: true, message: `已导入「${result.project.title}」` };
    }
    if (result.kind === 'legacy') {
      const report = migrateLegacyProject(parsed);
      setPendingMigration(report);
      // 预览也要进入草稿，否则「接受迁移」会保存成当前草稿而不是迁移结果
      setStack({ items: [report.project], index: 0, labels: ['初始'] });
      return {
        ok: false,
        message: report.blocking
          ? `旧谱有 ${report.issues.filter((i) => i.severity === 'error').length} 个阻塞项，请检查迁移报告`
          : '旧谱可无冲突迁移，请确认后接受',
        migration: report,
      };
    }
    return { ok: false, message: result.message };
  }, [commit]);

  const adoptDuration = useCallback(
    (durationSec: number, source: 'measured' | 'manual' = 'manual') => {
      update((p) => adoptReferenceDuration(p, durationSec, source), `采用循环时长 ${durationSec.toFixed(2)}s`);
    },
    [update],
  );

  return useMemo(
    () => ({
      project,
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
    }),
    [
      project,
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
