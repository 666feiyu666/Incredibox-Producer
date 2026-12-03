import {
  barDurationSec,
  clamp,
  compileProject,
  computeStageStateAtBar,
  type CompiledCue,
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
 * 超过这个时间还没出现就认为没播，恢复派发，避免状态永久卡住。
 */
const BONUS_START_TIMEOUT_SEC = 15;
/** bonus 动画等待上限（兜底） */
const BONUS_HOLD_MAX_SEC = 60;

export interface TransportStartOptions {
  /** 循环试听：到末轮边界后回到第 1 轮，重新派发同一轮的边界指令 */
  loop?: boolean;
}

export interface TransportCallbacks {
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

/**
 * 游戏内前瞻调度器（Lookahead Scheduler）。
 *
 * 时钟模型（game-control.md「时钟与设备规划」）：
 *  - 小节进度直接来自游戏的 AudioContext 循环（hook 抓到的 loop source），
 *    因此整首歌永远钉在游戏自己的循环网格上，不会累积漂移。
 *  - 每次 tick（默认 15ms）只做两件事：把「未来 lookaheadMs 内要执行」的指令
 *    用 setTimeout 精确预约到目标时刻；以及检测循环边界推进小节。
 *  - EQUIP 的提前量在 shared/compileProject 里已经算好（fireBar = 目标小节 - 1），
 *    调度器只负责在该小节的 (1 - leadBeats/beatsPerBar) 位置派发。
 *  - 同一个小节内 fireFraction 相同的指令会被聚成一个 group，在同一个同步块里
 *    一次性下发，保证「同一拍多角色同时静音/解除」没有拉链式延迟。
 *  - 时钟短暂消失（游戏静音 / 无人登台）时用最后一次观测到的相位外推，
 *    保证小节网格不断裂；重新出现时再锚定回真实相位。
 */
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

  private fireCount = 0;
  private lateCount = 0;
  /**
   * bonus 播放挂起：`BONUS` 被游戏接受后，后续轮次的换装/撤下必须停下等动画播完，
   * 否则动画刚起步就被这些输入打断（实测点击后 0.6s 就开始下一轮换装，动画直接没了）。
   */
  private bonusHold: { clickedAt: number; bar: number; sawPlaying: boolean } | null = null;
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
    return this.mode !== 'idle';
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
    this.mode = 'stopping';
    this.publish(true);
    this.groups = [];
    this.bonusHold = null;
    this.clearTimers();
    this.stopTicker();
    this.mode = 'idle';
    this.publish(true);
  }

  /** 校验阶段：由 composition-runner 在起播前调用 */
  beginValidation(): void {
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
    this.snapshot = computeStageStateAtBar(project, this.bar);
    this.preheat(this.snapshot);
    this.mode = 'waitingBoundary';
    this.armStartedAt = this.adapter.getAudioTime();
    this.freeAnchor = this.armStartedAt;
    this.advancedBoundary = Number.NEGATIVE_INFINITY;
    this.lastLoopStart = null;
    // 刻意不重置 knownDuration / hasKnownPhase：清空舞台会让游戏静音、循环 source 消失，
    // 此时必须靠上一次观测到的相位继续外推小节网格，否则「自动出带」会在静音期卡住。
    this.syncPhase(this.armStartedAt);
    this.startTicker();
  }

  /**
   * 舞台预热：EQUIP 是队列机制，必须在目标小节之前派发。
   * 需要换装的槽位先静音（避免旧音色残留到边界），再排队穿戴新音色；
   * 到边界处再按快照解除静音 —— 这样换装无缝、听不到旧音色多响一下。
   */
  private preheat(snapshot: StageSnapshot): void {
    const tracked = this.adapter.getTrackedStage();
    const actions: string[] = [];
    for (const target of snapshot) {
      const current = tracked[target.slotIndex];
      if (!current) continue;
      if (target.iconId !== null && current.iconId !== target.iconId) {
        this.adapter.setMute(target.slotIndex, true);
        this.adapter.equipIcon(target.slotIndex, target.iconId);
        actions.push(`S${target.slotIndex}←#${target.iconId}`);
      } else if (target.iconId === null && current.iconId !== null) {
        this.adapter.setMute(target.slotIndex, true);
        actions.push(`S${target.slotIndex}←空`);
      }
    }
    this.cb.log(
      'info',
      actions.length > 0 ? `舞台预热（等待循环头生效）：${actions.join(' ')}` : '舞台预热：无需换装',
    );
  }

  private applySnapshot(): void {
    const summary: string[] = [];
    for (const target of this.snapshot) {
      if (target.iconId === null) {
        this.adapter.clearSlot(target.slotIndex);
        this.adapter.setMute(target.slotIndex, false);
        summary.push(`S${target.slotIndex}:空`);
      } else {
        this.adapter.setMute(target.slotIndex, target.muted);
        summary.push(`S${target.slotIndex}:#${target.iconId}${target.muted ? 'M' : ''}`);
      }
      this.adapter.setSolo(target.slotIndex, target.solo);
    }
    this.cb.log('info', `循环边界应用快照：${summary.join(' ')}`);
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

  private tick(): void {
    if (this.mode === 'idle') return;
    const t = this.adapter.getAudioTime();
    this.syncPhase(t);
    const duration = this.loopDuration();

    if (this.mode === 'preparing' || this.mode === 'waitingBoundary') {
      this.publish();
      if (!this.boundaryReached(t, duration)) return;
      this.beginPlayback(t, duration);
      return;
    }

    // bonus 播放期间冻结派发：小节号不推进、不排新 cue，等动画播完再对齐
    if (this.bonusHold) {
      this.tickBonusHold(t);
      this.publish();
      return;
    }

    const progress = this.progressAt(t, duration);
    this.schedule(t, duration);

    const loopStart = this.loopStartAt(t, duration);
    // 音乐重新起播/主循环 source 变化时锚点会跳变（实测跨了 15s 被误判成"掉帧跳过小节"）。
    // 锚点明显跳变时直接重新对齐，而不是推进小节号。
    if (this.lastLoopStart !== null && Math.abs(loopStart - this.lastLoopStart) > duration * 3) {
      this.cb.log('warn', `循环锚点跳变 ${((loopStart - this.lastLoopStart) * 1000).toFixed(0)}ms，重新对齐`);
      this.advancedBoundary = loopStart;
    }
    this.lastLoopStart = loopStart;
    const nextBoundary = loopStart + duration;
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
    this.applySnapshot();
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
    this.barStartAudioTime = at;
    // desiredStage 反映「当前 bar 的期望舞台」：起播由 prepare 计算一次，此后随 bar 推进更新
    if (this.project) this.snapshot = computeStageStateAtBar(this.project, bar);
    const byKey = new Map<number, CueGroup>();
    for (const cue of this.compiled?.byFireBar.get(bar) ?? []) {
      if (this.fired.has(cue.id)) continue;
      const key = Math.round(cue.fireFraction * 100000);
      const group = byKey.get(key);
      if (group) group.cues.push(cue);
      else byKey.set(key, { key, fraction: cue.fireFraction, cues: [cue], scheduled: false });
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
    const firedAt = this.adapter.getAudioTime();
    const lateMs = (firedAt - target) * 1000;
    const lateFence = Math.max(25, this.getOptions().lookaheadMs);
    if (viaTimer && Math.abs(lateMs) < 60) {
      this.timerBias = clamp(this.timerBias * 0.8 + (lateMs / 1000) * 0.2, -0.025, 0.025);
    }
    for (const cue of group.cues) {
      if (this.fired.has(cue.id)) continue;
      this.fired.add(cue.id);
      this.dispatch(cue);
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
        if (accepted && typeof this.adapter.isBonusPlaying === 'function') this.beginBonusHold();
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
    const t = this.adapter.getAudioTime();
    this.bonusHold = { clickedAt: t, bar: this.bar, sawPlaying: false };
    this.clearTimers();
    this.groups = [];
    this.cb.log(
      'info',
      `第 ${this.bar} 小节 bonus 已触发：暂停派发后续轮次的输入，等待动画播放（避免把动画打断）`,
    );
  }

  private tickBonusHold(t: number): void {
    const hold = this.bonusHold;
    if (!hold) return;
    const playing = this.adapter.isBonusPlaying?.() === true;
    if (playing) hold.sawPlaying = true;
    const elapsed = t - hold.clickedAt;

    if (!hold.sawPlaying && elapsed > BONUS_START_TIMEOUT_SEC) {
      this.endBonusHold(`点击后 ${BONUS_START_TIMEOUT_SEC}s 仍未出现 bonus 动画，按未播放处理`);
      return;
    }
    if (hold.sawPlaying && !playing) {
      this.endBonusHold('bonus 动画播放完毕');
      return;
    }
    if (elapsed > BONUS_HOLD_MAX_SEC) {
      this.endBonusHold(`bonus 等待超过 ${BONUS_HOLD_MAX_SEC}s`);
    }
  }

  /** 解除挂起：按游戏当前所在循环重新锚定，后续轮次从下一个循环头继续 */
  private endBonusHold(reason: string): void {
    if (!this.bonusHold) return;
    const hold = this.bonusHold;
    this.bonusHold = null;

    const t = this.adapter.getAudioTime();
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
