import { statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { CleanupResult, UnreferencedRevision } from '@ic/shared';
import { describeError, listDir, listDirStrict, removeDir } from './io.ts';
import { isSafeId, revisionDirectory, type LibraryPaths } from './paths.ts';
import { readManifest } from './manifest.ts';
import { readRecoveryFile } from './recovery.ts';

/** 无法核对任一恢复记录时，停止清理，保留其可能引用的所有历史版本。 */
function referencedVersions(paths: LibraryPaths): Set<string> {
  const current = readManifest(paths);
  if (!current.ok) throw new Error(current.message);
  const refs = new Set<string>();
  const add = (projects: { projectId: string; contentRevision: number }[]) => {
    for (const p of projects) refs.add(`${p.projectId}:${p.contentRevision}`);
  };
  add(current.manifest.projects);
  for (const dir of [paths.recoveryAuto, paths.recoveryCheckpoints]) {
    for (const name of listDirStrict(dir)) {
      if (!name.endsWith('.json')) continue;
      const file = readRecoveryFile(join(dir, name));
      if (!file) throw new Error(`恢复记录 ${name} 无法解析，无法核对引用`);
      add(file.manifest.projects);
      if (file.kind === 'checkpoint') add(file.pendingProjects);
    }
  }
  return refs;
}

/** 未被当前清单或任何恢复记录引用的作品版本（清理候选） */
export function listUnreferencedRevisions(paths: LibraryPaths): UnreferencedRevision[] {
  const refs = referencedVersions(paths);

  const out: UnreferencedRevision[] = [];
  for (const projectId of listDirStrict(paths.projects)) {
    if (!isSafeId(projectId)) continue;
    const dir = revisionDirectory(paths.root, projectId);
    for (const name of listDir(dir)) {
      const match = /^(\d+)\.v2\.json$/.exec(name);
      if (!match) continue;
      const contentRevision = Number(match[1]);
      if (refs.has(`${projectId}:${contentRevision}`)) continue;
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
