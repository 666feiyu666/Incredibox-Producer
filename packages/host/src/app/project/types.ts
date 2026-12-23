import type { CycleComposition, RecoveryEntry } from '@ic/shared';

/** 保存状态覆盖作品内容与库操作（docs/editor.md「保存与恢复」） */
export type SaveState = 'clean' | 'pending' | 'saving' | 'saved' | 'draft' | 'failed' | 'conflict' | 'blocked';

/** 首屏读取项目库的状态 */
export type LoadState = 'loading' | 'ready' | 'unavailable';

export interface ActionResult {
  ok: boolean;
  message: string;
}

export interface ProjectSummary {
  projectId: string;
  title: string;
  versionId: string;
  clipCount: number;
  cycles: number;
  durationSec: number | null;
  updatedAt: number;
}

/** 目录主库不可用：展示原因并允许重试，不当作空库 */
export interface LibraryAvailability {
  reason: string;
  message: string;
  root: string | null;
  /** 清单可读但内容不完整时，恢复仍须校验该清单的修订。 */
  revision?: number;
}

export function needsRepair(availability: { reason: string }) {
  return ['invalid-manifest', 'incomplete-library', 'needs-recovery'].includes(availability.reason);
}

export interface ConflictState {
  message: string;
  storedRevision: number;
}

/** 草稿与目录内容的逐项目差异（恢复草稿时展示） */
export interface DraftDiff {
  /** 草稿里有、目录里没有 */
  added: string[];
  /** 目录里有、草稿里没有 */
  removed: string[];
  /** 两边都有但内容不同 */
  changed: string[];
  /** 内容一致的项目数 */
  sameCount: number;
}

/** 主库位置：Bridge 返回的库身份与绝对根目录（Host 不推断库位置） */
export interface LibraryLocation {
  kind: 'directory';
  root: string;
  libraryId: string;
  revision: number;
  label: string;
}

export interface CycleProjectStore {
  project: CycleComposition;
  /** 项目库列表（当前项目的标题取实时草稿） */
  projects: ProjectSummary[];
  currentProjectId: string | null;
  /** 空库：没有可编辑作品（隐藏编辑区与播放操作） */
  isEmpty: boolean;
  loadState: LoadState;
  /** 库不可用时的原因；只影响读写，不影响游戏控制 */
  availability: LibraryAvailability | null;
  retryLoad: () => Promise<ActionResult>;
  /** 本机草稿（IndexedDB）是否可用，以及最近一次写入失败的原因 */
  draftAvailable: boolean;
  draftError: string | null;
  /** 是否允许编辑：读到过项目库即可，即使 Bridge 暂时不可用（浏览器草稿兜底） */
  canEdit: boolean;
  /** 以「一次用户动作」为粒度记录历史 */
  update: (updater: (project: CycleComposition) => CycleComposition, label?: string) => void;
  commit: (next: CycleComposition, label: string) => void;
  replace: (next: CycleComposition, options?: { record?: boolean }) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  lastLabel: string | null;
  /** 保存状态 */
  saveState: SaveState;
  saveError: string | null;
  retrySave: () => void;
  /** 多页面 / 多来源冲突 */
  conflict: ConflictState | null;
  mergeDraftIntoLatest: () => Promise<ActionResult>;
  reloadLatest: () => Promise<ActionResult>;
  /** 导入导出 */
  importFromFile: () => Promise<ActionResult | null>;
  exportJson: () => void;
  exportProject: (id: string) => void;
  exportLibrary: () => void;
  /** 恢复点 */
  recoveries: RecoveryEntry[];
  previewRecovery: (id: string) => Promise<ActionResult>;
  restoreRecovery: (id: string) => Promise<ActionResult>;
  /** 下载目录里的清单原文（读取失败时的人工备份） */
  downloadManifestRaw: () => Promise<ActionResult>;
  /** 读取失败后的受控重建：原清单先备份，作品文件保持不动 */
  rebuildEmptyLibrary: () => Promise<ActionResult>;
  /** 草稿与目录内容的差异（恢复草稿且目录已前进时给出） */
  draftDiff: DraftDiff | null;
  /** 最近几次自己发起的提交标识（调试与集成测试用） */
  ownOperationIds: string[];
  /** 采用实测/手填的循环时长（保留区间相对位置） */
  adoptDuration: (durationSec: number, source?: 'measured' | 'manual') => void;
  /** 项目库操作 */
  createProject: (gameVersionId?: string, title?: string) => string;
  openProject: (projectId: string) => void;
  deleteProject: (projectId: string) => ActionResult;
  duplicateProject: (projectId: string) => void;
  reorderProjects: (fromIndex: number, toIndex: number) => void;
  renameProject: (projectId: string, title: string) => void;
  /** 库操作撤销窗口（删除 / 排序 / 改名） */
  libraryUndo: { label: string } | null;
  undoLibraryOp: () => void;
  /** 主库位置（绝对目录 + 库身份） */
  location: LibraryLocation | null;
}

/** Bridge 广播的库变更（同一库的其他会话提交后，本页要么重载要么进入冲突） */
export interface LibraryChangeEvent {
  libraryId: string;
  revision: number;
  operationId: string;
  source: 'commit' | 'restore' | 'rebuild';
}
