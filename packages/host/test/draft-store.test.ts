import { describe, expect, it } from 'vitest';
import { emptyClip, emptyComposition, type ProjectLibrary } from '../../shared/src/index.ts';
import { createDraftStore, currentSessionId, draftKey, draftLibrary, libraryToDraft } from '../src/app/draft-store.ts';

function composition(title: string) {
  const clip = emptyClip('A', `clip-${title}`);
  clip.slots[0]!.mode = 'set';
  clip.slots[0]!.iconId = 0;
  return emptyComposition({ title, versionId: 'SIM_Test', clips: [clip] });
}

function library(): ProjectLibrary {
  return {
    schemaVersion: 1,
    revision: 7,
    currentProjectId: 'p2',
    projects: [
      { projectId: 'p1', composition: composition('甲'), createdAt: 1, updatedAt: 2 },
      { projectId: 'p2', composition: composition('乙'), createdAt: 3, updatedAt: 4 },
    ],
  };
}

describe('草稿记录', () => {
  it('草稿 key 按库与会话隔离', () => {
    expect(draftKey('lib-1', 'sess-a')).toBe('lib-1:sess-a');
    expect(draftKey('lib-1', 'sess-a')).not.toBe(draftKey('lib-1', 'sess-b'));
  });

  it('落盘保留项目顺序、当前指针与修订基准', () => {
    const draft = libraryToDraft(library(), {
      libraryId: 'lib-1',
      sessionId: 'sess-a',
      baseRevision: 7,
      localRevision: 3,
    });
    expect(draft.baseRevision).toBe(7);
    expect(draft.localRevision).toBe(3);
    expect(draft.currentProjectId).toBe('p2');
    expect(draft.projects.map((project) => project.projectId)).toEqual(['p1', 'p2']);
    expect(draft.projects[1]!.composition.title).toBe('乙');
    expect(draft.projects[1]!.composition.clips).toHaveLength(1);
  });

  it('草稿可以还原成内存库（修订取基准修订）', () => {
    const draft = libraryToDraft(library(), {
      libraryId: 'lib-1',
      sessionId: 'sess-a',
      baseRevision: 7,
      localRevision: 3,
    });
    const restored = draftLibrary({
      ...draft,
      key: draftKey('lib-1', 'sess-a'),
      updatedAt: 100,
    });
    expect(restored.revision).toBe(7);
    expect(restored.currentProjectId).toBe('p2');
    expect(restored.projects.map((project) => project.composition.title)).toEqual(['甲', '乙']);
  });

  it('空库草稿也是合法记录', () => {
    const draft = libraryToDraft(
      { schemaVersion: 1, revision: 2, projects: [], currentProjectId: null },
      { libraryId: 'lib-1', sessionId: 'sess-a', baseRevision: 2, localRevision: 1 },
    );
    expect(draft.projects).toHaveLength(0);
    expect(draft.currentProjectId).toBeNull();
  });
});

describe('IndexedDB 不可用时', () => {
  it('标记不可用，写操作返回失败而不是假装成功', async () => {
    const store = createDraftStore();
    expect(store.available).toBe(false);

    const saved = await store.save(
      libraryToDraft(library(), { libraryId: 'lib-1', sessionId: 'sess-a', baseRevision: 7, localRevision: 1 }),
    );
    expect(saved.ok).toBe(false);
    expect(saved.message).toContain('IndexedDB');

    expect(await store.load('lib-1', 'sess-a')).toBeNull();
    expect(await store.listOthers('lib-1', 'sess-a')).toEqual([]);
    await expect(store.remove('lib-1', 'sess-a')).resolves.toBeUndefined();
  });

  it('会话标识在无窗口环境下仍返回稳定前缀', () => {
    const id = currentSessionId();
    expect(id.startsWith('sess-')).toBe(true);
  });
});
