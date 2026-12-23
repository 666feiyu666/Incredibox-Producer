import { useCallback, useMemo } from 'react';
import {
  addProject,
  adoptReferenceDuration,
  cloneComposition,
  duplicateProject,
  emptyComposition,
  getCurrentProject,
  getProject,
  removeProject,
  renameProject,
  reorderProjects,
  setCurrentProject,
  updateProject,
  type CheckpointReason,
  type CycleComposition,
  type ProjectLibrary,
} from '@ic/shared';
import type { DraftState } from './draft.ts';
import { appendImport, exportLibrary, exportProject, pickJsonFile } from './files.ts';
import { historyFor, pushEdit, stepHistory, syncHistory, type EditHistory } from './history.ts';
import { needsRepair, type ActionResult, type CycleProjectStore, type LibraryAvailability } from './types.ts';
import { useCurrentState, type Current } from './useCurrentState.ts';

interface LibraryUndo {
  label: string;
  revert: (latest: ProjectLibrary) => ProjectLibrary;
}

/** 作品历史和最近一次库操作各自撤销，不保存另一份工程库。每个命令通过 applyChange 最多提交一次变更。 */
export function useProjectActions(
  draft: Current<DraftState>,
  availability: Current<LibraryAvailability | null>,
  applyChange: (library: ProjectLibrary, checkpoint?: CheckpointReason) => void,
) {
  const [history, historyRef, setHistory] = useCurrentState<EditHistory>({ entries: [], index: 0 });
  const [libraryUndo, undoRef, setUndo] = useCurrentState<LibraryUndo | null>(null);

  const resetHistory = useCallback((library: ProjectLibrary, label?: string, keepUndo = false) => {
    setHistory(historyFor(library, label));
    if (!keepUndo) setUndo(null);
  }, [setHistory, setUndo]);

  const actions = useMemo(() => {
    function edit(content: CycleComposition, label: string, record = true) {
      const { library } = draft.current;
      if (!library.currentProjectId) return;
      // updateProject 统一处理归一化、内容相同和项目不存在的情况。
      const next = updateProject(library, library.currentProjectId, content);
      if (next === library) return;
      if (record) setHistory(pushEdit(historyRef.current, getCurrentProject(next)!.composition, label));
      applyChange(next);
    }

    const update: CycleProjectStore['update'] = (updater, label = '编辑') => {
      const current = getCurrentProject(draft.current.library);
      if (current) edit(updater(current.composition), label);
    };

    function move(direction: -1 | 1) {
      const next = stepHistory(historyRef.current, direction);
      if (next === historyRef.current) return;
      setHistory(next);
      const entry = next.entries[next.index]!;
      edit(entry.composition, entry.label, false);
    }

    function append(next: ProjectLibrary, label: string) {
      resetHistory(next, label);
      applyChange(next);
    }

    function editLibrary(next: ProjectLibrary, undo: LibraryUndo | null, checkpoint?: CheckpointReason) {
      const label = checkpoint === 'before-delete' ? '删除项目' : undefined;
      setHistory(syncHistory(historyRef.current, draft.current.library, next, label));
      setUndo(undo);
      applyChange(next, checkpoint);
    }

    return {
      update,
      commit: (next: CycleComposition, label: string) => edit(cloneComposition(next), label),
      replace: (next: CycleComposition, options?: { record?: boolean }) =>
        edit(cloneComposition(next), '替换作品', options?.record !== false),
      undo: () => move(-1),
      redo: () => move(1),
      adoptDuration(durationSec: number, source: 'measured' | 'manual' = 'manual') {
        update(p => adoptReferenceDuration(p, durationSec, source), `采用循环时长 ${durationSec.toFixed(2)}s`);
      },

      exportProject: (id: string) => exportProject(draft.current.library, id),
      exportJson: () => exportProject(draft.current.library, draft.current.library.currentProjectId),
      exportLibrary: () => exportLibrary(draft.current.library),
      async importFromFile(): Promise<ActionResult | null> {
        const { libraryId } = draft.current;
        const file = await pickJsonFile();
        if (!file) return null;
        // 等待文件选择时可能换库、进入恢复流程，或有新编辑。只向同一库的最新状态追加。
        const blocked = availability.current && needsRepair(availability.current);
        if (!libraryId || draft.current.libraryId !== libraryId || blocked) {
          return { ok: false, message: '工程库已切换，请重新导入' };
        }
        const result = appendImport(draft.current.library, file);
        if (result.ok) append(result.library, '导入工程');
        return { ok: result.ok, message: result.message };
      },

      createProject(gameVersionId?: string, title?: string) {
        const { library } = draft.current;
        const current = getCurrentProject(library)?.composition;
        const versionId = gameVersionId ?? current?.versionId ?? 'SIM_Test';
        const composition = emptyComposition({
          versionId,
          ...(title?.trim() ? { title: title.trim() } : {}),
          ...(current?.versionId === versionId ? { timing: current.timing } : {}),
        });
        const added = addProject(library, composition);
        append(added.library, '新建项目');
        return added.projectId;
      },

      openProject(projectId: string) {
        const { library } = draft.current;
        if (projectId === library.currentProjectId) return;
        const next = setCurrentProject(library, projectId);
        if (next === library) return;
        resetHistory(next, '打开项目', true);
        applyChange(next);
      },

      deleteProject(projectId: string): ActionResult {
        const { library } = draft.current;
        const record = getProject(library, projectId);
        if (!record) return { ok: false, message: '项目不存在' };
        const index = library.projects.indexOf(record);
        const label = `删除「${record.composition.title || '未命名作品'}」`;
        editLibrary(removeProject(library, projectId), {
          label,
          revert: latest => {
            if (getProject(latest, projectId)) return latest;
            const projects = [...latest.projects];
            projects.splice(index, 0, record);
            return { ...latest, projects, currentProjectId: latest.currentProjectId ?? projectId };
          },
        }, 'before-delete');
        return { ok: true, message: `已${label}，可撤销` };
      },

      duplicateProject(projectId: string) {
        const { library } = draft.current;
        const { library: next, projectId: newId } = duplicateProject(library, projectId);
        if (newId === projectId) return;
        const name = getProject(library, projectId)!.composition.title || '未命名作品';
        const titles = new Set(library.projects.map(p => p.composition.title));
        let title = name + ' 副本';
        for (let n = 2; titles.has(title); n++) title = name + ' 副本 ' + n;
        append(renameProject(next, newId, title), '复制项目');
      },

      reorderProjects(fromIndex: number, toIndex: number) {
        const { library } = draft.current;
        const next = reorderProjects(library, fromIndex, toIndex);
        if (next === library) return;
        const moved = library.projects[fromIndex]!.projectId;
        editLibrary(next, {
          label: '调整工程顺序',
          revert: latest => reorderProjects(latest, latest.projects.findIndex(p => p.projectId === moved), fromIndex),
        });
      },

      renameProject(projectId: string, title: string) {
        const { library } = draft.current;
        const previous = getProject(library, projectId)?.composition.title;
        const trimmed = title.trim();
        if (!trimmed || previous === undefined || previous === trimmed) return;
        editLibrary(renameProject(library, projectId, trimmed), {
          label: `改名为「${trimmed}」`,
          revert: latest => renameProject(latest, projectId, previous),
        });
      },

      undoLibraryOp() {
        const op = undoRef.current;
        if (op) editLibrary(op.revert(draft.current.library), null);
      },
    };
  }, [applyChange, availability, draft, historyRef, resetHistory, setHistory, setUndo, undoRef]);

  return { actions, history, libraryUndo, resetHistory };
}
