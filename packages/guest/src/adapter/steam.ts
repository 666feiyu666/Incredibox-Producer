import { ICON_COUNT, SLOT_COUNT, type StageSnapshot } from '@ic/shared';

// Steam 的全局变量名会随构建变化。只读取与当前 DOM 一一对应的角色，不调用游戏控制方法。
interface Polo {
  id: number;
  getDiv(): ArrayLike<HTMLElement>;
  getPicto(): { id: number } | null;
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

  read(slots: HTMLElement[]) {
    if (slots.length !== SLOT_COUNT) return null;
    try {
      if (!isCast(this.cast, slots) || !isMix(this.mix)) {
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
        const iconId = polo.getPicto()?.id ?? null;
        if (iconId !== null && (!Number.isInteger(iconId) || iconId < 0 || iconId >= ICON_COUNT)) return null;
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
