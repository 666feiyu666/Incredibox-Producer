import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { describeError, isRecord, writeExclusive } from './io.ts';
import type { LibraryPaths } from './paths.ts';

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
      writeExclusive(paths.lock, JSON.stringify(info));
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
