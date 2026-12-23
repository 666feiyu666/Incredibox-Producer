import {
  LIBRARY_FORMAT_VERSION, parseComposition, serializeComposition,
  type CommitRequest, type CommitResult, type LibraryManifest, type ManifestProject,
} from '@ic/shared';
import { createTransaction, describeError, discardTransaction } from './io.ts';
import { isSafeId, type LibraryPaths } from './paths.ts';
import { readManifest } from './manifest.ts';
import { readProject, sha256, stageRevision } from './revisions.ts';
import { switchManifest } from './store.ts';
import { maintainAutoRecovery, writeCheckpoint, type LibraryCheckpoint } from './recovery.ts';

/**
 * 一次文件提交（docs/music-project.md「文件提交与启动恢复」）。
 *
 * 顺序：核对库身份与修订 → 作品写入 .tmp 并回读校验 → 放入不可变版本路径 →
 * （可选）写恢复点 → 临时清单回读校验 → 原子替换正式清单 → 提交后维护。
 * 清单替换是唯一提交点；之前任何失败都保持旧清单有效。
 */
export function commitLibrary(paths: LibraryPaths, request: CommitRequest, options: { now?: () => number } = {}): CommitResult {
  const now = options.now ?? Date.now;
  const stored = readManifest(paths);
  if (!stored.ok) return { ok: false, reason: 'write-failed', message: stored.message };
  const { manifest } = stored;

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
  const provided = new Set(request.projects.filter(p => p.composition !== undefined).map(p => p.projectId));
  for (const record of manifest.projects) {
    if (provided.has(record.projectId)) continue;
    const existing = readProject(paths.root, record);
    if (!existing.ok) {
      return {
        ok: false,
        reason: 'reference-check-failed',
        message: `现有作品 ${record.projectId} 无法校验（${existing.message}）：先处理损坏文件或从恢复点恢复；普通提交不会把它从清单中移除`,
      };
    }
  }

  let txnDir: string;
  try {
    txnDir = createTransaction(paths);
  } catch (error) {
    return { ok: false, reason: 'write-failed', message: `无法创建临时目录：${describeError(error)}` };
  }
  try {
    return commitTransaction(paths, request, manifest, txnDir, now);
  } finally {
    discardTransaction(txnDir);
  }
}

function commitTransaction(
  paths: LibraryPaths, request: CommitRequest, manifest: LibraryManifest, txnDir: string, now: () => number,
): CommitResult {
  const existing = new Map(manifest.projects.map(p => [p.projectId, p]));
  const nextProjects: ManifestProject[] = [];
  const pendingProjects: LibraryCheckpoint['pendingProjects'] = [];
  const seen = new Set<string>();

  for (const input of request.projects) {
    if (!isSafeId(input.projectId)) {
      return { ok: false, reason: 'invalid-content', message: `项目标识非法：${JSON.stringify(input.projectId)}` };
    }
    if (seen.has(input.projectId)) {
      return { ok: false, reason: 'invalid-content', message: `提交里有重复的 projectId：${input.projectId}` };
    }
    seen.add(input.projectId);

    const previous = existing.get(input.projectId);
    if (input.composition === undefined) {
      if (!previous) {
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

    let contentRevision: number;
    try {
      contentRevision = stageRevision(paths.root, txnDir, input.projectId, previous?.contentRevision ?? 0, serialized, hash);
    } catch (error) {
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
      return {
        ok: false,
        reason: 'write-failed',
        message: `建立恢复点失败，已取消本次提交：${describeError(error)}`,
      };
    }
  }

  const switched = switchManifest(paths, nextManifest, txnDir);
  if (!switched.ok) {
    return {
      ok: false,
      reason: 'reference-check-failed',
      message: `提交未生效（旧清单继续有效）：${switched.message}`,
    };
  }

  const maintenance = maintainAutoRecovery(paths, nextManifest, now);
  return {
    ok: true,
    written: true,
    libraryId: nextManifest.libraryId,
    revision: nextRevision,
    operationId: request.operationId,
    ...(maintenance ? { maintenance } : {}),
  };
}
