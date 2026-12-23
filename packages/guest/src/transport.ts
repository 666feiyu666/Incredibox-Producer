import {
  barDurationSec,
  clamp,
  compileProject,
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
import { groupCues, type CueGroup } from './cue-groups.ts';
import { StageChange } from './stage-change.ts';
import { StageWarmup } from './stage-warmup.ts';
import { BonusHold } from './transport/bonus-hold.ts';
import { CueScheduler } from './transport/cue-scheduler.ts';
import { LoopClock } from './transport/loop-clock.ts';
import { applySnapshot, applySteamSnapshot, dispatchStageCue, preheat } from './transport/stage.ts';
import { StageWatch, armTimeout } from './transport/stage-watch.ts';

export type TransportTarget = 'play' | 'sync';
export type TransportMode = 'idle' | 'validating' | 'preparing' | 'waitingBoundary' | 'playing' | 'stopping' | 'error';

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

/** 跟随游戏音频循环。按设备计划提前装载，按循环边界推进播放头。 */
export class Transport {
  private readonly adapter: Adapter;
  private readonly getOptions: () => RuntimeOptions;
  private readonly cb: TransportCallbacks;
  private readonly clock: LoopClock;
  private readonly scheduler: CueScheduler;
  private readonly fired = new Set<string>();

  private project: CompositionProject | null = null;
  private compiled: CompiledProject | null = null;
  private cycles?: CyclePlan[];
  private prepareAt?: Map<number, number>;
  private target: TransportTarget = 'play';
  private mode: TransportMode = 'idle';
  private loop = false;
  private bar = 1;
  private totalBars = 1;
  private ticker: number | null = null;
  private armStartedAt = 0;
  private barStartAudioTime = 0;
  private advancedBoundary = Number.NEGATIVE_INFINITY;
  private lastLoopStart: number | null = null;

  private snapshot: StageSnapshot = [];
  private watch: StageWatch | null = null;
  private warmup: StageWarmup | null = null;
  private swap: StageChange | null = null;
  private bonusHold: BonusHold | null = null;

  private cursorProvider: ((bar: number) => PlaybackCursor | null) | null = null;
  private compositionMode: PlaybackState['compositionMode'] | undefined;
  private completion?: PlaybackState['completion'];
  private fireCount = 0;
  private lateCount = 0;
  private lastPublishAt = 0;

  constructor(adapter: Adapter, getOptions: () => RuntimeOptions, cb: TransportCallbacks) {
    this.adapter = adapter;
    this.getOptions = getOptions;
    this.cb = cb;
    this.clock = new LoopClock(adapter);
    this.scheduler = new CueScheduler(() => adapter.getAudioTime(), (group, at, late) => this.fireGroup(group, at, late));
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
    this.cancelPlayback();
    this.publish(true);
  }

  complete(completion?: PlaybackState['completion'], failed = false): void {
    this.cancelPlayback();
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
    this.cancelPlayback();
    this.publish(true);
  }

  dispose(): void {
    this.stop();
  }

  /** 取消运行期工作，保留最近的播放头、舞台与计数，供收尾回执读取。 */
  private cancelPlayback(): void {
    if (this.ticker !== null) window.clearInterval(this.ticker);
    this.ticker = null;
    this.scheduler.reset();
    this.swap = null;
    this.warmup = null;
    this.watch = null;
    this.bonusHold = null;
  }

  private prepare(
    project: CompositionProject,
    startBar: number,
    target: TransportTarget,
    options: TransportStartOptions,
  ): void {
    this.cancelPlayback();
    this.completion = undefined;
    this.loop = options.loop ?? false;
    this.project = project;
    this.totalBars = Math.max(1, project.totalBars);
    this.compiled = compileProject(project, { equipLeadBeats: this.getOptions().equipLeadBeats });
    this.bar = clamp(Math.round(startBar), 1, this.totalBars);
    this.target = target;
    this.mode = 'preparing';
    this.fired.clear();
    this.fireCount = 0;
    this.lateCount = 0;
    this.cycles = options.cycles;
    this.prepareAt = options.prepareAt;
    this.snapshot = this.cycles?.[this.bar - 1]?.startStage ?? computeStageStateAtBar(project, this.bar);
    const duration = barDurationSec(project);
    if (this.cycles && this.adapter.kind === 'dom') {
      this.watch = new StageWatch(this.adapter, this.cb, project.versionId, duration);
      this.warmup = new StageWarmup(this.adapter, this.snapshot);
      this.warmup.start();
    } else {
      preheat(this.adapter, this.snapshot);
    }
    this.mode = 'waitingBoundary';
    this.armStartedAt = this.adapter.getAudioTime();
    this.advancedBoundary = Number.NEGATIVE_INFINITY;
    this.lastLoopStart = null;
    this.clock.reset(this.armStartedAt, duration);
    this.clock.sync(this.armStartedAt);
    this.ticker = window.setInterval(() => this.tick(), Math.max(4, this.getOptions().tickMs));
    this.tick();
  }

  private tick(): void {
    if (!this.isRunning || this.mode === 'stopping') return;
    const t = this.adapter.getAudioTime();
    const now = performance.now();
    if (this.watch && !this.clock.hasPhase && this.adapter.hasLoopClock) this.armStartedAt = t;
    this.clock.sync(t);
    const duration = this.clock.duration;
    if (this.watch && !this.bonusHold) {
      const error = this.watch.check(now, duration, this.mode === 'playing', !!(this.swap || this.warmup));
      if (error) {
        this.cb.onFailure?.(error);
        return;
      }
    }
    if (this.mode === 'preparing' || this.mode === 'waitingBoundary') {
      this.publish();
      const ready = this.watch ? this.warmupReady(this.watch, now, t, duration) : this.boundaryReached(t, duration);
      if (ready) this.beginPlayback(t, duration);
      return;
    }
    if (this.bonusHold) {
      this.tickBonusHold(this.bonusHold);
      this.publish();
      return;
    }
    this.tickPlaying(t, duration);
  }

  private warmupReady(watch: StageWatch, now: number, t: number, duration: number): boolean {
    if (this.cb.pendingInputs?.()) {
      this.armStartedAt = t;
      return false;
    }
    const game = this.adapter.readGame();
    if (!game?.ready || !game.controlsReady) return false;
    if (!this.warmup?.ready(game, now - (this.cb.lastInputAt?.() ?? watch.startedAt))) return false;
    if (!this.warmup.coldSingle) {
      for (const s of game.stage) if (s.iconId !== null && !s.muted) this.adapter.setMute(s.slotIndex, true);
      if (this.cb.pendingInputs?.()) return false;
    }
    if (!this.adapter.hasLoopClock && game.stage.every(s => s.iconId === null)) {
      // 全空起播按已确认的轮长计时，首次起音后切回真实音频相位。
      this.clock.reset(t, duration);
    } else {
      if (!game.playing || !this.clock.hasPhase) return false;
      const boundary = this.clock.startAt(t, duration);
      if ((!this.warmup.coldSingle && boundary <= this.armStartedAt) || t - boundary > 0.15) return false;
    }
    this.warmup = null;
    return true;
  }

  private tickPlaying(t: number, duration: number): void {
    this.schedule(t, duration);
    if (this.bonusHold || this.mode !== 'playing') return;
    if (this.swap) {
      const error = this.swap.tick(this.barStartAudioTime + duration - t, !!this.cb.pendingInputs?.());
      if (error) {
        this.cb.onFailure?.(`第 ${this.bar + 1} 轮${error}`);
        return;
      }
      if (this.swap.done) this.swap = null;
    }
    if (this.mode !== 'playing') return;

    const loopStart = this.clock.startAt(t, duration);
    // 主音源切换时锚点可能跳变，只重对齐，不跨轮推进。
    if (this.lastLoopStart !== null && Math.abs(loopStart - this.lastLoopStart) > duration * 3) {
      this.cb.log('warn', `循环锚点跳变 ${((loopStart - this.lastLoopStart) * 1000).toFixed(0)}ms，重新对齐`);
      this.advancedBoundary = loopStart;
    }
    this.lastLoopStart = loopStart;
    if (this.cycles) {
      if (!this.advanceCycle(loopStart, t, duration)) return;
    } else {
      // 旧乐谱提前进入前瞻窗口，相位跳变时在轮头补一次。
      const next = loopStart + duration;
      const early = next > this.advancedBoundary + 1e-6 && next - t <= this.getOptions().lookaheadMs / 1000;
      if (early || (loopStart - this.advancedBoundary >= duration * 0.5 && this.clock.progressAt(t, duration) < 0.02)) {
        if (!this.advanceBar(early ? next : loopStart, duration)) return;
        this.schedule(t, duration);
      }
    }
    this.publish();
  }

  /** 作品必须等到真实边界，避免提前收尾取消末拍。返回 false 表示暂停推进或已经结束。 */
  private advanceCycle(loopStart: number, t: number, duration: number): boolean {
    const next = this.cycles?.[this.bar];
    const loading = this.watch && next?.boundaryChanges.some(c => c.kind === 'equip');
    // 空轮或全场换装后先等首次起音，不能按外推相位抢跑。
    if (loading && !this.adapter.hasLoopClock && t >= this.advancedBoundary + duration) {
      if (t > this.advancedBoundary + duration + 1) this.cb.onFailure?.('空场后未观察到首次起音');
      return false;
    }
    if (loopStart - this.advancedBoundary < duration * 0.5) return true;
    if (next && loading) {
      const actual = this.adapter.observeStage();
      const missing = next.startStage.find(s => s.iconId !== null && actual?.[s.slotIndex]?.iconId !== s.iconId);
      if (missing) {
        this.cb.onFailure?.(`第 ${this.bar + 1} 轮槽位 ${missing.slotIndex + 1} 未能在循环头前完成换装`);
        return false;
      }
    }
    if (!this.advanceBar(loopStart, duration)) return false;
    this.schedule(t, duration);
    return true;
  }

  private boundaryReached(t: number, duration: number): boolean {
    const loopStart = this.clock.startAt(t, duration);
    if (loopStart > this.armStartedAt + 1e-6) return true;
    if (t - this.armStartedAt > armTimeout(duration)) {
      this.cb.log(
        'warn',
        `等待循环边界超时（${(t - this.armStartedAt).toFixed(2)}s），退化为自由运行时钟。请检查游戏是否在播放，或手动指定循环时长。`,
      );
      this.clock.reset(t, this.project ? barDurationSec(this.project) : 0);
      return true;
    }
    return false;
  }

  private applySnapshot(boundary = true): void {
    if (this.watch) applySteamSnapshot(this.adapter, this.snapshot, boundary);
    else applySnapshot(this.adapter, this.snapshot);
  }

  private beginPlayback(t: number, duration: number): void {
    if (this.target === 'sync') {
      this.applySnapshot();
      this.cancelPlayback();
      this.mode = 'idle';
      this.cb.onFinish('synced');
      this.publish(true);
      return;
    }
    const start = this.adapter.hasLoopClock
      ? (this.adapter.getLoopStartTime() ?? t)
      : this.clock.startAt(t, duration);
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
    // 主线程阻塞后按实际跨越的循环数推进。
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
    let next = this.bar + crossed;
    if (next > this.totalBars) {
      if (!this.loop) {
        this.finish();
        return false;
      }
      // 循环试听复用同一组指令 ID。
      next = ((next - 1) % this.totalBars) + 1;
      this.fired.clear();
    }
    this.bar = next;
    this.advancedBoundary = boundary;
    this.enterBar(next, boundary);
    this.cb.onBarStart(next, this.mode);
    this.publish(true);
    return true;
  }

  private enterBar(bar: number, at: number): void {
    this.barStartAudioTime = at;
    // 轮头快照和轮内开关共同更新 desiredStage。
    const stage = this.cycles?.[bar - 1]?.startStage;
    if (stage) {
      this.snapshot = stage;
      this.applySnapshot();
    } else if (this.project) this.snapshot = computeStageStateAtBar(this.project, bar);
    const groups = groupCues(this.compiled?.byFireBar.get(bar) ?? [], this.fired, !!stage, this.prepareAt);
    this.scheduler.enter(groups, !!this.cycles);
  }

  private schedule(t: number, duration: number): void {
    this.scheduler.schedule(this.barStartAudioTime, t, duration, this.getOptions(), !!this.watch);
  }

  private fireGroup(group: CueGroup, firedAt: number, lateMs: number): void {
    if (this.mode !== 'playing' || this.bonusHold) return;
    if (this.cycles && this.adapter.gameBlocker) {
      this.cb.onFailure?.(this.adapter.gameBlocker);
      return;
    }
    const lateFence = Math.max(25, this.getOptions().lookaheadMs);
    const point = this.adapter.kind === 'dom'
      ? this.cycles?.[this.bar - 1]?.points.find(p => p.unit === Math.round(group.fraction * 1000))
      : undefined;
    let applied = false;
    let prepared = false;
    for (const cue of group.cues) {
      if (this.fired.has(cue.id)) continue;
      this.fired.add(cue.id);
      if (cue.preEquip && this.cycles && this.adapter.kind === 'dom') {
        if (!prepared) {
          const next = this.cycles[cue.bar - 1];
          if (!next || firedAt >= this.barStartAudioTime + this.clock.duration) return;
          this.swap = new StageChange(this.adapter, next.startStage);
          this.swap.start();
          prepared = true;
        }
      } else if (point && cue.action !== 'EQUIP' && cue.action !== 'BONUS') {
        if (!applied) {
          this.snapshot = point.stage;
          this.applySnapshot(false);
          applied = true;
        }
      } else if (cue.action === 'BONUS') {
        this.triggerBonus();
      } else {
        dispatchStageCue(this.adapter, cue);
      }
      if (this.mode !== 'playing') return;
      this.fireCount += 1;
      if (lateMs > lateFence) this.lateCount += 1;
      this.cb.onCue(cue, firedAt, lateMs);
      if (this.mode !== 'playing') return;
      if (this.bonusHold) {
        // 先保持触发组合。未派发的同组动作留给动画恢复后重排。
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

  private triggerBonus(): void {
    if (!this.adapter.triggerBonus()) {
      if (this.watch) this.cb.onFailure?.('片段标记了 Bonus，但游戏没有可点击的就绪按钮');
      return;
    }
    this.bonusHold = new BonusHold();
    this.scheduler.cancel();
    this.cb.log('info', `第 ${this.bar} 小节 bonus 已触发：暂停派发后续轮次的输入，等待动画播放（避免把动画打断）`);
  }

  private tickBonusHold(hold: BonusHold): void {
    const result = hold.poll(this.adapter, !!this.watch, !!(this.cycles && this.cb.onFailure));
    if (!result) return;
    if ('error' in result) {
      this.cb.onFailure?.(result.error);
      return;
    }
    this.bonusHold = null;
    this.watch?.resume();
    const t = this.adapter.getAudioTime();
    this.clock.sync(t);
    const loopStart = this.clock.startAt(t, this.clock.duration);
    this.advancedBoundary = loopStart;
    this.lastLoopStart = loopStart;
    // 被 Bonus 推迟的本轮边界指令没有标记 fired，恢复后按新的实际循环头重排。
    this.enterBar(this.bar, loopStart);
    this.cb.log(
      'info',
      `${result.reason}：第 ${this.bar} 小节结束，重新对齐循环后从第 ${Math.min(this.bar + 1, this.totalBars)} 小节继续`,
    );
  }

  private finish(): void {
    if (this.cycles && this.cursorProvider) {
      this.cb.onFinish('end');
      return;
    }
    this.mode = 'idle';
    this.cancelPlayback();
    this.cb.log('success', `整首乐谱播放完毕（共 ${this.totalBars} 小节）`);
    this.cb.onFinish('end');
    this.publish(true);
  }

  getState(): PlaybackState {
    const duration = this.clock.duration;
    const t = this.adapter.getAudioTime();
    const progress = this.mode === 'idle' ? 0 : this.clock.progressAt(t, duration);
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
