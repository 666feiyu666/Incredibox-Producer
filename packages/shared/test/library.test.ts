import { describe, expect, it } from 'vitest';
import {
  addProject,
  duplicateProject,
  emptyClip,
  emptyComposition,
  emptyLibrary,
  getCurrentProject,
  getProject,
  libraryFromComposition,
  parseLibrary,
  removeProject,
  renameProject,
  reorderProjects,
  serializeLibrary,
  setCurrentProject,
  updateProject,
  type CycleComposition,
} from '../src/index.ts';

function comp(title: string): CycleComposition {
  const clip = emptyClip('A', 'clip-a');
  clip.slots[0]!.mode = 'set';
  clip.slots[0]!.iconId = 0;
  return emptyComposition({ title, versionId: 'SIM_Test', clips: [clip] });
}

describe('项目库 CRUD', () => {
  it('加项目并设为当前', () => {
    const { library, projectId } = addProject(emptyLibrary(), comp('甲'));
    expect(library.projects).toHaveLength(1);
    expect(library.currentProjectId).toBe(projectId);
    expect(getCurrentProject(library)?.composition.title).toBe('甲');
  });

  it('更新作品内容会改 updatedAt', () => {
    const first = addProject(emptyLibrary(), comp('甲'));
    const next = updateProject(first.library, first.projectId, comp('甲2'));
    expect(getProject(next, first.projectId)?.composition.title).toBe('甲2');
    expect(getProject(next, first.projectId)!.updatedAt).toBeGreaterThanOrEqual(
      getProject(first.library, first.projectId)!.updatedAt,
    );
  });

  it('重命名只改标题', () => {
    const first = addProject(emptyLibrary(), comp('甲'));
    const next = renameProject(first.library, first.projectId, '乙');
    expect(getProject(next, first.projectId)?.composition.title).toBe('乙');
  });

  it('删除当前项目会切到相邻项目', () => {
    const a = addProject(emptyLibrary(), comp('甲'));
    const b = addProject(a.library, comp('乙'));
    const c = addProject(b.library, comp('丙'));
    // 删中间（当前是丙，删除乙）
    const next = removeProject(c.library, b.projectId);
    expect(next.projects).toHaveLength(2);
    expect(getProject(next, b.projectId)).toBeNull();
    // 删当前（丙）→ 切到剩下的最后一个
    const next2 = removeProject(next, c.projectId);
    expect(next2.currentProjectId).toBe(a.projectId);
    // 删空 → null
    const next3 = removeProject(next2, a.projectId);
    expect(next3.projects).toHaveLength(0);
    expect(next3.currentProjectId).toBeNull();
  });

  it('复制生成新 id 且互不联动', () => {
    const a = addProject(emptyLibrary(), comp('甲'));
    const dup = duplicateProject(a.library, a.projectId);
    expect(dup.library.projects).toHaveLength(2);
    expect(dup.projectId).not.toBe(a.projectId);
    expect(getProject(dup.library, dup.projectId)?.composition.title).toBe('甲');
    const edited = updateProject(dup.library, dup.projectId, comp('改后'));
    expect(getProject(edited, a.projectId)?.composition.title).toBe('甲');
    expect(getProject(edited, dup.projectId)?.composition.title).toBe('改后');
  });

  it('重排只改顺序', () => {
    const a = addProject(emptyLibrary(), comp('甲'));
    const b = addProject(a.library, comp('乙'));
    const c = addProject(b.library, comp('丙'));
    const moved = reorderProjects(c.library, 0, 2);
    expect(moved.projects.map((p) => p.composition.title)).toEqual(['乙', '丙', '甲']);
  });

  it('切换当前指针只对存在的项目生效', () => {
    const a = addProject(emptyLibrary(), comp('甲'));
    const b = addProject(a.library, comp('乙'));
    expect(setCurrentProject(b.library, a.projectId).currentProjectId).toBe(a.projectId);
    expect(setCurrentProject(b.library, 'nope').currentProjectId).toBe(b.library.currentProjectId);
  });
});

describe('项目库序列化与迁移', () => {
  it('序列化往返保持一致', () => {
    const a = addProject(emptyLibrary(), comp('甲'));
    const b = addProject(a.library, comp('乙'));
    const json = serializeLibrary(b.library);
    const parsed = parseLibrary(JSON.parse(json));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.library.projects.map((p) => p.composition.title)).toEqual(['甲', '乙']);
    expect(parsed.library.currentProjectId).toBe(b.library.currentProjectId);
    expect(serializeLibrary(parsed.library)).toBe(json);
  });

  it('未知 schemaVersion 被拒绝', () => {
    const result = parseLibrary({ schemaVersion: 99, projects: [] });
    expect(result.ok).toBe(false);
  });

  it('重复 projectId 被拒绝', () => {
    const a = addProject(emptyLibrary(), comp('甲'));
    const json = JSON.parse(serializeLibrary(a.library)) as { projects: Array<{ projectId: string }> };
    json.projects.push({ ...json.projects[0]! });
    const result = parseLibrary(json);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('重复');
  });

  it('非法 composition 被拒绝', () => {
    const result = parseLibrary({
      schemaVersion: 1,
      currentProjectId: 'p1',
      projects: [{ projectId: 'p1', createdAt: 0, updatedAt: 0, composition: { schemaVersion: 2 } }],
    });
    expect(result.ok).toBe(false);
  });

  it('单作品迁移为新库的第一个项目', () => {
    const { library, projectId } = libraryFromComposition(comp('旧单作品'));
    expect(library.projects).toHaveLength(1);
    expect(library.currentProjectId).toBe(projectId);
    expect(getCurrentProject(library)?.composition.title).toBe('旧单作品');
  });
});
