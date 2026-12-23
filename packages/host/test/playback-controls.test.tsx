// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_RUNTIME_OPTIONS, emptyClip, emptyComposition, type GuestInfo, type PlaybackState } from '@ic/shared';
import { CycleWorkspace } from '../src/app/CycleWorkspace.tsx';
import type { CycleProjectStore } from '../src/app/useCycleProject.ts';
import type { BridgeApi } from '../src/app/useBridge.ts';

const store = {
  project: emptyComposition(), canEdit: true, loadState: 'ready', projects: [], recoveries: [],
  adoptDuration: vi.fn(), commit: vi.fn(), update: vi.fn(), createProject: vi.fn(),
};
const send = vi.fn(() => true);
const container = document.createElement('div');
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  document.body.appendChild(container);
  root = createRoot(container);
  store.project = emptyComposition({ versionId: 'V1_Alpha', clips: [emptyClip()] });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function render(
  guest: Partial<GuestInfo> = {}, mode: PlaybackState['mode'] = 'idle', equipLeadBeats = 1,
  version: BridgeApi['version'] = null, runId?: string,
) {
  const bridge = {
    guest: { adapterKind: 'dom', gameVersion: 1, gameReady: true, gameLoopSec: 5.333, ...guest },
    tick: { mode, cursor: runId ? { runId, repeatIndex: 0, cycleIndex: 0 } : undefined }, send, version, connected: true,
  } as unknown as BridgeApi;
  act(() => root.render(
    <CycleWorkspace store={store as unknown as CycleProjectStore} onBack={() => {}} bridge={bridge} options={{ ...DEFAULT_RUNTIME_OPTIONS, equipLeadBeats }} onOptions={() => {}} />,
  ));
}

const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent?.includes(label))!;
const space = () => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));

it('时钟尚未建立时可采用游戏时长，已有同版本时钟时采用精确值', () => {
  render();
  act(() => button('采用游戏时长').click());
  expect(store.adoptDuration).toHaveBeenCalledWith(5.333, 'measured');
  render({ clockSource: 'hook', loopDuration: 5.3333 });
  act(() => button('采用游戏时长').click());
  expect(store.adoptDuration).toHaveBeenLastCalledWith(5.3333, 'measured');
  render({ clockSource: 'hook', loopDuration: 4 });
  act(() => button('采用游戏时长').click());
  expect(store.adoptDuration).toHaveBeenLastCalledWith(5.333, 'measured');
});

it('保留有歧义的旧版本标识，禁止用同编号覆盖它', () => {
  store.project.versionId = 'V6_Dystopia';
  render({ gameVersion: 6 });
  expect(container.querySelector<HTMLSelectElement>('[title="作品版本"]')?.value).toBe('V6_Dystopia');
  expect(container.textContent).toContain('请重新选择');
  expect(button('采用游戏时长')).toBeUndefined();
  expect(store.update).not.toHaveBeenCalled();
});

it('错版、舞台不可用及参考时长失配时，空格与按钮均不播放', () => {
  store.project.timing = { confirmed: true, source: 'manual', referenceDurationSec: 5.333 };
  for (const state of [{ gameVersion: 8 }, { gameReady: false }, { gameLoopSec: 4 }]) {
    render(state);
    expect(button('试听一次').disabled).toBe(true);
    space();
  }
  expect(send).not.toHaveBeenCalled();
});

it('等待循环时可按停止或空格取消', () => {
  render({}, 'waitingBoundary');
  button('停止').click();
  render({}, 'playing', 1, null, 'current-run');
  space();
  expect(send.mock.calls).toEqual([[{ type: 'composition:stop' }], [{ type: 'composition:stop', runId: 'current-run' }]]);
});

it('空格长按、输入法组合、表单或按钮焦点不触发播放快捷键', () => {
  store.project.timing = { confirmed: true, source: 'manual', referenceDurationSec: 5.333 };
  render();
  for (const init of [{ repeat: true }, { isComposing: true }, { ctrlKey: true }]) {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', ...init }));
  }
  for (const selector of ['input', 'select', 'button']) {
    const element = container.querySelector<HTMLElement>(selector)!;
    element.focus();
    const key = new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true });
    element.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
  }
  expect(send).not.toHaveBeenCalled();
});

it('舞台不可用或演奏时不能清空，收尾期间锁定操作，结束后才可再次清空', () => {
  store.project.timing = { confirmed: true, source: 'manual', referenceDurationSec: 5.333 };
  render({ gameReady: false });
  expect(button('清空舞台').disabled).toBe(true);
  render({}, 'playing');
  expect(button('清空舞台').disabled).toBe(true);
  render({}, 'stopping');
  expect(container.textContent).toContain('正在等待游戏完成舞台操作');
  for (const label of ['停止', '试听一次', '循环试听', '从此片段播放', '整曲播放', '清空舞台']) {
    expect(button(label).disabled).toBe(true);
  }
  space();
  expect(send).not.toHaveBeenCalled();
  render();
  button('清空舞台').click();
  expect(send).toHaveBeenCalledWith({ type: 'stage:clear' });
});

it('选中后续片段时整曲播放仍从首轮开始', () => {
  store.project.clips = [emptyClip('首段'), emptyClip('尾段')];
  store.project.timing = { confirmed: true, source: 'manual', referenceDurationSec: 5.333 };
  render();
  act(() => button('尾段').click());
  button('整曲播放').click();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'composition:play', mode: 'arrange' }));
  expect(send.mock.calls[0]).toHaveLength(1);
  expect(send.mock.calls[0]!.at(0)).not.toHaveProperty('startClipId');
});

it('概览按轮展开，点击重复轮只切换编辑对象', () => {
  const first = emptyClip('前段');
  const last = emptyClip('尾段');
  last.repeat = 2;
  store.project.clips = [first, last];
  render();
  const map = container.querySelectorAll<HTMLButtonElement>('[aria-label="全曲概览"] button');
  expect(map).toHaveLength(3);
  act(() => map[2]!.click());
  expect(container.querySelector<HTMLInputElement>('[aria-label="片段名称"]')?.value).toBe('尾段');
  expect(store.update).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('精确显示轮尾区间，检查数值不回写，换片段不保留上一个选区', () => {
  const clip = emptyClip('转场');
  Object.assign(clip.slots[0]!, { mode: 'set', iconId: 0, muteRanges: [{ start: 0, end: 960 }] });
  store.project.clips = [clip, emptyClip('下一段')];
  render();
  const range = container.querySelector<HTMLElement>('[role="button"][aria-label^="静音"]')!;
  act(() => { range.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  const end = container.querySelectorAll<HTMLInputElement>('.range-edit input')[1]!;
  expect(end.value).toBe('7.68');
  act(() => { end.focus(); end.blur(); });
  expect(store.update).not.toHaveBeenCalled();
  act(() => button('下一段').click());
  expect(container.querySelector('.range-edit input')).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('明确提示清空舞台，用户点击后才请求切换，切换期间锁定播放和重复请求', () => {
  const target = { versionId: 'V8_Dystopia', versionIndex: 7 };
  store.project.versionId = target.versionId;
  store.project.timing = { confirmed: true, source: 'manual', referenceDurationSec: 5.333 };
  render();
  expect(container.textContent).toContain('切换版本会清空当前游戏舞台');
  expect(send).not.toHaveBeenCalled();
  act(() => button('切到 V8 Dystopia').click());
  expect(send).toHaveBeenCalledWith({ type: 'version:select', ...target });
  expect(store.update).not.toHaveBeenCalled();
  render({}, 'idle', 1, { ...target, phase: 'selecting' });
  expect(button('切到 V8 Dystopia').disabled).toBe(true);
  render({ gameVersion: 8 }, 'idle', 1, { ...target, phase: 'loading' });
  expect(container.textContent).toContain('正在加载舞台');
  expect(button('试听一次').disabled).toBe(true);
  space();
  expect(send).toHaveBeenCalledTimes(1);
  render({ gameVersion: 8 }, 'idle', 1, { ...target, phase: 'ready' });
  expect(container.textContent).toContain('游戏已切到 V8');
  expect(button('试听一次').disabled).toBe(false);
});

it('选版首页提供切入目标版本的入口，暂停时不显示同版本重开', () => {
  render({ gameReady: false, gameVersion: undefined });
  act(() => button('切到 V1 Alpha').click());
  expect(send).toHaveBeenCalledWith({ type: 'version:select', versionId: 'V1_Alpha', versionIndex: 0 });
  render({ gameReady: false, gameBlocker: '游戏已暂停' });
  expect(button('切到 V1 Alpha')).toBeUndefined();
});

it('切换失败展示 Bridge 的错误消息，允许重试', () => {
  render({ gameVersion: 5 }, 'idle', 1, {
    phase: 'error', versionId: 'V1_Alpha', versionIndex: 0, message: '请先打开游戏版本选择页',
  });
  expect(container.textContent).toContain('请先打开游戏版本选择页');
  expect(button('切到 V1 Alpha').disabled).toBe(false);
});

it('下拉框提示沿用音色的来源，互换只提交一次编辑', () => {
  const first = emptyClip('首段');
  Object.assign(first.slots[0]!, { mode: 'set', iconId: 0 });
  Object.assign(first.slots[1]!, { mode: 'set', iconId: 10 });
  const next = emptyClip('下一段');
  store.project.clips = [first, next];
  render();
  act(() => button('下一段').click());
  const option = (slot: number) => container.querySelector<HTMLOptionElement>(
    `[aria-label="角色 ${slot} 音色"] option[value="10"]`,
  )!;
  expect(option(3).textContent).toContain('从角色 2 移入');
  expect(option(1).textContent).toContain('与角色 2 互换');
  const select = option(1).closest('select')!;
  act(() => {
    select.value = '10';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(store.commit).toHaveBeenCalledTimes(1);
  const updated = store.commit.mock.calls[0]![0] as typeof store.project;
  expect(updated.clips[1]!.slots.slice(0, 2).map(s => s.iconId)).toEqual([10, 0]);
  expect(next.slots.every(s => s.mode === 'hold')).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it('无尾静音且首选提前量不足时仍可整曲播放，作品保留原始区间', () => {
  const first = emptyClip('首段');
  first.repeat = 3;
  const second = emptyClip('下一段');
  Object.assign(first.slots[0]!, { mode: 'set', iconId: 0 });
  Object.assign(second.slots[0]!, { mode: 'set', iconId: 1 });
  store.project.clips = [first, second];
  store.project.timing = { confirmed: true, source: 'measured', referenceDurationSec: 5.333 };
  render();
  expect(button('从此片段播放').disabled).toBe(false);
  render({}, 'idle', 2);
  expect(button('从此片段播放').disabled).toBe(false);
  render({}, 'idle', 0.25);
  expect(button('从此片段播放').disabled).toBe(false);
  button('整曲播放').click();
  expect(send.mock.calls[0]?.at(0)).toMatchObject({ composition: store.project });
  expect(first.slots[0]!.muteRanges).toEqual([]);
  expect(store.update).not.toHaveBeenCalled();
  expect(button('试听一次').disabled).toBe(false);
  expect(button('循环试听').disabled).toBe(false);
  act(() => button('下一段').click());
  expect(button('从此片段播放').disabled).toBe(false);
  expect(button('整曲播放').disabled).toBe(false);
  space();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'composition:play', startClipId: second.id }));
});
