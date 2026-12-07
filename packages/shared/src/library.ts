/**
 * 项目库：多作品的容器（docs/music-project.md「项目管理与项目库」）。
 *
 * 作品本身仍是独立的 `schemaVersion: 2` 内容；库层只负责 `projectId`、时间戳、当前指针与列表顺序。
 * 单份 `.v2.json` 始终是导入导出的交换单元：导出不带 projectId，导入分配新 id。
 */

import { cloneComposition, normalizeComposition, type CycleComposition } from './cycle-project.ts';
import { parseComposition, serializeComposition } from './serialize.ts';

export interface ProjectRecord {
  /** 库层生成的稳定标识，不写进作品文件 */
  projectId: string;
  composition: CycleComposition;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectLibrary {
  schemaVersion: 1;
  /**
   * 存储修订号：属库层元数据，不写进单份作品。
   * 每次成功写入 +1；提交时按它做并发检查（docs/music-project.md「多页面并发」）。
   */
  revision: number;
  projects: ProjectRecord[];
  /** 当前打开的项目；空库为 null */
  currentProjectId: string | null;
}

let projectSeq = 0;

export function newProjectId(): string {
  projectSeq += 1;
  return `proj${Date.now().toString(36)}${projectSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function now(): number {
  return Date.now();
}

export function emptyLibrary(): ProjectLibrary {
  return { schemaVersion: 1, revision: 0, projects: [], currentProjectId: null };
}

export function getProject(library: ProjectLibrary, projectId: string | null): ProjectRecord | null {
  if (!projectId) return null;
  return library.projects.find((p) => p.projectId === projectId) ?? null;
}

export function getCurrentProject(library: ProjectLibrary): ProjectRecord | null {
  return getProject(library, library.currentProjectId);
}

/** 加一份作品进库（默认设为当前打开） */
export function addProject(
  library: ProjectLibrary,
  composition: CycleComposition,
  options: { makeCurrent?: boolean } = {},
): { library: ProjectLibrary; projectId: string } {
  const projectId = newProjectId();
  const ts = now();
  const record: ProjectRecord = {
    projectId,
    composition: normalizeComposition(composition),
    createdAt: ts,
    updatedAt: ts,
  };
  const makeCurrent = options.makeCurrent ?? true;
  return {
    library: {
      ...library,
      projects: [...library.projects, record],
      currentProjectId: makeCurrent ? projectId : library.currentProjectId,
    },
    projectId,
  };
}

/** 两份作品创作内容是否等价（用于判断 updatedAt 是否真的需要变化） */
export function sameCompositionContent(a: CycleComposition, b: CycleComposition): boolean {
  return serializeComposition(a) === serializeComposition(b);
}

/**
 * 更新项目的创作内容。
 * 只在内容真的变化时推进 `updatedAt`：读取、打开、导出与重复提交都不改写修改时间。
 */
export function updateProject(library: ProjectLibrary, projectId: string, composition: CycleComposition): ProjectLibrary {
  const record = getProject(library, projectId);
  if (!record) return library;
  const next = normalizeComposition(composition);
  if (sameCompositionContent(record.composition, next)) return library;
  return {
    ...library,
    projects: library.projects.map((p) =>
      p.projectId === projectId ? { ...p, composition: next, updatedAt: now() } : p,
    ),
  };
}

export function renameProject(library: ProjectLibrary, projectId: string, title: string): ProjectLibrary {
  const record = getProject(library, projectId);
  if (!record || record.composition.title === title) return library;
  return {
    ...library,
    projects: library.projects.map((p) =>
      p.projectId === projectId ? { ...p, composition: { ...p.composition, title }, updatedAt: now() } : p,
    ),
  };
}

/** 删除项目；删除当前项目后切到相邻项目，若清空则当前为 null */
export function removeProject(library: ProjectLibrary, projectId: string): ProjectLibrary {
  const index = library.projects.findIndex((p) => p.projectId === projectId);
  if (index < 0) return library;
  const projects = library.projects.filter((p) => p.projectId !== projectId);
  let currentProjectId = library.currentProjectId;
  if (currentProjectId === projectId) {
    const next = projects[Math.min(index, projects.length - 1)] ?? null;
    currentProjectId = next?.projectId ?? null;
  }
  return { ...library, projects, currentProjectId };
}

/** 深拷贝一份作品为新项目 */
export function duplicateProject(library: ProjectLibrary, projectId: string): { library: ProjectLibrary; projectId: string } {
  const source = getProject(library, projectId);
  if (!source) return { library, projectId };
  const ts = now();
  const record: ProjectRecord = {
    projectId: newProjectId(),
    composition: cloneComposition(source.composition),
    createdAt: ts,
    updatedAt: ts,
  };
  return {
    library: { ...library, projects: [...library.projects, record], currentProjectId: record.projectId },
    projectId: record.projectId,
  };
}

export function reorderProjects(library: ProjectLibrary, fromIndex: number, toIndex: number): ProjectLibrary {
  if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= library.projects.length) return library;
  const projects = [...library.projects];
  const moved = projects.splice(fromIndex, 1)[0];
  if (!moved) return library;
  const target = Math.max(0, Math.min(projects.length, toIndex));
  projects.splice(target, 0, moved);
  return { ...library, projects };
}

export function setCurrentProject(library: ProjectLibrary, projectId: string): ProjectLibrary {
  if (!library.projects.some((p) => p.projectId === projectId)) return library;
  return { ...library, currentProjectId: projectId };
}

export function serializeLibrary(library: ProjectLibrary): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      revision: library.revision,
      currentProjectId: library.currentProjectId,
      projects: library.projects.map((p) => ({
        projectId: p.projectId,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        composition: JSON.parse(serializeComposition(p.composition)),
      })),
    },
    null,
    2,
  );
}

/** 项目库读取的逐项目问题：能定位到具体项目，保留整库原文时用于展示 */
export interface LibraryProjectIssue {
  index: number;
  projectId: string | null;
  message: string;
}

export type LibraryInspectionKind = 'ok' | 'unreadable' | 'future-version' | 'invalid';

/**
 * 项目库的完整校验结果。
 *
 * 与「解析失败就整库不可用」不同，这里保留能独立通过校验的项目，供读取失败时单独导出；
 * 调用方不得把过滤后的不完整库自动写回原位置（docs/music-project.md「读取与恢复」）。
 */
export interface LibraryInspection {
  kind: LibraryInspectionKind;
  /** 全部项目都合法时的整库；任何问题都为 null */
  library: ProjectLibrary | null;
  /** 首个错误的说明，kind === 'ok' 时为 null */
  message: string | null;
  /** 存储里的修订号；无法解析时为 0 */
  revision: number;
  /** 逐项目通过校验的记录（可能是整库的子集） */
  projects: ProjectRecord[];
  /** 逐项目问题 */
  issues: LibraryProjectIssue[];
}

export function inspectLibrary(raw: unknown): LibraryInspection {
  const empty = (kind: LibraryInspectionKind, message: string): LibraryInspection => ({
    kind,
    library: null,
    message,
    revision: 0,
    projects: [],
    issues: [],
  });
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return empty('unreadable', '项目库不是一个 JSON 对象');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.schemaVersion !== 'number' || !Number.isFinite(obj.schemaVersion)) {
    return empty('unreadable', `项目库缺少 schemaVersion：${String(obj.schemaVersion)}`);
  }
  if (obj.schemaVersion > 1) {
    return empty('future-version', `项目库使用了更高版本 schemaVersion ${obj.schemaVersion}：本版本无法打开，原文件已保留`);
  }
  if (obj.schemaVersion !== 1) {
    return empty('unreadable', `未知的项目库 schemaVersion：${String(obj.schemaVersion)}`);
  }
  if (!Array.isArray(obj.projects)) {
    return empty('unreadable', '项目库缺少 projects 数组');
  }
  const revision = typeof obj.revision === 'number' && Number.isFinite(obj.revision) && obj.revision >= 0 ? obj.revision : 0;

  const projects: ProjectRecord[] = [];
  const issues: LibraryProjectIssue[] = [];
  const seen = new Set<string>();
  for (const [index, rawRecord] of obj.projects.entries()) {
    if (typeof rawRecord !== 'object' || rawRecord === null || Array.isArray(rawRecord)) {
      issues.push({ index, projectId: null, message: `第 ${index + 1} 个项目不是对象` });
      continue;
    }
    const r = rawRecord as Record<string, unknown>;
    const projectId = typeof r.projectId === 'string' && r.projectId !== '' ? r.projectId : null;
    if (!projectId) {
      issues.push({ index, projectId: null, message: `第 ${index + 1} 个项目缺少 projectId` });
      continue;
    }
    if (seen.has(projectId)) {
      issues.push({ index, projectId, message: `项目 ${projectId} 的 projectId 重复` });
      continue;
    }
    const composition = parseComposition(r.composition);
    if (!composition.ok) {
      issues.push({ index, projectId, message: `项目 ${projectId} 无法解析：${composition.message}` });
      continue;
    }
    seen.add(projectId);
    projects.push({
      projectId,
      composition: composition.project,
      createdAt: typeof r.createdAt === 'number' ? r.createdAt : now(),
      updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : now(),
    });
  }

  const fallbackCurrent = typeof obj.currentProjectId === 'string' ? obj.currentProjectId : null;
  let currentProjectId = fallbackCurrent && projects.some((p) => p.projectId === fallbackCurrent) ? fallbackCurrent : null;
  if (currentProjectId === null && projects.length > 0) currentProjectId = projects[0]!.projectId;

  if (issues.length > 0) {
    return {
      kind: 'invalid',
      library: null,
      message: `${issues.length} 个项目无法读取：${issues[0]!.message}`,
      revision,
      projects,
      issues,
    };
  }
  return {
    kind: 'ok',
    library: { schemaVersion: 1, revision, projects, currentProjectId },
    message: null,
    revision,
    projects,
    issues,
  };
}

export type LibraryParseResult = { ok: true; library: ProjectLibrary } | { ok: false; message: string };

/** 严格解析整库：任何项目不合法都整体拒绝（整库导入的整体替换语义） */
export function parseLibrary(raw: unknown): LibraryParseResult {
  const inspection = inspectLibrary(raw);
  if (inspection.kind === 'ok' && inspection.library) return { ok: true, library: inspection.library };
  return { ok: false, message: inspection.message ?? '项目库无法读取' };
}

/** 把能独立通过校验的项目取出来，构成一个可单独导出的库 */
export function salvageLibrary(inspection: LibraryInspection): ProjectLibrary {
  const valid = inspection.projects;
  return {
    schemaVersion: 1,
    revision: inspection.revision,
    projects: valid,
    currentProjectId: valid[0]?.projectId ?? null,
  };
}

/** 把一份单独的作品收进新库（单作品迁移用） */
export function libraryFromComposition(composition: CycleComposition): { library: ProjectLibrary; projectId: string } {
  return addProject(emptyLibrary(), composition, { makeCurrent: true });
}
