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
  return { schemaVersion: 1, projects: [], currentProjectId: null };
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

/** 更新当前项目的创作内容与修改时间 */
export function updateProject(library: ProjectLibrary, projectId: string, composition: CycleComposition): ProjectLibrary {
  return {
    ...library,
    projects: library.projects.map((p) =>
      p.projectId === projectId ? { ...p, composition: normalizeComposition(composition), updatedAt: now() } : p,
    ),
  };
}

export function renameProject(library: ProjectLibrary, projectId: string, title: string): ProjectLibrary {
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

export type LibraryParseResult = { ok: true; library: ProjectLibrary } | { ok: false; message: string };

export function parseLibrary(raw: unknown): LibraryParseResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, message: '项目库不是一个 JSON 对象' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    return { ok: false, message: `未知的项目库 schemaVersion：${String(obj.schemaVersion)}` };
  }
  if (!Array.isArray(obj.projects)) {
    return { ok: false, message: '项目库缺少 projects 数组' };
  }
  const projects: ProjectRecord[] = [];
  for (const rawRecord of obj.projects) {
    if (typeof rawRecord !== 'object' || rawRecord === null || Array.isArray(rawRecord)) {
      return { ok: false, message: '项目库里有非对象的项目' };
    }
    const r = rawRecord as Record<string, unknown>;
    if (typeof r.projectId !== 'string' || r.projectId === '') {
      return { ok: false, message: '项目缺少 projectId' };
    }
    const composition = parseComposition(r.composition);
    if (!composition.ok) {
      return { ok: false, message: `项目 ${r.projectId} 无法解析：${composition.message}` };
    }
    projects.push({
      projectId: r.projectId,
      composition: composition.project,
      createdAt: typeof r.createdAt === 'number' ? r.createdAt : now(),
      updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : now(),
    });
  }
  const ids = new Set(projects.map((p) => p.projectId));
  if (ids.size !== projects.length) {
    return { ok: false, message: '项目库里有重复的 projectId' };
  }
  let currentProjectId = typeof obj.currentProjectId === 'string' ? obj.currentProjectId : null;
  if (currentProjectId !== null && !ids.has(currentProjectId)) currentProjectId = null;
  if (currentProjectId === null && projects.length > 0) currentProjectId = projects[0]!.projectId;
  return { ok: true, library: { schemaVersion: 1, projects, currentProjectId } };
}

/** 把一份单独的作品收进新库（单作品迁移用） */
export function libraryFromComposition(composition: CycleComposition): { library: ProjectLibrary; projectId: string } {
  return addProject(emptyLibrary(), composition, { makeCurrent: true });
}
