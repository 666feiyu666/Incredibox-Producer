/**
 * 项目库的 Host 客户端（docs/music-project.md「项目管理与项目库」）。
 *
 * Host 不拼接磁盘路径，也不直接读写文件：所有库操作都经 Bridge 的 `/library*` 接口。
 * 这里的失败分两类——「库不可用」（Bridge 未启动、目录被占用、清单损坏）与
 * 「本次请求失败」（冲突、内容不合法、写入失败），调用方要分别处理。
 */

import type {
  CommitRequest,
  CommitResult,
  LibrarySnapshotResponse,
  RecoveryDetailResponse,
  RecoveryListResponse,
  RestoreRequest,
  RestoreResult,
} from '@ic/shared';

/** 目录主库不可用：携带原因，界面据此提示而不是当成空库 */
export interface LibraryUnavailable {
  ok: false;
  reason: string;
  message: string;
  root?: string;
}

export type LibraryLoadOutcome = { ok: true; snapshot: LibrarySnapshotResponse } | LibraryUnavailable;
export type LibraryRecoveriesOutcome = { ok: true; list: RecoveryListResponse } | LibraryUnavailable;
export type LibraryRecoveryDetailOutcome = { ok: true; detail: RecoveryDetailResponse } | { ok: false; message: string };
const DEFAULT_TIMEOUT_MS = 15_000;

export interface LibraryClient {
  load(): Promise<LibraryLoadOutcome>;
  commit(request: CommitRequest, options?: { keepalive?: boolean }): Promise<CommitResult | LibraryUnavailable>;
  recoveries(): Promise<LibraryRecoveriesOutcome>;
  recovery(id: string): Promise<LibraryRecoveryDetailOutcome>;
  restore(request: RestoreRequest): Promise<RestoreResult | LibraryUnavailable>;
  /** 清单原文：读取失败时也能取到，用于人工备份 */
  manifestRaw(): Promise<{ ok: true; raw: string } | { ok: false; message: string }>;
  /** 受控重建空库（需要用户确认；Bridge 会先备份原清单） */
  rebuild(): Promise<{ ok: boolean; message: string; libraryId?: string }>;
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  timeoutMs?: number;
  keepalive?: boolean;
}

async function requestJson(url: string, options: RequestOptions = {}): Promise<
  { ok: true; status: number; value: unknown } | { ok: false; status: number | null; message: string }
> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body), headers: { 'content-type': 'application/json' } }),
      signal: controller.signal,
      keepalive: options.keepalive === true,
    });
    const text = await response.text();
    if (text.trim() === '') {
      return { ok: false, status: response.status, message: `Bridge 返回空响应（HTTP ${response.status}）` };
    }
    try {
      return { ok: true, status: response.status, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, status: response.status, message: `Bridge 返回的不是 JSON（HTTP ${response.status}）` };
    }
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === 'AbortError';
    return {
      ok: false,
      status: null,
      message: aborted
        ? `请求 Bridge 超时（${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)}s）`
        : `无法连接 Bridge：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function requestText(url: string, options: RequestOptions = {}): Promise<
  { ok: true; text: string } | { ok: false; status: number | null; message: string }
> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed) && typeof parsed.message === 'string') {
          return { ok: false, status: response.status, message: parsed.message };
        }
      } catch {
        /* 非 JSON 错误体：用状态码说明 */
      }
      return { ok: false, status: response.status, message: `Bridge 返回 HTTP ${response.status}` };
    }
    return { ok: true, text };
  } catch (error) {
    return {
      ok: false,
      status: null,
      message: `无法连接 Bridge：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unavailable(value: unknown, fallback: string): LibraryUnavailable {
  const record = isRecord(value) ? value : {};
  return {
    ok: false,
    reason: typeof record.reason === 'string' ? record.reason : 'unavailable',
    message: typeof record.message === 'string' ? record.message : fallback,
    ...(typeof record.root === 'string' ? { root: record.root } : {}),
  };
}

/** 以当前页面来源为基准：开发与托管入口都由 Vite / Bridge 转发到同一 Bridge */
export function createLibraryClient(baseUrl = ''): LibraryClient {
  const base = baseUrl.replace(/\/$/, '');

  return {
    async load() {
      const result = await requestJson(`${base}/library`);
      if (!result.ok) {
        return { ok: false, reason: result.status === null ? 'unreachable' : 'unavailable', message: result.message };
      }
      const body = result.value;
      if (result.status === 200 && isRecord(body) && body.ok === true) {
        return { ok: true, snapshot: body as unknown as LibrarySnapshotResponse };
      }
      return unavailable(body, `Bridge 无法提供项目库（HTTP ${result.status}）`);
    },

    async commit(request, options) {
      const result = await requestJson(`${base}/library/commit`, {
        method: 'POST',
        body: request,
        keepalive: options?.keepalive,
      });
      if (!result.ok) {
        return { ok: false, reason: result.status === null ? 'unreachable' : 'write-failed', message: result.message };
      }
      const body = result.value;
      if (!isRecord(body)) return { ok: false, reason: 'write-failed', message: 'Bridge 返回了无法识别的提交结果' };
      // 503 表示库整体不可用（不是本次提交失败），其余交给 CommitResult 的 reason
      if (result.status === 503 && body.ok !== true) return unavailable(body, '项目库不可用');
      return body as unknown as CommitResult;
    },

    async recoveries() {
      const result = await requestJson(`${base}/library/recovery`);
      if (!result.ok) {
        return { ok: false, reason: result.status === null ? 'unreachable' : 'unavailable', message: result.message };
      }
      const body = result.value;
      if (result.status === 200 && isRecord(body) && body.ok === true) {
        return { ok: true, list: body as unknown as RecoveryListResponse };
      }
      return unavailable(body, `无法读取恢复记录（HTTP ${result.status}）`);
    },

    async recovery(id) {
      const result = await requestJson(`${base}/library/recovery/${encodeURIComponent(id)}`);
      if (!result.ok) return { ok: false, message: result.message };
      const body = result.value;
      if (result.status === 200 && isRecord(body) && body.ok === true) {
        return { ok: true, detail: body as unknown as RecoveryDetailResponse };
      }
      return { ok: false, message: isRecord(body) && typeof body.message === 'string' ? body.message : '恢复记录无法读取' };
    },

    async restore(request) {
      const result = await requestJson(`${base}/library/recovery/restore`, { method: 'POST', body: request });
      if (!result.ok) {
        return { ok: false, reason: result.status === null ? 'unreachable' : 'write-failed', message: result.message };
      }
      const body = result.value;
      if (!isRecord(body)) return { ok: false, reason: 'write-failed', message: 'Bridge 返回了无法识别的恢复结果' };
      if (result.status === 503 && body.ok !== true) return unavailable(body, '项目库不可用');
      return body as unknown as RestoreResult;
    },

    async manifestRaw() {
      const result = await requestText(`${base}/library/manifest-raw`);
      if (!result.ok) return { ok: false, message: result.message };
      return { ok: true, raw: result.text };
    },

    async rebuild() {
      const result = await requestJson(`${base}/library/rebuild`, { method: 'POST', body: { confirm: true } });
      if (!result.ok) return { ok: false, message: result.message };
      const body = result.value;
      if (!isRecord(body)) return { ok: false, message: 'Bridge 返回了无法识别的重建结果' };
      return {
        ok: body.ok === true,
        message: typeof body.message === 'string' ? body.message : '重建项目库失败',
        ...(typeof body.libraryId === 'string' ? { libraryId: body.libraryId } : {}),
      };
    },
  };
}

/** 生成一次提交的幂等标识 */
export function newOperationId(): string {
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
