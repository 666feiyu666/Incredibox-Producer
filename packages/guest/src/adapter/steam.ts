import { ICON_COUNT, SLOT_COUNT, type StageSnapshot } from '@ic/shared';

// Steam 的全局变量名会随构建变化。只读取与当前 DOM 一一对应的角色，不调用游戏控制方法。
interface Picto {
  id: number;
  used?: boolean;
  locked?: boolean;
}

interface Polo {
  id: number;
  getDiv(): ArrayLike<HTMLElement>;
  getPicto(): Picto | null;
  getMute(): boolean;
  getSolo(): boolean;
  getDeleting(): boolean;
  getPlaying(): boolean;
  getEnabled(): boolean;
}

interface Mix {
  version: number | string;
  looptime: number | string;
  animearray: unknown[];
}

function isMix(value: unknown): value is Mix {
  const mix = value as Mix;
  return !!mix && Number.isInteger(Number(mix.version)) && Number(mix.version) > 0 &&
    Number.isFinite(Number(mix.looptime)) && Number(mix.looptime) > 0 && mix.animearray?.length === ICON_COUNT;
}

function isCast(value: unknown, slots: HTMLElement[]): value is Polo[] {
  return Array.isArray(value) && value.length === SLOT_COUNT && slots.length === SLOT_COUNT &&
    slots.every((slot, i) => {
      const p = value[i];
      return p?.id === i && typeof p.getPicto === 'function' && typeof p.getMute === 'function' &&
        typeof p.getSolo === 'function' && typeof p.getDeleting === 'function' &&
        typeof p.getPlaying === 'function' && typeof p.getEnabled === 'function' && p.getDiv?.()?.[0] === slot;
    });
}

export class SteamStage {
  private cast?: Polo[];
  private mix?: Mix;
  // V1 的角色引用先清空，图标对象在回位动画结束后才解除 used。
  private icons = new Map<number, Picto>();

  iconAvailable(id: number): boolean {
    const icon = this.icons.get(id);
    return !icon?.used && !icon?.locked;
  }

  read(slots: HTMLElement[]) {
    if (slots.length !== SLOT_COUNT) return null;
    try {
      if (!isCast(this.cast, slots) || !isMix(this.mix)) {
        this.icons.clear();
        const values = Object.keys(window).map(key => Object.getOwnPropertyDescriptor(window, key)?.value);
        this.cast = values.find(value => isCast(value, slots));
        this.mix = values.find(isMix);
      }
      if (!this.cast || !this.mix) return null;
      const stage: StageSnapshot = [];
      let ready = true;
      let playing = true;
      let controlsReady = true;
      for (const polo of this.cast) {
        const picto = polo.getPicto();
        const iconId = picto?.id ?? null;
        if (iconId !== null && (!Number.isInteger(iconId) || iconId < 0 || iconId >= ICON_COUNT)) return null;
        if (picto) this.icons.set(picto.id, picto);
        if (iconId !== null && !polo.getEnabled()) controlsReady = false;
        if (polo.getDeleting()) ready = false;
        if (iconId !== null && !polo.getPlaying()) playing = false;
        stage.push({ slotIndex: polo.id, iconId, muted: polo.getMute(), solo: polo.getSolo() });
      }
      return { stage, ready, playing, controlsReady, version: Number(this.mix.version), loopSec: Number(this.mix.looptime) / 1000 };
    } catch {
      this.cast = undefined;
      return null;
    }
  }
}
