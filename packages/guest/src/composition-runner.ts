import {
  DEFAULT_DEVICE_CAPABILITIES,
  SIM_CAPABILITIES,
  blockingIssues,
  compileComposition,
  describeIssueLocation,
  durationMismatch,
  gameVersionPreset,
  planExecution,
  planToLegacyProject,
  type CompositionPlayMode,
  type CycleComposition,
  type DeviceCapabilities,
  type ExecutionPlan,
  type LogicalPlan,
  type PlaybackCursor,
  type RuntimeOptions,
  type ValidationIssue,
} from '@ic/shared';
import type { Adapter } from './adapter/index.ts';
import type { Transport } from './transport.ts';

export interface CompositionRunRequest {
  runId: string;
  composition: CycleComposition;
  mode: CompositionPlayMode;
  startClipId?: string;
}

export interface CompositionRunnerDeps {
  adapter: Adapter;
  transport: Transport;
  getOptions: () => RuntimeOptions;
  log: (level: 'info' | 'warn' | 'error' | 'success', message: string) => void;
  cancelInputs: (runId: string) => void;
  pendingInputs: () => boolean;
  onSettled: () => void;
  /** 把可定位的问题送回 Host（播放被拒绝时同样上报） */
  emitIssues: (runId: string, issues: ValidationIssue[]) => void;
}

/**
 * v2 片段演奏的运行器（game-control.md「播放生命周期」/ music-project.md「逻辑编译」）。
 *
 * 职责：
 *  1. 用不可变的作品快照编译逻辑计划，并按当前适配层能力做执行规划；
 *  2. 有阻塞级问题时**拒绝起播**并把可定位原因送回 Host，绝不「带着警告继续播」；
 *  3. 起播前关闭 autoBonus、上报播放头，停止时取消未执行输入 / 静音受控舞台 / 恢复偏好；
 *  4. 每次运行有独立 runId，停止或新运行后旧运行的回包被丢弃。
 */
export class CompositionRunner {
  private runId: string | null = null;
  private mode: CompositionPlayMode = 'arrange';
  private plan: LogicalPlan | null = null;
  private execution: ExecutionPlan | null = null;
  private autoBonusBefore: boolean | null = null;
  private cleanupTimer?: number;
  private cleaning = false;

  constructor(private deps: CompositionRunnerDeps) {}

  get currentRunId(): string | null {
    return this.runId;
  }

  get currentMode(): CompositionPlayMode | null {
    return this.runId === null ? null : this.mode;
  }

  get currentPlan(): LogicalPlan | null {
    return this.plan;
  }

  get currentExecution(): ExecutionPlan | null {
    return this.execution;
  }

  start(request: CompositionRunRequest): boolean {
    if (this.cleaning || this.runId !== null) return false;
    this.deps.transport.beginValidation();

    const { composition, mode, startClipId, runId } = request;
    const singleCycle = mode === 'once' || mode === 'loop';
    const plan = compileComposition(composition, singleCycle ? { clipId: startClipId, maxCycles: 1 } : {});
    const capabilities = this.capabilities();
    const startBar = resolveStartBar(plan, startClipId);
    const execution = planExecution(plan, capabilities, {
      mode: 'arrange',
      loop: mode === 'loop',
      startCycle: startBar - 1,
      equipLeadBeats: this.deps.getOptions().equipLeadBeats,
    });

    const reject = (code: string, message: string) => {
      execution.issues.push({ severity: 'error', code, message });
      execution.blocking = true;
    };
    if (startClipId !== undefined && !composition.clips.some(c => c.id === startClipId)) {
      reject('clip-missing', '找不到起播片段，请重新选择');
    }
    if (plan.durationSec === null) reject('timing-required', '正式播放前请先确认循环时长');
    const adapter = this.deps.adapter;
    if (adapter.kind !== 'dom' && adapter.gameBlocker) reject('adapter-unavailable', adapter.gameBlocker);
    if (adapter.kind === 'dom') {
      const game = adapter.readGame();
      if (!game?.ready || !game.controlsReady) reject('stage-unavailable', adapter.gameBlocker ?? '请保持游戏混音舞台可见，关闭菜单并等待角色就位');
      else if (gameVersionPreset(game.version)?.id !== composition.versionId) {
        reject('version-mismatch', `当前游戏为 V${game.version}，与作品 ${composition.versionId} 不符`);
      } else if (durationMismatch(plan.durationSec, game.loopSec)) {
        reject('duration-mismatch', `游戏循环为 ${game.loopSec}s，请重新校准作品`);
      } else if (adapter.clockSource === 'override') {
        reject('clock-override', '请关闭手动时钟覆盖，使用游戏音频相位');
      } else if (!adapter.hasLoopClock && !plan.cycles[startBar - 1]?.startStage.some(s => s.iconId !== null)) {
        reject('phase-missing', '空舞台起播需要游戏循环相位，请先在游戏中装载一个音色');
      } else {
        const loaded = plan.cycles[startBar - 1]?.startStage.filter(s => s.iconId !== null) ?? [];
        if (loaded.length && !loaded.some(s => game.stage[s.slotIndex]?.iconId === s.iconId) &&
            (loaded.length > 1 || !loaded[0]!.audible)) {
          execution.issues.push({ severity: 'warning', code: 'cold-start', clipId: plan.cycles[startBar - 1]?.occurrence.clipId,
            message: '首次装载在静音键启用前可能发声。需要无声预热时，请先在游戏中装好并静音一个起始角色' });
        }
      }
    }
    this.deps.emitIssues(runId, execution.issues);

    if (plan.cycles.length === 0) {
      this.deps.log('error', '播放被拒绝：作品没有任何片段');
      this.deps.emitIssues(runId, [
        { severity: 'error', code: 'clips-empty', message: '作品没有任何片段，无法播放' },
      ]);
      this.deps.transport.fail();
      return false;
    }

    const blocking = blockingIssues(execution.issues);
    if (blocking.length > 0) {
      const detail = blocking
        .slice(0, 5)
        .map((issue) => `${describeIssueLocation(issue, composition) || '作品'}：${issue.message}`)
        .join('；');
      this.deps.log('error', `播放被拒绝（${blocking.length} 个阻塞项）：${detail}`);
      this.deps.transport.fail();
      return false;
    }

    adapter.resyncStage();
    this.runId = runId;
    this.mode = mode;
    this.plan = plan;
    this.execution = execution;
    // 受控运行期间禁掉自动接 bonus（结束后恢复用户偏好）
    this.autoBonusBefore = this.deps.getOptions().autoBonus;
    if (this.autoBonusBefore) {
      this.deps.adapter.setAutoBonus(false);
      this.deps.log('info', '受控演奏期间已暂停 autoBonus，结束后恢复原偏好');
    }

    const warnings = execution.issues.filter((issue) => issue.severity === 'warning');
    if (warnings.length > 0) {
      this.deps.log('warn', `本次演奏有 ${warnings.length} 个非阻塞提示（见 Host 的问题面板）`);
    }

    this.deps.transport.setCursorProvider((bar) => this.cursorFor(bar));
    this.deps.transport.setCompositionMode(mode);

    const legacy = planToLegacyProject(plan, composition);
    this.deps.log(
      'info',
      `开始${mode === 'loop' ? '循环试听' : mode === 'once' ? '试听' : '演奏'}：` +
        `${plan.cycles.length} 轮，从第 ${startBar} 轮（片段 ${startClipId ?? '首张'}）开始`,
    );

    this.deps.transport.start(legacy, startBar, 'play', {
      loop: mode === 'loop',
      cycles: plan.cycles,
      prepareAt: execution.prepareAt,
    });
    return true;
  }

  stop(): void {
    if (this.runId !== null) this.release('stop');
  }

  clear(): void {
    this.release('clear');
  }

  fail(message: string): void {
    if (!this.runId || this.cleaning) return;
    const cycle = this.plan?.cycles[this.deps.transport.currentBar - 1]?.occurrence;
    this.deps.emitIssues(this.runId, [{ severity: 'error', code: 'game-control', message,
      clipId: cycle?.clipId, repeatIndex: cycle?.repeatIndex }]);
    this.deps.log('error', message);
    this.release('error');
  }

  onTransportFinish(reason: 'end' | 'synced'): void {
    if (this.runId !== null && reason === 'end') this.release('end');
  }

  /** 停止调度后按回读清理。暂停、过场或拖拽期间，不向遮罩下的坐标点击。 */
  private release(reason: 'end' | 'stop' | 'clear' | 'error'): void {
    if (this.cleaning) return;
    this.cleaning = true;
    const { adapter, transport } = this.deps;
    const id = this.runId;
    const version = this.plan?.snapshot.versionId ?? gameVersionPreset(adapter.readGame()?.version ?? 0)?.id;
    transport.beginStopping();
    if (id) this.deps.cancelInputs(id);
    this.runId = null;
    this.plan = null;
    this.execution = null;
    transport.setCursorProvider(null);
    transport.setCompositionMode(undefined);
    const deadline = performance.now() + (adapter.isBonusPlaying() ? 65000 : 8000);
    let sent = false;
    const done = (message?: string) => {
      this.cleaning = false;
      this.restoreAutoBonus();
      if (message) {
        this.deps.log('error', message);
        this.deps.emitIssues(id ?? 'manual', [{ severity: 'error', code: 'cleanup', message }]);
      }
      const result = message ? 'error' : reason === 'clear' ? 'stop' : reason;
      transport.complete(id ? { runId: id, reason: result } : undefined, result === 'error');
      this.deps.onSettled();
    };
    const check = () => {
      this.cleanupTimer = undefined;
      if (performance.now() >= deadline) {
        done('未能确认舞台收尾，请检查游戏窗口、暂停或遮罩状态');
        return;
      }
      const game = adapter.readGame();
      if (game && version && gameVersionPreset(game.version)?.id !== version) {
        done('游戏版本已变化，已取消对原舞台的清理');
        return;
      }
      if (!this.deps.pendingInputs() && (adapter.kind !== 'dom' || (game?.ready && game.controlsReady))) {
        adapter.resyncStage();
        const stage = adapter.getTrackedStage();
        const remaining = stage.filter(s => s.iconId !== null && (reason === 'clear' || s.solo || !s.muted));
        if (!remaining.length) {
          done();
          return;
        }
        if (!sent) {
          sent = true;
          if (reason === 'clear') {
            for (const s of remaining) adapter.clearSlot(s.slotIndex);
          } else {
            for (const s of stage) if (s.solo) adapter.setSolo(s.slotIndex, false);
            for (const s of stage) if (s.iconId !== null) adapter.setMute(s.slotIndex, true);
          }
        }
      }
      this.cleanupTimer = window.setTimeout(check, 50);
    };
    check();
  }

  dispose(): void {
    this.stop();
    if (this.cleanupTimer !== undefined) window.clearTimeout(this.cleanupTimer);
  }

  private restoreAutoBonus(): void {
    if (this.autoBonusBefore === null) return;
    this.deps.adapter.setAutoBonus(this.autoBonusBefore);
    this.autoBonusBefore = null;
  }

  private capabilities(): DeviceCapabilities {
    return this.deps.adapter.kind === 'sim' ? SIM_CAPABILITIES : DEFAULT_DEVICE_CAPABILITIES;
  }

  private cursorFor(bar: number): PlaybackCursor | null {
    if (!this.plan || this.runId === null) return null;
    const cycle = this.plan.cycles[bar - 1];
    if (!cycle) return null;
    return {
      runId: this.runId,
      clipId: cycle.occurrence.clipId,
      clipName: cycle.occurrence.clipName,
      repeatIndex: cycle.occurrence.repeatIndex,
      repeatCount: cycle.occurrence.repeatCount,
      cycleIndex: cycle.occurrence.cycleIndex,
      totalCycles: this.plan.cycles.length,
    };
  }
}

function resolveStartBar(plan: LogicalPlan, startClipId: string | undefined): number {
  if (!startClipId) return 1;
  const index = plan.cycles.findIndex((cycle) => cycle.occurrence.clipId === startClipId);
  return index >= 0 ? index + 1 : 1;
}
