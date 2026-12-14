import {
  barDurationSec,
  STEAM_DRAG_SEC,
  STEAM_EXIT_MS,
  STEAM_FIRST_DRAG_LEAD_SEC,
  clamp,
  compileProject,
  gameVersionPreset,
  durationMismatch,
  computeStageStateAtBar,
  type CompiledCue,
  type CyclePlan,
  type CompiledProject,
  type CompositionProject,
  type PlaybackCursor,
  type PlaybackState,
  type RuntimeOptions,
  type StageSnapshot,
} from '@ic/shared';
import type { Adapter } from './adapter/index.ts';

export type TransportTarget = 'play' | 'sync';
export type TransportMode = 'idle' | 'validating' | 'preparing' | 'waitingBoundary' | 'playing' | 'stopping' | 'error';

/**
 * bonus 被点击后，游戏要先走 loader / 全屏过渡才出现 `.video.show`
 * （真机实测 alpha 约 1s、V5 Brazil 约 9s，随版本与窗口状态变化）。
 * 超过这个时间还没出现，向作品运行器报告失败。
 */
const BONUS_START_TIMEOUT_SEC = 15;
/** bonus 动画等待上限（兜底） */
const BONUS_HOLD_MAX_SEC = 60;

export interface TransportStartOptions {
  /** 循环试听：到末轮边界后回到第 1 轮，重新派发同一轮的边界指令 */
  loop?: boolean;
  cycles?: CyclePlan[];
  prepareAt?: Map<number, number>;
}

export interface TransportCallbacks {
  pendingInputs?(): boolean;
  lastInputAt?(): number;
  onFailure?(message: string): void;
  onCue(cue: CompiledCue, firedAt: number, lateMs: number): void;
  onBarStart(bar: number, mode: TransportMode): void;
  onState(state: PlaybackState): void;
  onFinish(reason: 'end' | 'synced'): void;
  log(level: 'info' | 'warn' | 'error' | 'success', message: string): void;
}

interface CueGroup {
  key: number;
  fraction: number;
  cues: CompiledCue[];
  scheduled: boolean;
}

/** 跟随游戏音频循环。按设备计划提前装载，按循环边界推进播放头。 */
export class Transport {
  private adapter: Adapter;
  private getOptions: () => RuntimeOptions;
  private cb: TransportCallbacks;

  private project: CompositionProject | null = null;
  private compiled: CompiledProject | null = null;
  private target: TransportTarget = 'play';
  private mode: TransportMode = 'idle';
  private bar = 1;
  private totalBars = 1;
  private groups: CueGroup[] = [];
  private fired = new Set<string>();
  private timers = new Set<number>();
  private ticker: number | null = null;

  private snapshot: StageSnapshot = [];
  private cycles?: CyclePlan[];
  private prepareAt?: Map<number, number>;
  private armWallTime = 0;
  private coldSingle = false;
  private firstSlot: number | null = null;
  private releasingIcons: number[] = [];
  private swap: { equips: CompiledCue[]; attempts: number; after: number } | null = null;
  private checkedAt = 0;
  private phaseSeenAt = 0;
  private barStartAudioTime = 0;
  private armStartedAt = 0;
  private advancedBoundary = Number.NEGATIVE_INFINITY;
  private lastLoopStart: number | null = null;
  private freeAnchor = 0;

  /** 观测到的相位模型（时钟消失时用它外推） */
  private knownDuration = 0;
  private knownAnchor = 0;
  private hasKnownPhase = false;

  private loop = false;
  private cursorProvider: ((bar: number) => PlaybackCursor | null) | null = null;
  private compositionMode: PlaybackState['compositionMode'] | undefined;
  private completion?: PlaybackState['completion'];

  private fireCount = 0;
  private lateCount = 0;
  /**
   * bonus 播放挂起：`BONUS` 被游戏接受后，后续轮次的换装/撤下必须停下等动画播完，
   * 否则动画刚起步就被这些输入打断（实测点击后 0.6s 就开始下一轮换装，动画直接没了）。
   */
  private bonusHold: { clickedAt: number; bar: number; sawPlaying: boolean; readySince?: number } | null = null;
  /** setTimeout 相对 AudioContext 时钟的系统性迟到补偿（秒，指数滑动平均） */
  private timerBias = 0;
  private lastPublishAt = 0;

  constructor(adapter: Adapter, getOptions: () => RuntimeOptions, cb: TransportCallbacks) {
    this.adapter = adapter;
    this.getOptions = getOptions;
    this.cb = cb;
  }

  get currentBar(): number {
    return this.bar;
  }

  get currentMode(): TransportMode {
    return this.mode;
  }

  get isRunning(): boolean {
    return this.mode !== 'idle' && this.mode !== 'error';
  }

  get compiledProject(): CompiledProject | null {
    return this.compiled;
  }

  /** 从 startBar 开始播放 / 录制 */
  start(
    project: CompositionProject,
    startBar: number,
    target: TransportTarget = 'play',
    options: TransportStartOptions = {},
  ): void {
    this.prepare(project, startBar, target, options);
    this.cb.log(
      'info',
      `准备从第 ${this.bar} 小节开始（目标模式：${target}${this.loop ? ' · 循环' : ''}），等待循环边界对齐…`,
    );
    this.publish(true);
  }

  /** 由 v2 片段演奏注入播放头（片段 / 第几次重复 / 全曲第几轮） */
  setCursorProvider(provider: ((bar: number) => PlaybackCursor | null) | null): void {
    this.cursorProvider = provider;
  }

  setCompositionMode(mode: PlaybackState['compositionMode']): void {
    this.compositionMode = mode;
  }

  /** 只同步舞台状态，不放音 */
  syncStage(project: CompositionProject, bar: number): void {
    this.prepare(project, bar, 'sync', {});
    this.cb.log('info', `强制同步舞台到第 ${this.bar} 小节的状态`);
    this.publish(true);
  }

  stop(): void {
    this.beginStopping();
    this.complete();
  }

  beginStopping(): void {
    this.mode = 'stopping';
    this.groups = [];
    this.bonusHold = null;
    this.stopTimers();
    this.publish(true);
  }

  complete(completion?: PlaybackState['completion'], failed = false): void {
    this.completion = completion;
    this.mode = failed || completion?.reason === 'error' ? 'error' : 'idle';
    this.publish(true);
  }

  /** 校验阶段：由 composition-runner 在起播前调用 */
  beginValidation(): void {
    this.completion = undefined;
    this.mode = 'validating';
    this.publish(true);
  }

  /** 进入失败态并清理（校验未通过） */
  fail(): void {
    this.mode = 'error';
    this.groups = [];
    this.bonusHold = null;
    this.clearTimers();
    this.stopTicker();
    this.publish(true);
  }

  dispose(): void {
    this.stop();
  }

  // -------------------------------------------------------------------------
  // 内部实现
  // -------------------------------------------------------------------------

  private prepare(
    project: CompositionProject,
    startBar: number,
    target: TransportTarget,
    options: TransportStartOptions,
  ): void {
    this.stopTimers();
    this.completion = undefined;
    this.loop = options.loop ?? false;
    this.project = project;
    this.totalBars = Math.max(1, project.totalBars);
    this.compiled = compileProject(project, { equipLeadBeats: this.getOptions().equipLeadBeats });
    this.bar = clamp(Math.round(startBar), 1, this.totalBars);
    this.target = target;
    this.mode = 'preparing';
    this.groups = [];
    this.bonusHold = null;
    this.fired.clear();
    this.fireCount = 0;
    this.lateCount = 0;
    this.timerBias = 0;
    this.cycles = options.cycles;
    this.prepareAt = options.prepareAt;
    this.snapshot = this.cycles?.[this.bar - 1]?.startStage ?? computeStageStateAtBar(project, this.bar);
    this.armWallTime = performance.now();
    this.phaseSeenAt = this.armWallTime;
    this.checkedAt = 0;
    this.hasKnownPhase = false;
    this.knownDuration = 0;
    const loaded = this.snapshot.filter(slot => slot.iconId !== null);
    this.coldSingle = !!this.cycles && this.adapter.kind === 'dom' && loaded.length === 1 &&
      !loaded[0]!.muted && !this.adapter.hasLoopClock &&
      this.adapter.getTrackedStage().every(slot => slot.iconId === null);
    // 空场第一人会自动起音。先等其静音键可用，避免把静音排在其余六次拖拽后面。
    this.firstSlot = this.cycles && this.adapter.kind === 'dom' && loaded.length > 1 &&
      !this.adapter.getTrackedStage().some(s => s.iconId !== null && s.iconId === this.snapshot[s.slotIndex]?.iconId)
      ? (loaded.find(s => !s.muted) ?? loaded[0]!).slotIndex : null;
    this.preheat(this.snapshot);
    this.mode = 'waitingBoundary';
    this.armStartedAt = this.adapter.getAudioTime();
    this.freeAnchor = this.armStartedAt;
    this.advancedBoundary = Number.NEGATIVE_INFINITY;
    this.lastLoopStart = null;
    this.syncPhase(this.armStartedAt);
    this.startTicker();
  }

  private preheat(snapshot: StageSnapshot): void {
    const tracked = this.adapter.getTrackedStage();
    const steam = this.adapter.kind === 'dom' && this.cycles;
    // 先释放旧槽，避免按槽位编号顺序拖拽时拿到仍被占用的图标。
    for (const current of tracked) if (current.solo) this.adapter.setSolo(current.slotIndex, false);
    for (const current of tracked) {
      if (current.iconId === null) continue;
      if (steam && current.iconId !== snapshot[current.slotIndex]?.iconId) {
        this.adapter.clearSlot(current.slotIndex);
        this.releasingIcons.push(current.iconId);
      } else {
        this.adapter.setMute(current.slotIndex, true);
      }
    }
    if (this.releasingIcons.length) return;
    for (const target of snapshot) {
      if (this.firstSlot !== null && target.slotIndex !== this.firstSlot) continue;
      if (target.iconId === null || tracked[target.slotIndex]?.iconId === target.iconId) continue;
      this.adapter.equipIcon(target.slotIndex, target.iconId);
    }
  }

  private applySnapshot(boundary = true): void {
    if (this.adapter.kind === 'dom' && this.cycles) {
      const solo = this.snapshot.find(s => s.solo);
      const current = this.adapter.getTrackedStage().find(s => s.solo);
      if (current && (!solo || solo.muted || solo.slotIndex !== current.slotIndex)) {
        this.adapter.setSolo(current.slotIndex, false);
      }
      if (boundary) {
        for (const s of this.snapshot) if (s.iconId === null) this.adapter.clearSlot(s.slotIndex);
      }
      if (solo && !solo.muted) {
        this.adapter.setSolo(solo.slotIndex, true);
      } else {
        const tracked = this.adapter.getTrackedStage();
        for (const s of this.snapshot) {
          // 提前装载的新角色不能收到旧角色在尾段的静音变化。
          if (s.iconId !== null && tracked[s.slotIndex]?.iconId === s.iconId) {
            this.adapter.setMute(s.slotIndex, !!solo || s.muted);
          }
        }
      }
      return;
    }
    for (const target of this.snapshot) {
      if (!target.solo) this.adapter.setSolo(target.slotIndex, false);
    }
    for (const target of this.snapshot) {
      if (target.iconId === null) this.adapter.clearSlot(target.slotIndex);
      else this.adapter.setMute(target.slotIndex, target.muted);
    }
    for (const target of this.snapshot) {
      if (target.solo) this.adapter.setSolo(target.slotIndex, true);
    }
  }

  private startTicker(): void {
    this.stopTicker();
    const tick = Math.max(4, this.getOptions().tickMs);
    this.ticker = window.setInterval(() => this.tick(), tick);
    this.tick();
  }

  private stopTicker(): void {
    if (this.ticker !== null) window.clearInterval(this.ticker);
    this.ticker = null;
  }

  private clearTimers(): void {
    for (const id of this.timers) window.clearTimeout(id);
    this.timers.clear();
  }

  private stopTimers(): void {
    this.swap = null;
    this.releasingIcons = [];
    this.clearTimers();
    this.stopTicker();
  }

  /** 记录 / 刷新相位模型 */
  private syncPhase(t: number): void {
    if (!this.adapter.hasLoopClock) return;
    const duration = this.adapter.getLoopDuration();
    if (!(duration > 0)) return;
    const exact = this.adapter.getLoopStartTime();
    this.knownDuration = duration;
    this.knownAnchor = exact ?? t - this.adapter.getLoopProgress() * duration;
    this.hasKnownPhase = true;
  }

  private loopDuration(): number {
    if (this.adapter.hasLoopClock) {
      const d = this.adapter.getLoopDuration();
      if (d > 0) return d;
    }
    if (this.knownDuration > 0) return this.knownDuration;
    const fallback = this.project ? barDurationSec(this.project) : 0;
    return fallback > 0 ? fallback : 2;
  }

  /** 当前所在循环的起点（audio 时间轴） */
  private loopStartAt(t: number, duration: number): number {
    if (this.adapter.hasLoopClock) {
      const exact = this.adapter.getLoopStartTime();
      if (exact !== null && Number.isFinite(exact)) return exact;
    }
    const anchor = this.hasKnownPhase ? this.knownAnchor : this.freeAnchor;
    const k = Math.floor((t - anchor) / duration + 1e-9);
    return anchor + k * duration;
  }

  private progressAt(t: number, duration: number): number {
    if (this.adapter.hasLoopClock) {
      const p = this.adapter.getLoopProgress();
      if (Number.isFinite(p)) return clamp(p, 0, 0.999999);
    }
    const start = this.loopStartAt(t, duration);
    return clamp((t - start) / duration, 0, 0.999999);
  }

  private armTimeout(duration: number): number {
    return Math.max(4, duration * 2.5);
  }

  private checkGame(now: number, duration: number): boolean {
    const game = this.adapter.readGame();
    const pending = this.cb.pendingInputs?.();
    const sinceInput = now - (this.cb.lastInputAt?.() ?? 0);
    let error: string | null = this.adapter.lastErrorMessage;
    if (!game || gameVersionPreset(game.version)?.id !== this.project?.versionId) {
      error = '无法读取当前游戏舞台或版本已经切换';
    } else if (this.adapter.gameBlocker || (!this.releasingIcons.length && !game.ready && !pending && sinceInput > 650)) {
      error = this.adapter.gameBlocker ?? '舞台不可操作';
    } else if (pending && sinceInput > 4000) {
      error = '等待 Bridge 输入回执超时';
    } else if (this.mode === 'waitingBoundary' && now - this.armWallTime > this.armTimeout(duration) * 1000) {
      error = '未能在限定时间内确认舞台及音频循环起点';
    } else if (this.mode === 'playing' && !pending && sinceInput > 650 &&
        now - this.phaseSeenAt > duration * 1500 && game.stage.some(s => s.iconId !== null)) {
      error = '游戏音频循环观测中断';
    } else if (this.mode === 'playing' && !game.playing && !pending && sinceInput > 650 &&
        this.adapter.getLoopProgress() < 0.5 && game.stage.some(s => s.iconId !== null)) {
      error = '角色未在目标循环头就位';
    } else if (!pending && !this.releasingIcons.length && sinceInput > 650) {
      const expected = this.adapter.getTrackedStage();
      const mismatch = game.stage.find(slot => {
        const wanted = expected[slot.slotIndex];
        return slot.iconId !== wanted?.iconId || (slot.iconId !== null &&
          (slot.solo !== wanted.solo || slot.muted !== wanted.muted));
      });
      if (mismatch) error = `槽位 ${mismatch.slotIndex + 1} 的游戏状态与已提交操作不符`;
    }
    if (!error) return true;
    this.cb.onFailure?.(error);
    return false;
  }

  private tick(): void {
    if (!this.isRunning || this.mode === 'stopping') return;
    const t = this.adapter.getAudioTime();
    const now = performance.now();
    const steam = this.cycles && this.adapter.kind === 'dom';
    if (steam && !this.hasKnownPhase && this.adapter.hasLoopClock) this.armStartedAt = t;
    this.syncPhase(t);
    const duration = this.loopDuration();
    if (steam && !this.bonusHold) {
      if (this.adapter.hasLoopClock && this.adapter.playing) this.phaseSeenAt = now;
      if (durationMismatch(barDurationSec(this.project!), this.adapter.getLoopDuration())) {
        this.cb.onFailure?.('游戏循环时长已变化，请重新校准');
        return;
      }
      if (now - this.checkedAt >= 100) {
        this.checkedAt = now;
        if (!this.checkGame(now, duration)) return;
      }
    }

    if (this.mode === 'preparing' || this.mode === 'waitingBoundary') {
      this.publish();
      if (steam) {
        if (this.cb.pendingInputs?.()) {
          this.armStartedAt = t;
          return;
        }
        const game = this.adapter.readGame();
        if (!game?.ready || !game.controlsReady) return;
        if (this.releasingIcons.length) {
          // 末段删除可能延到下一轮。角色退场和旧图标解除占用分开确认。
          if (this.releasingIcons.some(id => !this.adapter.iconAvailable(id)) || game.stage.some(s => s.iconId !== null &&
              s.iconId !== this.snapshot[s.slotIndex]?.iconId)) return;
          if (this.snapshot.some(s => s.iconId !== null && game.stage[s.slotIndex]?.iconId !== s.iconId &&
              !this.adapter.iconAvailable(s.iconId))) return;
          this.releasingIcons = [];
          this.adapter.resyncStage();
          this.preheat(this.snapshot);
          return;
        }
        if (this.firstSlot !== null) {
          if (game.stage[this.firstSlot]?.iconId !== this.snapshot[this.firstSlot]?.iconId) return;
          this.firstSlot = null;
          this.preheat(this.snapshot);
          return;
        }
        if (game.stage.some(s => s.iconId !== this.snapshot[s.slotIndex]?.iconId)) return;
        // 首个角色开声前静音键不可用。单角色直接跟随首次起音，其他情况在控件启用后静音预热。
        if (!this.coldSingle) {
          for (const s of game.stage) if (s.iconId !== null && !s.muted) this.adapter.setMute(s.slotIndex, true);
          if (this.cb.pendingInputs?.()) return;
        }
        if (!game.playing || !this.hasKnownPhase) return;
        const boundary = this.loopStartAt(t, duration);
        if ((!this.coldSingle && boundary <= this.armStartedAt) || t - boundary > 0.15) return;
      } else if (!this.boundaryReached(t, duration)) return;
      this.beginPlayback(t, duration);
      return;
    }

    // bonus 播放期间冻结派发：小节号不推进、不排新 cue，等动画播完再对齐
    if (this.bonusHold) {
      this.tickBonusHold();
      this.publish();
      return;
    }

    const progress = this.progressAt(t, duration);
    this.schedule(t, duration);
    if (this.bonusHold || this.mode !== 'playing') return;
    if (this.swap) this.checkSwap(t, duration);
    if (this.mode !== 'playing') return;

    const loopStart = this.loopStartAt(t, duration);
    // 音乐重新起播/主循环 source 变化时锚点会跳变（实测跨了 15s 被误判成"掉帧跳过小节"）。
    // 锚点明显跳变时直接重新对齐，而不是推进小节号。
    if (this.lastLoopStart !== null && Math.abs(loopStart - this.lastLoopStart) > duration * 3) {
      this.cb.log('warn', `循环锚点跳变 ${((loopStart - this.lastLoopStart) * 1000).toFixed(0)}ms，重新对齐`);
      this.advancedBoundary = loopStart;
    }
    this.lastLoopStart = loopStart;
    const nextBoundary = loopStart + duration;
    // v2 在真实边界才推进和结束，避免提前停止抹掉末拍的定时器。
    if (this.cycles) {
      // 全空轮结束后等待新音源接管，避免先按外推相位进入下一轮、再错过真正的起音。
      if (steam && !this.adapter.hasLoopClock && this.snapshot.every(s => s.iconId === null) &&
          this.cycles[this.bar]?.startStage.some(s => s.iconId !== null) && t >= this.advancedBoundary + duration) {
        if (t > this.advancedBoundary + duration + 1) this.cb.onFailure?.('空场后未观察到首次起音');
        return;
      }
      if (loopStart - this.advancedBoundary >= duration * 0.5) {
        if (!this.advanceBar(loopStart, duration)) return;
        this.schedule(t, duration);
      }
      this.publish();
      return;
    }
    const lookahead = this.getOptions().lookaheadMs / 1000;
    if (nextBoundary > this.advancedBoundary + 1e-6 && nextBoundary - t <= lookahead) {
      if (!this.advanceBar(nextBoundary, duration)) return;
      this.schedule(t, duration);
    } else if (progress < 0.02 && loopStart - this.advancedBoundary >= duration * 0.5) {
      // 兜底：相位模型与真实时钟出现跳变（错过了主分支的边界推进）时补一次。
      // 要求 loopStart 至少领先上次推进半个循环，避免主分支刚推进后因相位浮点误差
      // 再推进一次（那会让 bar 每次 +2、跳过小节、丢掉 cue）。
      if (!this.advanceBar(loopStart, duration)) return;
      this.schedule(t, duration);
    }

    this.publish();
  }

  private boundaryReached(t: number, duration: number): boolean {
    const loopStart = this.loopStartAt(t, duration);
    if (loopStart > this.armStartedAt + 1e-6) return true;
    if (t - this.armStartedAt > this.armTimeout(duration)) {
      this.cb.log(
        'warn',
        `等待循环边界超时（${(t - this.armStartedAt).toFixed(2)}s），退化为自由运行时钟。请检查游戏是否在播放，或手动指定循环时长。`,
      );
      this.hasKnownPhase = false;
      this.knownDuration = 0;
      this.freeAnchor = t;
      return true;
    }
    return false;
  }

  private beginPlayback(t: number, duration: number): void {
    if (this.target === 'sync') {
      this.applySnapshot();
      this.mode = 'idle';
      this.cb.onFinish('synced');
      this.publish(true);
      return;
    }
    const start = this.adapter.hasLoopClock
      ? (this.adapter.getLoopStartTime() ?? t)
      : this.loopStartAt(t, duration);
    this.mode = 'playing';
    this.advancedBoundary = start;
    if (!this.cycles) this.applySnapshot();
    this.enterBar(this.bar, start);
    this.cb.onBarStart(this.bar, this.mode);
    this.schedule(t, duration);
    this.publish(true);
    if (!this.adapter.hasLoopClock) {
      this.cb.log('warn', '当前没有可用的 AudioContext 循环时钟，节拍依赖 BPM 推算，可能有漂移。');
    }
  }

  private advanceBar(boundary: number, duration: number): boolean {
    // 游戏掉帧/主线程阻塞时，一次 tick 可能已经跨过多个循环边界。
    // 这时小节号必须按「实际跨过的循环数」推进，否则 UI 与小节对齐会永久错位。
    const previous = Number.isFinite(this.advancedBoundary) ? this.advancedBoundary : boundary - duration;
    const crossed = Math.max(1, Math.round(Math.abs(boundary - previous) / duration) || 1);
    if (crossed > 1) {
      if (this.cycles && this.adapter.kind === 'dom' && this.cb.onFailure) {
        this.cb.onFailure(`错过 ${crossed - 1} 个循环边界，已停止演奏`);
        return false;
      }
      this.cb.log(
        'warn',
        `一次跨过 ${crossed} 个循环边界（游戏掉帧 ${((boundary - previous) * 1000).toFixed(0)}ms），跳过 ${crossed - 1} 个小节`,
      );
    }
    const next = this.bar + crossed;
    if (next > this.totalBars) {
      if (!this.loop || this.totalBars <= 0) {
        this.finish('end');
        return false;
      }
      // 循环试听：回到第 1 轮，重新派发同一轮内容（指令 ID 每轮复用，因此要清掉已触发记录）
      const wrapped = ((next - 1) % this.totalBars) + 1;
      this.fired.clear();
      this.bar = wrapped;
      this.advancedBoundary = boundary;
      this.enterBar(wrapped, boundary);
      this.cb.onBarStart(wrapped, this.mode);
      this.publish(true);
      return true;
    }
    this.bar = next;
    this.advancedBoundary = boundary;
    this.enterBar(next, boundary);
    this.cb.onBarStart(next, this.mode);
    this.publish(true);
    return true;
  }

  private enterBar(bar: number, at: number): void {
    if (this.cycles) this.clearTimers();
    this.barStartAudioTime = at;
    // desiredStage 反映「当前 bar 的期望舞台」：起播由 prepare 计算一次，此后随 bar 推进更新
    const stage = this.cycles?.[bar - 1]?.startStage;
    if (stage) {
      this.snapshot = stage;
      this.applySnapshot();
    } else if (this.project) this.snapshot = computeStageStateAtBar(this.project, bar);
    const byKey = new Map<number, CueGroup>();
    for (const cue of this.compiled?.byFireBar.get(bar) ?? []) {
      // v2 的起点快照已包含全部即时开关，避免重复点击反转状态。
      if (stage && cue.fireFraction === 0 && !cue.preEquip) continue;
      if (this.fired.has(cue.id)) continue;
      const unit = cue.preEquip ? this.prepareAt?.get(cue.bar - 1) : undefined;
      const fraction = unit === undefined ? cue.fireFraction : unit / 1000;
      const key = Math.round(fraction * 100000);
      const group = byKey.get(key);
      if (group) group.cues.push(cue);
      else byKey.set(key, { key, fraction, cues: [cue], scheduled: false });
    }
    this.groups = [...byKey.values()].sort((a, b) => a.fraction - b.fraction);
  }

  private schedule(t: number, duration: number): void {
    const opts = this.getOptions();
    const lookahead = opts.lookaheadMs / 1000;
    const offset = opts.offsetMs / 1000;
    for (const group of this.groups) {
      if (group.scheduled) continue;
      const target = this.barStartAudioTime + group.fraction * duration + offset;
      if (target - t > lookahead) break;
      group.scheduled = true;
      if (target <= t + 0.002) {
        this.fireGroup(group, target, false);
        continue;
      }
      // 浏览器的 setTimeout 相对音频硬件时钟普遍存在几毫秒的系统性迟到，
      // 用滑动平均把它补偿掉，让「平均误差」逼近 0（残余抖动由 lateMs 统计上报）。
      const delay = Math.max(0, (target - t - this.timerBias) * 1000);
      const timer = window.setTimeout(() => {
        this.timers.delete(timer);
        this.fireGroup(group, target, true);
      }, delay);
      this.timers.add(timer);
    }
  }

  private fireGroup(group: CueGroup, target: number, viaTimer: boolean): void {
    if (this.mode !== 'playing' || this.bonusHold) return;
    if (this.cycles && this.adapter.gameBlocker) {
      this.cb.onFailure?.(this.adapter.gameBlocker);
      return;
    }
    const firedAt = this.adapter.getAudioTime();
    const lateMs = (firedAt - target) * 1000;
    // 静音时 Steam 的音频时钟可能慢于系统计时，定时器唤醒不等于已到目标相位。
    if (viaTimer && this.cycles && this.adapter.kind === 'dom' && lateMs < -8) {
      group.scheduled = false;
      return;
    }
    const lateFence = Math.max(25, this.getOptions().lookaheadMs);
    if (viaTimer && Math.abs(lateMs) < 60) {
      this.timerBias = clamp(this.timerBias * 0.8 + (lateMs / 1000) * 0.2, -0.025, 0.025);
    }
    const point = this.adapter.kind === 'dom'
      ? this.cycles?.[this.bar - 1]?.points.find(p => p.unit === Math.round(group.fraction * 1000))
      : undefined;
    let applied = false;
    let prepared = false;
    for (const cue of group.cues) {
      if (this.fired.has(cue.id)) continue;
      this.fired.add(cue.id);
      if (cue.preEquip && this.cycles && this.adapter.kind === 'dom') {
        if (!prepared) this.prepareGroup(group);
        prepared = true;
      } else if (point && cue.action !== 'EQUIP' && cue.action !== 'BONUS') {
        if (!applied) {
          this.snapshot = point.stage;
          this.applySnapshot(false);
          applied = true;
        }
      } else this.dispatch(cue);
      if (this.mode !== 'playing') return;
      this.fireCount += 1;
      if (lateMs > lateFence) this.lateCount += 1;
      this.cb.onCue(cue, firedAt, lateMs);
      if (this.bonusHold) {
        // BONUS 已被游戏接受：本组剩下的是「下一轮边界」的换装/撤下（和 bonus 同一个
        // 87.5% 位置），它们会立刻改写舞台组合、把刚起步的 bonus 动画打断。
        // 这里不标记 fired、也不派发，恢复时 enterBar 会把它们重新排进当前轮。
        const deferred = group.cues.length - group.cues.indexOf(cue) - 1;
        if (deferred > 0) {
          this.cb.log('info', `bonus 播放期间推迟本组的 ${deferred} 条边界指令，动画结束后重新派发`);
        }
        break;
      }
    }
    if (lateMs > lateFence) {
      this.cb.log('warn', `第 ${this.bar} 小节指令迟到 ${lateMs.toFixed(1)}ms（游戏掉帧或主线程阻塞）`);
    }
  }

  /** 先集中撤下。设备规划使用退场耗时预算，执行时按游戏实际释放时间拖入。 */
  private prepareGroup(group: CueGroup): void {
    const equips = group.cues.filter(cue => cue.preEquip && cue.iconId !== undefined);
    const stage = this.adapter.getTrackedStage();
    const replacing = equips.filter(cue => stage[cue.slotIndex]?.iconId != null);
    if (replacing.length) {
      for (const cue of replacing) this.adapter.clearSlot(cue.slotIndex);
      this.swap = { equips, attempts: 0, after: performance.now() + STEAM_EXIT_MS };
    } else {
      this.equipGroup(equips);
    }
  }

  private checkSwap(t: number, duration: number): void {
    const swap = this.swap!;
    const left = this.barStartAudioTime + duration - t;
    const game = this.adapter.readGame();
    const missing = swap.equips.filter(c => game?.stage[c.slotIndex]?.iconId !== c.iconId);
    if (!missing.length) {
      this.swap = null;
      return;
    }
    if (left <= 0) {
      this.cb.onFailure?.(`槽位 ${missing[0]!.slotIndex + 1} 未能在循环头前完成换装`);
      return;
    }
    if (performance.now() < swap.after || this.cb.pendingInputs?.() || !game?.ready ||
        missing.some(c => game.stage[c.slotIndex]?.iconId !== null || !this.adapter.iconAvailable(c.iconId!))) return;
    if (game.stage.every(s => s.iconId === null) && left > STEAM_FIRST_DRAG_LEAD_SEC) return;
    // CDP 成功仅表示鼠标已释放。拖放被游戏忽略时只重试仍空缺的槽，避免重复点击开关。
    if (swap.attempts >= 2 || (swap.attempts && left < STEAM_DRAG_SEC)) return;
    if (swap.attempts) this.adapter.resyncStage();
    swap.attempts++;
    swap.after = performance.now() + 90;
    this.equipGroup(missing);
  }

  private equipGroup(equips: CompiledCue[]): void {
    for (const cue of equips) this.adapter.equipIcon(cue.slotIndex, cue.iconId!);
    for (const cue of equips) {
      const target = this.cycles?.[cue.bar - 1]?.startStage[cue.slotIndex];
      if (target && !target.audible) this.adapter.setMute(cue.slotIndex, true);
    }
  }

  private dispatch(cue: CompiledCue): void {
    switch (cue.action) {
      case 'EQUIP':
        if (cue.iconId !== undefined) this.adapter.equipIcon(cue.slotIndex, cue.iconId);
        break;
      case 'MUTE':
        this.adapter.setMute(cue.slotIndex, true);
        break;
      case 'UNMUTE':
        this.adapter.setMute(cue.slotIndex, false);
        break;
      case 'SOLO':
        this.adapter.setSolo(cue.slotIndex, true);
        break;
      case 'UNSOLO':
        this.adapter.setSolo(cue.slotIndex, false);
        break;
      case 'CLEAR':
        this.adapter.clearSlot(cue.slotIndex);
        break;
      case 'BONUS': {
        const accepted = this.adapter.triggerBonus();
        // 只在「点了、且适配层能观测动画」时挂起：无法观测时按瞬时动作处理，避免永远卡住
        if (accepted) this.beginBonusHold();
        else if (this.cycles && this.adapter.kind === 'dom') this.cb.onFailure?.('片段标记了 Bonus，但游戏没有可点击的就绪按钮');
        break;
      }
      default:
        break;
    }
  }

  /**
   * 冻结派发，等游戏把 bonus 动画播完。
   *
   * 游戏收到 bonus 点击后先走 loader / 全屏过渡才真正播 `.video.show`，
   * 期间任何换装、撤下都会打断它。所以这里立刻取消已排定的定时器与当前轮剩余 cue，
   * 小节号停在触发轮，恢复时再按游戏当时所在的循环重新对齐。
   */
  private beginBonusHold(): void {
    this.bonusHold = { clickedAt: performance.now() / 1000, bar: this.bar, sawPlaying: false };
    this.clearTimers();
    this.groups = [];
    this.cb.log(
      'info',
      `第 ${this.bar} 小节 bonus 已触发：暂停派发后续轮次的输入，等待动画播放（避免把动画打断）`,
    );
  }

  private tickBonusHold(): void {
    const hold = this.bonusHold;
    if (!hold) return;
    const playing = this.adapter.isBonusPlaying?.() === true;
    if (playing) hold.sawPlaying = true;
    const elapsed = performance.now() / 1000 - hold.clickedAt;

    if (!hold.sawPlaying && elapsed > BONUS_START_TIMEOUT_SEC) {
      if (this.cycles && this.adapter.kind === 'dom' && this.cb.onFailure) {
        this.cb.onFailure('点击 Bonus 后未观测到动画，已停止演奏');
        return;
      }
      this.endBonusHold(`点击后 ${BONUS_START_TIMEOUT_SEC}s 仍未出现 bonus 动画，按未播放处理`);
      return;
    }
    if (elapsed > BONUS_HOLD_MAX_SEC) {
      if (this.cycles && this.cb.onFailure) this.cb.onFailure('Bonus 结束后舞台未恢复');
      else this.endBonusHold(`bonus 等待超过 ${BONUS_HOLD_MAX_SEC}s`);
      return;
    }
    if (hold.sawPlaying && !playing) {
      // Steam 先移除视频，再释放 #lock-all。遮罩仍在时点击会被吞掉。
      if (this.cycles && this.adapter.kind === 'dom') {
        if (!this.adapter.readGame()?.ready || !this.adapter.hasLoopClock) {
          hold.readySince = undefined;
          return;
        }
        hold.readySince ??= performance.now();
        if (performance.now() - hold.readySince < 120) return;
        this.adapter.resyncStage();
      }
      this.endBonusHold('bonus 动画播放完毕');
    }
  }

  /** 解除挂起：按游戏当前所在循环重新锚定，后续轮次从下一个循环头继续 */
  private endBonusHold(reason: string): void {
    if (!this.bonusHold) return;
    const hold = this.bonusHold;
    this.bonusHold = null;

    const t = this.adapter.getAudioTime();
    this.phaseSeenAt = performance.now();
    this.syncPhase(t);
    const duration = this.loopDuration();
    const loopStart = this.loopStartAt(t, duration);
    this.advancedBoundary = loopStart;
    this.lastLoopStart = loopStart;
    this.bar = hold.bar;
    this.groups = [];
    // 把 bonus 期间推迟的本轮边界指令重新收集回来（它们没被标记 fired），
    // 逾期会在下一次 tick 立即派发，仍然在下一个循环头生效。
    this.enterBar(hold.bar, loopStart);
    this.cb.log(
      'info',
      `${reason}：第 ${hold.bar} 小节结束，重新对齐循环后从第 ${Math.min(hold.bar + 1, this.totalBars)} 小节继续`,
    );
  }

  private finish(reason: 'end' | 'synced'): void {
    if (this.cycles && this.cursorProvider) {
      this.cb.onFinish(reason);
      return;
    }
    this.mode = 'idle';
    this.groups = [];
    this.clearTimers();
    this.stopTicker();
    this.cb.log('success', reason === 'end' ? `整首乐谱播放完毕（共 ${this.totalBars} 小节）` : '舞台状态已同步');
    this.cb.onFinish(reason);
    this.publish(true);
  }

  getState(): PlaybackState {
    const duration = this.loopDuration();
    const t = this.adapter.getAudioTime();
    const progress = this.mode === 'idle' ? 0 : this.progressAt(t, duration);
    const beatsPerBar = this.compiled?.beatsPerBar ?? this.project?.beatsPerBar ?? 8;
    const cursor = this.mode === 'idle' ? null : (this.cursorProvider?.(this.bar) ?? null);
    return {
      mode: this.mode,
      playing: this.mode === 'playing',
      bar: this.bar,
      totalBars: this.totalBars,
      progress,
      beat: 1 + progress * beatsPerBar,
      firedCues: this.fireCount,
      lateCues: this.lateCount,
      slots: this.adapter.getTrackedStage(),
      gamePlaying: this.adapter.playing,
      clockSource: this.adapter.clockSource,
      adapterKind: this.adapter.kind,
      ...(this.completion ? { completion: this.completion } : {}),
      ...(cursor ? { cursor } : {}),
      ...(this.compositionMode ? { compositionMode: this.compositionMode } : {}),
      desiredStage: this.snapshot,
      commandedStage: this.adapter.getTrackedStage(),
      observedStage: this.adapter.observeStage(),
    };
  }

  /** 每 tick 调用，节流到 ~10Hz 之后才上报给 Bridge */
  private publish(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastPublishAt < 90) return;
    this.lastPublishAt = now;
    this.cb.onState(this.getState());
  }
}
