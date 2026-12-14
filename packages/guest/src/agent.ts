import {
  DEFAULT_RUNTIME_OPTIONS,
  parseComposition,
  type CompositionProject,
  type GuestCommand,
  type GuestInfo,
  type GuestMessage,
  type InputResult,
  type RuntimeOptions,
} from '@ic/shared';
import { createAdapter, type Adapter } from './adapter/index.ts';
import { CompositionRunner } from './composition-runner.ts';
import { Link } from './link.ts';
import { Transport, type TransportCallbacks } from './transport.ts';
import { logToConsole } from './util.ts';

export interface AgentConfig {
  bundleHash: string;
  agentVersion: string;
  wsUrl: string;
  options?: Partial<RuntimeOptions>;
}

/**
 * 运行时总控：把 Bridge 发来的指令翻译成 adapter / transport 的动作，
 * 并把播放状态、指令执行回执、日志推回 Bridge。
 */
export class Agent {
  adapter: Adapter;
  transport: Transport;
  composition: CompositionRunner;
  private link: Link;
  private options: RuntimeOptions;
  private project: CompositionProject | null = null;
  private injectedAt = Date.now();
  private disposed = false;
  private statusTimer: number | null = null;
  /** 输入批次序号（回执配对用） */
  private inputBatchId = 0;
  private pending = new Map<number, string>();
  private deferredOptions?: Partial<RuntimeOptions>;
  private lastInputAt = 0;
  private readonly bundleHash: string;
  private readonly agentVersion: string;

  constructor(config: AgentConfig) {
    this.bundleHash = config.bundleHash;
    this.agentVersion = config.agentVersion;
    this.options = { ...DEFAULT_RUNTIME_OPTIONS, ...(config.options ?? {}) };
    this.adapter = createAdapter(this.options.adapterMode, {
      loopOverrideSec: this.options.loopOverrideSec,
      domProfile: this.options.domProfile,
      autoBonus: this.options.autoBonus,
    });
    this.adapter.setLogSink((level, message) => this.log(level, message));
    this.link = new Link((msg) => this.handle(msg), config.wsUrl);
    // 手势执行下沉到 Bridge：真机只认真实 CDP 输入，Guest 只负责算坐标和时机
    this.connectInputs();
    this.transport = new Transport(this.adapter, () => this.options, this.buildCallbacks());
    this.composition = this.buildCompositionRunner();

    this.send({ type: 'hello', info: this.getInfo() });
    this.log('info', `Agent 已注入（adapter=${this.adapter.kind}, bundle=${this.bundleHash}）`);
    this.statusTimer = window.setInterval(() => {
      if (!this.disposed) this.send({ type: 'status', info: this.getInfo() });
    }, 700);
  }

  private connectInputs(): void {
    this.adapter.setInputSink(ops => {
      const runId = this.composition.currentRunId ?? 'manual';
      const batchId = ++this.inputBatchId;
      this.pending.set(batchId, runId);
      this.lastInputAt = performance.now();
      this.send({ type: 'input:exec', runId, batchId, ops });
    });
  }

  private buildCallbacks(): TransportCallbacks {
    return {
      pendingInputs: () => this.pending.size > 0,
      lastInputAt: () => this.lastInputAt,
      onFailure: message => this.composition.fail(message),
      onCue: (cue, firedAt, lateMs) => {
        this.send({
          type: 'cue',
          cue: {
            id: cue.id,
            slotIndex: cue.slotIndex,
            action: cue.action,
            ...(cue.iconId === undefined ? {} : { iconId: cue.iconId }),
            bar: cue.bar,
            beat: cue.beat,
            firedAt,
            lateMs,
          },
        });
      },
      onBarStart: () => {
        this.send({ type: 'tick', state: this.transport.getState() });
      },
      onState: (state) => this.send({ type: 'tick', state }),
      onFinish: (reason) => {
        this.composition.onTransportFinish(reason);
        this.send({ type: 'tick', state: this.transport.getState() });
      },
      log: (level, message) => this.log(level, message),
    };
  }

  private buildCompositionRunner(): CompositionRunner {
    return new CompositionRunner({
      adapter: this.adapter,
      transport: this.transport,
      getOptions: () => this.options,
      log: (level, message) => this.log(level, message),
      cancelInputs: runId => this.send({ type: 'input:cancel', runId }),
      pendingInputs: () => this.pending.size > 0,
      onSettled: () => {
        const patch = this.deferredOptions;
        this.deferredOptions = undefined;
        if (patch && !this.disposed) this.applyOptions(patch);
      },
      emitIssues: (runId, issues) =>
        this.send({ type: 'issues', scope: 'composition', runId, issues }),
    });
  }

  getInfo(): GuestInfo {
    const game = this.adapter.readGame();
    return {
      ...(this.adapter.kind === 'dom' ? {
        gameVersion: game?.version, gameBlocker: this.adapter.gameBlocker, gameLoopSec: game?.loopSec, gameReady: game?.ready ?? false,
      } : {}),
      online: true,
      adapterKind: this.adapter.kind,
      clockSource: this.adapter.clockSource,
      hasLoopClock: this.adapter.hasLoopClock,
      playing: this.adapter.playing,
      loopDuration: Number(this.adapter.getLoopDuration().toFixed(4)),
      progress: Number(this.adapter.getLoopProgress().toFixed(4)),
      audioTime: Number(this.adapter.getAudioTime().toFixed(3)),
      injectedAt: this.injectedAt,
      bundleHash: this.bundleHash,
      agentVersion: this.agentVersion,
      lastError: this.adapter.lastErrorMessage,
    };
  }

  getOptions(): RuntimeOptions {
    return { ...this.options };
  }

  probe(): void {
    const report = this.adapter.probe();
    this.send({ type: 'probe', report });
    this.log('info', `探测完成：槽位 ${report.slots.length}/7，图标 ${report.icons.length}/20，循环 ${report.loopDuration}s`);
  }

  /** Bridge 的 Runtime.evaluate 入口：接受 JSON 字符串或对象 */
  handleRaw(raw: string | GuestCommand): void {
    try {
      const msg = typeof raw === 'string' ? (JSON.parse(raw) as GuestCommand) : raw;
      this.handle(msg);
    } catch (err) {
      this.log('error', `指令解析失败：${String(err)}`);
    }
  }

  /** 注入时机可能早于游戏挂载全局对象，第一次收到指令时再尝试升级适配层 */
  private ensureBestAdapter(): void {
    if (this.options.adapterMode !== 'auto') return;
    const w = window as unknown as Record<string, unknown>;
    const better =
      typeof w.__INCREDIBOX_SIM__ === 'object' || typeof w.__INCREDIBOX_GAME_API__ === 'object';
    if (!better || this.adapter.kind !== 'dom') return;
    const resolved = createAdapter('auto', {
      loopOverrideSec: this.options.loopOverrideSec,
      domProfile: this.options.domProfile,
      autoBonus: this.options.autoBonus,
    });
    if (resolved.kind === this.adapter.kind) return;
    this.log('info', `检测到游戏高层 API，适配层从 dom 升级为 ${resolved.kind}`);
    this.rebuildAdapter();
  }

  handle(cmd: GuestCommand): void {
    if (this.disposed) return;
    if (!cmd || typeof cmd !== 'object' || typeof (cmd as { type?: unknown }).type !== 'string') return;
    this.ensureBestAdapter();
    if (cmd.type === 'composition:play' ||
        cmd.type === 'transport:play' || cmd.type === 'stage:sync') {
      if (this.pending.size || this.transport.isRunning) {
        const message = '游戏仍在演奏或处理上一批手势，请等待结束';
        if (cmd.type === 'composition:play') {
          this.send({ type: 'issues', scope: 'composition', runId: cmd.runId,
            issues: [{ severity: 'error', code: 'input-pending', message }] });
        }
        this.log('warn', message);
        return;
      }
    }
    switch (cmd.type) {
      case 'project:sync':
        this.project = cmd.project;
        this.log('info', `乐谱已同步：${cmd.project.title}（${cmd.project.totalBars} 小节）`);
        break;
      case 'transport:play':
        if (cmd.options) this.applyOptions(cmd.options);
        this.project = cmd.project;
        this.transport.start(cmd.project, cmd.startBar, 'play');
        break;
      case 'transport:stop':
        if (this.transport.currentMode === 'stopping') break;
        if (this.composition.currentRunId) this.composition.stop();
        else this.transport.stop();
        break;
      case 'stage:sync':
        this.project = cmd.project;
        this.transport.syncStage(cmd.project, cmd.bar);
        break;
      case 'stage:clear':
        if (this.adapter.kind === 'dom' && !this.composition.currentRunId && !this.adapter.readGame()?.ready) {
          this.log('warn', this.adapter.gameBlocker ?? '舞台不可用，未执行清空');
          return;
        }
        this.composition.clear();
        break;
      case 'options:set':
        if (this.transport.isRunning) this.deferredOptions = { ...this.deferredOptions, ...cmd.options };
        else this.applyOptions(cmd.options);
        break;
      case 'adapter:command':
        if (this.transport.isRunning) {
          this.log('warn', '请先停止演奏，再手动控制舞台');
          return;
        }
        if (!this.pending.size) {
          if (this.adapter.kind === 'dom' && !this.adapter.readGame()?.ready) {
            this.log('warn', this.adapter.gameBlocker ?? '舞台尚未就绪，请等待撤场结束');
            return;
          }
          this.adapter.resyncStage();
        }
        this.runAdapterCommand(cmd.command);
        break;
      case 'composition:play':
        try {
          if (typeof cmd.runId !== 'string' || !cmd.runId || cmd.runId === 'manual' || !['once', 'loop', 'arrange'].includes(cmd.mode)) {
            throw new Error('播放标识或播放模式无效');
          }
          const parsed = parseComposition(cmd.composition);
          if (!parsed.ok) {
            this.send({ type: 'issues', scope: 'composition', runId: cmd.runId, issues: parsed.issues.length
              ? parsed.issues : [{ severity: 'error', code: 'play-invalid', message: parsed.message }] });
            this.transport.beginValidation();
            this.transport.fail();
            break;
          }
          if (cmd.options) this.applyOptions(cmd.options);
          this.composition.start({ ...cmd, composition: parsed.project });
        } catch (err) {
          const message = '无法启动演奏，' + String(err);
          if (this.composition.currentRunId) this.composition.fail(message);
          else {
            this.send({ type: 'issues', scope: 'composition', runId: cmd.runId,
              issues: [{ severity: 'error', code: 'play-invalid', message }] });
            this.transport.fail();
          }
        }
        break;
      case 'composition:stop':
        if (cmd.runId !== undefined && cmd.runId !== this.composition.currentRunId) break;
        this.composition.stop();
        this.send({ type: 'tick', state: this.transport.getState() });
        break;
      case 'probe':
        this.probe();
        break;
      case 'input:result':
        this.onInputResult(cmd);
        break;
      default:
        break;
    }
  }

  private onInputResult(result: InputResult): void {
    if (this.pending.get(result.batchId) !== result.runId) return;
    this.pending.delete(result.batchId);
    this.lastInputAt = performance.now();
    if (result.status === 'failed') {
      const error = `输入批次 #${result.batchId} 失败，${result.error ?? '未知错误'}`;
      if (result.runId === this.composition.currentRunId) this.composition.fail(error);
      else if (result.runId === 'manual') this.log('error', error);
    }
    if (!this.pending.size) {
      this.send({ type: 'tick', state: this.transport.getState() });
    }
  }

  private runAdapterCommand(command: { kind: string; slotIndex?: number; iconId?: number; on?: boolean }): void {
    const slot = command.slotIndex ?? 0;
    switch (command.kind) {
      case 'equip':
        if (command.iconId === undefined) {
          this.log('warn', 'equip 指令缺少 iconId');
          return;
        }
        this.adapter.equipIcon(slot, command.iconId);
        break;
      case 'mute':
        this.adapter.setMute(slot, command.on ?? true);
        break;
      case 'solo':
        this.adapter.setSolo(slot, command.on ?? true);
        break;
      case 'clear':
        this.adapter.clearSlot(slot);
        break;
      default:
        this.log('warn', `未知的 adapter 指令：${String(command.kind)}`);
        return;
    }
    this.send({ type: 'tick', state: this.transport.getState() });
  }

  private applyOptions(patch: Partial<RuntimeOptions>): void {
    const previousMode = this.options.adapterMode;
    this.options = { ...this.options, ...patch };
    if (patch.loopOverrideSec !== undefined) {
      this.adapter.setLoopOverride(this.options.loopOverrideSec);
    }
    if (patch.domProfile !== undefined) {
      this.adapter.setAdapterConfig({ domProfile: this.options.domProfile });
    }
    if (patch.autoBonus !== undefined) {
      this.adapter.setAutoBonus(this.options.autoBonus);
    }
    if (patch.adapterMode !== undefined && patch.adapterMode !== previousMode) {
      this.log('info', `适配层切换：${previousMode} → ${this.options.adapterMode}`);
      this.rebuildAdapter();
      return;
    }
    this.log(
      'info',
      `运行时参数已更新（offset=${this.options.offsetMs}ms, lead=${this.options.equipLeadBeats}拍, tick=${this.options.tickMs}ms, autoBonus=${this.options.autoBonus ? 'on' : 'off'}）`,
    );
    this.send({ type: 'tick', state: this.transport.getState() });
  }

  /** 切换适配层时停止旧运行。 */
  private rebuildAdapter(): void {
    this.composition.dispose();
    this.transport.dispose();
    this.adapter.dispose();
    this.adapter = createAdapter(this.options.adapterMode, {
      loopOverrideSec: this.options.loopOverrideSec,
      domProfile: this.options.domProfile,
      autoBonus: this.options.autoBonus,
    });
    this.connectInputs();
    this.adapter.setLogSink((level, message) => this.log(level, message));
    this.transport = new Transport(this.adapter, () => this.options, this.buildCallbacks());
    this.composition = this.buildCompositionRunner();
    this.send({ type: 'hello', info: this.getInfo() });
  }

  private send(msg: GuestMessage): void {
    this.link.send(msg);
  }

  private log(level: 'info' | 'warn' | 'error' | 'success', message: string): void {
    logToConsole(level, message);
    this.send({ type: 'log', level, message });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.composition.dispose();
    if (this.statusTimer !== null) window.clearInterval(this.statusTimer);
    this.statusTimer = null;
    try {
      this.transport.dispose();
      this.adapter.dispose();
    } catch {
      /* ignore */
    }
    this.link.dispose();
  }
}
