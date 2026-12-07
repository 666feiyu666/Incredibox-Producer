/**
 * 文件主库的协议类型（Bridge ↔ Host，docs/music-project.md「本地项目库目录」）。
 *
 * Bridge 的 `library-files.ts` 负责这些结构的读写与校验，Host 只收集请求、展示结果。
 * 这里只放类型与常量：没有 Node API，也没有实现，浏览器端可以直接引用。
 */

import type { CycleComposition } from './cycle-project.ts';

/** 库清单格式版本（与作品交换格式 schemaVersion 相互独立） */
export const LIBRARY_FORMAT_VERSION = 1;

export interface ManifestProject {
  projectId: string;
  /** 不可变作品版本号，从 1 开始 */
  contentRevision: number;
  /** 作品文件的 SHA-256 */
  contentHash: string;
  createdAt: number;
  updatedAt: number;
}

export interface CommitReceipt {
  operationId: string;
  revision: number;
  committedAt: number;
}

export interface LibraryManifest {
  formatVersion: 1;
  libraryId: string;
  /** 单调增加的提交修订；恢复历史内容也产生新修订 */
  revision: number;
  currentProjectId: string | null;
  projects: ManifestProject[];
  /** 最近一次提交的标识，用于回执丢失后的幂等重试 */
  lastOperation: CommitReceipt | null;
}

export type LibraryIssueKind = 'missing-file' | 'hash-mismatch' | 'invalid-content' | 'unreadable';

/** 逐项目的读取 / 校验问题：报告但原则上不改动原文件 */
export interface LibraryIssue {
  projectId: string | null;
  kind: LibraryIssueKind;
  message: string;
}

export type CheckpointReason = 'before-delete' | 'before-replace' | 'before-restore';

export interface CommitProjectInput {
  projectId: string;
  /** 新内容；缺省表示沿用清单里已有的不可变版本 */
  composition?: CycleComposition;
}

export interface CommitRequest {
  libraryId: string;
  /** 本次变更基于的目录修订；不一致即视为并发冲突 */
  baseRevision: number;
  /** 幂等标识：回执丢失后重试不会重复提交 */
  operationId: string;
  /** 期望的最终项目列表与顺序；没有内容表示沿用已有版本 */
  projects: CommitProjectInput[];
  currentProjectId: string | null;
  /** 破坏性操作前保存恢复点 */
  checkpoint?: CheckpointReason;
}

export type CommitFailureReason =
  | 'library-mismatch'
  | 'conflict'
  | 'invalid-content'
  | 'write-failed'
  | 'reference-check-failed';

export interface CommitResult {
  ok: boolean;
  reason?: CommitFailureReason;
  message?: string;
  storedRevision?: number;
  libraryId?: string;
  revision?: number;
  operationId?: string;
  /** 本次是否真的切换了清单（幂等命中时为 false） */
  written?: boolean;
  /** 提交成功但提交后维护失败时的单独提示 */
  maintenance?: string;
}

export type RecoveryKind = 'auto' | 'checkpoint';

export interface RecoveryEntry {
  /** `auto:<revision>` 或 checkpoint id */
  id: string;
  kind: RecoveryKind;
  reason: CheckpointReason | 'auto';
  createdAt: number;
  libraryId: string;
  /** 清单修订 */
  revision: number;
  projectCount: number;
}

export interface RecoveryProjectSummary {
  projectId: string;
  title: string | null;
  contentRevision: number;
}

export interface RestoreRequest {
  recoveryId: string;
  /** 恢复同样遵守并发规则；主清单不可读时可以不传（按恢复点自身重建） */
  baseRevision?: number;
  operationId: string;
}

export type RestoreFailureReason = 'not-found' | 'invalid-recovery' | 'conflict' | 'write-failed';

export type RestoreResult =
  | { ok: true; revision: number; operationId: string; message: string }
  | { ok: false; reason: RestoreFailureReason; message: string; storedRevision?: number };

export interface UnreferencedRevision {
  projectId: string;
  contentRevision: number;
  file: string;
  bytes: number;
}

export interface CleanupResult {
  ok: boolean;
  message?: string;
  candidates: UnreferencedRevision[];
  deleted: number;
  bytes: number;
}

// ---------------------------------------------------------------------------
// HTTP 响应形状（GET /library 等）
// ---------------------------------------------------------------------------

/** 清单里的一个项目 + 其内容（应用内打开与导出都以清单指定的版本为准） */
export interface LibraryProjectPayload {
  projectId: string;
  contentRevision: number;
  contentHash: string;
  createdAt: number;
  updatedAt: number;
  composition: CycleComposition;
}

export interface LibrarySnapshotResponse {
  ok: true;
  /** 解析后的绝对根目录（Host 只展示，不拼接路径） */
  root: string;
  libraryId: string;
  formatVersion: number;
  revision: number;
  currentProjectId: string | null;
  lastOperation: CommitReceipt | null;
  projects: LibraryProjectPayload[];
  issues: LibraryIssue[];
}

/** 库不可用：目录被占用、目录非空缺清单、清单损坏、未来格式等 */
export interface LibraryUnavailableResponse {
  ok: false;
  root?: string;
  /** locked / access-denied / needs-recovery / unsupported-version / invalid-manifest */
  reason?: string;
  message: string;
}

export interface RecoveryDetailResponse {
  ok: true;
  entry: RecoveryEntry;
  projects: RecoveryProjectSummary[];
  issues: LibraryIssue[];
  manifest: { revision: number; currentProjectId: string | null; projectCount: number };
}

export interface RecoveryListResponse {
  ok: true;
  root: string;
  libraryId: string;
  entries: RecoveryEntry[];
}

/** 恢复记录的原因：自动快照或破坏性操作前的恢复点 */
export type RecoveryReason = CheckpointReason | 'auto';

const RECOVERY_REASON_LABEL: Record<RecoveryReason, string> = {
  auto: '自动快照',
  'before-delete': '删除前',
  'before-replace': '整库替换前',
  'before-restore': '恢复前',
};

export function recoveryReasonLabel(reason: RecoveryReason): string {
  return RECOVERY_REASON_LABEL[reason];
}
