// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAdapter } from '../src/adapter/index.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('模拟舞台从 #0 发声到直接换装、互换、搬移和清空，旧声源随角色退出', async () => {
  vi.useFakeTimers();
  document.body.innerHTML = readFileSync(resolve(import.meta.dirname, '../../../sim/index.html'), 'utf8');
  let time = 0;
  const stops: ReturnType<typeof vi.fn>[] = [];
  const levels: number[] = [];
  vi.stubGlobal('AudioContext', class {
    sampleRate = 1000;
    get currentTime() { return time; }
    createGain() {
      const index = levels.push(0) - 1;
      return { connect() {}, gain: { setTargetAtTime(value: number) { levels[index] = value; } } };
    }
    createBuffer(_: number, length: number) {
      return { getChannelData: () => new Float32Array(length) };
    }
    createBufferSource() {
      const stop = vi.fn();
      stops.push(stop);
      return { connect() {}, start() {}, stop };
    }
  });
  await import('../../../sim/sim.js');
  const sim = createAdapter('auto', { loopOverrideSec: null, domProfile: null, autoBonus: false });
  expect(sim.kind).toBe('sim');
  const icons = () => sim.observeStage()!.map(s => s.iconId);
  const tick = (t: number) => { time = t; vi.advanceTimersByTime(25); };

  sim.equipIcon(0, 0);
  tick(0.1);
  expect(levels.at(-1)).toBeGreaterThan(0);
  sim.setMute(0, true);
  expect(levels.at(-1)).toBe(0);
  sim.setMute(0, false);
  expect(levels.at(-1)).toBeGreaterThan(0);

  sim.equipIcon(0, 1);
  sim.equipIcon(1, 2);
  tick(3.9);
  expect(icons().slice(0, 2)).toEqual([0, null]);
  tick(4.1);
  expect(icons().slice(0, 2)).toEqual([1, 2]);
  expect(stops[1]).toHaveBeenCalledOnce(); // 第一个音源是始终运行的节拍器。

  sim.equipIcon(0, 2);
  sim.equipIcon(1, 1);
  tick(8.1);
  expect(icons().slice(0, 2)).toEqual([2, 1]);

  sim.equipIcon(3, 2);
  sim.equipIcon(2, 2);
  tick(12.1);
  expect(icons().slice(0, 4)).toEqual([null, 1, 2, null]);
  sim.setSolo(1, true);
  sim.equipIcon(1, 3);
  sim.clearSlot(1);
  expect(sim.getTrackedStage()[1]).toEqual(sim.observeStage()![1]);
  expect(sim.observeStage()![1]).toEqual({ slotIndex: 1, iconId: null, muted: false, solo: false });
  expect(levels.at(-1)).toBeGreaterThan(0);
  document.getElementById('clear-all')!.click();
  expect(icons().every(id => id === null)).toBe(true);
  tick(16.1);
  expect(icons().every(id => id === null)).toBe(true);
  for (const stop of stops.slice(1)) expect(stop).toHaveBeenCalledOnce();
});
