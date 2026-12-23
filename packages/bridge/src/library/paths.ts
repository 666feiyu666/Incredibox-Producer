import { join } from 'node:path';

export const MANIFEST_NAME = 'library.json';
export const LOCK_NAME = '.writer.lock';
/** 项目 ID 只允许这些字符：文件路径由校验过的 ID 推导，不接受任意路径 */
const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;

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

export function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ID.test(id);
}

export function assertSafeId(id: string): void {
  if (!isSafeId(id)) throw new Error(`标识非法（含路径或非法字符）：${JSON.stringify(id)}`);
}

export function revisionDirectory(root: string, projectId: string): string {
  assertSafeId(projectId);
  return join(root, 'projects', projectId, 'revisions');
}

/** 作品版本文件的相对位置（由校验过的 ID 推导，不接受外部路径） */
export function revisionFile(root: string, projectId: string, contentRevision: number): string {
  const dir = revisionDirectory(root, projectId);
  if (!Number.isInteger(contentRevision) || contentRevision < 1) {
    throw new Error(`作品版本号非法：${String(contentRevision)}`);
  }
  return join(dir, `${contentRevision}.v2.json`);
}

export function recoveryFilePath(paths: LibraryPaths, id: string): string | null {
  if (id.startsWith('auto:')) {
    const revision = Number(id.slice('auto:'.length));
    if (!Number.isInteger(revision) || revision < 1) return null;
    return join(paths.recoveryAuto, `${revision}.json`);
  }
  if (!isSafeId(id)) return null;
  return join(paths.recoveryCheckpoints, `${id}.json`);
}
