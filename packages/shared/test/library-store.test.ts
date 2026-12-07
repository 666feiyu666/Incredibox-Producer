import { describe, expect, it } from 'vitest';
import {
  AUTO_RECOVERY_ID,
  LIBRARY_KEY,
  addProject,
  commitLibrary,
  emptyClip,
  emptyComposition,
  emptyLibrary,
  listRecoveries,
  loadLibraryFrom,
  readRecovery,
  removeRecovery,
  serializeLibrary,
  updateProject,
  writeRecovery,
  type CycleComposition,
  type ProjectLibrary,
  type StorageLike,
} from '../src/index.ts';

class MemoryStorage implements StorageLike {
  readonly map = new Map<string, string>();
  failGet = false;
  failSet = false;
  /** 只在写入包含该片段的 key 时抛错，用于模拟配额失败 */
  failSetWhen: ((key: string, value: string) => boolean) | null = null;

  getItem(key: string): string | null {
    if (this.failGet) throw new Error('storage 读取被拒绝');
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failSet) throw new Error('storage 配额已满');
    if (this.failSetWhen?.(key, value)) throw new Error('storage 配额已满');
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function comp(title: string): CycleComposition {
  const clip = emptyClip('A', `clip-${title}`);
  clip.slots[0]!.mode = 'set';
  clip.slots[0]!.iconId = 0;
  return emptyComposition({ title, versionId: 'SIM_Test', clips: [clip] });
}

function libraryWith(...titles: string[]): ProjectLibrary {
  let library = emptyLibrary();
  for (const title of titles) library = addProject(library, comp(title)).library;
  return library;
}

function store(storage: MemoryStorage, library: ProjectLibrary): { revision: number; library: ProjectLibrary } {
  const outcome = commitLibrary(storage, library, { baseRevision: library.revision });
  if (!outcome.ok) throw new Error(`写入测试库失败：${outcome.message}`);
  return { revision: outcome.revision, library: outcome.library };
}

describe('项目库读取结果区分', () => {
  it('键不存在是首次初始化，不是读取失败', () => {
    const load = loadLibraryFrom(new MemoryStorage());
    expect(load.status).toBe('empty');
  });

  it('读取抛错与键不存在分开处理', () => {
    const storage = new MemoryStorage();
    storage.failGet = true;
    const load = loadLibraryFrom(storage);
    expect(load.status).toBe('unreadable');
    if (load.status !== 'unreadable') return;
    expect(load.message).toContain('无法读取');
    expect(load.raw).toBeNull();
  });

  it('空字符串不被当作不存在', () => {
    const storage = new MemoryStorage();
    storage.map.set(LIBRARY_KEY, '   ');
    expect(loadLibraryFrom(storage).status).toBe('unreadable');
  });

  it('损坏 JSON 保留原文', () => {
    const storage = new MemoryStorage();
    storage.map.set(LIBRARY_KEY, '{not json');
    const load = loadLibraryFrom(storage);
    expect(load.status).toBe('unreadable');
    if (load.status !== 'unreadable') return;
    expect(load.raw).toBe('{not json');
  });

  it('未来版本被拒绝并保留原文', () => {
    const storage = new MemoryStorage();
    const raw = JSON.stringify({ schemaVersion: 2, projects: [], currentProjectId: null });
    storage.map.set(LIBRARY_KEY, raw);
    const load = loadLibraryFrom(storage);
    expect(load.status).toBe('future-version');
    if (load.status !== 'future-version') return;
    expect(load.raw).toBe(raw);
  });

  it('含非法项目时保留原文并能提取合法作品', () => {
    const storage = new MemoryStorage();
    const good = libraryWith('甲', '乙');
    const payload = JSON.parse(serializeLibrary(good)) as { projects: Array<{ composition: unknown }> };
    payload.projects.push({ composition: { schemaVersion: 2 } });
    const raw = JSON.stringify(payload);
    storage.map.set(LIBRARY_KEY, raw);

    const load = loadLibraryFrom(storage);
    expect(load.status).toBe('invalid');
    if (load.status !== 'invalid') return;
    expect(load.raw).toBe(raw);
    expect(load.recovered.projects.map((p) => p.composition.title)).toEqual(['甲', '乙']);
    expect(load.issues.length).toBe(1);
  });

  it('已保存的空库原样恢复', () => {
    const storage = new MemoryStorage();
    const empty = emptyLibrary();
    store(storage, empty);
    const load = loadLibraryFrom(storage);
    expect(load.status).toBe('ready');
    if (load.status !== 'ready') return;
    expect(load.library.projects).toHaveLength(0);
    expect(load.library.currentProjectId).toBeNull();
  });
});

describe('按修订提交', () => {
  it('首次提交把修订推进到 1', () => {
    const storage = new MemoryStorage();
    const outcome = commitLibrary(storage, libraryWith('甲'), { baseRevision: 0 });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.revision).toBe(1);
    expect(outcome.written).toBe(true);
    const load = loadLibraryFrom(storage);
    expect(load.status).toBe('ready');
  });

  it('过期页面不能覆盖新页面写入的作品', () => {
    const storage = new MemoryStorage();
    const pageA = libraryWith('甲');
    const afterA = store(storage, pageA);

    // 页面 B 在打开时读到 afterA 的修订，随后页面 A 又加了一个项目
    const pageBBase = afterA.revision;
    const afterA2 = store(storage, addProject(afterA.library, comp('乙')).library);

    const stale = commitLibrary(storage, addProject(addProject(afterA.library, comp('丙')).library, comp('丁')).library, {
      baseRevision: pageBBase,
    });
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.reason).toBe('conflict');

    const load = loadLibraryFrom(storage);
    expect(load.status).toBe('ready');
    if (load.status !== 'ready') return;
    expect(load.library.projects.map((p) => p.composition.title)).toEqual(['甲', '乙']);
    expect(load.library.revision).toBe(afterA2.revision);
  });

  it('冲突时保留双方内容：失败提交不改动存储', () => {
    const storage = new MemoryStorage();
    const after = store(storage, libraryWith('甲'));
    const before = storage.map.get(LIBRARY_KEY);
    const stale = commitLibrary(storage, libraryWith('乙'), { baseRevision: after.revision + 5 });
    expect(stale.ok).toBe(false);
    expect(storage.map.get(LIBRARY_KEY)).toBe(before);
  });

  it('存储内容不可读时拒绝覆盖', () => {
    const storage = new MemoryStorage();
    storage.map.set(LIBRARY_KEY, '{"schemaVersion":1,"projects":');
    const outcome = commitLibrary(storage, libraryWith('甲'), { baseRevision: 0 });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('blocked');
    expect(storage.map.get(LIBRARY_KEY)).toBe('{"schemaVersion":1,"projects":');
  });

  it('写入失败保留旧内容', () => {
    const storage = new MemoryStorage();
    const after = store(storage, libraryWith('甲'));
    const before = storage.map.get(LIBRARY_KEY);
    storage.failSetWhen = (key) => key === LIBRARY_KEY;
    const outcome = commitLibrary(storage, addProject(after.library, comp('乙')).library, { baseRevision: after.revision });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('write-failed');
    expect(storage.map.get(LIBRARY_KEY)).toBe(before);
  });

  it('内容与存储一致时不重复写入，只对齐修订', () => {
    const storage = new MemoryStorage();
    const after = store(storage, libraryWith('甲'));
    const before = storage.map.get(LIBRARY_KEY);
    const outcome = commitLibrary(storage, after.library, { baseRevision: 0 });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.written).toBe(false);
    expect(outcome.revision).toBe(after.revision);
    expect(storage.map.get(LIBRARY_KEY)).toBe(before);
  });

  it('删空项目后的空库也能提交', () => {
    const storage = new MemoryStorage();
    const after = store(storage, libraryWith('甲'));
    const emptied = { ...after.library, projects: [], currentProjectId: null };
    const saved = store(storage, emptied);
    expect(saved.revision).toBe(after.revision + 1);
    const load = loadLibraryFrom(storage);
    expect(load.status).toBe('ready');
    if (load.status !== 'ready') return;
    expect(load.library.projects).toHaveLength(0);
    expect(load.library.currentProjectId).toBeNull();
  });
});

describe('恢复记录', () => {
  it('提交前的自动快照可以读回上一次内容', () => {
    const storage = new MemoryStorage();
    const after = store(storage, libraryWith('甲'));
    store(storage, addProject(after.library, comp('乙')).library);

    const auto = readRecovery(storage, AUTO_RECOVERY_ID);
    expect(auto.ok).toBe(true);
    if (!auto.ok) return;
    expect(auto.library.projects.map((p) => p.composition.title)).toEqual(['甲']);
  });

  it('删除前的显式恢复点不会被后续自动快照覆盖', () => {
    const storage = new MemoryStorage();
    const after = store(storage, libraryWith('甲', '乙'));
    const written = writeRecovery(storage, after.library, 'before-delete');
    expect(written.ok).toBe(true);
    const id = written.meta!.id;

    store(storage, { ...libraryWith('丙'), revision: after.revision });
    const restored = readRecovery(storage, id);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.library.projects.map((p) => p.composition.title)).toEqual(['甲', '乙']);
  });

  it('恢复记录按配额保留最近的条目', () => {
    const storage = new MemoryStorage();
    const library = libraryWith('甲');
    for (let i = 0; i < 4; i += 1) {
      writeRecovery(storage, library, 'before-replace', { now: () => 1000 + i, keepLimit: 3 });
    }
    const { entries } = listRecoveries(storage);
    const explicit = entries.filter((entry) => entry.id !== AUTO_RECOVERY_ID);
    expect(explicit).toHaveLength(3);
    expect(explicit[0]!.createdAt).toBe(1003);
  });

  it('恢复记录包含项目摘要，可删除', () => {
    const storage = new MemoryStorage();
    const written = writeRecovery(storage, libraryWith('甲', '乙'), 'before-replace');
    const id = written.meta!.id;
    expect(written.meta!.projectCount).toBe(2);
    expect(written.meta!.titles).toEqual(['甲', '乙']);
    removeRecovery(storage, id);
    expect(readRecovery(storage, id).ok).toBe(false);
  });

  it('恢复记录本身不可写时报告失败', () => {
    const storage = new MemoryStorage();
    storage.failSet = true;
    const written = writeRecovery(storage, libraryWith('甲'), 'before-delete');
    expect(written.ok).toBe(false);
    expect(written.message).toContain('建立恢复记录失败');
  });

  it('内容非法的恢复记录读取时报错', () => {
    const storage = new MemoryStorage();
    const written = writeRecovery(storage, libraryWith('甲'), 'before-replace');
    const key = `ib-composer:library:v1:recovery:${written.meta!.id}`;
    storage.map.set(key, JSON.stringify({ version: 1, meta: written.meta, raw: '{bad' }));
    const read = readRecovery(storage, written.meta!.id);
    expect(read.ok).toBe(false);
  });
});

describe('库层与作品的配合', () => {
  it('内容未变的更新不推进 updatedAt', () => {
    const library = libraryWith('甲');
    const record = library.projects[0]!;
    const same = updateProject(library, record.projectId, comp('甲'));
    expect(same.projects[0]!.updatedAt).toBe(record.updatedAt);
    const changed = updateProject(library, record.projectId, comp('乙'));
    expect(changed.projects[0]!.updatedAt).toBeGreaterThanOrEqual(record.updatedAt);
  });
});
