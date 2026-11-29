import {
  DEFAULT_DEVICE_CAPABILITIES,
  SIM_CAPABILITIES,
  blockingIssues,
  compileComposition,
  describeIssueLocation,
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
import type { Mixer } from './mixer.ts';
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
  mixer: Mixer;
  getOptions: () => RuntimeOptions;
  log: (level: 'info' | 'warn' | 'error' | 'success', message: string) => void;
  /** 把可定位的问题送回 Host（播放被拒绝时同样上报） */
  emitIssues: (runId: string, issues: ValidationIssue[]) => void;
}

/**
 * v2 片段演奏的运行器（design.md §5.4 / §6.3 / §6.4）。
 *
 * 职责：
 *  1. 用不可变的作品快照编译逻辑计划，并按当前适配层能力做执行规划；
 *  2. 有阻塞级问题时**拒绝起播**并把可定位原因送回 Host，绝不「带着警告继续录」；
 *  3. 起播前关闭 autoBonus、上报播放头，停止时取消未执行输入 / 停录 / 静音受控舞台 / 恢复偏好；
 *  4. 每次运行有独立 runId，停止或新运行后旧运行的回包被丢弃。
 */
export class CompositionRunner {
  private runId: string | null = null;
  private mode: CompositionPlayMode = 'arrange';
  private plan: LogicalPlan | null = null;
  private execution: ExecutionPlan | null = null;
  private autoBonusBefore: boolean | null = null;
  /** 本次运行实际会控制的槽位（停止时把这些槽位静音） */
  private footprint = new Set<number>();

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
    this.stop(true);

    const { composition, mode, startClipId, runId } = request;
    const singleCycle = mode === 'once' || mode === 'loop';
    const plan = compileComposition(composition, singleCycle ? { clipId: startClipId, maxCycles: 1 } : {});
    const capabilities = this.capabilities();
    const execution = planExecution(plan, capabilities, {
      mode: mode === 'record' ? 'record' : 'arrange',
      loop: mode === 'loop',
    });

    this.deps.emitIssues(runId, execution.issues);

    if (plan.cycles.length === 0) {
      this.deps.log('error', '播放被拒绝：作品没有任何片段');
      this.deps.emitIssues(runId, [
        { severity: 'error', code: 'clips-empty', message: '作品没有任何片段，无法播放' },
      ]);
      return false;
    }

    const blocking = blockingIssues(execution.issues);
    if (blocking.length > 0) {
      const detail = blocking
        .slice(0, 5)
        .map((issue) => `${describeIssueLocation(issue, composition) || '作品'}：${issue.message}`)
        .join('；');
      this.deps.log('error', `播放被拒绝（${blocking.length} 个阻塞项）：${detail}`);
      return false;
    }

    this.runId = runId;
    this.mode = mode;
    this.plan = plan;
    this.execution = execution;
    this.footprint = new Set<number>();
    for (const cycle of plan.cycles) {
      for (const slot of cycle.startStage) {
        if (slot.iconId !== null) this.footprint.add(slot.slotIndex);
      }
    }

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

    const legacy = planToLegacyProject(plan, composition, { loop: mode === 'loop' });
    const startBar = resolveStartBar(plan, startClipId);
    this.deps.log(
      'info',
      `开始${mode === 'record' ? '录制' : mode === 'loop' ? '循环试听' : mode === 'once' ? '试听' : '演奏'}：` +
        `${plan.cycles.length} 轮，从第 ${startBar} 轮（片段 ${startClipId ?? '首张'}）开始`,
    );

    if (mode === 'record') {
      this.deps.mixer.start(legacy, startBar);
      // 同一份快照、同一份计划：录制走 Mixer → Transport('record')，不由 Host 另行编译
    } else {
      this.deps.transport.start(legacy, startBar, 'play', { loop: mode === 'loop' });
    }
    return true;
  }

  /** 显式停止：取消未执行输入、停录、静音受控舞台、恢复偏好 */
  stop(silent = false): void {
    const active = this.runId !== null;
    if (!active) {
      this.deps.transport.setCursorProvider(null);
      this.deps.transport.setCompositionMode(undefined);
      return;
    }
    this.deps.mixer.abort();
    this.deps.transport.stop();
    this.deps.transport.setCursorProvider(null);
    this.deps.transport.setCompositionMode(undefined);
    // 受控舞台静音；衣服保留，便于再次试听
    for (const slotIndex of this.footprint) {
      this.deps.adapter.setMute(slotIndex, true);
    }
    this.restoreAutoBonus();
    if (!silent) {
      this.deps.log('info', `演奏已停止（runId=${this.runId}），受控舞台已静音`);
    }
    this.runId = null;
    this.plan = null;
    this.execution = null;
    this.footprint.clear();
  }

  /** Transport 播放结束时由 Agent 调用 */
  onTransportFinish(reason: 'end' | 'synced'): void {
    if (this.runId === null) return;
    this.deps.transport.setCursorProvider(null);
    this.deps.transport.setCompositionMode(undefined);
    this.restoreAutoBonus();
    if (reason === 'end') {
      this.deps.log('success', `片段演奏结束：共 ${this.plan?.cycles.length ?? 0} 轮`);
    }
    this.runId = null;
    this.plan = null;
    this.execution = null;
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
