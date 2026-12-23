// @vitest-environment jsdom
/**
 * Host 保存流程的集成测试：真实 Bridge 进程 + jsdom + fake-indexeddb。
 *
 * 覆盖 working.md「验收缺口」里能在本机自动化的部分：
 * 首屏读取、去抖提交、刷新后草稿恢复、双页面修订冲突、删除到空库、
 * 清单损坏时的不可用提示与受控重建。
 *
 * 隔离：库目录在仓库 `.data/test/<run>` 下（`.gitignore` 已忽略），
 * 不接触 `.data/library`、`.data/dev/library`，也不接触用户真实项目库。
 */
import 'fake-indexeddb/auto';
import { DEFAULT_RUNTIME_OPTIONS, emptyClip } from '@ic/shared';
import { Workspace } from '../src/app/Workspace.tsx';
import type { BridgeApi } from '../src/app/useBridge.ts';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoot, type Root } from 'react-dom/client';
import { act, useEffect } from 'react';
import { useCycleProject, type CycleProjectStore, type LibraryChangeEvent } from '../src/app/useCycleProject.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = Number(process.env.IC_HOST_TEST_PORT ?? 9481);
const BASE = `http://127.0.0.1:${PORT}`;
const RUN_ID = Date.now().toString(36);
const LIBRARY_DIR = join(ROOT, '.data', 'test', `run-${RUN_ID}`);

// React 18 的 act 需要显式声明测试环境，否则只打印警告并可能漏掉更新
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const realFetch = globalThis.fetch;

/** hook 内部用相对路径 `/library*`：这里补成真实 Bridge 地址 */
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  if (typeof input === 'string' && input.startsWith('/')) return realFetch(`${BASE}${input}`, init);
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;

let bridge: ChildProcess | null = null;
const roots: Root[] = [];

interface Mounted {
  get: () => CycleProjectStore;
  unmount: () => void;
  /** 注入一条 Bridge 广播，模拟其他会话或自己提交后的通知 */
  setEvent: (event: LibraryChangeEvent | null) => Promise<void>;
}

function Harness({
  onStore,
  event,
}: {
  onStore: (store: CycleProjectStore) => void;
  event?: LibraryChangeEvent | null;
}) {
  const store = useCycleProject(event);
  useEffect(() => {
    onStore(store);
  }, [store, onStore]);
  return null;
}

/** 挂载一个 hook 实例（每个相当于一个页面） */
async function mount(options: { event?: LibraryChangeEvent | null } = {}): Promise<Mounted> {
  let latest: CycleProjectStore | null = null;
  let event: LibraryChangeEvent | null = options.event ?? null;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const render = async () => {
    await act(async () => {
      root.render(<Harness event={event} onStore={(store) => (latest = store)} />);
    });
  };
  await render();
  await waitFor(() => latest !== null, 'hook 首次渲染');
  return {
    get: () => {
      if (!latest) throw new Error('hook 还没有渲染');
      return latest;
    },
    unmount: () => {
      act(() => root.unmount());
      const index = roots.indexOf(root);
      if (index >= 0) roots.splice(index, 1);
      container.remove();
    },
    setEvent: async (next) => {
      event = next;
      await render();
    },
  };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** 在 act 中轮询，让 React 处理异步更新 */
async function waitFor<T>(probe: () => T | null | false | undefined, label: string, timeout = 10_000): Promise<T> {
  const started = Date.now();
  let last: unknown;
  while (Date.now() - started < timeout) {
    await act(async () => {
      await sleep(40);
    });
    try {
      const value = probe();
      last = value;
      if (value) return value as T;
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`等待超时：${label}（最后状态：${String(last)}）`);
}

async function bridgeUp(): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 15_000) {
    try {
      const response = await realFetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      /* 还没起来 */
    }
    await sleep(150);
  }
  throw new Error('Bridge 启动超时');
}

async function readLibrary(): Promise<{ revision: number; libraryId: string; currentProjectId: string | null; projects: Array<{ projectId: string; composition: { title: string } }> }> {
  const response = await realFetch(`${BASE}/library`);
  return (await response.json()) as never;
}

/** 重置库为一份空项目库（不影响其他测试的断言基线） */
async function resetLibrary(): Promise<void> {
  const response = await realFetch(`${BASE}/library/rebuild`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  if (!response.ok) throw new Error(`重置测试库失败：HTTP ${response.status}`);
}

beforeAll(async () => {
  mkdirSync(LIBRARY_DIR, { recursive: true });
  bridge = spawn(
    process.execPath,
    [
      'packages/bridge/src/server.ts',
      '--port',
      String(PORT),
      '--cdp-port',
      '1',
      '--no-watch',
      '--library-dir',
      LIBRARY_DIR,
    ],
    { cwd: ROOT, stdio: 'ignore' },
  );
  await bridgeUp();
}, 30_000);

afterAll(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  bridge?.kill();
  rmSync(LIBRARY_DIR, { recursive: true, force: true });
});

beforeEach(
  async () => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    // 每个场景都从干净的空库 + 空草稿开始（互不影响）
    await resetLibrary();
    window.sessionStorage.clear();
    // 不能 deleteDatabase：draft-store 复用了连接，删除会被阻塞；直接清空对象仓库
    await new Promise<void>((done) => {
      const request = indexedDB.open('ib-composer', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('drafts')) db.createObjectStore('drafts', { keyPath: 'key' });
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('drafts')) {
          db.close();
          done();
          return;
        }
        const tx = db.transaction('drafts', 'readwrite');
        tx.objectStore('drafts').clear();
        tx.oncomplete = () => {
          db.close();
          done();
        };
        tx.onerror = () => {
          db.close();
          done();
        };
      };
      request.onerror = () => done();
    });
  },
  20_000,
);

describe('Host 保存流程（真实 Bridge）', () => {
  it('有当前工程时仍先进入工程库，返回不丢选区和撤销，库内空格不播放', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取工程库');
    act(() => page.get().update(p => ({
      ...p, versionId: 'V1_Alpha', clips: [emptyClip('开头'), emptyClip('尾段')],
      timing: { source: 'manual', confirmed: true, referenceDurationSec: 5.333 },
    }), '载入片段'));
    await waitFor(() => page.get().saveState === 'saved', '提交工程');
    page.unmount();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const sent: string[] = [];
    const bridge = { connected: true, guest: { adapterKind: 'dom', gameVersion: 1, gameReady: true, gameLoopSec: 5.333 },
      send: (cmd: { type: string }) => { sent.push(cmd.type); return true; } } as unknown as BridgeApi;
    const render = async (key: string) => {
      await act(async () => root.render(<Workspace key={key} bridge={bridge} options={DEFAULT_RUNTIME_OPTIONS} onOptions={() => {}} />));
      await waitFor(() => container.querySelector('.current-details'), '显示工程库');
      expect(container.querySelector('.transport')).toBeNull();
    };
    const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
    try {
      const guest = bridge.guest;
      bridge.guest = null;
      await render('首次');
      expect(sent).toEqual([]);
      click('[title="删除工程"]');
      expect(document.activeElement?.textContent).toBe('取消');
      act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(container.querySelector('.confirm-delete')).toBeNull();
      click('.current-details button');
      expect(sent).toEqual([]);
      bridge.guest = guest;
      await act(async () => root.render(<Workspace key="首次" bridge={{ ...bridge }} options={DEFAULT_RUNTIME_OPTIONS} onOptions={() => {}} />));
      expect(sent).toEqual(['options:set']);
      click('.clip-item:last-child');
      click('.clip-actions [title="复制片段"]');
      const title = () => container.querySelector<HTMLInputElement>('[aria-label="片段名称"]')!.value;
      const selected = title();
      click('.studio-header > button');
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true }));
      expect(sent).not.toContain('composition:play');
      click('.current-details button');
      expect(title()).toBe(selected);
      click('.history-actions [aria-label="撤销"]');
      expect(container.querySelectorAll('.clip-item')).toHaveLength(2);
      await waitFor(() => container.querySelector('.save-label')?.textContent?.includes('已保存'), '等待提交');
      await render('刷新');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('库文件完整校验后追加，保留旧工程和导入文件的当前选择', async () => {
    const page = await mount();
    await waitFor(() => page.get().canEdit, '读取工程库');
    const original = page.get().currentProjectId!;
    const first = { projectId: original, composition: { ...page.get().project, title: '旧稿' } };
    const second = { projectId: 'another', composition: { ...first.composition, title: '定稿' } };
    const selectFile = vi.spyOn(HTMLInputElement.prototype, 'click');
    const load = async (projects: unknown[], ok: boolean) => {
      const json = JSON.stringify({ schemaVersion: 1, revision: 1, currentProjectId: original, projects });
      selectFile.mockImplementationOnce(function (this: HTMLInputElement) {
        Object.defineProperty(this, 'files', { value: [new File([json], 'library.json')] });
        this.dispatchEvent(new Event('change'));
      });
      await act(async () => {
        expect(await page.get().importFromFile()).toMatchObject({ ok });
      });
    };
    try {
      await load([first, { ...second, composition: {} }], false);
      expect(page.get().projects.map(p => p.projectId)).toEqual([original]);
      await load([first, second], true);
      await waitFor(() => page.get().saveState === 'saved', '保存导入的工程');
      const saved = await readLibrary();
      expect(saved.projects.map(p => p.composition.title)).toEqual(['未命名作品', '旧稿', '定稿']);
      expect(saved.projects[0]!.projectId).toBe(original);
      expect(saved.currentProjectId).toBe(saved.projects[1]!.projectId);
      expect(saved.currentProjectId).not.toBe(original);
      expect(page.get().recoveries).toEqual([]);
    } finally {
      selectFile.mockRestore();
    }
  });

  it('撤销已提交的删除仅找回该工程，保留后来编辑的内容与当前选择', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取工程库');
    const original = page.get().currentProjectId!;
    act(() => { page.get().createProject('V1_Alpha', '继续编辑'); });
    const current = page.get().currentProjectId;
    await waitFor(() => page.get().saveState === 'saved', '保存第二个工程');
    act(() => { page.get().deleteProject(original); });
    await waitFor(() => page.get().saveState === 'saved', '完成删除');
    act(() => page.get().update(p => ({ ...p, clips: [emptyClip('新片段')] }), '编辑内容'));
    act(() => page.get().undoLibraryOp());
    expect(page.get().currentProjectId).toBe(current);
    expect(page.get().project.clips[0]?.name).toBe('新片段');
    await waitFor(() => page.get().saveState === 'saved', '再次保存已删除过的工程');
    page.unmount();
    const next = await mount();
    await waitFor(() => next.get().loadState === 'ready', '刷新后重新读取');
    expect(next.get().projects.map(p => p.projectId)).toEqual([original, current]);
    expect(next.get().project.clips[0]?.name).toBe('新片段');
  });

  it('连续操作使用最新草稿，复制、排序和两类撤销只落一份最终结果', async () => {
    const page = await mount();
    await waitFor(() => page.get().canEdit, '读取工程库');
    const actions = page.get();
    const original = actions.currentProjectId!;
    act(() => {
      actions.renameProject(original, '底稿');
      actions.duplicateProject(original);
      actions.duplicateProject(original);
      actions.reorderProjects(2, 0);
      actions.update(p => ({ ...p, clips: [emptyClip('新增')] }), '新增片段');
      actions.undo();
      actions.undoLibraryOp();
      actions.redo();
    });
    expect(page.get().projects.map(p => p.title)).toEqual(['底稿', '底稿 副本', '底稿 副本 2']);
    expect(page.get().project.title).toBe('底稿 副本 2');
    expect(page.get().project.clips[0]?.name).toBe('新增');
    expect(page.get().libraryUndo).toBeNull();
    await waitFor(() => page.get().saveState === 'saved', '提交连续操作');
    const stored = await readLibrary();
    expect(stored.revision).toBe(actions.location!.revision + 1);
    expect(stored.currentProjectId).toBe(page.get().currentProjectId);
  });

  it('工程改名与片段编辑分开撤销', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取工程库');
    const previous = page.get().project.title;
    act(() => page.get().update(p => ({ ...p, clips: [emptyClip()] }), '添加片段'));
    act(() => page.get().renameProject(page.get().currentProjectId!, '新名称'));
    act(() => page.get().undo());
    expect(page.get().project.title).toBe('新名称');
    expect(page.get().project.clips).toHaveLength(0);
    act(() => page.get().undoLibraryOp());
    act(() => page.get().redo());
    expect(page.get().project.title).toBe(previous);
    expect(page.get().project.clips).toHaveLength(1);
    await waitFor(() => page.get().saveState === 'saved', '保存独立撤销结果');
  });

  it('首屏读取工程库的目录和库身份', async () => {
    const page = await mount();
    const store = await waitFor(() => (page.get().loadState === 'ready' ? page.get() : null), '读取项目库');

    expect(store.availability).toBeNull();
    expect(store.location?.libraryId).toBeTruthy();
    expect(store.location?.root).toBe(LIBRARY_DIR);
    expect(store.project.title).toBe('未命名作品');

    const library = await readLibrary();
    expect(store.location?.revision).toBe(library.revision);
  });

  it('编辑经去抖提交到目录，并显示已保存', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取项目库');

    act(() => page.get().update((project) => ({ ...project, title: '目录提交测试' }), '标题'));

    const saved = await waitFor(() => (page.get().saveState === 'saved' ? page.get() : null), '提交成功');
    expect(saved.saveError).toBeNull();

    const library = await readLibrary();
    expect(library.projects[0]!.composition.title).toBe('目录提交测试');
    expect(library.revision).toBeGreaterThan(1);
  });

  it('去抖窗口内关闭页面后，重新打开用浏览器草稿恢复编辑', async () => {
    const first = await mount();
    await waitFor(() => first.get().loadState === 'ready', '读取项目库');

    act(() => first.get().update((project) => ({ ...project, title: '刷新前未提交' }), '标题'));
    // 草稿写入去抖 120ms、目录提交 400ms：这里停在中间，模拟刷新丢失提交机会
    await act(async () => {
      await sleep(220);
    });
    expect(first.get().saveState).not.toBe('saved');
    first.unmount();

    const second = await mount();
    const recovered = await waitFor(
      () => (second.get().loadState === 'ready' && second.get().project.title === '刷新前未提交' ? second.get() : null),
      '恢复草稿',
    );
    expect(recovered.project.title).toBe('刷新前未提交');

    await waitFor(() => second.get().saveState === 'saved', '草稿同步到目录');
    const library = await readLibrary();
    expect(library.projects[0]!.composition.title).toBe('刷新前未提交');
  });

  it('另一个页面基于旧修订提交时进入冲突，而不是覆盖新结果', async () => {
    const pageA = await mount();
    await waitFor(() => pageA.get().loadState === 'ready', 'A 读取项目库');
    const pageB = await mount();
    await waitFor(() => pageB.get().loadState === 'ready', 'B 读取项目库');

    act(() => pageA.get().update((project) => ({ ...project, title: 'A 的修改' }), '标题'));
    await waitFor(() => pageA.get().saveState === 'saved', 'A 提交');

    act(() => pageB.get().update((project) => ({ ...project, title: 'B 的修改' }), '标题'));
    const conflicted = await waitFor(() => (pageB.get().conflict ? pageB.get() : null), 'B 进入冲突');
    expect(conflicted.conflict?.storedRevision).toBeGreaterThan(conflicted.location?.revision ?? 0);

    const library = await readLibrary();
    expect(library.projects[0]!.composition.title).toBe('A 的修改');

    // 冲突后可以选择放弃本地变更并从目录重载（用 act 包住，避免状态更新落在测试之外）
    let reloaded = { ok: false, message: '' };
    await act(async () => {
      reloaded = await pageB.get().reloadLatest();
    });
    expect(reloaded.ok).toBe(true);
    const afterReload = await waitFor(
      () => (pageB.get().project.title === 'A 的修改' ? pageB.get() : null),
      '放弃本地变更后重载目录内容',
    );
    expect(afterReload.conflict).toBeNull();
    expect(afterReload.draftDiff).toBeNull();
  });

  it('删除最后一个项目后提交空库，重新打开仍是空库', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取项目库');

    const target = page.get().currentProjectId;
    expect(target).toBeTruthy();
    act(() => {
      page.get().deleteProject(target!);
    });
    await waitFor(() => page.get().saveState === 'saved', '提交空库');
    expect(page.get().isEmpty).toBe(true);

    page.unmount();
    const reopened = await mount();
    const store = await waitFor(() => (reopened.get().loadState === 'ready' ? reopened.get() : null), '重新读取');
    expect(store.isEmpty).toBe(true);
    expect(store.currentProjectId).toBeNull();

    const library = await readLibrary();
    expect(library.projects).toHaveLength(0);
    expect(library.currentProjectId).toBeNull();
  });

  it('清单损坏时进入不可用状态，受控重建后恢复可编辑空库', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取项目库');
    page.unmount();

    writeFileSync(join(LIBRARY_DIR, 'library.json'), '{ broken');
    const broken = await mount();
    const unavailable = await waitFor(
      () => (broken.get().loadState === 'unavailable' ? broken.get() : null),
      '进入不可用状态',
    );
    expect(unavailable.availability?.reason).toBe('invalid-manifest');
    expect(unavailable.canEdit).toBe(false);
    expect(unavailable.availability?.message).toContain('库清单');

    let rebuilt = { ok: false, message: '' };
    await act(async () => {
      rebuilt = await broken.get().rebuildEmptyLibrary();
    });
    expect(rebuilt.ok).toBe(true);
    const ready = await waitFor(() => (broken.get().loadState === 'ready' ? broken.get() : null), '重建后重新读取');
    // 重建结果与首次初始化一致：一个「未命名作品」的空项目库
    expect(ready.projects).toHaveLength(1);
    expect(ready.project.title).toBe('未命名作品');
    expect(ready.project.clips).toHaveLength(0);
    expect(ready.availability).toBeNull();

    // 原清单被逐字备份在恢复目录里（beforeEach 的重置也会产生备份，这里按内容查找）
    const backupRoot = join(LIBRARY_DIR, 'recovery', 'checkpoints');
    const backups = readdirSync(backupRoot).filter((name) => name.startsWith('rebuild-'));
    expect(backups.length).toBeGreaterThan(0);
    const raws = backups.map((name) => readFileSync(join(backupRoot, name, 'library.json'), 'utf8'));
    expect(raws).toContain('{ broken');
  });
});

describe('审阅修复（S1 / S2 / S5）', () => {
  it('S1：自己的提交广播先于回执到达时，不判成其他会话冲突', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取项目库');

    act(() => page.get().update((project) => ({ ...project, title: '第一次编辑' }), '标题'));
    await waitFor(() => page.get().saveState === 'saved', '第一次提交');

    const operationId = page.get().ownOperationIds.at(-1);
    expect(operationId).toBeTruthy();
    const libraryId = page.get().location!.libraryId;
    const revision = page.get().location!.revision;

    // 模拟广播比 HTTP 回执先到：这条广播属于自己刚提交的操作
    await page.setEvent({ libraryId, revision: revision + 1, operationId: operationId!, source: 'commit' });
    expect(page.get().conflict).toBeNull();
    expect(page.get().location?.revision).toBe(revision + 1);

    // 重复广播同样不能引起冲突
    await page.setEvent({ libraryId, revision: revision + 1, operationId: operationId!, source: 'commit' });
    expect(page.get().conflict).toBeNull();
  });

  it('S1：其他会话的广播在干净状态触发重载，有草稿时进入冲突', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取项目库');
    const libraryId = page.get().location!.libraryId;
    const revision = page.get().location!.revision;

    await page.setEvent({ libraryId, revision: revision + 1, operationId: 'other-1', source: 'commit' });
    await waitFor(() => page.get().loadState === 'ready', '重新读取');
    expect(page.get().conflict).toBeNull();

    act(() => page.get().update((project) => ({ ...project, title: '本地草稿' }), '标题'));
    await page.setEvent({ libraryId, revision: revision + 5, operationId: 'other-2', source: 'commit' });
    const conflicted = await waitFor(() => (page.get().conflict ? page.get() : null), '进入冲突');
    expect(conflicted.conflict?.storedRevision).toBe(revision + 5);
  });

  it('S1：提交期间继续编辑，最终以最后一次为准', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取项目库');

    act(() => page.get().update((project) => ({ ...project, title: '第一次' }), '标题'));
    await act(async () => {
      await sleep(80);
    });
    act(() => page.get().update((project) => ({ ...project, title: '第二次' }), '标题'));

    await waitFor(() => page.get().saveState === 'saved', '最终提交');
    const library = await readLibrary();
    expect(library.projects[0]!.composition.title).toBe('第二次');
  });

  it('S2：作品损坏时保留清单，能按实际清单修订恢复上次完好的工程', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取项目库');
    act(() => page.get().renameProject(page.get().currentProjectId!, '完好版本'));
    await waitFor(() => page.get().saveState === 'saved', '保存完好版本');
    const revision = (await readLibrary()).revision;
    act(() => page.get().renameProject(page.get().currentProjectId!, '新版本'));
    await waitFor(() => page.get().saveState === 'saved', '保存新版本');
    page.unmount();

    const manifest = JSON.parse(readFileSync(join(LIBRARY_DIR, 'library.json'), 'utf8')) as {
      projects: Array<{ projectId: string; contentRevision: number }>;
    };
    const record = manifest.projects[0]!;
    writeFileSync(join(LIBRARY_DIR, 'projects', record.projectId, 'revisions', `${record.contentRevision}.v2.json`), '{"schemaVersion":2}');

    const broken = await mount();
    const unavailable = await waitFor(
      () => (broken.get().loadState === 'unavailable' ? broken.get() : null),
      '进入不可用状态',
    );
    expect(unavailable.availability?.reason).toBe('incomplete-library');
    expect(unavailable.canEdit).toBe(false);

    const after = JSON.parse(readFileSync(join(LIBRARY_DIR, 'library.json'), 'utf8')) as { projects: unknown[] };
    expect(after.projects).toHaveLength(1);
    const recovery = await waitFor(() => broken.get().recoveries.find(entry =>
      entry.kind === 'auto' && entry.revision === revision), '取得自动恢复点');
    await act(async () => {
      expect(await broken.get().restoreRecovery(recovery.id)).toMatchObject({ ok: true });
    });
    expect(broken.get().project.title).toBe('完好版本');
    expect(broken.get().canEdit).toBe(true);
    expect(broken.get().availability).toBeNull();
  });

  it('S5：Bridge 不可用时用本机缓存打开库，编辑仍保存在草稿里', async () => {
    const page = await mount();
    await waitFor(() => page.get().loadState === 'ready', '读取项目库');
    // 缓存写入是异步的（adoptSnapshot 后 fire-and-forget）
    await act(async () => {
      await sleep(120);
    });
    page.unmount();

    const original = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.startsWith('/')) return Promise.reject(new TypeError('fetch failed'));
      return original(input as RequestInfo, init);
    }) as typeof fetch;

    try {
      const offline = await mount();
      const store = await waitFor(
        () => (offline.get().loadState === 'unavailable' ? offline.get() : null),
        '离线状态',
      );
      expect(store.availability?.reason).toBe('unreachable');
      expect(store.canEdit).toBe(true);
      expect(store.projects.length).toBeGreaterThan(0);

      act(() => store.update((project) => ({ ...project, title: '离线修改' }), '标题'));
      const drafting = await waitFor(() => (offline.get().saveState === 'draft' ? offline.get() : null), '草稿状态');
      expect(drafting.saveError).toBeNull();
      expect(drafting.project.title).toBe('离线修改');
      offline.unmount();
    } finally {
      globalThis.fetch = original;
    }
  }, 20_000);
});
