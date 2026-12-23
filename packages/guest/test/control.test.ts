// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMIT_BINDING, emptyClip, emptyComposition, emptySnapshot, type GuestMessage } from '@ic/shared';
import { Agent } from '../src/agent.ts';

describe('作品控制与收尾回执', () => {
  const clip = emptyClip('静音');
  Object.assign(clip.slots[0]!, { mode: 'set', iconId: 0, muteRanges: [{ start: 0, end: 1000 }] });
  const composition = emptyComposition({ versionId: 'V1_Alpha', clips: [clip],
    timing: { confirmed: true, source: 'measured', referenceDurationSec: 5.3333 } });
  const play = { type: 'composition:play', mode: 'once', runId: 'r1', composition } as const;
  let agent: Agent;
  let stage: ReturnType<typeof emptySnapshot>;
  let messages: GuestMessage[];
  beforeEach(() => {
    vi.useFakeTimers();
    messages = [];
    vi.stubGlobal(EMIT_BINDING, (json: string) => messages.push(JSON.parse(json)));
    agent = new Agent({ agentVersion: 'test', bundleHash: 'test', wsUrl: '', options: { adapterMode: 'dom' } });
    stage = emptySnapshot();
    Object.assign(stage[0]!, { iconId: 0, muted: true });
    vi.spyOn(agent.adapter, 'observeStage').mockImplementation(() => stage.map(s => ({ ...s })));
    vi.spyOn(agent.adapter, 'readGame').mockImplementation(() => ({
      stage, ready: !agent.adapter.gameBlocker, controlsReady: true, version: 1, playing: true, loopSec: 5.3333,
    }));
    vi.spyOn(agent.adapter, 'setMute').mockImplementation(() => {});
  });
  afterEach(() => {
    agent.dispose();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('拒绝抢播，过期停止无效，重复停止不能跳过回读', () => {
    agent.handle(play);
    agent.handle({ ...play, runId: 'r2' });
    agent.handle({ type: 'composition:stop', runId: 'r2' });
    expect(agent.composition.currentRunId).toBe('r1');
    vi.mocked(agent.adapter.setMute).mockClear();
    stage[0]!.muted = false;
    agent.handle({ type: 'composition:stop', runId: 'r1' });
    agent.handle({ type: 'transport:stop' });
    expect(agent.transport.currentMode).toBe('stopping');
    expect(agent.adapter.setMute).toHaveBeenCalledWith(0, true);
    stage[0]!.muted = true;
    vi.advanceTimersByTime(60);
    expect(agent.transport.getState()).toMatchObject({ mode: 'idle', completion: { runId: 'r1', reason: 'stop' } });
  });

  it('自然结束等遮罩解除才清理，超时仍未静音则失败', () => {
    agent.handle(play);
    vi.mocked(agent.adapter.setMute).mockClear();
    document.body.innerHTML = '<div id="box-bt" class="open"></div>';
    stage[0]!.muted = false;
    agent.composition.onTransportFinish('end');
    expect(agent.adapter.setMute).not.toHaveBeenCalled();
    document.body.replaceChildren();
    vi.advanceTimersByTime(8050);
    expect(agent.adapter.setMute).toHaveBeenCalledTimes(1);
    expect(agent.transport.getState()).toMatchObject({ mode: 'error', completion: { reason: 'error' } });
    expect(messages).toContainEqual(expect.objectContaining({ type: 'issues', runId: 'r1',
      issues: [expect.objectContaining({ code: 'cleanup' })] }));
  });

  it('清空须等待角色退场', () => {
    const clear = vi.spyOn(agent.adapter, 'clearSlot').mockImplementation(() => {});
    agent.handle({ type: 'stage:clear' });
    expect(clear).toHaveBeenCalledWith(0);
    expect(agent.transport.currentMode).toBe('stopping');
    stage = emptySnapshot();
    vi.advanceTimersByTime(60);
    expect(agent.transport.currentMode).toBe('idle');
  });

  it('预热时旧角色消失后仍须等图标释放', () => {
    stage[0]!.iconId = 3;
    const available = vi.spyOn(agent.adapter, 'iconAvailable').mockImplementation(id => id !== 3);
    const equip = vi.spyOn(agent.adapter, 'equipIcon').mockImplementation(() => {});
    vi.spyOn(agent.adapter, 'clearSlot').mockImplementation(() => {});
    agent.handle(play);
    vi.advanceTimersByTime(750);
    stage = emptySnapshot();
    vi.advanceTimersByTime(350);
    expect(equip).not.toHaveBeenCalled();
    expect(agent.transport.currentMode).toBe('waitingBoundary');
    available.mockReturnValue(true);
    vi.advanceTimersByTime(40);
    expect(equip).toHaveBeenCalledWith(0, 0);
  });

  it('预热首次漏拖后只重试空缺音色，已经在场的角色保持不动', () => {
    const next = emptyClip();
    Object.assign(next.slots[0]!, { mode: 'set', iconId: 0 });
    Object.assign(next.slots[1]!, { mode: 'set', iconId: 1 });
    vi.spyOn(agent.adapter, 'iconAvailable').mockReturnValue(true);
    const equip = vi.spyOn(agent.adapter, 'equipIcon').mockImplementation(() => {});
    const clear = vi.spyOn(agent.adapter, 'clearSlot').mockImplementation(() => {});
    agent.handle({ ...play, composition: { ...composition, clips: [next] } });
    vi.advanceTimersByTime(950);
    expect(equip.mock.calls).toEqual([[1, 1], [1, 1]]);
    expect(clear).not.toHaveBeenCalled();
    expect(agent.transport.currentMode).toBe('waitingBoundary');
    agent.handle({ type: 'composition:stop', runId: play.runId });
    vi.advanceTimersByTime(1500);
    expect(equip).toHaveBeenCalledTimes(2);
  });

  it('空舞台可从空片段起播，按已确认的时长计满一轮，不发送占位手势', () => {
    stage = emptySnapshot();
    vi.spyOn(agent.adapter, 'getAudioTime').mockImplementation(() => performance.now() / 1000);
    agent.handle({ ...play, composition: { ...composition, clips: [emptyClip()] } });
    vi.advanceTimersByTime(5200);
    expect(agent.transport.currentMode).toBe('playing');
    vi.advanceTimersByTime(250);
    expect(agent.transport.getState()).toMatchObject({ mode: 'idle', completion: { reason: 'end' } });
    expect(messages.some(m => m.type === 'input:exec')).toBe(false);
  });

  it('拒绝非法重复次数，避免在游戏线程展开异常作品', () => {
    agent.handle({ ...play, composition: { ...composition, clips: [{ ...clip, repeat: 1e9 }] } });
    expect(agent.transport.currentMode).toBe('error');
    expect(agent.composition.currentRunId).toBeNull();
    expect(messages.some(m => m.type === 'input:exec')).toBe(false);
  });

  it('后台渲染未生效时保留保护，恢复后可直接重试', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    agent.handle(play);
    expect(agent.getInfo().gameBlocker).toContain('后台渲染未生效');
    expect(messages.some(m => m.type === 'input:exec')).toBe(false);
    hidden.mockReturnValue(false);
    agent.handle({ ...play, runId: 'retry' });
    expect(agent.transport.currentMode).toBe('waitingBoundary');
  });

  it.each(['<div class="pause"><div id="lock-pause"></div></div>', '<div class="mode-random"></div>',
    '<div class="mode-watch"></div>', '<div class="mode-replay"></div>', '<div id="cnt-record" class="fadeIn"></div>',
    '<div id="lock-all" class="show"></div>', '<div class="video show"></div>'])('舞台被占用时拒绝输入 %s', html => {
    document.body.innerHTML = html;
    agent.handle(play);
    expect(agent.getInfo().gameBlocker).toBeTruthy();
    expect(agent.transport.currentMode).toBe('error');
    expect(messages.some(m => m.type === 'input:exec')).toBe(false);
  });
});
