import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LIBRARY_FORMAT_VERSION, type LibraryManifest, type RestoreRequest, type RestoreResult } from '@ic/shared';
import { atomicWriteFile, describeError, ensureDir } from './io.ts';
import { libraryPaths, MANIFEST_NAME, type LibraryPaths } from './paths.ts';
import { readManifest } from './manifest.ts';
import { acquireWriterLock } from './writer-lock.ts';
import { initializeLibrary, newLibraryId, switchManifest } from './store.ts';
import { maintainAutoRecovery, readRecoveryEntry, writeCheckpoint } from './recovery.ts';

/** 无法用作普通恢复点的清单，按原文单独备份。 */
function backupManifest(paths: LibraryPaths, purpose: 'restore' | 'rebuild', now: number, raw: string): string {
  const dir = join(paths.recoveryCheckpoints, `${purpose}-${now.toString(36)}-${randomUUID().slice(0, 6)}`);
  ensureDir(dir);
  const file = join(dir, MANIFEST_NAME);
  atomicWriteFile(file, raw);
  return file;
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
  const stored = readManifest(paths);
  const current = stored.ok ? stored.manifest : null;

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
  } else if (stored.raw !== null) {
    // 清单损坏：先原样备份，恢复不能把唯一证据覆盖掉
    try {
      backupManifest(paths, 'restore', now(), stored.raw);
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
  maintainAutoRecovery(paths, nextManifest, now);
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
      try {
        backup = backupManifest(paths, 'rebuild', now, readFileSync(paths.manifest, 'utf8'));
      } catch (error) {
        // 备份失败就不能重建：否则会丢掉唯一可用的原文
        return { ok: false, message: `备份原清单失败，已取消重建：${describeError(error)}` };
      }
    }

    try {
      const manifest = initializeLibrary(paths, newLibraryId(now), now);
      maintainAutoRecovery(paths, manifest, () => now);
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
