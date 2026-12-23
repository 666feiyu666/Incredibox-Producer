import { describe, expect, it } from 'vitest';
import {
  emptyComposition,
  getCurrentProject,
  removeProject,
  renameProject,
  reorderProjects,
  serializeComposition,
  serializeLibrary,
  type ProjectLibrary,
} from '@ic/shared';
import { libraryToDraft, type DraftRecord } from '../src/app/draft-store.ts';
import {
  acknowledgeDraft,
  commitRequest,
  editDraft,
  newDraft,
  restoreDraft,
  savedContent,
} from '../src/app/project/draft.ts';
import { appendImport } from '../src/app/project/files.ts';
import { historyFor, pushEdit, stepHistory, syncHistory } from '../src/app/project/history.ts';

function library(...ids: string[]): ProjectLibrary {
  return {
    schemaVersion: 1,
    revision: 3,
    currentProjectId: ids[0] ?? null,
    projects: ids.map(projectId => ({
      projectId,
      composition: emptyComposition({ title: projectId }),
      createdAt: 1,
      updatedAt: 2,
    })),
  };
}

function record(local: ProjectLibrary): DraftRecord {
  return {
    key: 'lib:session',
    updatedAt: 10,
    ...libraryToDraft(local, { libraryId: 'lib', sessionId: 'session', baseRevision: 3, localRevision: 2 }),
  };
}

describe('编辑历史', () => {
  it('重复编辑不占记录，撤销后新编辑切断重做分支，记录和标签一起限长', () => {
    let history = historyFor(library('A'));
    for (let i = 1; i <= 125; i++) {
      history = pushEdit(history, emptyComposition({ title: String(i) }), '修改 ' + i);
    }
    expect(history.entries).toHaveLength(120);
    expect(history.entries[0]).toMatchObject({ label: '修改 6', composition: { title: '6' } });
    const back = stepHistory(history, -1);
    expect(pushEdit(back, emptyComposition({ title: '124' }), '重复')).toBe(back);
    const branch = pushEdit(back, emptyComposition({ title: '分支' }), '新编辑');
    expect(stepHistory(branch, 1)).toBe(branch);
    expect(branch.entries.at(-1)?.label).toBe('新编辑');
  });

  it('改名覆盖撤销和重做两侧的标题，删除其他工程保留当前历史', () => {
    const first = library('A', 'B');
    const edited = pushEdit(historyFor(first), emptyComposition({ title: 'A', versionId: 'V1' }), '换版本');
    const renamed = renameProject(first, 'A', '新名');
    const history = syncHistory(stepHistory(edited, -1), first, renamed);
    expect(history.entries.map(entry => entry.composition.title)).toEqual(['新名', '新名']);
    expect(syncHistory(history, renamed, removeProject(renamed, 'B'))).toBe(history);
    const switched = syncHistory(history, renamed, removeProject(renamed, 'A'));
    expect(switched.entries.map(entry => entry.composition.title)).toEqual(['B']);
  });
});

describe('草稿恢复和提交', () => {
  it('已提交的草稿忽略时间和修订差异，顺序或当前项目变化仍待保存', () => {
    const directory = library('A', 'B');
    const committed = { ...directory, revision: 4, projects: directory.projects.map(p => ({ ...p, updatedAt: 99 })) };
    expect(restoreDraft(record(directory), committed)).toBeNull();
    for (const local of [reorderProjects(directory, 1, 0), { ...directory, currentProjectId: 'B' }]) {
      const result = restoreDraft(record(local), directory);
      expect(result?.draft).toMatchObject({ library: local, baseRevision: 3, seq: 2, savedSeq: 0 });
      expect(result?.conflictDiff).toBeNull();
    }
  });

  it('目录前进时按标识区分改名、新增、移除和未修改工程', () => {
    const local = renameProject(library('A', 'B', 'C'), 'A', '新名');
    const directory = { ...library('B', 'A', 'D'), revision: 4 };
    const result = restoreDraft(record(local), directory);
    expect(result?.conflictDiff).toEqual({ added: ['C'], removed: ['D'], changed: ['新名'], sameCount: 1 });
    expect(result?.draft.baseRevision).toBe(3);
  });

  it('普通提交复用未改正文，退出补写发送完整作品，保留删除前恢复点', () => {
    const directory = library('A', 'B', 'C');
    const deleted = editDraft(newDraft('lib', directory), removeProject(directory, 'C'), 'before-delete');
    const edited = editDraft(deleted, renameProject(deleted.library, 'A', '新名'));
    const request = commitRequest(edited, 'op', savedContent(directory));
    expect(request.checkpoint).toBe('before-delete');
    expect(request.projects).toEqual([
      { projectId: 'A', composition: getCurrentProject(edited.library)!.composition },
      { projectId: 'B' },
    ]);
    expect(commitRequest(edited, 'flush').projects.every(p => p.composition)).toBe(true);
  });

  it('旧回执只更新基准，保留提交期间的新编辑和恢复点，最新回执才清理', () => {
    const submitted = newDraft('lib', library('A', 'B'), 1);
    const latest = editDraft(submitted, removeProject(submitted.library, 'B'), 'before-delete');
    const pending = acknowledgeDraft(latest, submitted, 4);
    expect(pending).toMatchObject({ seq: 2, savedSeq: 0, baseRevision: 4, pendingCheckpoint: 'before-delete' });
    expect(pending.library.projects.map(p => p.projectId)).toEqual(['A']);
    const saved = acknowledgeDraft(pending, pending, 5);
    expect(saved).toMatchObject({ seq: 2, savedSeq: 2, baseRevision: 5, pendingCheckpoint: null });
    expect(saved.library.revision).toBe(5);
  });
});

describe('工程文件导入', () => {
  it('单作品和旧库导入都分配新标识并保持原库不变', () => {
    const target = library('A');
    const source = library('A', 'B');
    const files = [serializeComposition(emptyComposition({ title: 'A' })), serializeLibrary(source)];
    for (const text of files) {
      const result = appendImport(target, { name: '作品.json', text });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(result.library.currentProjectId).not.toBe('A');
      expect(getCurrentProject(result.library)?.composition.title).toBe('A');
    }
    expect(target).toEqual(library('A'));
  });

  it('部分损坏的旧库不能只追加通过校验的工程', () => {
    const target = library('A');
    const source = library('B', 'C');
    source.projects[1]!.projectId = 'B';
    const result = appendImport(target, { name: '损坏.json', text: serializeLibrary(source) });
    expect(result.ok).toBe(false);
    expect(target).toEqual(library('A'));
  });
});
