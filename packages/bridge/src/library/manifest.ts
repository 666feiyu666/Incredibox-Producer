import { readFileSync } from 'node:fs';
import { LIBRARY_FORMAT_VERSION, type CommitReceipt, type LibraryManifest, type ManifestProject } from '@ic/shared';
import { describeError, isRecord } from './io.ts';
import { isSafeId, type LibraryPaths } from './paths.ts';

const SHA256_HEX = /^[0-9a-f]{64}$/;

export type ManifestParseResult =
  | { ok: true; manifest: LibraryManifest }
  | { ok: false; kind: 'unsupported-version' | 'invalid'; message: string };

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
    if (!isSafeId(projectId)) {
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

/** 读取清单原文：用于读取失败时下载备份，不做任何改写 */
export function readManifestRaw(paths: LibraryPaths): { ok: true; raw: string } | { ok: false; message: string } {
  try {
    return { ok: true, raw: readFileSync(paths.manifest, 'utf8') };
  } catch (error) {
    return { ok: false, message: `无法读取库清单：${describeError(error)}` };
  }
}

/** 保留原文供故障恢复备份。特别区分无法访问、语法损坏与不支持的版本。 */
export function readManifest(paths: LibraryPaths) {
  const source = readManifestRaw(paths);
  if (!source.ok) return { ok: false, kind: 'access-denied', message: source.message, raw: null } as const;
  const { raw } = source;
  try {
    const parsed = parseManifest(JSON.parse(raw));
    return { ...parsed, raw };
  } catch (error) {
    return { ok: false, kind: 'invalid', message: `库清单不是合法 JSON：${describeError(error)}`, raw } as const;
  }
}
