import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptySnapshot, STEAM_EXIT_MS, steamExitSec, steamStartLeadSec, type StageSnapshot } from '@ic/shared';
import type { Adapter } from '../src/adapter/index.ts';
import { StageChange } from '../src/stage-change.ts';

type Icons = (number | null)[];

function snapshot(icons: Icons): StageSnapshot {
  return emptySnapshot().map(s => ({ ...s, iconId: icons[s.slotIndex] ?? null }));
}

/** 发出手势立即改变 tracked，测试独立推进游戏回读和图标回位。 */
function setup(before: Icons, after: Icons, muted: number[] = []) {
  let tracked = snapshot(before);
  const game = { stage: snapshot(before), ready: true, controlsReady: true };
  const locked = new Set<number>();
  const adapter = {
    readGame: () => game,
    getTrackedStage: () => structuredClone(tracked),
    resyncStage: () => { tracked = structuredClone(game.stage); },
    iconAvailable: (id: number) => !locked.has(id) && game.stage.every(s => s.iconId !== id),
    clearSlot: vi.fn((i: number) => { tracked[i]!.iconId = null; }),
    equipIcon: vi.fn((i: number, id: number) => {
      expect(tracked[i]!.iconId).toBeNull();
      tracked[i]!.iconId = id;
    }),
    setMute: vi.fn((i: number, on: boolean) => { tracked[i]!.muted = on; }),
  };
  const targets = snapshot(after).map(s => ({
    ...s, muted: muted.includes(s.slotIndex), audible: s.iconId !== null && !muted.includes(s.slotIndex),
  }));
  const change = new StageChange(adapter as unknown as Adapter, targets);
  change.start();
  return { adapter, game, locked, change };
}

describe('Steam 跨轮装载', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => vi.useRealTimers());

  it('直接替换仍在发声的音色，保留沿用及仅需在轮头撤下的角色', () => {
    const { adapter, game, change } = setup([1, 2, 3], [4, 2, null]);
    expect(adapter.clearSlot.mock.calls).toEqual([[0]]);
    change.tick(0.7, false);
    game.stage = snapshot([null, 2, 3]);
    vi.advanceTimersByTime(310);
    change.tick(0.6, false);
    expect(adapter.equipIcon).not.toHaveBeenCalled();
    vi.advanceTimersByTime(STEAM_EXIT_MS - 310);
    change.tick(0.6, true);
    expect(adapter.equipIcon).not.toHaveBeenCalled();
    change.tick(0.5, false);
    expect(adapter.equipIcon.mock.calls).toEqual([[0, 4]]);
    expect(change.done).toBe(false);
    game.stage = snapshot([4, 2, 3]);
    expect(change.tick(0.2, false)).toBeNull();
    expect(change.done).toBe(true);
  });

  it('同图标换槽先撤下来源，等退场结束且图标可用后再拖', () => {
    const { adapter, game, locked, change } = setup([0, 2], [null, 2, 0]);
    expect(adapter.clearSlot.mock.calls).toEqual([[0]]);
    game.stage = snapshot([null, 2]);
    game.ready = false;
    change.tick(0.8, false);
    game.ready = true;
    vi.advanceTimersByTime(STEAM_EXIT_MS);
    locked.add(0);
    change.tick(0.6, false);
    expect(adapter.equipIcon).not.toHaveBeenCalled();
    locked.clear();
    change.tick(0.4, false);
    expect(adapter.equipIcon.mock.calls).toEqual([[2, 0]]);
    game.stage = snapshot([null, 2, 0]);
    expect(change.tick(0, true)).toBeNull();
    expect(change.done).toBe(true);
  });

  it('可在相邻轮交换两人，清空后按首音时间拖入且先装可听角色', () => {
    const { adapter, game, locked, change } = setup([0, 1], [1, 0], [0]);
    expect(adapter.clearSlot.mock.calls).toEqual([[0], [1]]);
    game.stage = snapshot([]);
    vi.advanceTimersByTime(steamExitSec(2) * 1000);
    change.tick(steamStartLeadSec(2) + 0.01, false);
    locked.add(0);
    change.tick(steamStartLeadSec(2), false);
    expect(adapter.equipIcon).not.toHaveBeenCalled();
    locked.clear();
    change.tick(steamStartLeadSec(2) - 0.01, false);
    expect(adapter.equipIcon.mock.calls).toEqual([[1, 0], [0, 1]]);
    game.stage = snapshot([1, 0]);
    game.controlsReady = false;
    change.tick(0.1, false);
    expect(adapter.setMute).not.toHaveBeenCalled();
    expect(adapter.getTrackedStage()[0]?.muted).toBe(false);
    game.controlsReady = true;
    change.tick(0.08, false);
    change.tick(0.04, false);
    expect(adapter.setMute.mock.calls).toEqual([[0, true]]);
    expect(change.done).toBe(true);
  });

  it('全员轮换分批保留相位，首批确认到位后才放开最后一个占用的图标', () => {
    const { adapter, game, change } = setup([0, 1, 2], [1, 2, 0]);
    expect(adapter.clearSlot.mock.calls).toEqual([[1], [2]]);
    game.stage = snapshot([0]);
    vi.advanceTimersByTime(STEAM_EXIT_MS);
    change.tick(1.6, false);
    expect(adapter.equipIcon).not.toHaveBeenCalled();
    vi.advanceTimersByTime(steamExitSec(2) * 1000 - STEAM_EXIT_MS);
    change.tick(1.5, false);
    expect(adapter.equipIcon.mock.calls).toEqual([[1, 2]]);
    game.stage = snapshot([0, 2]);
    change.tick(1.4, true);
    expect(adapter.clearSlot).toHaveBeenCalledTimes(2);
    change.tick(1.3, false);
    expect(adapter.clearSlot.mock.calls).toEqual([[1], [2], [0]]);
    expect(change.done).toBe(false);
    game.stage = snapshot([null, 2]);
    vi.advanceTimersByTime(STEAM_EXIT_MS);
    change.tick(0.6, false);
    expect(adapter.equipIcon.mock.calls).toEqual([[1, 2], [0, 1], [2, 0]]);
    game.stage = snapshot([1, 2, 0]);
    expect(change.tick(0.4, false)).toBeNull();
    expect(change.done).toBe(true);
  });

  it('截止时只完成首批也要报告剩余槽位', () => {
    const { game, change } = setup([0, 1, 2], [3, 4, 5]);
    game.stage = snapshot([0, 4, 5]);
    expect(change.tick(0, false)).toContain('槽位 1');
    expect(change.done).toBe(false);
  });

  it('空槽批量拖入后只补漏掉的一人，等待回执与回读，不重复点击已静音的角色', () => {
    const { adapter, game, change } = setup([1], [1, 2, 3], [1]);
    change.tick(0.8, false);
    game.stage = snapshot([1, 2]);
    game.stage[1]!.muted = true;
    change.tick(0.79, false);
    vi.advanceTimersByTime(100);
    change.tick(0.69, true);
    expect(adapter.equipIcon.mock.calls).toEqual([[1, 2], [2, 3]]);
    change.tick(0.68, false);
    vi.advanceTimersByTime(150);
    change.tick(0.53, false);
    expect(adapter.equipIcon.mock.calls).toEqual([[1, 2], [2, 3], [2, 3]]);
    expect(adapter.clearSlot).not.toHaveBeenCalled();
    game.stage = snapshot([1, 2, 3]);
    game.stage[1]!.muted = true;
    vi.advanceTimersByTime(230);
    change.tick(0.3, false);
    expect(adapter.equipIcon).toHaveBeenCalledTimes(3);
    expect(adapter.setMute).not.toHaveBeenCalled();
    expect(change.done).toBe(true);
  });

  it('连续吞掉手势时按退避时间重试，回读就位后立即结束', () => {
    const { adapter, change, game } = setup([1], [1, 2]);
    change.tick(0.6, false);
    vi.advanceTimersByTime(100);
    change.tick(0.5, false);
    vi.advanceTimersByTime(100);
    change.tick(0.4, false);
    expect(adapter.equipIcon).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(100);
    change.tick(0.3, false);
    expect(adapter.equipIcon).toHaveBeenCalledTimes(3);
    game.stage = snapshot([1, 2]);
    change.tick(0.2, false);
    expect(change.done).toBe(true);
  });

  it('新角色已被游戏静音时同步跟踪值，不向游戏再发一次静音', () => {
    const { adapter, game, change } = setup([1], [1, 2], [1]);
    change.tick(0.2, false);
    game.stage = snapshot([1, 2]);
    game.stage[1]!.muted = true;
    change.tick(0.1, false);
    expect(adapter.setMute).not.toHaveBeenCalled();
    expect(adapter.getTrackedStage()[1]?.muted).toBe(true);
    expect(change.done).toBe(true);
  });

  it('临近截止不再补拖，轮头无回读即报出缺失槽位，不能凭已派发动作宣告成功', () => {
    const { adapter, change } = setup([1], [1, 2]);
    change.tick(0.2, false);
    vi.advanceTimersByTime(170);
    change.tick(0.03, false);
    expect(change.tick(0, true)).toContain('槽位 2');
    expect(change.done).toBe(false);
    expect(adapter.equipIcon).toHaveBeenCalledTimes(1);
  });

  it('遇到意外占用时不删除或覆盖，过期后也不补拖', () => {
    const { adapter, game, change } = setup([1], [1, 2]);
    game.stage = snapshot([1, 3]);
    change.tick(0.5, false);
    game.stage = snapshot([1]);
    expect(change.tick(-0.01, false)).toContain('槽位 2');
    expect(adapter.clearSlot).not.toHaveBeenCalled();
    expect(adapter.equipIcon).not.toHaveBeenCalled();
  });
});
