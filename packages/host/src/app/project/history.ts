import { getCurrentProject, sameCompositionContent, type CycleComposition, type ProjectLibrary } from '@ic/shared';

const HISTORY_LIMIT = 120;

export interface EditHistory {
  entries: { composition: CycleComposition; label: string }[];
  index: number;
}

export function historyFor(library: ProjectLibrary, label = '打开项目'): EditHistory {
  const current = getCurrentProject(library);
  return { entries: current ? [{ composition: current.composition, label }] : [], index: 0 };
}

export function pushEdit(history: EditHistory, composition: CycleComposition, label: string): EditHistory {
  const { entries, index } = history;
  const current = entries[index];
  if (current && sameCompositionContent(current.composition, composition)) return history;
  const next = [...entries.slice(0, index + 1), { composition, label }].slice(-HISTORY_LIMIT);
  return { entries: next, index: next.length - 1 };
}

export function stepHistory(history: EditHistory, direction: -1 | 1): EditHistory {
  const index = history.index + direction;
  return history.entries[index] ? { ...history, index } : history;
}

/** 库级撤销和片段撤销相互独立。工程改名后，同步更新历史，避免撤销片段时改回旧名。 */
export function syncHistory(
  history: EditHistory,
  previous: ProjectLibrary,
  next: ProjectLibrary,
  label?: string,
): EditHistory {
  const before = getCurrentProject(previous);
  const after = getCurrentProject(next);
  if (before?.projectId !== after?.projectId) return historyFor(next, label);
  if (!after || before?.composition.title === after.composition.title) return history;
  const title = after.composition.title;
  return {
    ...history,
    entries: history.entries.map(entry => ({ ...entry, composition: { ...entry.composition, title } })),
  };
}
