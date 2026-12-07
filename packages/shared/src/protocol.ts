import type {
  CompositionProject,
  DomProfile,
  FiredCue,
  GuestInfo,
  LogEntry,
  PlaybackState,
  ProbeReport,
  RuntimeOptions,
} from './types.ts';
import type { CycleComposition, ValidationIssue } from './cycle-project.ts';

/** v2 片段演奏的三种模式 */
export type CompositionPlayMode = 'once' | 'loop' | 'arrange';

/** Host 浏览器 → Bridge（WebSocket 文本帧） */
export type HostCommand =
  | { type: 'hello'; client: 'host' }
  | { type: 'project:sync'; project: CompositionProject }
  | {
      type: 'transport:play';
      project: CompositionProject;
      startBar: number;
      options?: Partial<RuntimeOptions>;
    }
  | { type: 'transport:stop' }
  | { type: 'stage:sync'; project: CompositionProject; bar: number }
  | { type: 'stage:clear' }
  | { type: 'options:set'; options: Partial<RuntimeOptions> }
  | { type: 'adapter:command'; command: AdapterCommand }
  /**
   * v2：按不可变的作品快照演奏。
   * 不复用 `project:sync` 字段，避免把 v2 对象塞进旧乐谱协议。
   */
  | {
      type: 'composition:play';
      runId: string;
      composition: CycleComposition;
      mode: CompositionPlayMode;
      /** 从哪张卡片开始（稳定的 clipId，排序后不沿用旧下标） */
      startClipId?: string;
      options?: Partial<RuntimeOptions>;
    }
  | { type: 'composition:stop'; runId?: string }
  | { type: 'probe' }
  /** 让游戏切换到指定版本（Bridge 会点游戏里的版本图标并进入 mix 界面） */
  | { type: 'version:select'; versionId: string; versionIndex: number }
  | { type: 'ping' };

export interface AdapterCommand {
  kind: 'equip' | 'mute' | 'solo' | 'clear';
  slotIndex?: number;
  iconId?: number;
  on?: boolean;
}

/** Bridge → Host */
export type BridgeEvent =
  | {
      type: 'welcome';
      serverVersion: string;
      cdpConnected: boolean;
      guest: GuestInfo | null;
      options: RuntimeOptions;
      logs: LogEntry[];
    }
  | { type: 'status'; cdpConnected: boolean; guest: GuestInfo | null }
  | { type: 'log'; entry: LogEntry }
  | { type: 'tick'; state: PlaybackState; options: RuntimeOptions }
  | { type: 'cue'; cue: FiredCue }
  | { type: 'probe'; report: ProbeReport }
  | { type: 'version'; state: VersionSwitchState }
  /** v2：可定位到片段/轮次/位置的问题（播放被拒绝或降级时也会出现） */
  | { type: 'issues'; scope: 'composition'; runId?: string; issues: ValidationIssue[] }
  /**
   * 项目库清单已被提交（可能是另一个页面 / 另一个来源的提交）：
   * Host 据此重新读取或进入冲突，不能用旧快照覆盖（docs/music-project.md「多页面并发」）。
   */
  | {
      type: 'library';
      libraryId: string;
      revision: number;
      operationId: string;
      source: 'commit' | 'restore' | 'rebuild';
    }
  | { type: 'error'; message: string };

/** 切版本的多步流程状态（点图标 → 封面 → 点播放 → mix 加载完成） */
export interface VersionSwitchState {
  phase: 'selecting' | 'opening' | 'loading' | 'ready' | 'error';
  versionId: string;
  versionIndex: number;
  /** 从游戏页面标题读到的实际版本（如 "INCREDIBOX V5 | Brazil"） */
  detected?: string;
  message?: string;
}

/**
 * 输入执行请求。
 *
 * 真机实证：Incredibox 不响应 JS 合成事件（`dispatchEvent` 会到达监听器，但游戏内部不认），
 * 只有 CDP 注入的真实鼠标事件有效。所以 Guest 只负责「算坐标 + 决定时机」，
 * 真正的手势交给 Bridge 用 `Input.dispatchMouseEvent` 执行。
 */
export interface InputOp {
  kind: 'click' | 'drag';
  /** click 用 */
  point?: { x: number; y: number };
  /** drag 用 */
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  /** 执行这个手势前额外等待（毫秒），用于等上一个动作的界面动画结束 */
  delayMs?: number;
  /** 指令来源（如 "equip S0 #5" / "mute S3" / "bonus"），用于回执与排障定位 */
  source?: string;
}

/** Guest → Bridge（经 CDP binding 回传） */
export type GuestMessage =
  | { type: 'hello'; info: GuestInfo }
  | { type: 'status'; info: GuestInfo }
  | { type: 'tick'; state: PlaybackState }
  | { type: 'cue'; cue: FiredCue }
  | { type: 'probe'; report: ProbeReport }
  | { type: 'log'; level: LogEntry['level']; message: string }
  /** v2：播放前/播放中的可定位问题（含被拒绝的原因） */
  | { type: 'issues'; scope: 'composition'; runId?: string; issues: ValidationIssue[] }
  /** 请求 Bridge 用真实 CDP 输入执行手势；runId/batchId 用于回执与取消 */
  | { type: 'input:exec'; runId: string; batchId: number; ops: InputOp[] }
  /** 取消某个运行尚未执行的输入 */
  | { type: 'input:cancel'; runId: string };

/** Bridge 执行完一批 CDP 输入后的回执（成功/失败/取消 + 排队与执行耗时） */
export interface InputResult {
  type: 'input:result';
  runId: string;
  batchId: number;
  status: 'completed' | 'failed' | 'cancelled';
  /** 在 Bridge 队列里的排队耗时（毫秒） */
  queuedMs: number;
  /** 实际执行耗时（毫秒） */
  execMs: number;
  error?: string;
}

/** Bridge → Guest：HostCommand 去掉仅 Bridge 关心的 hello / ping，另加输入回执 */
export type GuestCommand = Exclude<HostCommand, { type: 'hello' } | { type: 'ping' }> | InputResult;

/** 兼容类型：真实游戏适配时自定义 DOM 选择器画像 */
export type { DomProfile };
