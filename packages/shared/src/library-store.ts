/**
 * 项目库的存储层：读取结果区分、按修订号提交、恢复记录。
 *
 * 设计见 docs/music-project.md「读取与恢复」「多页面并发」「自动保存与提交」。
 * 这里只管“存储里有什么、能不能安全写入”，不涉及 React 与去抖；
 * Host 的 useCycleProject 负责把编辑动作翻译成这里的调用。
 *
 * 所有函数都接受 `StorageLike`（浏览器的 localStorage 或测试用的内存实现），
 * 不直接碰全局，便于用可控存储与错误注入做回归测试。
 */

import {
  inspectLibrary,
  parseLibrary,
  serializeLibrary,
  type LibraryInspection,
  type ProjectLibrary,
} from './library.ts';

/** 项目库 key：多作品的容器 */
export const LIBRARY_KEY = 'ib-composer:library:v1';
/** 恢复记录的索引（只存元数据） */
export const RECOVERY_INDEX_KEY = 'ib-composer:library:v1:recovery-index';
/** 恢复记录正文的前缀 */
export const RECOVERY_KEY_PREFIX = 'ib-composer:library:v1:recovery:';
/** 自动快照固定占用这个 id：每次成功提交滚动覆盖，不占用显式恢复点配额 */
export const AUTO_RECOVERY_ID = 'auto';
/** 显式恢复点（删除 / 替换 / 恢复前）保留的条数 */
export const RECOVERY_LIMIT = 6;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

export type LibraryLoad =
  /** 存储里没有这个键：首次打开，初始化为一个空项目 */
  | { status: 'empty'; raw: null }
  /** 已保存的库（包括已保存的空库） */
  | { status: 'ready'; library: ProjectLibrary; raw: string }
  /** 读取本身失败（存储抛错、空字符串、JSON 解析失败）：原键必须保持不动 */
  | { status: 'unreadable'; message: string; raw: string | null }
  /** 未来版本：拒绝打开，保留原文 */
  | { status: 'future-version'; message: string; raw: string }
  /** 结构可读但有项目不合法：保留原文，可单独提取合法项目 */
  | {
      status: 'invalid';
      message: string;
      raw: string;
      revision: number;
      issues: LibraryInspection['issues'];
      recovered: ProjectLibrary;
    };

/**
 * 读取项目库。
 * 只有“键不存在”才允许初始化空库；读取异常、空字符串、解析失败都不能被当成不存在。
 */
export function loadLibraryFrom(storage: StorageLike, key: string = LIBRARY_KEY): LibraryLoad {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch (error) {
    return { status: 'unreadable', message: `无法读取浏览器存储：${describeError(error)}`, raw: null };
  }
  if (raw === null) return { status: 'empty', raw: null };
  if (raw.trim() === '') {
    return { status: 'unreadable', message: '已保存的项目库是空字符串：原数据保留在存储里', raw };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { status: 'unreadable', message: `已保存的项目库不是合法 JSON：${describeError(error)}`, raw };
  }
  const inspection = inspectLibrary(parsed);
  if (inspection.kind === 'ok' && inspection.library) {
    return { status: 'ready', library: inspection.library, raw };
  }
  if (inspection.kind === 'future-version') {
    return { status: 'future-version', message: inspection.message ?? '项目库版本高于本版本', raw };
  }
  return {
    status: 'invalid',
    message: inspection.message ?? '项目库内容不合法',
    raw,
    revision: inspection.revision,
    issues: inspection.issues,
    recovered: {
      schemaVersion: 1,
      revision: inspection.revision,
      projects: inspection.projects,
      currentProjectId: inspection.projects[0]?.projectId ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// 提交
// ---------------------------------------------------------------------------

export interface CommitOptions {
  /** 本页面读到的修订号；存储里的修订不同即视为并发冲突 */
  baseRevision: number;
  /**
   * 显式覆盖：用于读取失败后的重建、恢复点恢复与整库替换确认。
   * 仍会先把原文写成恢复记录，只是跳过修订与可读性检查。
   */
  force?: boolean;
  /** 提交前滚动保存的自动恢复快照（默认 key 为 LIBRARY_KEY） */
  key?: string;
  now?: () => number;
}

export type CommitOutcome =
  | { ok: true; library: ProjectLibrary; revision: number; written: boolean }
  /** 存储里的修订已经不是 baseRevision：旧快照不能覆盖新结果 */
  | { ok: false; reason: 'conflict'; storedRevision: number; message: string }
  /** 存储里是不可读的数据：先保护原文，不允许自动覆盖 */
  | { ok: false; reason: 'blocked'; message: string }
  | { ok: false; reason: 'read-failed'; message: string }
  | { ok: false; reason: 'write-failed'; message: string };

/**
 * 按修订提交整库。
 *
 * 调用方负责把“读取修订 → 提交”放进同一互斥范围（浏览器的 Web Locks），
 * 这样过期页面不会用旧快照覆盖新的作品、顺序或删除结果。
 */
export function commitLibrary(storage: StorageLike, library: ProjectLibrary, options: CommitOptions): CommitOutcome {
  const key = options.key ?? LIBRARY_KEY;
  const now = options.now ?? Date.now;
  const force = options.force === true;

  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch (error) {
    if (!force) return { ok: false, reason: 'read-failed', message: `无法读取浏览器存储：${describeError(error)}` };
    raw = null;
  }

  let storedRevision = 0;
  if (raw !== null) {
    let parsed: unknown;
    let parseFailed = false;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parseFailed = true;
    }
    if (parseFailed) {
      if (!force) return { ok: false, reason: 'blocked', message: '存储里的项目库无法解析：先保护原文，不自动覆盖' };
    } else {
      const inspection = inspectLibrary(parsed);
      if (inspection.kind !== 'ok' || !inspection.library) {
        if (!force) {
          return { ok: false, reason: 'blocked', message: inspection.message ?? '存储里的项目库不合法：先保护原文，不自动覆盖' };
        }
      } else {
        storedRevision = inspection.revision;
        // 内容一致时不必写入：只把修订号对齐，避免多页面互相刷新产生无意义的写入
        if (
          !force &&
          inspection.library.revision !== options.baseRevision &&
          raw === serializeLibrary({ ...library, revision: storedRevision })
        ) {
          return { ok: true, library: { ...library, revision: storedRevision }, revision: storedRevision, written: false };
        }
      }
    }
  } else if (!force && options.baseRevision !== 0) {
    return { ok: false, reason: 'conflict', storedRevision: 0, message: '存储里的项目库已被移除' };
  }

  if (!force && storedRevision !== options.baseRevision) {
    return {
      ok: false,
      reason: 'conflict',
      storedRevision,
      message: `项目库已被其他页面修改（存储修订 ${storedRevision}，本页面基于 ${options.baseRevision}）`,
    };
  }

  const next: ProjectLibrary = { ...library, revision: storedRevision + 1 };
  const serialized = serializeLibrary(next);
  try {
    // 自动快照：把“提交前”的内容留作恢复记录，普通保存不会覆盖显式恢复点
    if (raw !== null) writeRecoveryRaw(storage, raw, 'auto', { now, keepLimit: RECOVERY_LIMIT });
    storage.setItem(key, serialized);
  } catch (error) {
    return { ok: false, reason: 'write-failed', message: `写入浏览器存储失败：${describeError(error)}` };
  }
  return { ok: true, library: next, revision: next.revision, written: true };
}

/** 首次打开：把初始库写进存储（同样按修订检查，避免两个新页面互相覆盖） */
export function initializeLibrary(storage: StorageLike, library: ProjectLibrary, options: CommitOptions): CommitOutcome {
  return commitLibrary(storage, library, options);
}

// ---------------------------------------------------------------------------
// 恢复记录
// ---------------------------------------------------------------------------

export type RecoveryReason = 'auto' | 'before-delete' | 'before-replace' | 'before-restore';

const REASON_LABEL: Record<RecoveryReason, string> = {
  auto: '自动快照',
  'before-delete': '删除前',
  'before-replace': '整库替换前',
  'before-restore': '恢复前',
};

export function recoveryReasonLabel(reason: RecoveryReason): string {
  return REASON_LABEL[reason];
}

export interface RecoveryMeta {
  id: string;
  createdAt: number;
  reason: RecoveryReason;
  /** 记录里的项目数；空库为 0 */
  projectCount: number;
  titles: string[];
  revision: number;
}

export interface RecoveryWriteResult {
  ok: boolean;
  meta?: RecoveryMeta;
  message?: string;
}

interface RecoveryEntry {
  version: 1;
  meta: RecoveryMeta;
  /** 原始库文本：恢复与下载都用它，不重新序列化 */
  raw: string;
}

let recoverySeq = 0;

function newRecoveryId(now: number): string {
  recoverySeq += 1;
  return `${now.toString(36)}-${recoverySeq.toString(36)}`;
}

function safeReadIndex(storage: StorageLike): RecoveryMeta[] {
  let raw: string | null;
  try {
    raw = storage.getItem(RECOVERY_INDEX_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is RecoveryMeta => isRecoveryMeta(item));
  } catch {
    return [];
  }
}

function writeIndex(storage: StorageLike, entries: RecoveryMeta[]): void {
  storage.setItem(RECOVERY_INDEX_KEY, JSON.stringify(entries));
}

function isRecoveryMeta(value: unknown): value is RecoveryMeta {
  if (typeof value !== 'object' || value === null) return false;
  const meta = value as Partial<RecoveryMeta>;
  return typeof meta.id === 'string' && typeof meta.createdAt === 'number' && typeof meta.reason === 'string';
}

function pruneEntries(entries: RecoveryMeta[], keepLimit: number): RecoveryMeta[] {
  const auto = entries.filter((entry) => entry.id === AUTO_RECOVERY_ID);
  const explicit = entries
    .filter((entry) => entry.id !== AUTO_RECOVERY_ID)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, keepLimit);
  return [...auto, ...explicit].sort((a, b) => b.createdAt - a.createdAt);
}

/** 用一份库内容建立恢复记录；`auto` 滚动覆盖，其余按配额保留 */
export function writeRecovery(
  storage: StorageLike,
  library: ProjectLibrary,
  reason: RecoveryReason,
  options: { now?: () => number; keepLimit?: number; id?: string } = {},
): RecoveryWriteResult {
  return writeRecoveryRaw(storage, serializeLibrary(library), reason, options);
}

/**
 * 用原始文本建立恢复记录（读取失败时原样保留，不以重新序列化代替原始备份）。
 * `auto` 快照写入失败不影响主提交，显式恢复点失败则必须由调用方中止删除 / 替换。
 */
export function writeRecoveryRaw(
  storage: StorageLike,
  raw: string,
  reason: RecoveryReason,
  options: { now?: () => number; keepLimit?: number; id?: string } = {},
): RecoveryWriteResult {
  const now = (options.now ?? Date.now)();
  const keepLimit = options.keepLimit ?? RECOVERY_LIMIT;
  const id = options.id ?? (reason === 'auto' ? AUTO_RECOVERY_ID : newRecoveryId(now));

  let summary: { projectCount: number; titles: string[]; revision: number };
  try {
    const inspection = inspectLibrary(JSON.parse(raw));
    summary = {
      projectCount: inspection.projects.length,
      titles: inspection.projects.slice(0, 3).map((p) => p.composition.title || '未命名作品'),
      revision: inspection.revision,
    };
  } catch {
    summary = { projectCount: 0, titles: [], revision: 0 };
  }

  const meta: RecoveryMeta = { id, createdAt: now, reason, ...summary };
  const entry: RecoveryEntry = { version: 1, meta, raw };
  try {
    storage.setItem(recoveryKey(id), JSON.stringify(entry));
    const entries = safeReadIndex(storage).filter((item) => item.id !== id);
    writeIndex(storage, pruneEntries([meta, ...entries], keepLimit));
  } catch (error) {
    return { ok: false, message: `建立恢复记录失败：${describeError(error)}` };
  }
  return { ok: true, meta };
}

export function recoveryKey(id: string): string {
  return `${RECOVERY_KEY_PREFIX}${id}`;
}

export function listRecoveries(storage: StorageLike): { entries: RecoveryMeta[]; message: string | null } {
  try {
    const entries = safeReadIndex(storage)
      .filter((meta) => storage.getItem(recoveryKey(meta.id)) !== null)
      .sort((a, b) => b.createdAt - a.createdAt);
    return { entries, message: null };
  } catch (error) {
    return { entries: [], message: `无法读取恢复记录：${describeError(error)}` };
  }
}

export type RecoveryRead =
  | { ok: true; raw: string; meta: RecoveryMeta; library: ProjectLibrary }
  | { ok: false; message: string };

/** 读取并校验一条恢复记录；恢复前必须能通过整库校验 */
export function readRecovery(storage: StorageLike, id: string): RecoveryRead {
  let raw: string | null;
  try {
    raw = storage.getItem(recoveryKey(id));
  } catch (error) {
    return { ok: false, message: `无法读取恢复记录：${describeError(error)}` };
  }
  if (!raw) return { ok: false, message: '恢复记录已不存在' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, message: '恢复记录内容无法解析' };
  }
  const entry = parsed as Partial<RecoveryEntry>;
  if (!isRecoveryMeta(entry.meta) || typeof entry.raw !== 'string') {
    return { ok: false, message: '恢复记录格式不正确' };
  }
  let libraryRaw: unknown;
  try {
    libraryRaw = JSON.parse(entry.raw);
  } catch {
    return { ok: false, message: '恢复记录里的项目库无法解析' };
  }
  const result = parseLibrary(libraryRaw);
  if (!result.ok) return { ok: false, message: `恢复记录里的项目库不合法：${result.message}` };
  return { ok: true, raw: entry.raw, meta: entry.meta, library: result.library };
}

export function removeRecovery(storage: StorageLike, id: string): void {
  try {
    storage.removeItem(recoveryKey(id));
    writeIndex(
      storage,
      safeReadIndex(storage).filter((meta) => meta.id !== id),
    );
  } catch {
    /* 清理失败不影响主库 */
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
