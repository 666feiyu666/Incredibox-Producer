import type { GuestCommand, HostCommand, VersionSwitchState } from '@ic/shared';
import type { WebSocket } from 'ws';
import type { CdpManager } from './cdp.ts';
import type { Hub } from './hub.ts';

/** 所有 Host 共享同一个游戏窗口。首条 tick 到达前以及收尾手势期间也要互斥。 */
export class GameControl {
  switching = false;
  private pending = 0;
  private hub: Hub;
  private cdp: Pick<CdpManager, 'selectVersion'>;
  private forward: (command: GuestCommand) => Promise<boolean>;

  constructor(hub: Hub, cdp: Pick<CdpManager, 'selectVersion'>, forward: (command: GuestCommand) => Promise<boolean>) {
    this.hub = hub;
    this.cdp = cdp;
    this.forward = forward;
  }

  get busy(): boolean {
    const mode = this.hub.snapshot.lastTick?.mode;
    return this.switching || this.pending > 0 || (!!mode && mode !== 'idle' && mode !== 'error');
  }

  async track<T>(action: () => Promise<T>): Promise<T> {
    this.pending++;
    try {
      return await action();
    } finally {
      this.pending--;
    }
  }

  async handle(command: HostCommand, socket: WebSocket): Promise<void> {
    const hub = this.hub;
    if (command.type === 'hello') return hub.addHost(socket);
    if (command.type === 'ping') {
      const { cdpConnected, guest } = hub.snapshot;
      return hub.sendTo(socket, { type: 'status', cdpConnected, guest });
    }
    if (command.type === 'probe') {
      await this.forward(command);
      return;
    }

    const reject = (code: string, message: string) => {
      if (command.type === 'composition:play') {
        hub.sendTo(socket, { type: 'issues', scope: 'composition', runId: command.runId,
          issues: [{ severity: 'error', code, message }] });
      } else if (command.type === 'version:select') {
        hub.sendTo(socket, { type: 'version', state: {
          versionId: command.versionId, versionIndex: command.versionIndex, phase: 'error', message,
        } });
      } else {
        hub.sendTo(socket, { type: 'error', message });
      }
    };

    if (this.switching) return reject('switching', '版本切换中，请稍后再试');
    // 停止及清空交给 Guest 按运行编号取消，在手势释放后清理舞台。
    const stopping = ['composition:stop', 'transport:stop', 'stage:clear'].includes(command.type);
    if (!stopping && this.busy) return reject('busy', '请先结束当前演奏或等待舞台操作完成');

    if (command.type === 'version:select') {
      const { versionId, versionIndex } = command;
      const publish = (state: Omit<VersionSwitchState, 'versionId' | 'versionIndex'>) =>
        hub.broadcast({ type: 'version', state: { versionId, versionIndex, ...state } });
      this.switching = true;
      try {
        const result = await this.cdp.selectVersion(versionIndex, versionId, publish);
        publish({ phase: result.ok ? 'ready' : 'error', detected: result.detected, message: result.error });
      } catch (error) {
        publish({ phase: 'error', message: String(error) });
      } finally {
        this.switching = false;
      }
      return;
    }

    switch (command.type) {
      case 'project:sync':
      case 'stage:sync':
      case 'transport:play':
        hub.setProject(command.project);
        break;
      case 'composition:play':
        hub.setComposition(command.composition);
        break;
      case 'options:set':
      case 'composition:stop':
      case 'transport:stop':
      case 'stage:clear':
      case 'adapter:command':
        break;
      default:
        return reject('unknown-command', '未知控制命令');
    }
    if ('options' in command && command.options) hub.setOptions(command.options);
    const delivered = await this.track(() => this.forward(command)).catch(() => false);
    if (!delivered) reject('guest-unavailable', '游戏未连接或控制指令未送达，请检查连接后重试');
  }
}
