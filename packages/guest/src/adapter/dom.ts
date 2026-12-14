import { ICON_COUNT, SLOT_COUNT, STEAM_EXIT_MS, type AdapterKind, type InputOp, type ProbeReport } from '@ic/shared';
import { BaseAdapter } from './base.ts';
import { SteamStage } from './steam.ts';
import { cssPath, describe, isVisible, rectCenter } from '../util.ts';

const BONUS_WATCH_MS = 15000;
const BONUS_POLL_MS = 250;

export class DomAdapter extends BaseAdapter {
  readonly kind: AdapterKind = 'dom';
  private steam = new SteamStage();
  private bonusWatchUntil = 0;
  private bonusTimer: number | null = null;
  private bonusClickedAt = 0;

  private numbered(selector: string, key: string, count: number): HTMLElement[] {
    let items: HTMLElement[];
    try {
      items = Array.from(document.querySelectorAll<HTMLElement>(selector));
    } catch {
      this.markError('无效的选择器', selector);
      return [];
    }
    if (items.length !== count) return [];
    items.sort((a, b) => Number(a.dataset[key]) - Number(b.dataset[key]));
    return items.every((e, i) => e.dataset[key] === String(i)) ? items : [];
  }

  private ensureSlots() {
    return this.numbered(this.config.domProfile?.slotSelector || '.polo[data-polo-id]', 'poloId', SLOT_COUNT);
  }

  private ensureIcons() {
    return this.numbered(this.config.domProfile?.iconSelector || '[data-picto-num]', 'pictoNum', ICON_COUNT);
  }

  override observeStage() {
    return this.steam.read(this.ensureSlots())?.stage ?? null;
  }

  override iconAvailable(id: number): boolean {
    const icon = this.ensureIcons()[id];
    return !!icon && !icon.classList.contains('griser') && this.steam.iconAvailable(id);
  }

  override get gameBlocker(): string | undefined {
    if (document.querySelector('.pause #lock-pause')) return '游戏已暂停，请在游戏中继续';
    if (document.querySelector('.mode-random')) return '请先退出游戏的随机模式';
    if (document.querySelector('.mode-watch, .mode-replay')) return '请先退出游戏回放';
    if (document.querySelector('#cnt-record.fadeIn')) return '请先结束游戏内录制';
    if (document.querySelector('#box-bt.open')) return '请收起游戏顶部菜单';
    if (this.isBonusPlaying()) return '请等待 Bonus 播放结束';
    if (document.querySelector('#lock-all.show')) return '请等待游戏过场结束';
    // Bridge 已尝试保持游戏页面渲染。仍处于隐藏状态时，定时器和退场动画可能停滞。
    if (document.hidden) return '游戏后台渲染未生效，请重连 Bridge 或暂时露出游戏窗口';
    return undefined;
  }

  override readGame() {
    const slots = this.ensureSlots();
    const game = this.steam.read(slots);
    if (!game) return null;
    this.clock.setExpectedDuration(game.loopSec);
    game.ready &&= !this.gameBlocker && this.ensureIcons().length === ICON_COUNT &&
      slots.every(slot => {
        const { x, y } = rectCenter(slot);
        return isVisible(slot) && slot.contains(document.elementFromPoint(x, y));
      });
    return game;
  }

  private submit(ops: InputOp[]): boolean {
    const blocked = this.gameBlocker;
    if (blocked || !this.emitInput(ops)) {
      this.markError(blocked ?? 'Bridge 未连接', ops[0]?.source ?? 'input');
      return false;
    }
    return true;
  }

  private control(slotIndex: number, name: 'mute' | 'solo' | 'delete'): InputOp | null {
    const button = this.ensureSlots()[slotIndex]?.querySelector('.icon-game-bt-' + name);
    if (!button) {
      this.markError('找不到控制按钮', name + ' S' + slotIndex);
      return null;
    }
    return { kind: 'click', point: rectCenter(button), source: name + ' S' + slotIndex };
  }

  equipIcon(slotIndex: number, iconId: number, delayMs = 0): void {
    const slot = this.ensureSlots()[slotIndex];
    const handle = this.ensureIcons()[iconId]?.querySelector('.hitzone');
    const current = this.stageOf(slotIndex);
    if (!slot || !handle || !current) {
      this.markError(`slot=${slotIndex} icon=${iconId} 元素缺失`, 'equipIcon');
      return;
    }
    if (current.iconId === iconId) return;
    const ops: InputOp[] = [];
    if (current.iconId !== null) {
      const remove = this.control(slotIndex, 'delete');
      if (!remove) return;
      ops.push(remove);
      delayMs = Math.max(delayMs, STEAM_EXIT_MS);
    }
    const r = slot.getBoundingClientRect();
    const to = { x: r.left + r.width / 2, y: r.top + r.height * 0.3 };
    ops.push({ kind: 'drag', from: rectCenter(handle), to, delayMs, source: `equip S${slotIndex} #${iconId}` });
    if (!this.submit(ops)) return;
    Object.assign(current, { iconId, muted: false, solo: false });
    this.armBonusWatch();
  }

  clearSlot(slotIndex: number): void {
    const stage = this.stageOf(slotIndex);
    if (!stage || stage.iconId === null) return;
    const op = this.control(slotIndex, 'delete');
    if (op && this.submit([op])) Object.assign(stage, { iconId: null, muted: false, solo: false });
  }

  setMute(slotIndex: number, muted: boolean): void {
    const stage = this.stageOf(slotIndex);
    if (!stage || stage.iconId === null || stage.muted === muted) return;
    const op = this.control(slotIndex, 'mute');
    if (op && this.submit([op])) stage.muted = muted;
  }

  setSolo(slotIndex: number, solo: boolean): void {
    const stage = this.stageOf(slotIndex);
    if (!stage || stage.iconId === null || stage.solo === solo) return;
    const op = this.control(slotIndex, 'solo');
    if (!op || !this.submit([op])) return;
    // V1 原生独奏关闭时会解除全场静音。后续按作品掩码补回需要的静音。
    for (const other of this.tracked) {
      if (other.iconId === null) continue;
      other.solo = solo && other === stage;
      other.muted = solo && other !== stage;
    }
  }

  private clickElement(el: Element, source: string): boolean {
    return this.submit([{ kind: 'click', point: rectCenter(el), source }]);
  }

  private armBonusWatch(): void {
    if (!this.config.autoBonus) return;
    // 窗口必须盖住「最后一个音色就位 → 按钮开始弹跳」的延迟：实测这一步可能跨
    // 一整个循环（8s），2.5s 的旧窗口会刚好错过，表现就是「bonus 弹了但没人点」。
    this.bonusWatchUntil = Math.max(this.bonusWatchUntil, Date.now() + BONUS_WATCH_MS);
    if (this.bonusTimer !== null) return;
    const poll = (): void => {
      this.bonusTimer = null;
      if (!this.config.autoBonus) return;
      const button = document.querySelector('.bt-bonus.bounce');
      if (button instanceof HTMLElement) {
        if (Date.now() - this.bonusClickedAt > 3000) {
          this.bonusClickedAt = Date.now();
          // 点完就收工：游戏开始播动画后按钮不再弹跳，继续轮询只会重复点击。
          this.bonusWatchUntil = 0;
          this.log('success', `游戏提示 bonus 可播，已自动点击 ${button.id || 'bonus'}`);
          this.clickElement(button, 'bonus');
        }
        return;
      }
      if (Date.now() < this.bonusWatchUntil) {
        this.bonusTimer = window.setTimeout(poll, BONUS_POLL_MS);
      }
    };
    this.bonusTimer = window.setTimeout(poll, BONUS_POLL_MS);
  }

  override setAutoBonus(enabled: boolean): void {
    super.setAutoBonus(enabled);
    if (!enabled) {
      if (this.bonusTimer !== null) window.clearTimeout(this.bonusTimer);
      this.bonusTimer = null;
      this.bonusWatchUntil = 0;
    }
  }

  override dispose(): void {
    this.setAutoBonus(false);
    super.dispose();
  }

  /** 触发游戏 bonus（如 Santa）：点击游戏里的 bonus 按钮（弹跳态优先） */
  override triggerBonus(): boolean {
    const button = document.querySelector('.bt-bonus.bounce') ?? document.querySelector('.bt-bonus.found.inprogress');
    if (!(button instanceof HTMLElement)) {
      this.log('warn', '当前舞台没有就绪的 bonus 按钮');
      return false;
    }
    const { x, y } = rectCenter(button);
    return button.contains(document.elementFromPoint(x, y)) && this.clickElement(button, 'bonus');
  }

  /** 是否正在播放 bonus 动画（.video.show） */
  override isBonusPlaying(): boolean {
    return !!document.querySelector('.video.show');
  }

  protected override probeDetails(): {
    slots: ProbeReport['slots'];
    icons: ProbeReport['icons'];
  } {
    const slotEls = this.ensureSlots();
    const iconEls = this.ensureIcons();
    return {
      slots: slotEls.map((el, index) => ({ index, selector: cssPath(el), label: describe(el) })),
      icons: iconEls.map((el, index) => ({ index, selector: cssPath(el), label: describe(el) })),
    };
  }
}
