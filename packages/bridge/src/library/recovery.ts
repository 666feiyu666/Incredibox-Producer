import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CheckpointReason, LibraryIssue, LibraryManifest, RecoveryEntry, RecoveryProjectSummary,
} from '@ic/shared';
import { atomicWriteFile, describeError, ensureDir, isRecord, listDir } from './io.ts';
import { isSafeId, recoveryFilePath, type LibraryPaths } from './paths.ts';
import { parseManifest } from './manifest.ts';
import { readProjects } from './revisions.ts';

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

/** 清单已成功切换，自动快照失败只能作为维护提示，不能把此次提交标为失败。 */
export function maintainAutoRecovery(paths: LibraryPaths, manifest: LibraryManifest, now: () => number): string | undefined {
  try {
    writeAutoRecovery(paths, manifest, now());
  } catch (error) {
    return `自动恢复清单写入失败：${describeError(error)}`;
  }
}

export function readRecoveryFile(file: string): RecoveryFile | null {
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
          isSafeId(item.projectId) &&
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

  const { projects, issues } = readProjects(paths.root, parsed.manifest, project => ({
    projectId: project.projectId, title: project.composition.title, contentRevision: project.contentRevision,
  }));
  return { ok: true, entry: entryOf(id, parsed), manifest: parsed.manifest, projects, issues };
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
