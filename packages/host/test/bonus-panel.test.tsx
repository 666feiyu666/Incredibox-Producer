// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_RUNTIME_OPTIONS, addProject, emptyClip, emptyComposition, emptyLibrary, getCurrentProject,
  type CycleClip, type CycleComposition,
} from '@ic/shared';
import { CycleWorkspace } from '../src/app/CycleWorkspace.tsx';
import { newDraft } from '../src/app/project/draft.ts';
import { useCurrentState } from '../src/app/project/useCurrentState.ts';
import { useProjectActions } from '../src/app/project/useProjectActions.ts';
import type { CycleProjectStore } from '../src/app/useCycleProject.ts';
import type { BridgeApi } from '../src/app/useBridge.ts';

const send = vi.fn(() => true);
const container = document.createElement('div');
let root: Root;
let project: CycleComposition;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // jsdom 尚未实现模态框方法，保留面板的真实挂载和卸载流程。
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function choir() {
  const clip = emptyClip('合唱');
  [1, 3, 7, 10, 14].forEach((iconId, i) => Object.assign(clip.slots[i]!, { mode: 'set', iconId }));
  return clip;
}

// 只在内存保存草稿，编辑操作和撤销历史均使用正式实现。
function render(clips: CycleClip[], versionId = 'V1_Alpha', confirmed = true, online = false) {
  const timing = { source: 'manual' as const, confirmed, referenceDurationSec: 8 };
  const { library } = addProject(emptyLibrary(), emptyComposition({ clips, versionId, timing }));
  const bridge = { connected: online, guest: online ? { adapterKind: 'sim' } : null, send } as unknown as BridgeApi;
  function Harness() {
    const [draft, current, setDraft] = useCurrentState(newDraft('test', library));
    const { actions, history, resetHistory } = useProjectActions(current, { current: null },
      next => setDraft(newDraft('test', next)));
    useEffect(() => resetHistory(library), [resetHistory]);
    project = getCurrentProject(draft.library)!.composition;
    const store = {
      ...actions, project, currentProjectId: library.currentProjectId, canEdit: true, loadState: 'ready',
      canUndo: history.index > 0, canRedo: history.index + 1 < history.entries.length,
    } as CycleProjectStore;
    return <CycleWorkspace store={store} bridge={bridge} options={DEFAULT_RUNTIME_OPTIONS}
      onOptions={() => {}} onBack={() => {}} />;
  }
  act(() => root.render(<Harness />));
}

const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
const clickLabel = (label: string) => click(`[aria-label="${label}"]`);
const open = () => click('[aria-label^="查看 Bonus 组合"]');
const panel = () => container.querySelector('dialog[open]')!;
const title = () => container.querySelector<HTMLInputElement>('[aria-label="片段名称"]')!.value;
const selectIcon = (slot: number, id: string) => act(() => {
  const select = container.querySelector<HTMLSelectElement>(`[aria-label="角色 ${slot} 音色"]`)!;
  select.value = id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
});

it('离线补齐最后一个音色和互换角色后都识别组合，检查不勾选过场', () => {
  const clip = choir();
  Object.assign(clip.slots[4]!, { mode: 'hold', iconId: null });
  render([clip]);
  open();
  const combination = () => panel().querySelector('li')!.textContent;
  expect(combination()).toContain('The Choir还缺 1 个音色Melodies #14');
  expect(panel().textContent).toContain('The Sailor');
  expect(panel().textContent).toContain('Santa');
  clickLabel('关闭面板');
  selectIcon(5, '14');
  expect(container.querySelector('.bonus-tools')?.textContent).toContain('The Choir');
  selectIcon(1, '14');
  expect(project.clips[0]!.slots[4]!.iconId).toBe(1);
  open();
  expect(combination()).toContain('The Choir已匹配');
  expect(panel().textContent).toContain('可选过场 · 1 轮');
  expect(project.clips[0]!.bonus).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it('在重复片段只标记第四次，估算含过场时长，展开和标记共用一步撤销', () => {
  const clip = choir();
  clip.repeat = 4;
  render([emptyClip('前奏'), clip]);
  click('.map-bonus');
  expect(panel().textContent).toContain('可选过场 · 4 轮');
  clickLabel('标记第 5 轮 Bonus');
  expect(project.clips.map(c => c.bonus)).toEqual([false, false, false, false, true]);
  expect(panel().textContent).toContain('全曲已选 1 轮');
  expect(panel().textContent).toContain('约增加 16 秒');
  expect(panel().textContent).toContain('总时长约 56 秒');
  clickLabel('关闭面板');
  expect(container.querySelector('.map-caption')?.textContent).toContain('约 0:56');
  expect(title()).toBe('合唱·4');
  clickLabel('撤销');
  expect(project.clips).toEqual([emptyClip('前奏', project.clips[0]!.id), clip]);
  expect(title()).toBe('合唱');
  clickLabel('重做');
  expect(title()).toBe('合唱·4');
  expect(send).not.toHaveBeenCalled();
});

it('整段开关保留重复，单轮取消只改变一个标记', () => {
  const clip = choir();
  clip.repeat = 4;
  render([clip]);
  click('.bonus');
  expect(project.clips).toMatchObject([{ repeat: 4, bonus: true }]);
  open();
  const toggleAll = () => click('[aria-label="当前片段组合"] button');
  toggleAll();
  expect(project.clips).toMatchObject([{ repeat: 4, bonus: false }]);
  toggleAll();
  clickLabel('取消第 2 轮 Bonus');
  expect(project.clips.map(c => c.bonus)).toEqual([true, false, true, true]);
  expect(panel().textContent).toContain('全曲已选 3 轮');
});

it('改动前序音色保留失效选择，分列未知时长并定位到沿用片段', () => {
  const inherited = { ...emptyClip('沿用'), bonus: true };
  render([choir(), inherited, { ...choir(), bonus: true }]);
  selectIcon(1, '0');
  expect(container.querySelector('.map-bonus')?.textContent).toContain('1 轮组合不完整');
  click('.map-bonus');
  expect(panel().textContent).toContain('已知增加 16 秒');
  expect(panel().textContent).toContain('总时长未知');
  expect(panel().querySelector('[aria-label="已选 · 无法估时"]')?.textContent).toContain('第 2 轮沿用组合不完整');
  clickLabel('定位第 2 轮 · 沿用');
  expect(title()).toBe('沿用');
  expect(project.clips[1]!.bonus).toBe(true);
  open();
  expect(panel().querySelector('li')?.textContent).toContain('还缺 1 个音色Beats #1');
  clickLabel('取消第 2 轮 Bonus');
  expect(panel().textContent).toContain('总时长约 40 秒');
  expect(send).not.toHaveBeenCalled();
});

it('组合未知时可手动标记和取消，不把未知时长当成零', () => {
  render([choir()], 'V2_LittleMiss');
  open();
  expect(panel().textContent).toContain('此版本的组合未知');
  clickLabel('标记第 1 轮 Bonus');
  expect(project.clips[0]!.bonus).toBe(true);
  expect(panel().textContent).toContain('增加时长未知');
  expect(panel().textContent).toContain('总时长未知');
  expect(panel().textContent).not.toContain('增加 0 秒');
  clickLabel('取消第 1 轮 Bonus');
  expect(panel().textContent).toContain('总时长约 8 秒');
});

it('即使开启手动舞台的自动触发，演奏快照也只包含用户已标记的轮次', () => {
  render([choir(), { ...choir(), bonus: true }], 'V1_Alpha', true, true);
  click('[title="播放设置"]');
  expect(panel().textContent).toContain('仅用于手动舞台，演奏时按片段标记');
  expect(panel().querySelector<HTMLInputElement>('[type="checkbox"]')?.checked).toBe(true);
  clickLabel('关闭面板');
  click('[title="从第一个片段开始，播放到作品结尾"]');
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    type: 'composition:play',
    composition: expect.objectContaining({
      clips: [expect.objectContaining({ bonus: false }), expect.objectContaining({ bonus: true })],
    }),
  }));
});

it('参考循环时长未确认时只显示可估计的过场增量', () => {
  render([{ ...choir(), bonus: true }], 'V1_Alpha', false);
  open();
  expect(panel().textContent).toContain('约增加 16 秒');
  expect(panel().textContent).toContain('总时长未知');
});
