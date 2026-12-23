import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  parseComposition, serializeComposition, type CycleComposition,
  type LibraryIssue, type LibraryIssueKind, type LibraryManifest, type ManifestProject,
} from '@ic/shared';
import { atomicWriteFile, describeError, ensureDir, flushDir, listDir } from './io.ts';
import { revisionDirectory, revisionFile } from './paths.ts';

export interface LoadedProject {
  projectId: string;
  createdAt: number;
  updatedAt: number;
  contentRevision: number;
  composition: CycleComposition;
  raw: string;
  hash: string;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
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

export function readProject(root: string, record: ManifestProject) {
  return readVersionFile(root, record.projectId, record.contentRevision, record.contentHash);
}

/** 逐项回读。恢复点只积累标题等摘要，整库读取才保留作品正文。 */
export function readProjects<T>(root: string, manifest: LibraryManifest, select: (project: LoadedProject) => T) {
  const projects: T[] = [];
  const issues: LibraryIssue[] = [];
  for (const record of manifest.projects) {
    const read = readProject(root, record);
    if (!read.ok) {
      issues.push({ projectId: record.projectId, kind: read.kind, message: read.message });
      continue;
    }
    const { projectId, createdAt, updatedAt, contentRevision } = record;
    projects.push(select({
      projectId, createdAt, updatedAt, contentRevision,
      composition: read.composition, raw: read.raw, hash: read.hash,
    }));
  }
  return { projects, issues };
}

/** 同一不可变版本只允许复用完全相同的内容。 */
export function writeVersionFile(
  root: string, projectId: string, contentRevision: number, composition: CycleComposition,
): { raw: string; hash: string } {
  const raw = serializeComposition(composition);
  const file = revisionFile(root, projectId, contentRevision);
  ensureDir(dirname(file));
  if (existsSync(file)) {
    if (readFileSync(file, 'utf8') !== raw) {
      throw new Error(`作品版本 ${projectId}/${contentRevision} 已存在且内容不同：不可变版本不能被覆盖`);
    }
  } else {
    atomicWriteFile(file, raw);
    if (readFileSync(file, 'utf8') !== raw) {
      throw new Error(`作品版本写入后回读不一致：${projectId}/${contentRevision}`);
    }
  }
  return { raw, hash: sha256(raw) };
}

/** 恢复旧清单或中断提交后，磁盘上可能仍有更高的版本，分配新号时全部跳过。 */
export function stageRevision(
  root: string, txnDir: string, projectId: string, previous: number, serialized: string, hash: string,
): number {
  const dir = revisionDirectory(root, projectId);
  let latest = previous;
  for (const name of listDir(dir)) {
    const n = Number(name.replace(/\.v2\.json$/, ''));
    if (Number.isInteger(n) && n > latest) latest = n;
  }
  const revision = latest + 1;
  const tmpFile = join(txnDir, `${projectId}.v2.json`);
  atomicWriteFile(tmpFile, serialized);
  const reread = readFileSync(tmpFile, 'utf8');
  if (reread !== serialized || sha256(reread) !== hash) throw new Error('临时作品回读与写入不一致');
  ensureDir(dir);
  const target = revisionFile(root, projectId, revision);
  if (existsSync(target)) throw new Error(`作品版本已存在：${target}`);
  renameSync(tmpFile, target);
  flushDir(dir);
  return revision;
}
