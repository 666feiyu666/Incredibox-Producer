import {
  sameCompositionContent,
  serializeComposition,
  type CheckpointReason,
  type CommitRequest,
  type LibrarySnapshotResponse,
  type ProjectLibrary,
} from '@ic/shared';
import { draftLibrary, type DraftRecord } from '../draft-store.ts';
import type { DraftDiff, LibraryLocation } from './types.ts';

export interface DraftState {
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

export function newDraft(libraryId: string, library: ProjectLibrary, seq = 0): DraftState {
  return { library, libraryId, baseRevision: library.revision, seq, savedSeq: 0, pendingCheckpoint: null };
}

export function editDraft(state: DraftState, library: ProjectLibrary, checkpoint?: CheckpointReason): DraftState {
  if (library === state.library && !checkpoint) return state;
  return {
    ...state,
    library,
    seq: state.seq + 1,
    pendingCheckpoint: checkpoint ?? state.pendingCheckpoint,
  };
}

export function locationFor(
  { libraryId, root, revision }: Pick<LibraryLocation, 'root' | 'libraryId' | 'revision'>,
  label = '项目目录',
): LibraryLocation {
  return { kind: 'directory', libraryId, root, revision, label };
}

/** 清单快照 → 内存库（作品内容以清单指定的版本为准） */
export function libraryFromSnapshot(snapshot: LibrarySnapshotResponse): ProjectLibrary {
  return {
    schemaVersion: 1,
    revision: snapshot.revision,
    currentProjectId: snapshot.currentProjectId,
    projects: snapshot.projects.map((project) => ({
      projectId: project.projectId,
      composition: project.composition,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    })),
  };
}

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

/** 先比较内容，再看基准修订。提交成功但来不及清掉的草稿不应造成冲突。 */
export function restoreDraft(record: DraftRecord | null, directory: ProjectLibrary) {
  if (!record || record.localRevision <= 0) return null;
  const local = draftLibrary(record);
  if (libraryContentEquals(local, directory)) return null;
  return {
    draft: newDraft(record.libraryId, local, record.localRevision),
    conflictDiff: record.baseRevision === directory.revision ? null : diffLibraries(local, directory),
  };
}

export function savedContent(library: ProjectLibrary): Map<string, string> {
  return new Map(library.projects.map(p => [p.projectId, serializeComposition(p.composition)]));
}

/** 常规提交复用已确认的正文。退出补写和合入最新库没有可复用的基准，发送全量内容。 */
export function commitRequest(
  draft: DraftState,
  operationId: string,
  saved?: ReadonlyMap<string, string>,
): CommitRequest {
  return {
    libraryId: draft.libraryId,
    baseRevision: draft.baseRevision,
    operationId,
    currentProjectId: draft.library.currentProjectId,
    projects: draft.library.projects.map(({ projectId, composition }) =>
      saved && saved.get(projectId) === serializeComposition(composition)
        ? { projectId }
        : { projectId, composition },
    ),
    ...(draft.pendingCheckpoint ? { checkpoint: draft.pendingCheckpoint } : {}),
  };
}

export function advanceRevision(state: DraftState, revision: number): DraftState {
  return { ...state, library: { ...state.library, revision }, baseRevision: revision };
}

/** 回执只确认发出时的草稿。若期间又有编辑，保留最新的作品、序号和待写恢复点。 */
export function acknowledgeDraft(current: DraftState, submitted: DraftState, revision = current.baseRevision) {
  const next = advanceRevision(current, revision);
  return current.seq === submitted.seq ? { ...next, savedSeq: submitted.seq, pendingCheckpoint: null } : next;
}
