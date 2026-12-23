import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyClip, emptyComposition, serializeComposition, type CycleComposition } from '../../shared/src/index.ts';
import {
  cleanupUnreferenced,
  listRecoveryEntries,
  listUnreferencedRevisions,
  libraryPaths,
  openLibrary,
  readManifestRaw,
  readRecoveryEntry,
  rebuildLibrary,
  restoreLibrary,
  revisionFile,
  type CommitRequest,
  type LibrarySession,
} from '../src/library-files.ts';

const dirs: string[] = [];
let clock = 1_000;
const now = () => (clock += 1);
let opSeq = 0;
const nextOp = () => `op-${(opSeq += 1)}`;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ib-library-'));
  dirs.push(dir);
  return dir;
}

function comp(title: string): CycleComposition {
  const clip = emptyClip('A', `clip-${title}`);
  clip.slots[0]!.mode = 'set';
  clip.slots[0]!.iconId = 0;
  return emptyComposition({ title, versionId: 'SIM_Test', clips: [clip] });
}

function open(dir: string) {
  const result = openLibrary({ dir, now });
  if (!result.ok) throw new Error(`打开项目库失败：${result.message}`);
  return result.session;
}

/** 用当前清单的原样内容提交一次（只改指针/顺序的场景） */
function commitAsIs(
  session: LibrarySession,
  patch: Partial<CommitRequest> = {},
): ReturnType<LibrarySession['commit']> {
  const snapshot = session.read();
  return session.commit({
    libraryId: snapshot.libraryId,
    baseRevision: snapshot.manifest.revision,
    operationId: nextOp(),
    currentProjectId: snapshot.manifest.currentProjectId,
    projects: snapshot.projects.map((project) => ({ projectId: project.projectId })),
    ...patch,
  });
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('初始化与读取', () => {
  it('空目录初始化为一个「未命名作品」的空库并建好目录结构', () => {
    const dir = tempDir();
    const session = open(dir);
    const snapshot = session.read();
    expect(snapshot.manifest.revision).toBe(1);
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.projects[0]!.composition.title).toBe('未命名作品');
    expect(snapshot.issues).toEqual([]);

    const paths = libraryPaths(dir);
    for (const path of [paths.manifest, paths.projects, paths.recoveryAuto, paths.recoveryCheckpoints, paths.tmp]) {
      expect(existsSync(path)).toBe(true);
    }
    session.close();
  });

  it('再次打开沿用同一库身份，不会重新初始化', () => {
    const dir = tempDir();
    const first = open(dir);
    const libraryId = first.libraryId;
    first.close();

    const second = open(dir);
    expect(second.libraryId).toBe(libraryId);
    expect(second.read().manifest.revision).toBe(1);
    second.close();
  });

  it('已保存的空库原样恢复', () => {
    const dir = tempDir();
    const session = open(dir);
    const emptied = commitAsIs(session, { projects: [], currentProjectId: null });
    expect(emptied.ok).toBe(true);
    session.close();

    const reopened = open(dir);
    const snapshot = reopened.read();
    expect(snapshot.projects).toHaveLength(0);
    expect(snapshot.manifest.currentProjectId).toBeNull();
    reopened.close();
  });

  it('非空目录缺少清单时进入恢复处理，不创建清单', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'notes.txt'), 'hello');
    const result = openLibrary({ dir, now });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('needs-recovery');
    expect(existsSync(libraryPaths(dir).manifest)).toBe(false);
  });

  it('清单损坏时拒绝打开并保留原文', () => {
    const dir = tempDir();
    const session = open(dir);
    session.close();
    const broken = '{ "formatVersion": 1, "libraryId":';
    writeFileSync(libraryPaths(dir).manifest, broken);

    const result = openLibrary({ dir, now });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid-manifest');
    expect(readFileSync(libraryPaths(dir).manifest, 'utf8')).toBe(broken);
  });

  it('未来 formatVersion 被拒绝，原文保留', () => {
    const dir = tempDir();
    const session = open(dir);
    session.close();
    const raw = JSON.stringify({ formatVersion: 99, libraryId: 'lib-x', revision: 1, projects: [] });
    writeFileSync(libraryPaths(dir).manifest, raw);

    const result = openLibrary({ dir, now });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unsupported-version');
    expect(readFileSync(libraryPaths(dir).manifest, 'utf8')).toBe(raw);
  });

  it('作品文件损坏时只报告该项目的校验问题', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    session.close();

    writeFileSync(revisionFile(dir, projectId, 1), '{"schemaVersion":2}');
    const reopened = open(dir);
    const snapshot = reopened.read();
    expect(snapshot.projects).toHaveLength(0);
    expect(snapshot.issues).toHaveLength(1);
    expect(snapshot.issues[0]!.projectId).toBe(projectId);
    reopened.close();
  });
});

describe('写锁', () => {
  it('旧会话重复关闭不能释放新会话持有的写锁', () => {
    const dir = tempDir();
    const first = open(dir);
    first.close();
    const second = open(dir);
    first.close();

    expect(openLibrary({ dir, now })).toMatchObject({ ok: false, reason: 'locked' });
    second.close();
    expect(existsSync(libraryPaths(dir).lock)).toBe(false);
  });

  it('第二个会话不能写入同一目录，释放后可以接管', () => {
    const dir = tempDir();
    const first = open(dir);
    const second = openLibrary({ dir, now });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe('locked');

    first.close();
    const third = openLibrary({ dir, now });
    expect(third.ok).toBe(true);
    if (third.ok) third.session.close();
  });

  it('原持有者已经结束时可以接管写锁', () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      libraryPaths(dir).lock,
      JSON.stringify({ pid: 999_999, host: hostname(), sessionId: 'dead-session', startedAt: '' }),
    );
    const session = open(dir);
    expect(session.read().manifest.revision).toBe(1);
    session.close();
  });

  it('无法确认持有者状态时不抢占', () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      libraryPaths(dir).lock,
      JSON.stringify({ pid: process.pid, host: 'another-host', sessionId: 'remote', startedAt: '' }),
    );
    const result = openLibrary({ dir, now });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('locked');
  });
});

describe('提交', () => {
  it('自动快照失败仍返回已提交，重试同一操作不会再生成版本', () => {
    const dir = tempDir();
    const session = open(dir);
    const paths = libraryPaths(dir);
    const projectId = session.read().projects[0]!.projectId;
    rmSync(paths.recoveryAuto, { recursive: true });
    writeFileSync(paths.recoveryAuto, 'not a directory');
    const request = {
      libraryId: session.libraryId,
      baseRevision: 1,
      operationId: nextOp(),
      currentProjectId: projectId,
      projects: [{ projectId, composition: comp('作品') }],
    };

    expect(session.commit(request)).toMatchObject({ ok: true, written: true, revision: 2, maintenance: expect.any(String) });
    expect(session.commit(request)).toMatchObject({ ok: true, written: false, revision: 2 });
    expect(session.read().projects[0]!.composition.title).toBe('作品');
    expect(existsSync(revisionFile(dir, projectId, 3))).toBe(false);
    expect(readdirSync(paths.tmp)).toEqual([]);
    session.close();
  });

  it('项目与恢复记录标识不能越过所属目录', () => {
    const dir = tempDir();
    const session = open(dir);
    const before = session.manifestRaw();
    const outside = join(dir, 'recovery', 'outside.json');
    writeFileSync(outside, '保留');
    expect(commitAsIs(session, { projects: [{ projectId: '../outside', composition: comp('作品') }] }))
      .toMatchObject({ ok: false, reason: 'invalid-content' });
    expect(session.deleteRecovery('../outside').ok).toBe(false);
    expect(session.deleteRecovery('auto:../outside').ok).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('保留');
    expect(session.manifestRaw()).toEqual(before);
    expect(readdirSync(libraryPaths(dir).tmp)).toEqual([]);
    session.close();
  });

  it('新内容落成新的不可变版本，只切换指针不产生新版本', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;

    const edited = commitAsIs(session, { projects: [{ projectId, composition: comp('甲') }] });
    expect(edited.ok).toBe(true);
    const after = session.read();
    expect(after.manifest.revision).toBe(2);
    expect(after.projects[0]!.composition.title).toBe('甲');
    expect(after.manifest.projects[0]!.contentRevision).toBe(2);
    const updatedAt = after.manifest.projects[0]!.updatedAt;

    const touched = commitAsIs(session, { projects: [{ projectId }], currentProjectId: projectId });
    expect(touched.ok).toBe(true);
    const again = session.read();
    expect(again.manifest.projects[0]!.contentRevision).toBe(2);
    expect(again.manifest.projects[0]!.updatedAt).toBe(updatedAt);
    session.close();
  });

  it('过期修订被拒绝，清单与作品都不变', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    commitAsIs(session, { projects: [{ projectId, composition: comp('甲') }] });

    const before = readFileSync(libraryPaths(dir).manifest, 'utf8');
    const stale = session.commit({
      libraryId: session.libraryId,
      baseRevision: 1,
      operationId: nextOp(),
      currentProjectId: projectId,
      projects: [{ projectId, composition: comp('乙') }],
    });
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.reason).toBe('conflict');
    expect(stale.storedRevision).toBe(2);
    expect(readFileSync(libraryPaths(dir).manifest, 'utf8')).toBe(before);
    session.close();
  });

  it('同一操作重试是幂等的，不重复提交', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    const operationId = 'op-idempotent';
    const first = session.commit({
      libraryId: session.libraryId,
      baseRevision: 1,
      operationId,
      currentProjectId: projectId,
      projects: [{ projectId, composition: comp('甲') }],
    });
    expect(first.ok).toBe(true);

    const retry = session.commit({
      libraryId: session.libraryId,
      baseRevision: 1,
      operationId,
      currentProjectId: projectId,
      projects: [{ projectId, composition: comp('甲') }],
    });
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.written).toBe(false);
    expect(retry.revision).toBe(2);
    session.close();
  });

  it('非法作品内容被拒绝，旧清单继续有效', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    const before = readFileSync(libraryPaths(dir).manifest, 'utf8');

    const bad = session.commit({
      libraryId: session.libraryId,
      baseRevision: 1,
      operationId: nextOp(),
      currentProjectId: projectId,
      projects: [{ projectId, composition: { schemaVersion: 2 } as CycleComposition }],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.reason).toBe('invalid-content');
    expect(readFileSync(libraryPaths(dir).manifest, 'utf8')).toBe(before);
    session.close();
  });

  it('库身份不一致时拒绝提交', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    const result = session.commit({
      libraryId: 'lib-other',
      baseRevision: 1,
      operationId: nextOp(),
      currentProjectId: projectId,
      projects: [{ projectId }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('library-mismatch');
    session.close();
  });

  it('提交成功留下自动恢复快照', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    commitAsIs(session, { projects: [{ projectId, composition: comp('甲') }] });

    const entries = session.recoveries();
    const auto = entries.find((entry) => entry.kind === 'auto');
    expect(auto).toBeDefined();
    expect(auto!.projectCount).toBe(1);
    session.close();
  });
});

describe('恢复点', () => {
  it('过期恢复不写恢复点，恢复后再编辑跳过已存在的更高版本', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    const edit = (title: string) => commitAsIs(session, { projects: [{ projectId, composition: comp(title) }] });
    expect(edit('甲').ok).toBe(true);
    expect(edit('乙').ok).toBe(true);
    const before = session.manifestRaw();
    const orphan = revisionFile(dir, projectId, 9);
    const raw = serializeComposition(comp('中断提交'));
    writeFileSync(orphan, raw);

    expect(session.restore({ recoveryId: 'auto:2', baseRevision: 2, operationId: nextOp() }))
      .toMatchObject({ ok: false, reason: 'conflict', storedRevision: 3 });
    expect(session.manifestRaw()).toEqual(before);
    expect(session.recoveries().some(entry => entry.kind === 'checkpoint')).toBe(false);

    expect(session.restore({ recoveryId: 'auto:2', baseRevision: 3, operationId: nextOp() }))
      .toMatchObject({ ok: true, revision: 4 });
    expect(session.read().projects[0]!.composition.title).toBe('甲');
    expect(edit('丙')).toMatchObject({ ok: true, revision: 5 });
    expect(session.read().projects[0]!.contentRevision).toBe(10);
    expect(readFileSync(orphan, 'utf8')).toBe(raw);
    expect(session.readRecovery('auto:3')).toMatchObject({ ok: true, issues: [], projects: [{ title: '乙' }] });
    expect(readdirSync(libraryPaths(dir).tmp)).toEqual([]);
    session.close();
  });

  it('删除前建立恢复点，并能从恢复点找回项目', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;

    const deleted = commitAsIs(session, { projects: [], currentProjectId: null, checkpoint: 'before-delete' });
    expect(deleted.ok).toBe(true);
    expect(session.read().projects).toHaveLength(0);

    const checkpoint = session.recoveries().find((entry) => entry.kind === 'checkpoint');
    expect(checkpoint).toBeDefined();
    const detail = session.readRecovery(checkpoint!.id);
    expect(detail.ok).toBe(true);
    if (detail.ok) expect(detail.projects.map((project) => project.title)).toEqual(['未命名作品']);

    const restored = session.restore({
      recoveryId: checkpoint!.id,
      baseRevision: session.read().manifest.revision,
      operationId: nextOp(),
    });
    expect(restored.ok).toBe(true);
    const after = session.read();
    expect(after.projects.map((project) => project.projectId)).toEqual([projectId]);
    // 恢复也产生新修订：初始 1 → 删除 2 → 恢复 3
    expect(after.manifest.revision).toBe(3);
    session.close();
  });

  it('恢复点写入失败时提交被取消', () => {
    const dir = tempDir();
    const session = open(dir);
    // 把恢复点目录换成同名文件，让恢复点必然写失败
    const paths = libraryPaths(dir);
    rmSync(paths.recoveryCheckpoints, { recursive: true, force: true });
    writeFileSync(paths.recoveryCheckpoints, 'not a directory');

    const before = readFileSync(paths.manifest, 'utf8');
    const result = commitAsIs(session, { projects: [], currentProjectId: null, checkpoint: 'before-delete' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('恢复点');
    expect(readdirSync(paths.tmp)).toEqual([]);
    expect(readFileSync(paths.manifest, 'utf8')).toBe(before);
    session.close();
  });

  it('恢复记录属于另一个库时拒绝恢复', () => {
    const dirA = tempDir();
    const dirB = tempDir();
    const a = open(dirA);
    const deleted = commitAsIs(a, { projects: [], currentProjectId: null, checkpoint: 'before-delete' });
    expect(deleted.ok).toBe(true);
    const checkpoint = a.recoveries().find((entry) => entry.kind === 'checkpoint')!;
    a.close();

    const b = open(dirB);
    const result = b.restore({
      recoveryId: checkpoint.id,
      baseRevision: b.read().manifest.revision,
      operationId: nextOp(),
    });
    // 另一目录里没有这条恢复记录
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('not-found');
    b.close();
  });

  it('恢复记录的引用被破坏时报告问题', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    commitAsIs(session, { projects: [], currentProjectId: null, checkpoint: 'before-delete' });
    session.close();

    rmSync(revisionFile(dir, projectId, 1), { force: true });
    const reopened = open(dir);
    const checkpoint = reopened.recoveries().find((entry) => entry.kind === 'checkpoint')!;
    const detail = reopened.readRecovery(checkpoint.id);
    expect(detail.ok).toBe(true);
    if (!detail.ok) return;
    expect(detail.issues).toHaveLength(1);
    expect(detail.issues[0]!.kind).toBe('missing-file');
    reopened.close();
  });
});

describe('中断恢复与清理', () => {
  it('仅由恢复点 pendingProjects 引用的草稿也必须保留', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    expect(commitAsIs(session, {
      projects: [{ projectId, composition: comp('替换时的草稿') }],
      checkpoint: 'before-replace',
    }).ok).toBe(true);
    const checkpoint = session.recoveries().find(entry => entry.kind === 'checkpoint')!;
    expect(commitAsIs(session, { projects: [{ projectId, composition: comp('后续编辑') }] }).ok).toBe(true);
    expect(session.deleteRecovery('auto:2').ok).toBe(true);

    const draft = revisionFile(dir, projectId, 2);
    expect(session.cleanup()).toMatchObject({ ok: true, deleted: 0 });
    expect(existsSync(draft)).toBe(true);
    expect(session.deleteRecovery(checkpoint.id).ok).toBe(true);
    expect(session.cleanup()).toMatchObject({ ok: true, deleted: 2 });
    expect(existsSync(draft)).toBe(false);
    expect(session.read().projects[0]!.composition.title).toBe('后续编辑');
    session.close();
  });

  it('打开时清理残留临时目录，提交点之前的写入不算提交', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    session.close();

    const paths = libraryPaths(dir);
    mkdirSync(join(paths.tmp, 'txn-dead'), { recursive: true });
    writeFileSync(join(paths.tmp, 'txn-dead', 'library.json'), '{}');
    const orphan = revisionFile(dir, projectId, 9);
    writeFileSync(orphan, serializeComposition(comp('孤儿')));

    const reopened = open(dir);
    expect(existsSync(join(paths.tmp, 'txn-dead'))).toBe(false);
    expect(reopened.read().manifest.revision).toBe(1);
    expect(reopened.unreferenced().map((item) => item.contentRevision)).toContain(9);
    reopened.close();
  });

  it('清理只删除未被清单或恢复记录引用的版本', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;

    // 一次带恢复点的删除提交：恢复点保住了被删项目，旧版本必须留着
    const deleted = commitAsIs(session, { projects: [], currentProjectId: null, checkpoint: 'before-delete' });
    expect(deleted.ok).toBe(true);

    // 造一个既不在清单也不在任何恢复记录里的孤儿版本
    const orphan = revisionFile(dir, projectId, 42);
    writeFileSync(orphan, serializeComposition(comp('孤儿')));

    const candidates = listUnreferencedRevisions(libraryPaths(dir));
    expect(candidates.map((item) => item.contentRevision)).toContain(42);
    expect(candidates.some((item) => item.contentRevision === 1)).toBe(false);

    const dryRun = cleanupUnreferenced(libraryPaths(dir), { dryRun: true });
    expect(dryRun.deleted).toBe(0);
    expect(existsSync(orphan)).toBe(true);

    const cleaned = cleanupUnreferenced(libraryPaths(dir));
    expect(cleaned.deleted).toBe(1);
    expect(existsSync(orphan)).toBe(false);
    // 恢复点引用的版本还在，恢复仍然可用
    const checkpoint = session.recoveries().find((entry) => entry.kind === 'checkpoint')!;
    const detail = readRecoveryEntry(libraryPaths(dir), checkpoint.id);
    expect(detail.ok).toBe(true);
    if (detail.ok) expect(detail.issues).toHaveLength(0);
    session.close();
  });

  it('清单无法读取时拒绝清理', () => {
    const dir = tempDir();
    const session = open(dir);
    session.close();
    writeFileSync(libraryPaths(dir).manifest, '{ broken');

    const cleaned = cleanupUnreferenced(libraryPaths(dir));
    expect(cleaned.ok).toBe(false);
    expect(cleaned.deleted).toBe(0);
  });
});

describe('清单原文、恢复记录删除与受控重建', () => {
  it('清单损坏时仍能取到原文', () => {
    const dir = tempDir();
    const session = open(dir);
    session.close();

    const broken = '{ "formatVersion": 1, ';
    writeFileSync(libraryPaths(dir).manifest, broken);
    const raw = readManifestRaw(libraryPaths(dir));
    expect(raw.ok).toBe(true);
    if (raw.ok) expect(raw.raw).toBe(broken);
  });

  it('受控重建：先备份原清单，再生成可打开的空库，旧作品文件保留', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    session.close();

    writeFileSync(libraryPaths(dir).manifest, '{ broken');
    const result = rebuildLibrary({ dir, now });
    expect(result.ok).toBe(true);
    expect(result.libraryId).toBeTruthy();
    expect(result.backup).toBeTruthy();
    if (!result.backup) return;
    expect(readFileSync(result.backup, 'utf8')).toBe('{ broken');

    const reopened = open(dir);
    const snapshot = reopened.read();
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.manifest.revision).toBe(1);
    expect(snapshot.manifest.libraryId).toBe(result.libraryId!);
    // 旧作品版本没有被删除，仍可单独导出
    expect(existsSync(revisionFile(dir, projectId, 1))).toBe(true);
    reopened.close();
  });

  it('另一个会话持有写锁时拒绝重建', () => {
    const dir = tempDir();
    const session = open(dir);
    const result = rebuildLibrary({ dir, now });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('占用');
    session.close();
  });

  it('删除恢复记录后不能再读取，其他文件不受影响', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    const deleted = commitAsIs(session, { projects: [], currentProjectId: null, checkpoint: 'before-delete' });
    expect(deleted.ok).toBe(true);

    const checkpoint = session.recoveries().find((entry) => entry.kind === 'checkpoint')!;
    const removed = session.deleteRecovery(checkpoint.id);
    expect(removed.ok).toBe(true);
    expect(session.readRecovery(checkpoint.id).ok).toBe(false);
    expect(session.recoveries().some((entry) => entry.id === checkpoint.id)).toBe(false);
    // 被恢复点引用的作品版本仍在磁盘上
    expect(existsSync(revisionFile(dir, projectId, 1))).toBe(true);
    session.close();
  });
});

describe('审阅修复（S2/S3/S4）', () => {
  it('S2：现有作品损坏时普通提交被拒绝，清单不被改写', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    session.close();

    // 作品文件损坏：读取时只是 issue，但普通提交不能借此把它从清单抹掉
    writeFileSync(revisionFile(dir, projectId, 1), '{"schemaVersion":2}');
    const reopened = open(dir);
    const result = commitAsIs(reopened, { projects: [{ projectId }], currentProjectId: projectId });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('reference-check-failed');

    const manifest = JSON.parse(readFileSync(libraryPaths(dir).manifest, 'utf8')) as { revision: number; projects: unknown[] };
    expect(manifest.revision).toBe(1);
    expect(manifest.projects).toHaveLength(1);
    reopened.close();
  });

  it('S3：主清单损坏时恢复列表与恢复仍然可用', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    commitAsIs(session, { projects: [{ projectId, composition: comp('甲') }] });
    session.close();

    writeFileSync(libraryPaths(dir).manifest, '{ broken');
    const entries = listRecoveryEntries(libraryPaths(dir));
    expect(entries.length).toBeGreaterThan(0);

    const restored = restoreLibrary({
      dir,
      request: { recoveryId: entries[0]!.id, operationId: nextOp() },
      now,
    });
    expect(restored.ok).toBe(true);

    const reopened = open(dir);
    expect(reopened.read().projects[0]!.composition.title).toBe('甲');
    reopened.close();
  });

  it('S3：重建后旧库的恢复点仍可恢复（换库身份）', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    commitAsIs(session, { projects: [{ projectId, composition: comp('旧库作品') }] });
    session.close();

    const rebuilt = rebuildLibrary({ dir, now });
    expect(rebuilt.ok).toBe(true);

    const entries = listRecoveryEntries(libraryPaths(dir));
    const target = entries.find((entry) => entry.kind === 'auto' && entry.projectCount > 0)!;
    expect(target).toBeDefined();

    const result = restoreLibrary({
      dir,
      request: { recoveryId: target.id, baseRevision: 1, operationId: nextOp() },
      now,
    });
    expect(result.ok).toBe(true);

    const reopened = open(dir);
    const snapshot = reopened.read();
    expect(snapshot.projects[0]!.composition.title).toBe('旧库作品');
    // 恢复以目标库身份产生新修订，不回退基准
    expect(snapshot.manifest.revision).toBeGreaterThan(1);
    reopened.close();
  });

  it('S4：恢复记录无法解析时拒绝清理，受保护版本保留', () => {
    const dir = tempDir();
    const session = open(dir);
    const projectId = session.read().projects[0]!.projectId;
    commitAsIs(session, { projects: [{ projectId, composition: comp('甲') }] });
    commitAsIs(session, { projects: [{ projectId, composition: comp('乙') }] });
    session.close();

    // 一条损坏的恢复记录：可能仍引用旧版本，无法核对就不能清理
    writeFileSync(join(libraryPaths(dir).recoveryCheckpoints, 'cp-broken.json'), '{ not json');
    const cleaned = cleanupUnreferenced(libraryPaths(dir));
    expect(cleaned.ok).toBe(false);
    expect(cleaned.deleted).toBe(0);
    expect(existsSync(revisionFile(dir, projectId, 1))).toBe(true);
    expect(existsSync(revisionFile(dir, projectId, 2))).toBe(true);
  });
});
