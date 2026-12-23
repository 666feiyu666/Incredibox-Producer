import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync,
  rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { LibraryPaths } from './paths.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** 目录枚举：不存在视为空，其他错误必须抛出（不能把读失败当成没有文件） */
export function listDirStrict(path: string): string[] {
  try {
    return readdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

/** 目录 fsync 在 Windows 上不可用，失败不影响已落盘的文件 */
export function flushDir(path: string): void {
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

export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** 独占创建文件，写入全部字节并刷盘。创建失败时不能删除其他会话的文件。 */
export function writeExclusive(file: string, content: string): void {
  const fd = openSync(file, 'wx');
  try {
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    try { unlinkSync(file); } catch { /* 保留原始写入错误 */ }
    throw error;
  }
}

/** 写到临时文件 → fsync → 原子替换目标文件 */
export function atomicWriteFile(target: string, content: string): void {
  const tmp = `${target}.tmp-${randomUUID()}`;
  writeExclusive(tmp, content);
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
  flushDir(dirname(target));
}

/** 只有创建事务的一方负责清理，提交、恢复的成功和失败路径共用此边界。 */
export function createTransaction(paths: LibraryPaths): string {
  const dir = join(paths.tmp, `txn-${randomUUID()}`);
  ensureDir(dir);
  return dir;
}

export function discardTransaction(dir: string): void {
  try { removeDir(dir); } catch { /* 下次启动持锁后清理 */ }
}
