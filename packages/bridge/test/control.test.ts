import type { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { emptyComposition, type BridgeEvent, type GuestInfo, type HostCommand, type PlaybackState } from '@ic/shared';
import { GameControl } from '../src/control.ts';
import { Hub } from '../src/hub.ts';

const select: HostCommand = { type: 'version:select', versionIndex: 0, versionId: 'V1' };
const play: HostCommand = { type: 'composition:play', mode: 'once', composition: emptyComposition(), runId: 'test' };

function setup() {
  const events: BridgeEvent[] = [];
  const socket = { readyState: 1, OPEN: 1, send: (raw: string) => events.push(JSON.parse(raw)) } as WebSocket;
  const hub = new Hub();
  const forward = vi.fn(async () => true);
  const selectVersion = vi.fn(async () => ({ ok: true }));
  const control = new GameControl(hub, { selectVersion }, forward);
  return { control, hub, forward, selectVersion, events, socket };
}

describe('Bridge 舞台控制权', () => {
  it('切换中拒绝舞台操作和重复切换，仍允许探测，切换结束后恢复控制', async () => {
    const { control, forward, selectVersion, events, socket } = setup();
    const switching = Promise.withResolvers<{ ok: boolean }>();
    selectVersion.mockReturnValueOnce(switching.promise);
    const pending = control.handle(select, socket);
    for (const type of ['stage:clear', 'stage:sync', 'adapter:command', 'transport:play', 'transport:stop', 'options:set']) {
      await control.handle({ type } as HostCommand, socket);
      expect(events.at(-1)?.type).toBe('error');
    }
    await control.handle(select, socket);
    expect(events.at(-1)).toMatchObject({ type: 'version', state: { phase: 'error' } });
    expect(selectVersion).toHaveBeenCalledTimes(1);
    await control.handle(play, socket);
    expect(events.at(-1)).toMatchObject({ type: 'issues', runId: 'test', issues: [{ code: 'switching' }] });
    expect(forward).not.toHaveBeenCalled();
    await control.handle({ type: 'probe' }, socket);
    expect(forward).toHaveBeenCalledWith({ type: 'probe' });
    switching.resolve({ ok: true });
    await pending;
    await control.handle(play, socket);
    expect(forward).toHaveBeenCalledWith(play);
  });

  it('首条状态到达前、演奏中和清理手势未完成时都不切版本', async () => {
    const { control, hub, forward, selectVersion, socket } = setup();
    const started = Promise.withResolvers<boolean>();
    forward.mockReturnValueOnce(started.promise);
    const pending = control.handle(play, socket);
    await control.handle(select, socket);
    hub.setTick({ mode: 'waitingBoundary' } as PlaybackState);
    started.resolve(true);
    await pending;
    await control.handle(select, socket);
    await control.handle({ type: 'composition:stop' }, socket);
    expect(forward).toHaveBeenLastCalledWith({ type: 'composition:stop' });
    hub.setTick({ mode: 'idle' } as PlaybackState);
    const cleanup = Promise.withResolvers<void>();
    const tracked = control.track(() => cleanup.promise);
    await control.handle(select, socket);
    expect(selectVersion).not.toHaveBeenCalled();
    cleanup.resolve();
    await tracked;
    await control.handle(select, socket);
    expect(selectVersion).toHaveBeenCalledOnce();
  });

  it('Guest 不可达或转发抛错时立即回传原 runId 并解除占用', async () => {
    const { control, forward, events, socket } = setup();
    forward.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('disconnected'));
    for (const runId of ['a', 'b']) {
      await control.handle({ ...play, runId }, socket);
      expect(events.at(-1)).toMatchObject({
        type: 'issues', scope: 'composition', runId, issues: [{ severity: 'error', code: 'guest-unavailable' }],
      });
      expect(control.busy).toBe(false);
    }
  });

  it('新 Guest 重置播放状态，忽略旧实例的迟到状态', () => {
    const { hub, events, socket } = setup();
    hub.addHost(socket);
    hub.handleGuestMessage({ type: 'hello', info: { injectedAt: 1 } as GuestInfo });
    hub.setTick({ mode: 'playing' } as PlaybackState);
    hub.handleGuestMessage({ type: 'hello', info: { injectedAt: 2 } as GuestInfo });
    hub.handleGuestMessage({ type: 'status', info: { injectedAt: 1 } as GuestInfo });
    expect(events.at(-2)).toMatchObject({ type: 'status', guest: null });
    expect(hub.snapshot).toMatchObject({ lastTick: null, guest: { injectedAt: 2 } });
  });
});
