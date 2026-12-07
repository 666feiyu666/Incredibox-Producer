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

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  LIBRARY_FORMAT_VERSION,
  parseComposition,
  serializeComposition,
  type CheckpointReason,
  type CleanupResult,
  type CommitProjectInput,
  type CommitReceipt,
  type CommitRequest,
  type CommitResult,
  type CycleComposition,
  type LibraryIssue,
  type LibraryIssueKind,
  type LibraryManifest,
  type ManifestProject,
  type RecoveryEntry,
  type RecoveryKind,
  type RecoveryProjectSummary,
  type RestoreRequest,
  type RestoreResult,
  type UnreferencedRevision,
} from '@ic/shared';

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
};

export { LIBRARY_FORMAT_VERSION };
export const MANIFEST_NAME = 'library.json';
export const LOCK_NAME = '.writer.lock';
/** 项目 ID 只允许这些字符：文件路径由校验过的 ID 推导，不接受任意路径 */
const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface LibraryPaths {
  root: string;
  manifest: string;
  projects: string;
  recoveryAuto: string;
  recoveryCheckpoints: string;
  tmp: string;
  lock: string;
}

export function libraryPaths(root: string): LibraryPaths {
  return {
    root,
    manifest: join(root, MANIFEST_NAME),
    projects: join(root, 'projects'),
    recoveryAuto: join(root, 'recovery', 'auto'),
    recoveryCheckpoints: join(root, 'recovery', 'checkpoints'),
    tmp: join(root, '.tmp'),
    lock: join(root, LOCK_NAME),
  };
}

/** 作品版本文件的相对位置（由校验过的 ID 推导，不接受外部路径） */
export function revisionFile(root: string, projectId: string, contentRevision: number): string {
  assertSafeId(projectId);
  if (!Number.isInteger(contentRevision) || contentRevision < 1) {
    throw new Error(`作品版本号非法：${String(contentRevision)}`);
  }
  return join(root, 'projects', projectId, 'revisions', `${contentRevision}.v2.json`);
}

export function assertSafeId(id: string): void {
  if (!SAFE_ID.test(id)) throw new Error(`标识非法（含路径或非法字符）：${JSON.stringify(id)}`);
}

// ---------------------------------------------------------------------------
// 清单
// ---------------------------------------------------------------------------

export type ManifestParseResult =
  | { ok: true; manifest: LibraryManifest }
  | { ok: false; kind: 'unsupported-version' | 'invalid'; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseManifest(raw: unknown): ManifestParseResult {
  if (!isRecord(raw)) return { ok: false, kind: 'invalid', message: '库清单不是一个 JSON 对象' };
  if (typeof raw.formatVersion !== 'number' || !Number.isFinite(raw.formatVersion)) {
    return { ok: false, kind: 'invalid', message: `库清单缺少 formatVersion：${String(raw.formatVersion)}` };
  }
  if (raw.formatVersion > LIBRARY_FORMAT_VERSION) {
    return {
      ok: false,
      kind: 'unsupported-version',
      message: `库清单使用更高的 formatVersion ${raw.formatVersion}：本版本无法打开，原文件已保留`,
    };
  }
  if (raw.formatVersion !== LIBRARY_FORMAT_VERSION) {
    return { ok: false, kind: 'invalid', message: `未知的库清单 formatVersion：${String(raw.formatVersion)}` };
  }
  if (typeof raw.libraryId !== 'string' || raw.libraryId === '') {
    return { ok: false, kind: 'invalid', message: '库清单缺少 libraryId' };
  }
  if (!Number.isInteger(raw.revision) || (raw.revision as number) < 0) {
    return { ok: false, kind: 'invalid', message: `库清单 revision 非法：${String(raw.revision)}` };
  }
  if (!Array.isArray(raw.projects)) {
    return { ok: false, kind: 'invalid', message: '库清单缺少 projects 数组' };
  }

  const projects: ManifestProject[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.projects.entries()) {
    if (!isRecord(entry)) return { ok: false, kind: 'invalid', message: `第 ${index + 1} 个项目记录不是对象` };
    const projectId = entry.projectId;
    if (typeof projectId !== 'string' || !SAFE_ID.test(projectId)) {
      return { ok: false, kind: 'invalid', message: `第 ${index + 1} 个项目的 projectId 非法：${JSON.stringify(projectId)}` };
    }
    if (seen.has(projectId)) return { ok: false, kind: 'invalid', message: `库清单里有重复的 projectId：${projectId}` };
    seen.add(projectId);
    if (!Number.isInteger(entry.contentRevision) || (entry.contentRevision as number) < 1) {
      return { ok: false, kind: 'invalid', message: `项目 ${projectId} 的 contentRevision 非法` };
    }
    if (typeof entry.contentHash !== 'string' || !SHA256_HEX.test(entry.contentHash)) {
      return { ok: false, kind: 'invalid', message: `项目 ${projectId} 的 contentHash 非法` };
    }
    if (typeof entry.createdAt !== 'number' || typeof entry.updatedAt !== 'number') {
      return { ok: false, kind: 'invalid', message: `项目 ${projectId} 缺少时间戳` };
    }
    projects.push({
      projectId,
      contentRevision: entry.contentRevision as number,
      contentHash: entry.contentHash,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    });
  }

  let lastOperation: CommitReceipt | null = null;
  if (isRecord(raw.lastOperation) && typeof raw.lastOperation.operationId === 'string') {
    lastOperation = {
      operationId: raw.lastOperation.operationId,
      revision: typeof raw.lastOperation.revision === 'number' ? raw.lastOperation.revision : 0,
      committedAt: typeof raw.lastOperation.committedAt === 'number' ? raw.lastOperation.committedAt : 0,
    };
  }

  let currentProjectId = typeof raw.currentProjectId === 'string' ? raw.currentProjectId : null;
  if (currentProjectId !== null && !seen.has(currentProjectId)) currentProjectId = null;
  if (currentProjectId === null && projects.length > 0) currentProjectId = projects[0]!.projectId;

  return {
    ok: true,
    manifest: {
      formatVersion: LIBRARY_FORMAT_VERSION,
      libraryId: raw.libraryId,
      revision: raw.revision as number,
      currentProjectId,
      projects,
      lastOperation,
    },
  };
}

export function serializeManifest(manifest: LibraryManifest): string {
  return JSON.stringify(
    {
      formatVersion: manifest.formatVersion,
      libraryId: manifest.libraryId,
      revision: manifest.revision,
      currentProjectId: manifest.currentProjectId,
      projects: manifest.projects.map((p) => ({
        projectId: p.projectId,
        contentRevision: p.contentRevision,
        contentHash: p.contentHash,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
      lastOperation: manifest.lastOperation,
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// 写锁
// ---------------------------------------------------------------------------

export interface LockInfo {
  pid: number;
  host: string;
  sessionId: string;
  startedAt: string;
}

export interface LockHandle {
  info: LockInfo;
  path: string;
  release(): void;
}

export type AcquireLockResult = { ok: true; lock: LockHandle } | { ok: false; message: string };

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLockInfo(path: string): LockInfo | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) return null;
    const pid = typeof parsed.pid === 'number' ? parsed.pid : Number.NaN;
    const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId : '';
    if (!Number.isInteger(pid) || sessionId === '') return null;
    return {
      pid,
      sessionId,
      host: typeof parsed.host === 'string' ? parsed.host : 'unknown',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * 取得目录写所有权。
 * 只有确认原持有者进程已经结束时才接管；不能只按锁文件年龄抢占，
 * 也不能在无法判断持有者状态时抢占（宁可报告占用）。
 */
export function acquireWriterLock(
  paths: LibraryPaths,
  options: { sessionId?: string; now?: () => number } = {},
): AcquireLockResult {
  const now = options.now ?? Date.now;
  const info: LockInfo = {
    pid: process.pid,
    host: hostname(),
    sessionId: options.sessionId ?? randomUUID(),
    startedAt: new Date(now()).toISOString(),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(paths.lock, 'wx');
      try {
        writeSync(fd, JSON.stringify(info));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return {
        ok: true,
        lock: {
          info,
          path: paths.lock,
          release: () => {
            const current = readLockInfo(paths.lock);
            if (current?.sessionId !== info.sessionId) return;
            try {
              unlinkSync(paths.lock);
            } catch {
              /* 已被清理 */
            }
          },
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return { ok: false, message: `无法创建写锁文件：${describeError(error)}` };
      }
      const existing = readLockInfo(paths.lock);
      if (!existing) {
        return {
          ok: false,
          message: `写锁文件 ${paths.lock} 无法解析：请确认没有其他 Bridge 在使用该目录后手动删除它`,
        };
      }
      const sameHost = existing.host === info.host;
      if (!sameHost || isProcessAlive(existing.pid)) {
        return {
          ok: false,
          message: `项目库已被另一个 Bridge 占用（pid ${existing.pid}，${existing.host}，会话 ${existing.sessionId}）`,
        };
      }
      // 同一台机器上原持有者已结束：接管
      try {
        unlinkSync(paths.lock);
      } catch (retryError) {
        return { ok: false, message: `无法接管写锁：${describeError(retryError)}` };
      }
    }
  }
  return { ok: false, message: '无法取得项目库写锁' };
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

export interface LoadedProject {
  projectId: string;
  createdAt: number;
  updatedAt: number;
  contentRevision: number;
  composition: CycleComposition;
  raw: string;
  hash: string;
}

export interface LibrarySnapshot {
  root: string;
  libraryId: string;
  manifest: LibraryManifest;
  /** 能通过校验的项目；有问题时是整库的子集 */
  projects: LoadedProject[];
  issues: LibraryIssue[];
  /** 原始清单文本，读取失败时用于原样下载 */
  manifestRaw: string | null;
}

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

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** 目录枚举：不存在视为空，其他错误必须抛出（不能把读失败当成没有文件） */
function listDirStrict(path: string): string[] {
  try {
    return readdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

/** 目录 fsync 在 Windows 上不可用，失败不影响已落盘的文件 */
function flushDir(path: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    fsyncSync(fd);
  } catch {
    /* 该平台不支持目录 fsync */
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** 写到临时文件 → fsync → 原子替换目标文件 */
export function atomicWriteFile(target: string, content: string): void {
  const tmp = `${target}.tmp-${randomUUID()}`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw error;
  }
  flushDir(join(target, '..'));
}

/** 读取并校验一个作品版本文件 */
export function readVersionFile(
  root: string,
  projectId: string,
  contentRevision: number,
  expectedHash: string | null,
): { ok: true; raw: string; hash: string; composition: CycleComposition } | { ok: false; kind: LibraryIssueKind; message: string } {
  const file = revisionFile(root, projectId, contentRevision);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, kind: 'missing-file', message: `作品文件无法读取：${describeError(error)}` };
  }
  const hash = sha256(raw);
  if (expectedHash && hash !== expectedHash) {
    return { ok: false, kind: 'hash-mismatch', message: `作品文件哈希不匹配（清单 ${expectedHash.slice(0, 12)}…，实际 ${hash.slice(0, 12)}…）` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, kind: 'invalid-content', message: `作品文件不是合法 JSON：${describeError(error)}` };
  }
  const result = parseComposition(parsed);
  if (!result.ok) return { ok: false, kind: 'invalid-content', message: result.message };
  return { ok: true, raw, hash, composition: result.project };
}

/** 写入一个不可变作品版本（版本文件已存在时视为同内容复用，由调用方校验哈希） */
export function writeVersionFile(root: string, projectId: string, contentRevision: number, composition: CycleComposition): { raw: string; hash: string } {
  const raw = serializeComposition(composition);
  const file = revisionFile(root, projectId, contentRevision);
  ensureDir(join(root, 'projects', projectId, 'revisions'));
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8');
    if (sha256(existing) !== sha256(raw)) {
      throw new Error(`作品版本 ${projectId}/${contentRevision} 已存在且内容不同：不可变版本不能被覆盖`);
    }
    return { raw: existing, hash: sha256(existing) };
  }
  atomicWriteFile(file, raw);
  const written = readFileSync(file, 'utf8');
  const hash = sha256(written);
  if (written !== raw) throw new Error(`作品版本写入后回读不一致：${projectId}/${contentRevision}`);
  return { raw: written, hash };
}

function newLibraryId(now: number): string {
  return `lib-${now.toString(36)}-${randomUUID().slice(0, 8)}`;
}

function emptyLibraryManifest(libraryId: string, now: number): { manifest: LibraryManifest; composition: CycleComposition } {
  const composition: CycleComposition = {
    schemaVersion: 2,
    title: '未命名作品',
    versionId: 'SIM_Test',
    timing: { referenceDurationSec: null, source: 'unknown', confirmed: false },
    clips: [],
  };
  const projectId = `proj-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
  return {
    composition,
    manifest: {
      formatVersion: LIBRARY_FORMAT_VERSION,
      libraryId,
      revision: 1,
      currentProjectId: projectId,
      projects: [
        {
          projectId,
          contentRevision: 1,
          contentHash: sha256(serializeComposition(composition)),
          createdAt: now,
          updatedAt: now,
        },
      ],
      lastOperation: null,
    },
  };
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
      for (const dir of [paths.projects, paths.recoveryAuto, paths.recoveryCheckpoints, paths.tmp]) {
        ensureDir(dir);
      }
      const { manifest, composition } = emptyLibraryManifest(newLibraryId(now()), now());
      const record = manifest.projects[0]!;
      writeVersionFile(paths.root, record.projectId, record.contentRevision, composition);
      atomicWriteFile(paths.manifest, serializeManifest(manifest));
    } catch (error) {
      return fail('access-denied', `初始化项目库失败：${describeError(error)}`);
    }
  } else if (state === 'non-empty-without-manifest') {
    return fail('needs-recovery', `项目库目录 ${paths.root} 非空但缺少 ${MANIFEST_NAME}：请确认目录或改用恢复点`);
  }

  let manifestRaw: string;
  try {
    manifestRaw = readFileSync(paths.manifest, 'utf8');
  } catch (error) {
    return fail('access-denied', `无法读取库清单：${describeError(error)}`);
  }
  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestRaw);
  } catch (error) {
    return fail('invalid-manifest', `库清单不是合法 JSON：${describeError(error)}`);
  }
  const parsed = parseManifest(parsedManifest);
  if (!parsed.ok) {
    return fail(parsed.kind === 'unsupported-version' ? 'unsupported-version' : 'invalid-manifest', parsed.message);
  }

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

/** 读取整库：清单 + 能通过校验的作品；问题逐项目报告，不修改文件 */
export function readLibrary(paths: LibraryPaths): LibrarySnapshot {
  let manifestRaw: string | null = null;
  let manifest: LibraryManifest;
  const issues: LibraryIssue[] = [];
  try {
    manifestRaw = readFileSync(paths.manifest, 'utf8');
    const parsed = parseManifest(JSON.parse(manifestRaw));
    if (!parsed.ok) throw new Error(parsed.message);
    manifest = parsed.manifest;
  } catch (error) {
    throw new Error(`库清单无法读取：${describeError(error)}`);
  }

  const projects: LoadedProject[] = [];
  for (const record of manifest.projects) {
    const read = readVersionFile(paths.root, record.projectId, record.contentRevision, record.contentHash);
    if (!read.ok) {
      issues.push({ projectId: record.projectId, kind: read.kind, message: read.message });
      continue;
    }
    projects.push({
      projectId: record.projectId,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      contentRevision: record.contentRevision,
      composition: read.composition,
      raw: read.raw,
      hash: read.hash,
    });
  }

  return {
    root: paths.root,
    libraryId: manifest.libraryId,
    manifest,
    projects,
    issues,
    manifestRaw,
  };
}

// ---------------------------------------------------------------------------
// 提交
// ---------------------------------------------------------------------------

export interface LibraryCheckpoint {
  formatVersion: 1;
  kind: 'checkpoint';
  id: string;
  reason: CheckpointReason;
  createdAt: number;
  libraryId: string;
  /** 提交前的清单 */
  manifest: LibraryManifest;
  /** 本次新落盘、旧清单尚未引用的作品版本（含最新草稿） */
  pendingProjects: Array<{ projectId: string; contentRevision: number; contentHash: string }>;
}

export interface LibraryAutoSnapshot {
  formatVersion: 1;
  kind: 'auto';
  libraryId: string;
  revision: number;
  createdAt: number;
  manifest: LibraryManifest;
}

/** 自动恢复清单保留的份数 */
export const AUTO_RECOVERY_LIMIT = 20;

function listRevisionNumbers(root: string, projectId: string): number[] {
  return listDir(join(root, 'projects', projectId, 'revisions'))
    .map((name) => Number(name.replace(/\.v2\.json$/, '')))
    .filter((value) => Number.isInteger(value) && value > 0);
}

function checkpointId(now: number): string {
  return `cp-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
}

/** 写入删除 / 替换 / 恢复前的恢复点；失败时调用方必须中止本次提交 */
export function writeCheckpoint(
  paths: LibraryPaths,
  input: {
    reason: CheckpointReason;
    manifest: LibraryManifest;
    pendingProjects: LibraryCheckpoint['pendingProjects'];
    now: number;
  },
): LibraryCheckpoint {
  const checkpoint: LibraryCheckpoint = {
    formatVersion: 1,
    kind: 'checkpoint',
    id: checkpointId(input.now),
    reason: input.reason,
    createdAt: input.now,
    libraryId: input.manifest.libraryId,
    manifest: input.manifest,
    pendingProjects: input.pendingProjects,
  };
  ensureDir(paths.recoveryCheckpoints);
  atomicWriteFile(join(paths.recoveryCheckpoints, `${checkpoint.id}.json`), JSON.stringify(checkpoint, null, 2));
  return checkpoint;
}

/** 记录最近一次成功提交的清单快照，并清理超出的旧快照 */
export function writeAutoRecovery(paths: LibraryPaths, manifest: LibraryManifest, now: number): void {
  const snapshot: LibraryAutoSnapshot = {
    formatVersion: 1,
    kind: 'auto',
    libraryId: manifest.libraryId,
    revision: manifest.revision,
    createdAt: now,
    manifest,
  };
  ensureDir(paths.recoveryAuto);
  atomicWriteFile(join(paths.recoveryAuto, `${manifest.revision}.json`), JSON.stringify(snapshot, null, 2));

  const files = listDir(paths.recoveryAuto)
    .filter((name) => name.endsWith('.json'))
    .map((name) => ({ name, revision: Number(name.replace(/\.json$/, '')) }))
    .filter((entry) => Number.isInteger(entry.revision))
    .sort((a, b) => b.revision - a.revision);
  for (const extra of files.slice(AUTO_RECOVERY_LIMIT)) {
    try {
      unlinkSync(join(paths.recoveryAuto, extra.name));
    } catch {
      /* 清理失败留到下次 */
    }
  }
}

/** 回读校验清单及其所有引用：切换前必须通过，否则不能替换正式清单 */
function verifyManifestReferences(paths: LibraryPaths, raw: unknown): { ok: boolean; message: string } {
  const parsed = parseManifest(raw);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  for (const record of parsed.manifest.projects) {
    const read = readVersionFile(paths.root, record.projectId, record.contentRevision, record.contentHash);
    if (!read.ok) return { ok: false, message: `项目 ${record.projectId}：${read.message}` };
  }
  return { ok: true, message: '' };
}

/**
 * 一次文件提交（docs/music-project.md「文件提交与启动恢复」）。
 *
 * 顺序：核对库身份与修订 → 作品写入 .tmp 并回读校验 → 放入不可变版本路径 →
 * （可选）写恢复点 → 临时清单回读校验 → 原子替换正式清单 → 提交后维护。
 * 清单替换是唯一提交点；之前任何失败都保持旧清单有效。
 */
export function commitLibrary(paths: LibraryPaths, request: CommitRequest, options: { now?: () => number } = {}): CommitResult {
  const now = options.now ?? Date.now;

  let manifest: LibraryManifest;
  try {
    const parsed = parseManifest(JSON.parse(readFileSync(paths.manifest, 'utf8')));
    if (!parsed.ok) return { ok: false, reason: 'write-failed', message: parsed.message };
    manifest = parsed.manifest;
  } catch (error) {
    return { ok: false, reason: 'write-failed', message: `库清单无法读取：${describeError(error)}` };
  }

  if (manifest.libraryId !== request.libraryId) {
    return {
      ok: false,
      reason: 'library-mismatch',
      message: `请求的库 ${request.libraryId} 与目录里的库 ${manifest.libraryId} 不一致`,
      storedRevision: manifest.revision,
    };
  }
  // 回执丢失后的重试：同一 operationId 已经提交过，直接返回结果，不重复写入
  if (manifest.lastOperation?.operationId === request.operationId) {
    return {
      ok: true,
      written: false,
      libraryId: manifest.libraryId,
      revision: manifest.revision,
      operationId: request.operationId,
    };
  }
  if (request.baseRevision !== manifest.revision) {
    return {
      ok: false,
      reason: 'conflict',
      message: `项目库已被其他会话修改（目录修订 ${manifest.revision}，本次基于 ${request.baseRevision}）`,
      storedRevision: manifest.revision,
    };
  }

  // 清单里已有的引用必须都能读到，否则这次提交会把损坏/缺失的作品从清单抹掉
  for (const record of manifest.projects) {
    const provided = request.projects.find((project) => project.projectId === record.projectId);
    if (provided?.composition !== undefined) continue;
    const existing = readVersionFile(paths.root, record.projectId, record.contentRevision, record.contentHash);
    if (!existing.ok) {
      return {
        ok: false,
        reason: 'reference-check-failed',
        message: `现有作品 ${record.projectId} 无法校验（${existing.message}）：先处理损坏文件或从恢复点恢复；普通提交不会把它从清单中移除`,
      };
    }
  }

  const txnDir = join(paths.tmp, `txn-${randomUUID()}`);
  const cleanupTxn = () => {
    try {
      removeDir(txnDir);
    } catch {
      /* 启动恢复时会清理残留临时目录 */
    }
  };
  try {
    ensureDir(txnDir);
  } catch (error) {
    return { ok: false, reason: 'write-failed', message: `无法创建临时目录：${describeError(error)}` };
  }

  const nextProjects: ManifestProject[] = [];
  const pendingProjects: LibraryCheckpoint['pendingProjects'] = [];
  const seen = new Set<string>();

  for (const input of request.projects) {
    if (!SAFE_ID.test(input.projectId)) {
      cleanupTxn();
      return { ok: false, reason: 'invalid-content', message: `项目标识非法：${JSON.stringify(input.projectId)}` };
    }
    if (seen.has(input.projectId)) {
      cleanupTxn();
      return { ok: false, reason: 'invalid-content', message: `提交里有重复的 projectId：${input.projectId}` };
    }
    seen.add(input.projectId);

    const previous = manifest.projects.find((p) => p.projectId === input.projectId) ?? null;
    if (input.composition === undefined) {
      if (!previous) {
        cleanupTxn();
        return {
          ok: false,
          reason: 'invalid-content',
          message: `项目 ${input.projectId} 既没有内容，也不在现有清单里`,
        };
      }
      nextProjects.push({ ...previous });
      continue;
    }

    const parsed = parseComposition(input.composition);
    if (!parsed.ok) {
      cleanupTxn();
      return {
        ok: false,
        reason: 'invalid-content',
        message: `项目 ${input.projectId} 内容不合法：${parsed.message}`,
      };
    }
    const serialized = serializeComposition(parsed.project);
    const hash = sha256(serialized);
    if (previous && previous.contentHash === hash) {
      // 内容没变（只改顺序或当前指针）：沿用不可变版本与 updatedAt
      nextProjects.push({ ...previous });
      continue;
    }

    const contentRevision = Math.max(previous?.contentRevision ?? 0, ...listRevisionNumbers(paths.root, input.projectId)) + 1;
    try {
      const tmpFile = join(txnDir, `${input.projectId}.v2.json`);
      atomicWriteFile(tmpFile, serialized);
      const reread = readFileSync(tmpFile, 'utf8');
      if (reread !== serialized || sha256(reread) !== hash) throw new Error('临时作品回读与写入不一致');
      ensureDir(join(paths.root, 'projects', input.projectId, 'revisions'));
      const target = revisionFile(paths.root, input.projectId, contentRevision);
      if (existsSync(target)) throw new Error(`作品版本已存在：${target}`);
      renameSync(tmpFile, target);
      flushDir(join(paths.root, 'projects', input.projectId, 'revisions'));
    } catch (error) {
      cleanupTxn();
      return {
        ok: false,
        reason: 'write-failed',
        message: `写入作品版本失败（${input.projectId}）：${describeError(error)}`,
      };
    }

    const record: ManifestProject = {
      projectId: input.projectId,
      contentRevision,
      contentHash: hash,
      createdAt: previous?.createdAt ?? now(),
      updatedAt: now(),
    };
    nextProjects.push(record);
    pendingProjects.push({ projectId: record.projectId, contentRevision: record.contentRevision, contentHash: record.contentHash });
  }

  const nextRevision = manifest.revision + 1;
  const nextManifest: LibraryManifest = {
    formatVersion: LIBRARY_FORMAT_VERSION,
    libraryId: manifest.libraryId,
    revision: nextRevision,
    currentProjectId:
      request.currentProjectId !== null && seen.has(request.currentProjectId)
        ? request.currentProjectId
        : (nextProjects[0]?.projectId ?? null),
    projects: nextProjects,
    lastOperation: { operationId: request.operationId, revision: nextRevision, committedAt: now() },
  };

  // 破坏性操作：恢复点落盘失败就不提交，避免删掉唯一可用的数据
  if (request.checkpoint) {
    try {
      writeCheckpoint(paths, { reason: request.checkpoint, manifest, pendingProjects, now: now() });
    } catch (error) {
      cleanupTxn();
      return {
        ok: false,
        reason: 'write-failed',
        message: `建立恢复点失败，已取消本次提交：${describeError(error)}`,
      };
    }
  }

  const switched = switchManifest(paths, nextManifest, txnDir);
  if (!switched.ok) {
    cleanupTxn();
    return {
      ok: false,
      reason: 'reference-check-failed',
      message: `提交未生效（旧清单继续有效）：${switched.message}`,
    };
  }

  // 提交已经完成：维护失败单独报告，不能把成功说成未提交
  let maintenance: string | undefined;
  try {
    writeAutoRecovery(paths, nextManifest, now());
  } catch (error) {
    maintenance = `自动恢复清单写入失败：${describeError(error)}`;
  }
  cleanupTxn();

  return {
    ok: true,
    written: true,
    libraryId: nextManifest.libraryId,
    revision: nextRevision,
    operationId: request.operationId,
    ...(maintenance ? { maintenance } : {}),
  };
}

// ---------------------------------------------------------------------------
// 维护
// ---------------------------------------------------------------------------

export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 恢复记录
// ---------------------------------------------------------------------------

export type RecoveryReadResult =
  | {
      ok: true;
      entry: RecoveryEntry;
      manifest: LibraryManifest;
      projects: RecoveryProjectSummary[];
      /** 恢复记录里无法校验的引用 */
      issues: LibraryIssue[];
    }
  | { ok: false; message: string };

type RecoveryFile = LibraryAutoSnapshot | LibraryCheckpoint;

function recoveryFilePath(paths: LibraryPaths, id: string): string | null {
  if (id.startsWith('auto:')) {
    const revision = Number(id.slice('auto:'.length));
    if (!Number.isInteger(revision) || revision < 1) return null;
    return join(paths.recoveryAuto, `${revision}.json`);
  }
  if (!SAFE_ID.test(id)) return null;
  return join(paths.recoveryCheckpoints, `${id}.json`);
}

function readRecoveryFile(file: string): RecoveryFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const parsedManifest = parseManifest(parsed.manifest);
  if (!parsedManifest.ok) return null;
  const libraryId = typeof parsed.libraryId === 'string' ? parsed.libraryId : parsedManifest.manifest.libraryId;

  if (parsed.kind === 'auto') {
    return {
      formatVersion: 1,
      kind: 'auto',
      libraryId,
      revision: parsedManifest.manifest.revision,
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
      manifest: parsedManifest.manifest,
    };
  }
  if (parsed.kind === 'checkpoint') {
    const reason = parsed.reason;
    if (reason !== 'before-delete' && reason !== 'before-replace' && reason !== 'before-restore') return null;
    const pendingProjects: LibraryCheckpoint['pendingProjects'] = [];
    if (Array.isArray(parsed.pendingProjects)) {
      for (const item of parsed.pendingProjects) {
        if (
          isRecord(item) &&
          typeof item.projectId === 'string' &&
          SAFE_ID.test(item.projectId) &&
          typeof item.contentRevision === 'number' &&
          Number.isInteger(item.contentRevision) &&
          typeof item.contentHash === 'string'
        ) {
          pendingProjects.push({ projectId: item.projectId, contentRevision: item.contentRevision, contentHash: item.contentHash });
        }
      }
    }
    return {
      formatVersion: 1,
      kind: 'checkpoint',
      id: typeof parsed.id === 'string' ? parsed.id : file,
      reason,
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
      libraryId,
      manifest: parsedManifest.manifest,
      pendingProjects,
    };
  }
  return null;
}

function entryOf(id: string, file: RecoveryFile): RecoveryEntry {
  return {
    id,
    kind: file.kind,
    reason: file.kind === 'auto' ? 'auto' : file.reason,
    createdAt: file.createdAt,
    libraryId: file.libraryId,
    revision: file.manifest.revision,
    projectCount: file.manifest.projects.length,
  };
}

/** 恢复记录元数据，按时间倒序；读不出来的记录不列出（不删除） */
export function listRecoveryEntries(paths: LibraryPaths): RecoveryEntry[] {
  const entries: RecoveryEntry[] = [];
  for (const name of listDir(paths.recoveryAuto)) {
    const revision = Number(name.replace(/\.json$/, ''));
    if (!name.endsWith('.json') || !Number.isInteger(revision)) continue;
    const file = readRecoveryFile(join(paths.recoveryAuto, name));
    if (!file || file.kind !== 'auto') continue;
    entries.push(entryOf(`auto:${revision}`, file));
  }
  for (const name of listDir(paths.recoveryCheckpoints)) {
    if (!name.endsWith('.json')) continue;
    const id = name.replace(/\.json$/, '');
    const file = readRecoveryFile(join(paths.recoveryCheckpoints, name));
    if (!file || file.kind !== 'checkpoint') continue;
    entries.push(entryOf(id, file));
  }
  return entries.sort((a, b) => b.createdAt - a.createdAt);
}

/** 读取并校验一条恢复记录：恢复前必须先能通过校验 */
export function readRecoveryEntry(paths: LibraryPaths, id: string): RecoveryReadResult {
  const file = recoveryFilePath(paths, id);
  if (!file) return { ok: false, message: `恢复记录标识非法：${id}` };
  const parsed = readRecoveryFile(file);
  if (!parsed) return { ok: false, message: `恢复记录无法读取或格式不正确：${file}` };

  const issues: LibraryIssue[] = [];
  const projects: RecoveryProjectSummary[] = [];
  for (const record of parsed.manifest.projects) {
    const read = readVersionFile(paths.root, record.projectId, record.contentRevision, record.contentHash);
    if (!read.ok) {
      issues.push({ projectId: record.projectId, kind: read.kind, message: read.message });
      continue;
    }
    projects.push({ projectId: record.projectId, title: read.composition.title, contentRevision: record.contentRevision });
  }
  return { ok: true, entry: entryOf(id, parsed), manifest: parsed.manifest, projects, issues };
}

/**
 * 用恢复记录的清单内容产生一次新提交。
 * 恢复也保持目标 libraryId、修订递增，并先为当前数据写「恢复前」恢复点。
 */
export function restoreRecovery(
  paths: LibraryPaths,
  request: RestoreRequest,
  options: { now?: () => number } = {},
): RestoreResult {
  const now = options.now ?? Date.now;

  // 恢复点本身必须可读且能完整校验
  const read = readRecoveryEntry(paths, request.recoveryId);
  if (!read.ok) return { ok: false, reason: 'not-found', message: read.message };
  if (read.issues.length > 0) {
    return {
      ok: false,
      reason: 'invalid-recovery',
      message: `恢复记录里有无法校验的作品：${read.issues[0]!.message}`,
    };
  }

  // 主清单可能损坏或缺失：这时恢复点是唯一的完整来源，不能因此拒绝恢复
  let current: LibraryManifest | null = null;
  let currentRaw: string | null = null;
  try {
    currentRaw = readFileSync(paths.manifest, 'utf8');
    const parsed = parseManifest(JSON.parse(currentRaw));
    if (parsed.ok) current = parsed.manifest;
  } catch {
    current = null;
  }

  if (current) {
    if (typeof request.baseRevision === 'number' && request.baseRevision !== current.revision) {
      return {
        ok: false,
        reason: 'conflict',
        message: `项目库已被其他会话修改（目录修订 ${current.revision}，本次基于 ${request.baseRevision}）`,
        storedRevision: current.revision,
      };
    }
    try {
      writeCheckpoint(paths, { reason: 'before-restore', manifest: current, pendingProjects: [], now: now() });
    } catch (error) {
      return {
        ok: false,
        reason: 'write-failed',
        message: `建立恢复前恢复点失败，已取消恢复：${describeError(error)}`,
      };
    }
  } else if (currentRaw !== null) {
    // 清单损坏：先原样备份，恢复不能把唯一证据覆盖掉
    try {
      const backupDir = join(paths.recoveryCheckpoints, `restore-${now().toString(36)}-${randomUUID().slice(0, 6)}`);
      ensureDir(backupDir);
      atomicWriteFile(join(backupDir, MANIFEST_NAME), currentRaw);
    } catch (error) {
      return {
        ok: false,
        reason: 'write-failed',
        message: `备份损坏的库清单失败，已取消恢复：${describeError(error)}`,
      };
    }
  }

  const nextRevision = Math.max(current?.revision ?? 0, read.manifest.revision) + 1;
  const nextManifest: LibraryManifest = {
    ...read.manifest,
    formatVersion: LIBRARY_FORMAT_VERSION,
    // 目标库还在就保持它的身份；从损坏清单恢复时沿用恢复点自己的库身份
    libraryId: current?.libraryId ?? read.manifest.libraryId,
    revision: nextRevision,
    lastOperation: { operationId: request.operationId, revision: nextRevision, committedAt: now() },
  };

  const switched = switchManifest(paths, nextManifest);
  if (!switched.ok) {
    return { ok: false, reason: 'write-failed', message: `恢复未生效（现有数据保持不变）：${switched.message}` };
  }
  try {
    writeAutoRecovery(paths, nextManifest, now());
  } catch {
    /* 提交已完成，维护失败不影响结果 */
  }
  return {
    ok: true,
    revision: nextRevision,
    operationId: request.operationId,
    message: `已恢复 ${read.projects.length} 个项目（修订 ${nextRevision}）`,
  };
}

/** 独立恢复入口：不依赖主库可写会话（清单损坏时也能用恢复点重建） */
export function restoreLibrary(options: { dir: string; request: RestoreRequest; now?: () => number }): RestoreResult {
  const paths = libraryPaths(options.dir);
  try {
    ensureDir(paths.root);
  } catch (error) {
    return { ok: false, reason: 'write-failed', message: `无法访问项目库目录：${describeError(error)}` };
  }
  const acquired = acquireWriterLock(paths, { now: options.now });
  if (!acquired.ok) return { ok: false, reason: 'write-failed', message: acquired.message };
  try {
    return restoreRecovery(paths, options.request, { now: options.now });
  } finally {
    acquired.lock.release();
  }
}

// ---------------------------------------------------------------------------
// 版本清理与临时文件
// ---------------------------------------------------------------------------

/** 临时清单写入 → 回读校验所有引用 → 原子替换正式清单 */
function switchManifest(
  paths: LibraryPaths,
  manifest: LibraryManifest,
  txnDir?: string,
): { ok: true } | { ok: false; message: string } {
  const dir = txnDir ?? join(paths.tmp, `txn-${randomUUID()}`);
  const ownDir = txnDir === undefined;
  try {
    ensureDir(dir);
    const tmp = join(dir, MANIFEST_NAME);
    atomicWriteFile(tmp, serializeManifest(manifest));
    const verify = verifyManifestReferences(paths, JSON.parse(readFileSync(tmp, 'utf8')));
    if (!verify.ok) throw new Error(verify.message);
    renameSync(tmp, paths.manifest);
    flushDir(paths.root);
    return { ok: true };
  } catch (error) {
    if (ownDir) {
      try {
        removeDir(dir);
      } catch {
        /* ignore */
      }
    }
    return { ok: false, message: describeError(error) };
  } finally {
    if (ownDir) {
      try {
        removeDir(dir);
      } catch {
        /* ignore */
      }
    }
  }
}

/** 当前清单、所有恢复记录与恢复点里引用到的作品版本 */
function referencedVersions(paths: LibraryPaths): { ok: true; refs: Set<string> } | { ok: false; message: string } {
  const refs = new Set<string>();
  let current: LibraryManifest;
  try {
    const parsed = parseManifest(JSON.parse(readFileSync(paths.manifest, 'utf8')));
    if (!parsed.ok) return { ok: false, message: parsed.message };
    current = parsed.manifest;
  } catch (error) {
    return { ok: false, message: `库清单无法读取：${describeError(error)}` };
  }

  const add = (manifest: LibraryManifest) => {
    for (const project of manifest.projects) refs.add(`${project.projectId}:${project.contentRevision}`);
  };
  add(current);
  try {
    for (const name of listDirStrict(paths.recoveryAuto)) {
      if (!name.endsWith('.json')) continue;
      const file = readRecoveryFile(join(paths.recoveryAuto, name));
      // 读不出来的恢复记录可能仍引用着作品版本：无法核对就不能当成“没有引用”
      if (!file) return { ok: false, message: `恢复记录 ${name} 无法解析，无法核对引用` };
      add(file.manifest);
    }
    for (const name of listDirStrict(paths.recoveryCheckpoints)) {
      if (!name.endsWith('.json')) continue;
      const file = readRecoveryFile(join(paths.recoveryCheckpoints, name));
      if (!file) return { ok: false, message: `恢复记录 ${name} 无法解析，无法核对引用` };
      add(file.manifest);
      if (file.kind === 'checkpoint') {
        for (const pending of file.pendingProjects) refs.add(`${pending.projectId}:${pending.contentRevision}`);
      }
    }
  } catch (error) {
    return { ok: false, message: `无法枚举恢复记录：${describeError(error)}` };
  }
  return { ok: true, refs };
}

/** 未被当前清单或任何恢复记录引用的作品版本（清理候选） */
export function listUnreferencedRevisions(paths: LibraryPaths): UnreferencedRevision[] {
  const refs = referencedVersions(paths);
  if (!refs.ok) throw new Error(refs.message);

  const out: UnreferencedRevision[] = [];
  for (const projectId of listDirStrict(paths.projects)) {
    if (!SAFE_ID.test(projectId)) continue;
    const dir = join(paths.projects, projectId, 'revisions');
    for (const name of listDir(dir)) {
      const match = /^(\d+)\.v2\.json$/.exec(name);
      if (!match) continue;
      const contentRevision = Number(match[1]);
      if (refs.refs.has(`${projectId}:${contentRevision}`)) continue;
      const file = join(dir, name);
      let bytes = 0;
      try {
        bytes = statSync(file).size;
      } catch {
        continue;
      }
      out.push({ projectId, contentRevision, file, bytes });
    }
  }
  return out;
}

/**
 * 清理未引用版本：先核对引用（清单读不出来就拒绝清理），
 * 只有当前清单与任何恢复记录都不引用的文件才会被删除。
 */
export function cleanupUnreferenced(paths: LibraryPaths, options: { dryRun?: boolean } = {}): CleanupResult {
  let candidates: UnreferencedRevision[];
  try {
    candidates = listUnreferencedRevisions(paths);
  } catch (error) {
    return { ok: false, message: `清理前无法核对引用：${describeError(error)}`, candidates: [], deleted: 0, bytes: 0 };
  }
  const totalBytes = candidates.reduce((sum, item) => sum + item.bytes, 0);
  if (options.dryRun) return { ok: true, candidates, deleted: 0, bytes: totalBytes };

  let deleted = 0;
  let freed = 0;
  for (const candidate of candidates) {
    try {
      unlinkSync(candidate.file);
      deleted += 1;
      freed += candidate.bytes;
    } catch {
      /* 下次再清 */
    }
  }
  return { ok: true, candidates, deleted, bytes: freed };
}

/** 启动恢复：持锁时不存在活跃事务，残留临时目录可以清理 */
export function cleanupTempDirs(paths: LibraryPaths): { removed: number } {
  let removed = 0;
  for (const name of listDir(paths.tmp)) {
    try {
      removeDir(join(paths.tmp, name));
      removed += 1;
    } catch {
      /* 稍后重试 */
    }
  }
  return { removed };
}

// ---------------------------------------------------------------------------
// 清单原文、恢复记录删除与受控重建
// ---------------------------------------------------------------------------

/** 读取清单原文：用于读取失败时下载备份，不做任何改写 */
export function readManifestRaw(paths: LibraryPaths): { ok: true; raw: string } | { ok: false; message: string } {
  try {
    return { ok: true, raw: readFileSync(paths.manifest, 'utf8') };
  } catch (error) {
    return { ok: false, message: `无法读取库清单：${describeError(error)}` };
  }
}

/** 删除一条恢复记录；只删这一个文件，不碰当前清单与任何作品版本 */
export function deleteRecoveryEntry(paths: LibraryPaths, id: string): { ok: boolean; message?: string } {
  const file = recoveryFilePath(paths, id);
  if (!file) return { ok: false, message: `恢复记录标识非法：${id}` };
  if (!existsSync(file)) return { ok: false, message: '恢复记录已不存在' };
  try {
    unlinkSync(file);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: `删除恢复记录失败：${describeError(error)}` };
  }
}

export interface RebuildResult {
  ok: boolean;
  message: string;
  libraryId?: string;
  /** 原清单备份位置（没有可读清单时不产生备份） */
  backup?: string;
}

/**
 * 读取失败后的受控重建：先把现有清单原文备份到 `recovery/checkpoints/rebuild-<id>/`，
 * 再写入一个全新的空库。作品文件与恢复记录保持不动，仍可单独导出或从恢复点找回。
 * 调用方必须先让用户明确确认；这里不会自动触发。
 */
export function rebuildLibrary(options: { dir: string; now?: () => number }): RebuildResult {
  const paths = libraryPaths(options.dir);
  try {
    ensureDir(paths.root);
  } catch (error) {
    return { ok: false, message: `无法访问项目库目录：${describeError(error)}` };
  }

  const acquired = acquireWriterLock(paths, { now: options.now });
  if (!acquired.ok) return { ok: false, message: acquired.message };
  const lock = acquired.lock;

  try {
    const now = (options.now ?? Date.now)();
    let backup: string | undefined;
    if (existsSync(paths.manifest)) {
      const backupDir = join(paths.recoveryCheckpoints, `rebuild-${now.toString(36)}-${randomUUID().slice(0, 6)}`);
      try {
        ensureDir(backupDir);
        const raw = readFileSync(paths.manifest, 'utf8');
        atomicWriteFile(join(backupDir, MANIFEST_NAME), raw);
        backup = join(backupDir, MANIFEST_NAME);
      } catch (error) {
        // 备份失败就不能重建：否则会丢掉唯一可用的原文
        return { ok: false, message: `备份原清单失败，已取消重建：${describeError(error)}` };
      }
    }

    try {
      for (const dir of [paths.projects, paths.recoveryAuto, paths.recoveryCheckpoints, paths.tmp]) ensureDir(dir);
      const { manifest, composition } = emptyLibraryManifest(newLibraryId(now), now);
      const record = manifest.projects[0]!;
      writeVersionFile(paths.root, record.projectId, record.contentRevision, composition);
      atomicWriteFile(paths.manifest, serializeManifest(manifest));
      try {
        writeAutoRecovery(paths, manifest, now);
      } catch {
        /* 提交已完成，维护失败不影响结果 */
      }
      return {
        ok: true,
        libraryId: manifest.libraryId,
        message: backup ? `已重建空库，原清单备份在 ${backup}` : '已重建空库',
        ...(backup ? { backup } : {}),
      };
    } catch (error) {
      return { ok: false, message: `重建项目库失败：${describeError(error)}` };
    }
  } finally {
    lock.release();
  }
}
