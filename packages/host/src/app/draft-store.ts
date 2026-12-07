/**
 * 浏览器草稿（docs/music-project.md「离线草稿与重连」）。
 *
 * 目录是唯一主库，浏览器只保存「尚未拿到目录回执」的草稿：
 * - 编辑先写这里，再经 Bridge 提交；没收到回执前刷新/关闭不会丢最后一次编辑。
 * - 草稿按 `libraryId + sessionId` 隔离：同一库的其他标签页草稿互不覆盖。
 * - IndexedDB 不可用时明确报告（不能显示“离线保存成功”）。
 */

import type { CycleComposition, ProjectLibrary, ProjectRecord } from '@ic/shared';

const DB_NAME = 'ib-composer';
const DB_VERSION = 2;
const STORE = 'drafts';
/** 最近一次成功读取的库内容（Bridge 不可用时用它打开界面） */
const LIBRARY_STORE = 'libraries';
const SESSION_KEY = 'ib-composer:session:v1';
/** 同时保留的草稿份数上限（超出按更新时间淘汰最旧的） */
const DRAFT_LIMIT = 8;
/** 单份草稿的字节上限：过大的库不适合整份塞进 IndexedDB */
const DRAFT_MAX_BYTES = 8 * 1024 * 1024;

/** 一条未同步草稿：库身份 + 基准修订 + 内容 */
export interface DraftRecord {
  /** `${libraryId}:${sessionId}` */
  key: string;
  libraryId: string;
  sessionId: string;
  /** 写这份草稿时目录的修订 */
  baseRevision: number;
  /** 草稿自身的修订（每次编辑 +1），用于“已获回执的 localRevision”判断 */
  localRevision: number;
  updatedAt: number;
  currentProjectId: string | null;
  projects: Array<{ projectId: string; composition: CycleComposition; createdAt: number; updatedAt: number }>;
}

export interface DraftWriteResult {
  ok: boolean;
  message?: string;
}

/** 最近一次从目录读到的库内容：离线时用来继续编辑 */
export interface CachedLibrary {
  libraryId: string;
  root: string;
  revision: number;
  updatedAt: number;
  library: ProjectLibrary;
}

export interface DraftStore {
  /** IndexedDB 是否可用；不可用时所有写操作返回失败 */
  readonly available: boolean;
  save(draft: Omit<DraftRecord, 'key' | 'updatedAt'>): Promise<DraftWriteResult>;
  load(libraryId: string, sessionId: string): Promise<DraftRecord | null>;
  remove(libraryId: string, sessionId: string): Promise<void>;
  /** 其他会话留下的草稿（用于提示，不自动应用） */
  listOthers(libraryId: string, sessionId: string): Promise<DraftRecord[]>;
  /** 清除该库的全部本机草稿（含其他会话），用于显式清理 */
  clearLibrary(libraryId: string): Promise<{ removed: number }>;
  /** 记录最近一次读到的库（离线首屏用） */
  saveLibrary(cache: CachedLibrary): Promise<void>;
  /** 最近一次读到的库；没有时返回 null */
  loadLatestLibrary(): Promise<CachedLibrary | null>;
}

/** 每个标签页一个会话标识：同一浏览器开两个页面时草稿互不覆盖 */
export function currentSessionId(): string {
  try {
    const existing = window.sessionStorage.getItem(SESSION_KEY);
    if (existing) return existing;
    const created = `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    window.sessionStorage.setItem(SESSION_KEY, created);
    return created;
  } catch {
    // sessionStorage 不可用（隐私模式等）：退化为进程内随机值
    return `sess-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function draftKey(libraryId: string, sessionId: string): string {
  return `${libraryId}:${sessionId}`;
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(LIBRARY_STORE)) db.createObjectStore(LIBRARY_STORE, { keyPath: 'libraryId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('打开 IndexedDB 失败'));
  });
  return dbPromise;
}

function runTransaction<T>(mode: IDBTransactionMode, task: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = task(tx.objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB 操作失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'));
      }),
  );
}

function toLibrary(record: DraftRecord): ProjectLibrary {
  const projects: ProjectRecord[] = record.projects.map((project) => ({
    projectId: project.projectId,
    composition: project.composition,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  }));
  return { schemaVersion: 1, revision: record.baseRevision, projects, currentProjectId: record.currentProjectId };
}

export function draftLibrary(record: DraftRecord): ProjectLibrary {
  return toLibrary(record);
}

export function libraryToDraft(
  library: ProjectLibrary,
  input: { libraryId: string; sessionId: string; baseRevision: number; localRevision: number },
): Omit<DraftRecord, 'key' | 'updatedAt'> {
  return {
    libraryId: input.libraryId,
    sessionId: input.sessionId,
    baseRevision: input.baseRevision,
    localRevision: input.localRevision,
    currentProjectId: library.currentProjectId,
    projects: library.projects.map((project) => ({
      projectId: project.projectId,
      composition: project.composition,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    })),
  };
}

/** 只保留最近 DRAFT_LIMIT 份草稿；清理失败不影响本次写入 */
async function pruneOldDrafts(): Promise<void> {
  try {
    const all = await runTransaction<DraftRecord[]>('readonly', (store) => store.getAll() as IDBRequest<DraftRecord[]>);
    const stale = all.sort((a, b) => b.updatedAt - a.updatedAt).slice(DRAFT_LIMIT);
    for (const record of stale) {
      await runTransaction('readwrite', (store) => store.delete(record.key) as IDBRequest<undefined>);
    }
  } catch {
    /* 配额维护失败留到下次写入 */
  }
}

export function createDraftStore(): DraftStore {
  const available = hasIndexedDb();
  const unavailable = { ok: false, message: '浏览器不支持 IndexedDB：本机草稿不可用，编辑只在内存里' };

  return {
    available,

    async save(draft) {
      if (!available) return unavailable;
      const record: DraftRecord = {
        ...draft,
        key: draftKey(draft.libraryId, draft.sessionId),
        updatedAt: Date.now(),
      };
      const size = JSON.stringify(record).length;
      if (size > DRAFT_MAX_BYTES) {
        return {
          ok: false,
          message: `草稿超过 ${Math.round(DRAFT_MAX_BYTES / 1024 / 1024)}MB，未写入本机草稿（请导出备份）`,
        };
      }
      try {
        await runTransaction('readwrite', (store) => store.put(record) as IDBRequest<IDBValidKey>);
        await pruneOldDrafts();
        return { ok: true };
      } catch (error) {
        return { ok: false, message: `写本机草稿失败：${error instanceof Error ? error.message : String(error)}` };
      }
    },

    async load(libraryId, sessionId) {
      if (!available) return null;
      try {
        const record = await runTransaction<DraftRecord | undefined>('readonly', (store) =>
          store.get(draftKey(libraryId, sessionId)) as IDBRequest<DraftRecord | undefined>,
        );
        return record ?? null;
      } catch {
        return null;
      }
    },

    async remove(libraryId, sessionId) {
      if (!available) return;
      try {
        await runTransaction('readwrite', (store) => store.delete(draftKey(libraryId, sessionId)) as IDBRequest<undefined>);
      } catch {
        /* 清理失败留给下次写入覆盖 */
      }
    },

    async clearLibrary(libraryId) {
      if (!available) return { removed: 0 };
      try {
        const all = await runTransaction<DraftRecord[]>('readonly', (store) => store.getAll() as IDBRequest<DraftRecord[]>);
        const targets = all.filter((record) => record.libraryId === libraryId);
        for (const record of targets) {
          await runTransaction('readwrite', (store) => store.delete(record.key) as IDBRequest<undefined>);
        }
        return { removed: targets.length };
      } catch {
        return { removed: 0 };
      }
    },

    async saveLibrary(cache) {
      if (!available) return;
      try {
        await new Promise<void>((resolve, reject) => {
          const request = indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
            if (!db.objectStoreNames.contains(LIBRARY_STORE)) db.createObjectStore(LIBRARY_STORE, { keyPath: 'libraryId' });
          };
          request.onerror = () => reject(request.error ?? new Error('打开 IndexedDB 失败'));
          request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction(LIBRARY_STORE, 'readwrite');
            tx.objectStore(LIBRARY_STORE).put(cache);
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error ?? new Error('写入库缓存失败'));
            };
          };
        });
      } catch {
        /* 缓存失败不影响主流程 */
      }
    },

    async loadLatestLibrary() {
      if (!available) return null;
      try {
        return await new Promise<CachedLibrary | null>((resolve) => {
          const request = indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
            if (!db.objectStoreNames.contains(LIBRARY_STORE)) db.createObjectStore(LIBRARY_STORE, { keyPath: 'libraryId' });
          };
          request.onerror = () => resolve(null);
          request.onsuccess = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(LIBRARY_STORE)) {
              db.close();
              resolve(null);
              return;
            }
            const tx = db.transaction(LIBRARY_STORE, 'readonly');
            const all = tx.objectStore(LIBRARY_STORE).getAll();
            all.onsuccess = () => {
              const list = (all.result as CachedLibrary[] | undefined) ?? [];
              db.close();
              resolve(list.sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null);
            };
            all.onerror = () => {
              db.close();
              resolve(null);
            };
          };
        });
      } catch {
        return null;
      }
    },

    async listOthers(libraryId, sessionId) {
      if (!available) return [];
      try {
        const all = await runTransaction<DraftRecord[]>('readonly', (store) => store.getAll() as IDBRequest<DraftRecord[]>);
        return all.filter((record) => record.libraryId === libraryId && record.sessionId !== sessionId);
      } catch {
        return [];
      }
    },
  };
}
