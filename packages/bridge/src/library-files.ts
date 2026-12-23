/**
 * Bridge 文件主库（docs/music-project.md「本地项目库目录」「文件提交与启动恢复」）。
 *
 * 磁盘结构：
 *   <root>/library.json                          当前提交的库清单（提交点）
 *   <root>/projects/<projectId>/revisions/<n>.v2.json   不可变的作品内容
 *   <root>/recovery/auto/<revision>.json         自动恢复清单
 *   <root>/recovery/checkpoints/<id>.json        删除 / 替换 / 恢复前的恢复点
 *   <root>/.tmp/<transactionId>/                 尚未提交的文件
 *   <root>/.writer.lock                          Bridge 写所有权
 *
 * 这里只做“目录里有什么、能不能安全写入”，不涉及 HTTP 与 Host；
 * 一个根目录同一时刻只有一个 Bridge 会话持有写锁。
 */

import { existsSync } from 'node:fs';
import type {
  CleanupResult, CommitRequest, CommitResult, RecoveryEntry, RestoreRequest, RestoreResult, UnreferencedRevision,
} from '@ic/shared';
import { libraryPaths, LOCK_NAME, MANIFEST_NAME, type LibraryPaths } from './library/paths.ts';
import { describeError, ensureDir, listDir } from './library/io.ts';
import { acquireWriterLock, type LockHandle } from './library/writer-lock.ts';
import { readManifest, readManifestRaw } from './library/manifest.ts';
import { initializeLibrary, newLibraryId, readLibrary, type LibrarySnapshot } from './library/store.ts';
import { commitLibrary } from './library/commit.ts';
import { deleteRecoveryEntry, listRecoveryEntries, readRecoveryEntry, type RecoveryReadResult } from './library/recovery.ts';
import { restoreRecovery } from './library/restore.ts';
import { cleanupTempDirs, cleanupUnreferenced, listUnreferencedRevisions } from './library/cleanup.ts';

// 协议类型由 shared 统一定义（Host 也用同一份），这里只转出，保持既有引用不变
export type {
  CheckpointReason,
  CleanupResult,
  CommitProjectInput,
  CommitReceipt,
  CommitRequest,
  CommitResult,
  LibraryIssue,
  LibraryIssueKind,
  LibraryManifest,
  ManifestProject,
  RecoveryEntry,
  RecoveryKind,
  RecoveryProjectSummary,
  RestoreRequest,
  RestoreResult,
  UnreferencedRevision,
} from '@ic/shared';
export { LIBRARY_FORMAT_VERSION } from '@ic/shared';

export { MANIFEST_NAME, LOCK_NAME, assertSafeId, revisionFile, libraryPaths, type LibraryPaths } from './library/paths.ts';
export { atomicWriteFile, removeDir } from './library/io.ts';
export { acquireWriterLock, type LockInfo, type LockHandle, type AcquireLockResult } from './library/writer-lock.ts';
export { parseManifest, serializeManifest, readManifestRaw, type ManifestParseResult } from './library/manifest.ts';
export { sha256, readVersionFile, writeVersionFile, type LoadedProject } from './library/revisions.ts';
export { readLibrary, type LibrarySnapshot } from './library/store.ts';
export { commitLibrary } from './library/commit.ts';
export {
  AUTO_RECOVERY_LIMIT, writeCheckpoint, writeAutoRecovery, listRecoveryEntries, readRecoveryEntry, deleteRecoveryEntry,
  type LibraryCheckpoint, type LibraryAutoSnapshot, type RecoveryReadResult,
} from './library/recovery.ts';
export { restoreLibrary, restoreRecovery, rebuildLibrary, type RebuildResult } from './library/restore.ts';
export { listUnreferencedRevisions, cleanupUnreferenced, cleanupTempDirs } from './library/cleanup.ts';

export type OpenOutcome =
  | { ok: true; session: LibrarySession }
  | { ok: false; reason: OpenFailure; message: string };

export type OpenFailure = 'access-denied' | 'locked' | 'needs-recovery' | 'unsupported-version' | 'invalid-manifest';

export interface LibrarySession {
  readonly root: string;
  readonly libraryId: string;
  readonly lock: LockHandle;
  /** 重新读取清单与作品，报告损坏但不修改任何文件 */
  read(): LibrarySnapshot;
  /** 一次提交：核对修订、落不可变版本、原子切换清单 */
  commit(request: CommitRequest): CommitResult;
  /** 恢复记录（自动快照与显式恢复点）的元数据，按时间倒序 */
  recoveries(): RecoveryEntry[];
  /** 读取并校验一条恢复记录；恢复前必须先能通过校验 */
  readRecovery(id: string): RecoveryReadResult;
  /** 用恢复记录的清单内容产生一次新提交（修订递增） */
  restore(request: RestoreRequest): RestoreResult;
  /** 未被当前清单或任何保留的恢复记录引用的作品版本 */
  unreferenced(): UnreferencedRevision[];
  /** 清理未引用版本；`dryRun` 只统计不删除 */
  cleanup(options?: { dryRun?: boolean }): CleanupResult;
  /** 清单原文：读取失败时也用于下载备份 */
  manifestRaw(): { ok: true; raw: string } | { ok: false; message: string };
  /** 删除一条恢复记录（显式清理） */
  deleteRecovery(id: string): { ok: boolean; message?: string };
  close(): void;
}

/** 根目录状态：空目录、已有清单、还是非空但缺清单 */
export type RootState = 'empty' | 'has-manifest' | 'non-empty-without-manifest';

export function inspectRoot(paths: LibraryPaths): RootState {
  if (existsSync(paths.manifest)) return 'has-manifest';
  const entries = listDir(paths.root).filter((name) => name !== LOCK_NAME);
  return entries.length === 0 ? 'empty' : 'non-empty-without-manifest';
}

/**
 * 打开项目库：取写锁 → 初始化为空库（仅限空目录）或读取并校验清单。
 * 目录不可访问、被占用、非空但缺清单、清单损坏时报错，不自动初始化覆盖。
 */
export function openLibrary(options: { dir: string; now?: () => number; sessionId?: string; createIfEmpty?: boolean }): OpenOutcome {
  const now = options.now ?? Date.now;
  const paths = libraryPaths(options.dir);
  try {
    ensureDir(paths.root);
  } catch (error) {
    return { ok: false, reason: 'access-denied', message: `无法访问项目库目录 ${paths.root}：${describeError(error)}` };
  }

  const acquired = acquireWriterLock(paths, { sessionId: options.sessionId, now });
  if (!acquired.ok) return { ok: false, reason: 'locked', message: acquired.message };
  const lock = acquired.lock;

  const fail = (reason: OpenFailure, message: string): OpenOutcome => {
    lock.release();
    return { ok: false, reason, message };
  };

  // 单进程持锁时不存在活跃事务：上次中断留下的临时目录先清理，再做空目录判断
  try {
    cleanupTempDirs(paths);
  } catch {
    /* 清理失败不影响打开 */
  }

  const state = inspectRoot(paths);
  if (state === 'empty') {
    if (options.createIfEmpty === false) return fail('needs-recovery', '项目库目录是空目录：未初始化');
    try {
      initializeLibrary(paths, newLibraryId(now()), now());
    } catch (error) {
      return fail('access-denied', `初始化项目库失败：${describeError(error)}`);
    }
  } else if (state === 'non-empty-without-manifest') {
    return fail('needs-recovery', `项目库目录 ${paths.root} 非空但缺少 ${MANIFEST_NAME}：请确认目录或改用恢复点`);
  }

  const parsed = readManifest(paths);
  if (!parsed.ok) return fail(parsed.kind === 'invalid' ? 'invalid-manifest' : parsed.kind, parsed.message);

  const session: LibrarySession = {
    root: paths.root,
    libraryId: parsed.manifest.libraryId,
    lock,
    read: () => readLibrary(paths),
    commit: (request) => commitLibrary(paths, request),
    recoveries: () => listRecoveryEntries(paths),
    readRecovery: (id) => readRecoveryEntry(paths, id),
    restore: (request) => restoreRecovery(paths, request),
    unreferenced: () => listUnreferencedRevisions(paths),
    cleanup: (cleanupOptions) => cleanupUnreferenced(paths, cleanupOptions),
    manifestRaw: () => readManifestRaw(paths),
    deleteRecovery: (id) => deleteRecoveryEntry(paths, id),
    close: () => lock.release(),
  };
  return { ok: true, session };
}
