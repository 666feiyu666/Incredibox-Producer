import type { InputOp } from '@ic/shared';
import type { CdpSession } from './session.ts';

export type Point = { x: number; y: number };

export function validPoint(point?: Point): point is Point {
  return !!point && Number.isFinite(point.x) && Number.isFinite(point.y) && point.x >= 0 && point.y >= 0;
}

function validInput(op: InputOp): op is InputOp & (
  { kind: 'click'; point: Point } | { kind: 'drag'; from: Point; to: Point }
) {
  if (!op || (op.delayMs !== undefined && (!Number.isFinite(op.delayMs) || op.delayMs < 0))) return false;
  return op.kind === 'click' ? validPoint(op.point) : op.kind === 'drag' && validPoint(op.from) && validPoint(op.to);
}

/** 同一游戏页面共享串行输入。排队时绑定连接，页面更新时唤醒并作废旧批次。 */
export class InputQueue {
  private readonly session: () => Pick<CdpSession, 'Input'> | null;
  private generation = 0;
  /** 手势执行串行链（避免多个拖拽互相打断） */
  private inputChain: Promise<void> = Promise.resolve();
  /** 取消标记仅随待执行批次存活。 */
  private pendingInputs = new Set<{ runId?: string; cancelled: boolean; wake?: () => void }>();

  constructor(session: () => Pick<CdpSession, 'Input'> | null) {
    this.session = session;
  }

  reset(): void {
    this.generation++;
    for (const batch of this.pendingInputs) {
      batch.cancelled = true;
      batch.wake?.();
    }
  }

  /**
   * 执行 Guest 请求的手势（真实 CDP 输入）。
   * Guest 的调度器已经算好坐标和时机，这里只负责"真的把鼠标动起来"。
   */
  async executeInputs(
    ops: InputOp[],
    context?: { runId?: string; batchId?: number },
  ): Promise<{ ok: boolean; cancelled?: boolean; queuedMs: number; execMs: number; error?: string }> {
    const queuedAt = performance.now();
    const session = this.session();
    const batch = { runId: context?.runId, cancelled: false, wake: undefined as (() => void) | undefined };
    this.pendingInputs.add(batch);
    let batchStart = 0;
    let failure: string | null = null;
    // 一次预热可能连发七次拖放。每次只移动到目标点，等松手回执后再按下下一次。
    this.inputChain = this.inputChain.then(async () => {
      batchStart = performance.now();
      try {
        if (batch.cancelled) return;
        if (!session) {
          failure = 'CDP 未连接';
          return;
        }
        if (!Array.isArray(ops) || !ops.length || !ops.every(validInput)) {
          failure = '输入批次为空或含无效手势';
          return;
        }
        for (const op of ops) {
          if (op.delayMs && !batch.cancelled) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, op.delayMs);
              batch.wake = () => { clearTimeout(timer); resolve(); };
            });
            batch.wake = undefined;
          }
          if (batch.cancelled) return;
          if (session !== this.session()) {
            failure = 'CDP 会话已断开或切换';
            return;
          }
          const result = op.kind === 'click'
            ? await this.click(op.point.x, op.point.y)
            : await this.drag(op.from, op.to, 1);
          if (!result.ok) {
            failure = (op.source ?? op.kind) + ' 执行失败：' + (result.error ?? '未知错误');
            return;
          }
        }
      } catch (err) {
        failure = String(err);
      } finally {
        this.pendingInputs.delete(batch);
      }
    });
    await this.inputChain;
    const finishedAt = performance.now();
    const startedAt = batchStart || queuedAt;
    const queuedMs = Math.max(0, Math.round(startedAt - queuedAt));
    const execMs = Math.max(0, Math.round(finishedAt - startedAt));
    if (failure) return { ok: false, queuedMs, execMs, error: failure };
    if (batch.cancelled) return { ok: false, cancelled: true, queuedMs, execMs };
    return { ok: true, queuedMs, execMs };
  }

  /** 取消某个 runId 尚未执行的输入（正在执行的手势不中断） */
  cancelInputs(runId: string): void {
    for (const batch of this.pendingInputs) {
      if (batch.runId !== runId) continue;
      batch.cancelled = true;
      batch.wake?.();
    }
  }

  /** 真实鼠标点击（合成 DOM 事件对某些框架无效时用这个） */
  async click(x: number, y: number): Promise<{ ok: boolean; error?: string }> {
    return this.mouse({ x, y }, { x, y }, 0, 0);
  }

  /** 真实鼠标拖拽（从音色图标拖到小人身上） */
  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    steps = 12,
    holdMs = 0,
  ): Promise<{ ok: boolean; error?: string }> {
    return this.mouse(from, to, steps, holdMs);
  }

  private async mouse(
    from: Point,
    to: Point,
    steps: number,
    holdMs: number,
  ): Promise<{ ok: boolean; error?: string }> {
    const client = this.session();
    if (!client) return { ok: false, error: 'CDP 未连接' };
    if (!validPoint(from) || !validPoint(to)) return { ok: false, error: '鼠标坐标无效' };
    const generation = this.generation;
    let pressed = false;
    let position = from;
    const dispatch = async (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', point: Point) => {
      if (generation !== this.generation && type !== 'mouseReleased') throw Error('游戏页面已重载');
      if (type === 'mousePressed') pressed = true;
      await client.Input.dispatchMouseEvent({
        type,
        x: point.x,
        y: point.y,
        button: type === 'mouseMoved' ? 'none' : 'left',
        buttons: pressed && type !== 'mouseReleased' ? 1 : 0,
        clickCount: type === 'mouseMoved' ? 0 : 1,
        pointerType: 'mouse',
      });
      if (type === 'mouseReleased') pressed = false;
      position = point;
    };
    try {
      if (steps === 1 && holdMs === 0) {
        // 空场的首次拖放会启动起音倒计时。按协议顺序连续发送同一手势的三个事件，
        // 避免每段都等一次往返。收齐该手势的回执后，输入队列才可继续。
        const results = await Promise.allSettled([
          dispatch('mousePressed', from),
          dispatch('mouseMoved', to),
          dispatch('mouseReleased', to),
        ]);
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        return { ok: true };
      }
      await dispatch('mouseMoved', from);
      await dispatch('mousePressed', from);
      if (holdMs > 0) await new Promise((resolve) => setTimeout(resolve, holdMs));
      for (let i = 1; i <= steps; i += 1) {
        await dispatch('mouseMoved', {
          x: from.x + ((to.x - from.x) * i) / steps,
          y: from.y + ((to.y - from.y) * i) / steps,
        });
      }
      await dispatch('mouseReleased', to);
      return { ok: true };
    } catch (err) {
      // 即使某次移动失败，也要在原 CDP 会话的最后已知位置尝试释放鼠标。
      if (pressed) await dispatch('mouseReleased', position).catch(() => undefined);
      return { ok: false, error: String(err) };
    }
  }
}
