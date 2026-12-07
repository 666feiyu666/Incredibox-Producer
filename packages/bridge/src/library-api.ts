/**
 * 项目库的 HTTP 接口（docs/music-project.md「存储与标识」「文件提交与启动恢复」）。
 *
 * Bridge 是唯一持有目录写权限的进程：这些接口负责把 HTTP 请求转成
 * `library-files.ts` 的事务调用，并在提交成功后通知所有 Host。
 * 路由处理放在这里而不是 server.ts，方便单独测试并避免和游戏控制逻辑混在一起。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CycleComposition, RecoveryEntry } from '@ic/shared';
import {
  libraryPaths,
  listRecoveryEntries,
  openLibrary,
  readManifestRaw,
  readRecoveryEntry,
  rebuildLibrary,
  restoreLibrary,
  type CommitRequest,
  type LibrarySession,
  type RestoreRequest,
  type RestoreResult,
} from './library-files.ts';

export type LibraryLogLevel = 'info' | 'warn' | 'error' | 'success';

export interface LibraryHostHooks {
  log?: (level: LibraryLogLevel, message: string) => void;
  onCommitted?: (info: {
    libraryId: string;
    revision: number;
    operationId: string;
    source: 'commit' | 'restore' | 'rebuild';
  }) => void;
}

export interface LibraryStatus {
  /** 解析后的绝对根目录 */
  dir: string;
  state: 'ready' | 'error';
  libraryId: string | null;
  revision: number | null;
  message: string | null;
}

/**
 * 持有目录写会话的桥接对象。
 *
 * 启动时打开一次并保持写锁；打开失败（目录被另一个 Bridge 占用、目录非空但缺清单、
 * 清单损坏等）时记录原因，之后每次请求再尝试一次，用户修好目录后能自动恢复。
 */
export class LibraryHost {
  readonly dir: string;
  private session: LibrarySession | null = null;
  private failure: { reason: string; message: string } | null = null;
  private revision: number | null = null;
  private hooks: LibraryHostHooks;

  constructor(dir: string, hooks: LibraryHostHooks = {}) {
    this.dir = dir;
    this.hooks = hooks;
  }

  ensure(): { ok: true; session: LibrarySession } | { ok: false; reason: string; message: string } {
    if (this.session) return { ok: true, session: this.session };
    const outcome = openLibrary({ dir: this.dir });
    if (!outcome.ok) {
      this.failure = { reason: outcome.reason, message: outcome.message };
      return { ok: false, reason: outcome.reason, message: outcome.message };
    }
    this.session = outcome.session;
    this.failure = null;
    this.revision = null;
    this.hooks.log?.('success', `项目库已打开：${outcome.session.root}（${outcome.session.libraryId}）`);
    return { ok: true, session: outcome.session };
  }

  noteRevision(revision: number | undefined): void {
    if (typeof revision === 'number') this.revision = revision;
  }

  /** 提交成功后通知所有 Host：它们是同一条清单的其他读者 */
  notifyCommitted(info: {
    libraryId: string;
    revision: number;
    operationId: string;
    source: 'commit' | 'restore' | 'rebuild';
  }): void {
    this.revision = info.revision;
    this.hooks.onCommitted?.(info);
  }

  /** 提交已成功但后续维护失败之类的非致命问题 */
  reportWarning(message: string): void {
    this.hooks.log?.('warn', message);
  }

  /** 恢复记录列表：不依赖可写会话（主清单损坏时也能看到） */
  recoveryEntries(): RecoveryEntry[] {
    return listRecoveryEntries(libraryPaths(this.dir));
  }

  /** 单条恢复记录详情：同样不依赖可写会话 */
  recoveryDetail(id: string) {
    return readRecoveryEntry(libraryPaths(this.dir), id);
  }

  /**
   * 恢复：有写会话时走会话（锁内串行），主清单不可读时用独立入口重建。
   * 恢复点属于另一个库身份也允许——恢复历史内容会以目标库身份产生新修订。
   */
  restoreRecovery(request: RestoreRequest): RestoreResult {
    if (this.session) {
      const result = this.session.restore(request);
      if (result.ok) this.revision = result.revision;
      return result;
    }
    const result = restoreLibrary({ dir: this.dir, request });
    if (result.ok) {
      this.failure = null;
      this.revision = result.revision;
      this.ensure();
    }
    return result;
  }

  /**
   * 用户确认后的受控重建：先释放本进程写锁，再走独立的重建流程（先备份原清单）。
   * 只用于读取失败、没有其他可用入口的情况。
   */
  rebuild(): { ok: boolean; message: string; libraryId?: string } {
    this.close();
    const result = rebuildLibrary({ dir: this.dir });
    if (result.ok) {
      this.failure = null;
      this.revision = null;
      this.ensure();
    }
    return {
      ok: result.ok,
      message: result.message,
      ...(result.libraryId ? { libraryId: result.libraryId } : {}),
    };
  }

  get status(): LibraryStatus {
    return {
      dir: this.dir,
      state: this.session ? 'ready' : 'error',
      libraryId: this.session?.libraryId ?? null,
      revision: this.revision,
      message: this.failure?.message ?? null,
    };
  }

  close(): void {
    this.session?.close();
    this.session = null;
  }
}

/** 请求体上限：整库提交包含所有作品内容，留足余量但仍要拒绝异常大包 */
const BODY_LIMIT = 32 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        resolve({ ok: false, message: `请求体超过 ${Math.round(BODY_LIMIT / 1024 / 1024)}MB` });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') {
        resolve({ ok: true, value: {} });
        return;
      }
      try {
        resolve({ ok: true, value: JSON.parse(text) as unknown });
      } catch (error) {
        resolve({ ok: false, message: `请求体不是合法 JSON：${describeError(error)}` });
      }
    });
    req.on('error', (error) => resolve({ ok: false, message: `读取请求体失败：${describeError(error)}` }));
  });
}

type ParsedCommit = { ok: true; request: CommitRequest } | { ok: false; message: string };

function parseCommitRequest(value: unknown): ParsedCommit {
  if (!isRecord(value)) return { ok: false, message: 'body 必须是 JSON 对象' };
  if (typeof value.libraryId !== 'string' || value.libraryId === '') {
    return { ok: false, message: '缺少 libraryId：不能对未知库提交' };
  }
  if (typeof value.baseRevision !== 'number' || !Number.isInteger(value.baseRevision) || value.baseRevision < 0) {
    return { ok: false, message: 'baseRevision 必须是非负整数' };
  }
  if (typeof value.operationId !== 'string' || value.operationId === '') {
    return { ok: false, message: '缺少 operationId：无法判断重试是否已经提交' };
  }
  if (!Array.isArray(value.projects)) return { ok: false, message: 'projects 必须是数组' };

  const projects: CommitRequest['projects'] = [];
  for (const [index, item] of value.projects.entries()) {
    if (!isRecord(item) || typeof item.projectId !== 'string' || item.projectId === '') {
      return { ok: false, message: `第 ${index + 1} 个项目缺少 projectId` };
    }
    if (item.composition !== undefined && !isRecord(item.composition)) {
      return { ok: false, message: `项目 ${item.projectId} 的 composition 必须是对象` };
    }
    projects.push(
      item.composition === undefined
        ? { projectId: item.projectId }
        : { projectId: item.projectId, composition: item.composition as unknown as CycleComposition },
    );
  }

  const currentProjectId = typeof value.currentProjectId === 'string' ? value.currentProjectId : null;
  const rawCheckpoint = value.checkpoint;
  if (
    rawCheckpoint !== undefined &&
    rawCheckpoint !== 'before-delete' &&
    rawCheckpoint !== 'before-replace' &&
    rawCheckpoint !== 'before-restore'
  ) {
    return { ok: false, message: 'checkpoint 只能是 before-delete / before-replace / before-restore' };
  }
  return {
    ok: true,
    request: {
      libraryId: value.libraryId,
      baseRevision: value.baseRevision,
      operationId: value.operationId,
      projects,
      currentProjectId,
      ...(rawCheckpoint ? { checkpoint: rawCheckpoint } : {}),
    },
  };
}

export interface LibraryApi {
  /** 命中 /library* 时返回 true（已接管响应，可能是异步完成） */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}

export function createLibraryApi(host: LibraryHost): LibraryApi {
  return {
    handle(req, res, url) {
      const path = url.pathname;
      if (path !== '/library' && !path.startsWith('/library/')) return false;
      void route(req, res, url).catch((error) => {
        sendJson(res, 500, { ok: false, message: `项目库请求处理失败：${describeError(error)}` });
      });
      return true;
    },
  };

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const path = url.pathname;

    if (path === '/library' && method === 'GET') return getLibrary(res);
    if (path === '/library/commit' && method === 'POST') return postCommit(req, res);
    if (path === '/library/recovery' && method === 'GET') return getRecoveries(res);
    if (path === '/library/recovery/restore' && method === 'POST') return postRestore(req, res);
    if (path.startsWith('/library/recovery/') && method === 'GET') {
      return getRecovery(res, decodeURIComponent(path.slice('/library/recovery/'.length)));
    }
    if (path === '/library/unreferenced' && method === 'GET') return getUnreferenced(res);
    if (path === '/library/cleanup' && method === 'POST') return postCleanup(req, res);
    if (path === '/library/manifest-raw' && method === 'GET') return getManifestRaw(res);
    if (path === '/library/rebuild' && method === 'POST') return postRebuild(req, res);
    if (path.startsWith('/library/recovery/') && path !== '/library/recovery/restore' && method === 'DELETE') {
      return deleteRecovery(res, decodeURIComponent(path.slice('/library/recovery/'.length)));
    }
    sendJson(res, 405, { ok: false, message: `不支持的项目库请求：${method} ${path}` });
  }

  function readyOr503(res: ServerResponse): LibrarySession | null {
    const ready = host.ensure();
    if (!ready.ok) {
      sendJson(res, 503, { ok: false, root: host.dir, reason: ready.reason, message: ready.message });
      return null;
    }
    return ready.session;
  }

  function getLibrary(res: ServerResponse): void {
    const session = readyOr503(res);
    if (!session) return;
    try {
      const snapshot = session.read();
      host.noteRevision(snapshot.manifest.revision);
      sendJson(res, 200, {
        ok: true,
        root: snapshot.root,
        libraryId: snapshot.libraryId,
        formatVersion: snapshot.manifest.formatVersion,
        revision: snapshot.manifest.revision,
        currentProjectId: snapshot.manifest.currentProjectId,
        lastOperation: snapshot.manifest.lastOperation,
        projects: snapshot.projects.map((project) => ({
          projectId: project.projectId,
          contentRevision: project.contentRevision,
          contentHash: project.hash,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          composition: project.composition,
        })),
        issues: snapshot.issues,
      });
    } catch (error) {
      sendJson(res, 503, {
        ok: false,
        root: host.dir,
        reason: 'invalid-manifest',
        message: `库清单无法读取：${describeError(error)}`,
      });
    }
  }

  async function postCommit(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, 400, { ok: false, message: body.message });
    const parsed = parseCommitRequest(body.value);
    if (!parsed.ok) return sendJson(res, 400, { ok: false, message: parsed.message });

    const session = readyOr503(res);
    if (!session) return;
    const result = session.commit(parsed.request);
    host.noteRevision(result.ok ? result.revision : undefined);

    if (result.ok) {
      // 提交已经成功；维护失败只单独报告，不能把成功说成未提交
      if (typeof result.maintenance === 'string') host.reportWarning(result.maintenance);
      host.notifyCommitted({
        libraryId: result.libraryId ?? session.libraryId,
        revision: result.revision ?? 0,
        operationId: result.operationId ?? parsed.request.operationId,
        source: 'commit',
      });
      return sendJson(res, 200, result);
    }
    const status =
      result.reason === 'conflict' || result.reason === 'library-mismatch'
        ? 409
        : result.reason === 'invalid-content'
          ? 400
          : 500;
    sendJson(res, status, result);
  }

  function getRecoveries(res: ServerResponse): void {
    // 不依赖可写会话：主清单损坏时恢复点列表仍要在界面上可用
    try {
      sendJson(res, 200, {
        ok: true,
        root: host.dir,
        libraryId: host.status.libraryId ?? '',
        entries: host.recoveryEntries(),
      });
    } catch (error) {
      sendJson(res, 500, { ok: false, message: `读取恢复记录失败：${describeError(error)}` });
    }
  }

  function getRecovery(res: ServerResponse, id: string): void {
    const result = host.recoveryDetail(id);
    if (!result.ok) return sendJson(res, 404, { ok: false, message: result.message });
    sendJson(res, 200, {
      ok: true,
      entry: result.entry,
      projects: result.projects,
      issues: result.issues,
      manifest: {
        revision: result.manifest.revision,
        currentProjectId: result.manifest.currentProjectId,
        projectCount: result.manifest.projects.length,
      },
    });
  }

  async function postRestore(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, 400, { ok: false, message: body.message });
    if (!isRecord(body.value)) return sendJson(res, 400, { ok: false, message: 'body 必须是 JSON 对象' });
    const recoveryId = body.value.recoveryId;
    const baseRevision = body.value.baseRevision;
    const operationId = body.value.operationId;
    if (typeof recoveryId !== 'string' || recoveryId === '') {
      return sendJson(res, 400, { ok: false, message: '缺少 recoveryId' });
    }
    if (baseRevision !== undefined && (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 0)) {
      return sendJson(res, 400, { ok: false, message: 'baseRevision 必须是非负整数' });
    }
    if (typeof operationId !== 'string' || operationId === '') {
      return sendJson(res, 400, { ok: false, message: '缺少 operationId' });
    }

    const result = host.restoreRecovery({
      recoveryId,
      ...(typeof baseRevision === 'number' ? { baseRevision } : {}),
      operationId,
    });
    if (result.ok) {
      host.notifyCommitted({
        libraryId: host.status.libraryId ?? '',
        revision: result.revision,
        operationId: result.operationId,
        source: 'restore',
      });
      return sendJson(res, 200, result);
    }
    const status = result.reason === 'conflict' ? 409 : result.reason === 'not-found' ? 404 : 500;
    sendJson(res, status, result);
  }

  function getUnreferenced(res: ServerResponse): void {
    const session = readyOr503(res);
    if (!session) return;
    try {
      const revisions = session.unreferenced();
      sendJson(res, 200, {
        ok: true,
        revisions,
        bytes: revisions.reduce((sum, item) => sum + item.bytes, 0),
      });
    } catch (error) {
      sendJson(res, 500, { ok: false, message: `无法核对引用：${describeError(error)}` });
    }
  }

  /** 清单原文：不依赖写会话，读取失败时也能下载备份 */
  function getManifestRaw(res: ServerResponse): void {
    const result = readManifestRaw(libraryPaths(host.dir));
    if (!result.ok) return sendJson(res, 404, { ok: false, message: result.message });
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(result.raw);
  }

  async function postRebuild(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, 400, { ok: false, message: body.message });
    if (!(isRecord(body.value) && body.value.confirm === true)) {
      return sendJson(res, 400, {
        ok: false,
        message: '重建空库需要显式确认（confirm: true）：原清单会先备份，作品文件与恢复记录保持不动',
      });
    }
    const result = host.rebuild();
    if (result.ok) {
      host.notifyCommitted({
        libraryId: result.libraryId ?? host.status.libraryId ?? '',
        revision: 1,
        operationId: `rebuild-${Date.now()}`,
        source: 'rebuild',
      });
    }
    sendJson(res, result.ok ? 200 : 500, result);
  }

  function deleteRecovery(res: ServerResponse, id: string): void {
    const session = readyOr503(res);
    if (!session) return;
    const result = session.deleteRecovery(id);
    sendJson(res, result.ok ? 200 : 404, result);
  }

  async function postCleanup(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, 400, { ok: false, message: body.message });
    // 默认只统计，必须显式要求才删除
    const dryRun = !(isRecord(body.value) && body.value.dryRun === false);
    const session = readyOr503(res);
    if (!session) return;
    const result = session.cleanup({ dryRun });
    sendJson(res, result.ok ? 200 : 500, result);
  }
}
