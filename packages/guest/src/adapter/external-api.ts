import { ICON_COUNT, SIM_GLOBAL, SLOT_COUNT, type AdapterKind, type ClockSource, type ProbeReport, type StageSnapshot } from '@ic/shared';
import { BaseAdapter, type AdapterConfig } from './base.ts';

/** 游戏侧可选的「高层 API」：模拟器与自定义注入脚本都可以实现它 */
export interface ExternalGameApi {
  version?: string;
  getSnapshot?(): Array<{ iconId: number | null; muted: boolean; solo: boolean }>;
  equip(slotIndex: number, iconId: number): void;
  clear(slotIndex: number): void;
  setMute(slotIndex: number, muted: boolean): void;
  setSolo(slotIndex: number, solo: boolean): void;
  getClock?(): {
    audioTime: number;
    loopDuration: number;
    loopStart: number;
    progress: number;
    playing: boolean;
  } | null;
  log?(message: string): void;
}

export const GAME_API_GLOBAL = '__INCREDIBOX_GAME_API__';

/**
 * 通过游戏自己暴露的对象控制角色。
 * 模拟器（__INCREDIBOX_SIM__）与用户自己写的注入脚本（__INCREDIBOX_GAME_API__）共用这套实现。
 *
 * 时钟优先用 AudioContext hook（这样连 hook 一起验证）；hook 抓不到时退回 getClock()。
 */
export class ExternalApiAdapter extends BaseAdapter {
  readonly kind: AdapterKind;
  private apiName: string;

  constructor(config: AdapterConfig, globalName?: string) {
    super(config);
    this.apiName = globalName ?? SIM_GLOBAL;
    this.kind = this.apiName === SIM_GLOBAL ? 'sim' : 'api';
    const api = this.api();
    if (api?.version) this.notes.push(`游戏 API 版本：${api.version}`);
    if (!api) this.notes.push(`未找到全局对象 window.${this.apiName}`);
  }

  private api(): ExternalGameApi | null {
    const w = window as unknown as Record<string, unknown>;
    const api = w[this.apiName];
    return api && typeof api === 'object' ? (api as ExternalGameApi) : null;
  }

  override get gameBlocker(): string | undefined {
    const api = this.api();
    return api && [api.equip, api.clear, api.setMute, api.setSolo].every(fn => typeof fn === 'function')
      ? undefined : '所选控制接口不可用，请检查适配器设置';
  }

  private gameClock() {
    try {
      return this.api()?.getClock?.() ?? null;
    } catch {
      return null;
    }
  }

  override getLoopDuration(): number {
    const hook = super.getLoopDuration();
    if (hook > 0) return hook;
    return this.gameClock()?.loopDuration ?? 0;
  }

  override getLoopProgress(): number {
    if (super.getLoopDuration() > 0) return super.getLoopProgress();
    return this.gameClock()?.progress ?? 0;
  }

  override get hasLoopClock(): boolean {
    return this.getLoopDuration() > 0;
  }

  override get clockSource(): ClockSource {
    const hookSource = super.clockSource;
    if (hookSource === 'hook' || hookSource === 'override') return hookSource;
    return this.gameClock() ? 'game' : hookSource;
  }

  override get playing(): boolean {
    if (super.playing) return true;
    return this.gameClock()?.playing ?? false;
  }

  override getLoopStartTime(): number | null {
    const exact = super.getLoopStartTime();
    if (exact !== null) return exact;
    const clock = this.gameClock();
    return clock ? clock.loopStart : null;
  }

  equipIcon(slotIndex: number, iconId: number): void {
    try {
      this.api()?.equip(slotIndex, iconId);
      const stage = this.stageOf(slotIndex);
      if (stage) stage.iconId = iconId;
    } catch (err) {
      this.markError(err, 'equipIcon');
    }
  }

  clearSlot(slotIndex: number): void {
    try {
      this.api()?.clear(slotIndex);
      const stage = this.stageOf(slotIndex);
      if (stage) {
        stage.iconId = null;
        stage.muted = false;
        stage.solo = false;
      }
    } catch (err) {
      this.markError(err, 'clearSlot');
    }
  }

  setMute(slotIndex: number, muted: boolean): void {
    try {
      this.api()?.setMute(slotIndex, muted);
      const stage = this.stageOf(slotIndex);
      if (stage) stage.muted = muted;
    } catch (err) {
      this.markError(err, 'setMute');
    }
  }

  setSolo(slotIndex: number, solo: boolean): void {
    try {
      this.api()?.setSolo(slotIndex, solo);
      const stage = this.stageOf(slotIndex);
      if (stage) stage.solo = solo;
    } catch (err) {
      this.markError(err, 'setSolo');
    }
  }

  /** 可验证的舞台观测：从游戏高层 API 的 getSnapshot 回读真实状态 */
  override observeStage(): StageSnapshot | null {
    try {
      const snap = this.api()?.getSnapshot?.();
      if (!snap) return null;
      return snap.map((s, i) => ({ slotIndex: i, iconId: s.iconId, muted: s.muted, solo: s.solo }));
    } catch {
      return null;
    }
  }

  protected override probeDetails(): {
    slots: ProbeReport['slots'];
    icons: ProbeReport['icons'];
  } {
    return {
      slots: Array.from({ length: SLOT_COUNT }, (_, i) => ({
        index: i,
        selector: `${this.apiName}.equip(${i}, iconId)`,
        label: `API 槽位 ${i}`,
      })),
      icons: Array.from({ length: ICON_COUNT }, (_, i) => ({
        index: i,
        selector: `${this.apiName}.equip(slot, ${i})`,
        label: `API 图标 ${i}`,
      })),
    };
  }
}
