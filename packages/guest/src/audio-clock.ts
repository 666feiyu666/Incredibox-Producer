import { durationMismatch, type ClockSource, type LoopCandidate } from '@ic/shared';
import { nowSec } from './util.ts';

/**
 * 记录游戏的 AudioBufferSourceNode.start。Steam V1 每轮启动一组单次
 * source，模拟器使用循环 source。热注入复用同一份记录。
 */

const CLOCK_KEY = '__INCREDIBOX_AUDIO_CLOCK__';

interface TrackedSource {
  id: number;
  ctx: AudioContext;
  /** ctx 时间轴上的起播时刻 */
  startTime: number;
  /** start() 传入的 buffer 偏移 */
  offset: number;
  /** 音乐长度（秒）：loop=true 时是循环段长度，否则是 buffer 长度 */
  duration: number;
  loop: boolean;
  ended?: boolean;
  createdAt: number;
}

interface ClockRegistry {
  patched: boolean;
  contexts: AudioContext[];
  sources: TrackedSource[];
  seq: number;
}

function registryOf(): ClockRegistry {
  const w = window as unknown as Record<string, unknown>;
  let reg = w[CLOCK_KEY] as ClockRegistry | undefined;
  if (!reg) {
    reg = { patched: false, contexts: [], sources: [], seq: 0 };
    w[CLOCK_KEY] = reg;
  }
  return reg;
}

function loopDurationOf(node: AudioBufferSourceNode): number {
  const buffer = node.buffer;
  let duration = buffer ? buffer.duration : 0;
  if (!node.loop) return duration;
  const loopStart = Math.max(0, node.loopStart || 0);
  const loopEnd = node.loopEnd || 0;
  if (loopEnd > loopStart) duration = loopEnd - loopStart;
  else if (loopStart > 0) duration = Math.max(0, duration - loopStart);
  return duration;
}

function track(node: AudioBufferSourceNode, when?: number, offset?: number): void {
  const reg = registryOf();
  const ctx = node.context as AudioContext;
  // 接入正在运行的游戏时，构造器 hook 看不到已经创建的 AudioContext。
  if (!reg.contexts.includes(ctx)) reg.contexts.push(ctx);
  const startTime = when && when > 0 ? when : ctx.currentTime;
  const duration = loopDurationOf(node);
  reg.seq += 1;
  const source: TrackedSource = {
    id: reg.seq,
    ctx,
    startTime,
    offset: offset ?? 0,
    duration,
    loop: Boolean(node.loop),
    createdAt: nowSec(),
  };
  reg.sources.push(source);
  if (reg.sources.length > 400) reg.sources.splice(0, reg.sources.length - 400);
  node.addEventListener('ended', () => { source.ended = true; }, { once: true });
}

export function installAudioHook(): void {
  const reg = registryOf();
  if (reg.patched) return;
  reg.patched = true;

  const w = window as unknown as Record<string, unknown>;
  const NativeAC = (w.AudioContext ?? w.webkitAudioContext) as typeof AudioContext | undefined;
  if (NativeAC) {
    class PatchedAudioContext extends NativeAC {
      constructor(options?: AudioContextOptions) {
        super(options);
        reg.contexts.push(this);
      }
    }
    Object.defineProperty(PatchedAudioContext, 'name', { value: 'AudioContext' });
    w.AudioContext = PatchedAudioContext;
    w.webkitAudioContext = PatchedAudioContext;
  }

  const proto = typeof AudioBufferSourceNode !== 'undefined' ? AudioBufferSourceNode.prototype : null;
  if (proto) {
    const originalStart = proto.start;
    proto.start = function patchedStart(
      this: AudioBufferSourceNode,
      when?: number,
      offset?: number,
      duration?: number,
    ): void {
      if (duration === undefined) originalStart.call(this, when, offset);
      else originalStart.call(this, when, offset, duration);
      try {
        track(this, when, offset);
      } catch {
        /* 打桩失败不能影响游戏本身 */
      }
    } as typeof proto.start;
  }
}

export interface PrimaryLoop {
  duration: number;
  /** 最近一次循环边界的 ctx 时间 */
  anchor: number;
  progress: number;
  source: TrackedSource;
}

function phaseAt(source: TrackedSource, now: number): PrimaryLoop {
  const { duration } = source;
  const origin = source.startTime - source.offset;
  const anchor = origin + Math.floor((now - origin) / duration) * duration;
  return { duration, anchor, progress: (now - anchor) / duration, source };
}

export class AudioClock {
  private expectedDuration: number | null = null;
  private overrideDuration: number | null = null;
  private manualAnchor = 0;
  private lastContext: AudioContext | null = null;

  constructor() {
    installAudioHook();
  }

  /** 游戏元数据只用于辨认循环音源，相位始终取自实际 start。 */
  setExpectedDuration(seconds: number | null): void {
    this.expectedDuration = seconds && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  }

  setOverride(durationSec: number | null): void {
    this.overrideDuration = durationSec && Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null;
    this.lastContext = this.primaryContext();
    this.manualAnchor = this.rawAudioTime();
  }

  get override(): number | null {
    return this.overrideDuration;
  }

  get contextCount(): number {
    return registryOf().contexts.length;
  }

  get audioState(): string {
    return this.primaryLoop()?.source.ctx.state ?? this.primaryContext()?.state ?? 'none';
  }

  private primaryContext(): AudioContext | null {
    const { contexts } = registryOf();
    if (this.lastContext?.state === 'running') return this.lastContext;
    return contexts.find((c) => c.state === 'running') ?? contexts.find((c) => c.state !== 'closed') ?? null;
  }

  rawAudioTime(): number {
    return this.primaryContext()?.currentTime ?? nowSec();
  }

  get audioTime(): number {
    return this.primaryLoop()?.source.ctx.currentTime ?? this.rawAudioTime();
  }

  private activeSources(): TrackedSource[] {
    return registryOf().sources.filter((s) => {
      if (s.ended || s.ctx.state !== 'running' || !(s.duration > 0.05 && s.duration <= 120)) return false;
      if (durationMismatch(this.expectedDuration, s.duration)) return false;
      // 每个 AudioContext 都有自己的零点。预排的下一轮只能在它实际开始后接管。
      const age = s.ctx.currentTime - s.startTime;
      return age >= 0 && (s.loop || age + s.offset < s.duration);
    });
  }

  candidates(): LoopCandidate[] {
    return this.activeSources().map((s) => ({
      duration: Number(s.duration.toFixed(4)),
      playing: true,
      ageSec: Number((s.ctx.currentTime - s.startTime).toFixed(3)),
      kind: 'buffer',
    }));
  }

  primaryLoop(): PrimaryLoop | null {
    if (this.overrideDuration) {
      const duration = this.overrideDuration;
      const ctx = this.primaryContext();
      const now = ctx?.currentTime ?? nowSec();
      // 校准时还没有 AudioContext 时，首次发现它后把原点切到同一时间轴。
      if (ctx !== this.lastContext) {
        this.manualAnchor = now;
        this.lastContext = ctx;
      }
      return phaseAt({
        id: -1, ctx: ctx ?? ({} as AudioContext), startTime: this.manualAnchor,
        offset: 0, duration, loop: true, createdAt: 0,
      }, now);
    }

    const sources = this.activeSources();
    const newest = sources.at(-1);
    if (!newest) return null;
    // 不跨 AudioContext 比较 startTime。没有版本元数据时保留短循环优先规则。
    const current = sources.filter((s) => s.ctx === newest.ctx);
    const shortest = Math.min(...current.map((s) => s.duration));
    const pool = this.expectedDuration ? current : current.filter((s) => s.duration < shortest * 1.02);
    const master = pool.reduce((latest, s) => s.startTime > latest.startTime ? s : latest);
    this.lastContext = master.ctx;
    return phaseAt(master, master.ctx.currentTime);
  }

  get loopDuration(): number {
    return this.primaryLoop()?.duration ?? 0;
  }

  get progress(): number {
    return this.primaryLoop()?.progress ?? 0;
  }

  get playing(): boolean {
    const p = this.primaryLoop();
    return p !== null && p.source.ctx.state === 'running';
  }

  get clockSource(): ClockSource {
    if (this.overrideDuration) return 'override';
    return this.primaryLoop() ? 'hook' : 'none';
  }

  loopStartTime(): number | null {
    return this.primaryLoop()?.anchor ?? null;
  }
}
