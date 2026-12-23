import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { emptyComposition, LIBRARY_FORMAT_VERSION, type LibraryIssue, type LibraryManifest } from '@ic/shared';
import { atomicWriteFile, createTransaction, describeError, discardTransaction, ensureDir, flushDir } from './io.ts';
import { MANIFEST_NAME, type LibraryPaths } from './paths.ts';
import { parseManifest, readManifest, serializeManifest } from './manifest.ts';
import { readProject, readProjects, writeVersionFile, type LoadedProject } from './revisions.ts';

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

export function newLibraryId(now: number): string {
  return `lib-${now.toString(36)}-${randomUUID().slice(0, 8)}`;
}

/** 首次打开和明确重建使用相同的目录与初始清单。 */
export function initializeLibrary(paths: LibraryPaths, libraryId: string, now: number): LibraryManifest {
  for (const dir of [paths.projects, paths.recoveryAuto, paths.recoveryCheckpoints, paths.tmp]) ensureDir(dir);
  const projectId = `proj-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
  const { hash } = writeVersionFile(paths.root, projectId, 1, emptyComposition());
  const manifest: LibraryManifest = {
    formatVersion: LIBRARY_FORMAT_VERSION,
    libraryId,
    revision: 1,
    currentProjectId: projectId,
    projects: [{ projectId, contentRevision: 1, contentHash: hash, createdAt: now, updatedAt: now }],
    lastOperation: null,
  };
  atomicWriteFile(paths.manifest, serializeManifest(manifest));
  return manifest;
}

/** 读取整库：清单 + 能通过校验的作品；问题逐项目报告，不修改文件 */
export function readLibrary(paths: LibraryPaths): LibrarySnapshot {
  const read = readManifest(paths);
  if (!read.ok) throw new Error(`库清单无法读取：${read.message}`);
  const { raw, manifest } = read;
  return {
    root: paths.root, libraryId: manifest.libraryId, manifest, manifestRaw: raw,
    ...readProjects(paths.root, manifest, project => project),
  };
}

/** 提交与恢复共用这一提交点。新清单的全部版本校验通过后才能替换当前清单。 */
export function switchManifest(
  paths: LibraryPaths, manifest: LibraryManifest, txnDir?: string,
): { ok: true } | { ok: false; message: string } {
  let dir = txnDir;
  try {
    dir ??= createTransaction(paths);
    const tmp = join(dir, MANIFEST_NAME);
    atomicWriteFile(tmp, serializeManifest(manifest));
    const parsed = parseManifest(JSON.parse(readFileSync(tmp, 'utf8')));
    if (!parsed.ok) return { ok: false, message: parsed.message };
    for (const record of parsed.manifest.projects) {
      const read = readProject(paths.root, record);
      if (!read.ok) return { ok: false, message: `项目 ${record.projectId}：${read.message}` };
    }
    renameSync(tmp, paths.manifest);
    flushDir(paths.root);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: describeError(error) };
  } finally {
    if (dir && !txnDir) discardTransaction(dir);
  }
}
