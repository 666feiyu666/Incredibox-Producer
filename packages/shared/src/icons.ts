import { ICON_COUNT } from './types.ts';

export interface IconMeta {
  id: number;
  /** 分组 */
  group: IconGroup;
  /** 展示名（音色名，非游戏原始素材名） */
  name: string;
  /** 调色板色值（Tailwind 无法覆盖全部场景，直接给 hex） */
  color: string;
}

export type IconGroup = 'beats' | 'effects' | 'melodies' | 'voices';

const ICON_GROUPS: Array<{ id: IconGroup; label: string; hint: string }> = [
  { id: 'beats', label: 'Beats', hint: '节奏骨架' },
  { id: 'effects', label: 'Effects', hint: '音效点缀' },
  { id: 'melodies', label: 'Melodies', hint: '旋律 / 和声' },
  { id: 'voices', label: 'Voices', hint: '人声切片' },
];

const BEATS = ['Kick', 'Snare', 'Hat', 'Perc', 'Tom'];
const EFFECTS = ['Scratch', 'Horn', 'Riser', 'Sweep', 'Zap'];
const MELODIES = ['Bass', 'Pluck', 'Bell', 'Synth', 'Organ'];
const VOICES = ['Vox Ah', 'Vox Eh', 'Vox Oh', 'Chant', 'Shout'];

const BEAT_COLORS = ['#f97316', '#fb7185', '#f59e0b', '#ea580c', '#fbbf24'];
const EFFECT_COLORS = ['#a855f7', '#8b5cf6', '#c084fc', '#7c3aed', '#d8b4fe'];
const MELODY_COLORS = ['#22d3ee', '#06b6d4', '#38bdf8', '#0ea5e9', '#67e8f9'];
const VOICE_COLORS = ['#34d399', '#10b981', '#4ade80', '#059669', '#86efac'];

function build(): IconMeta[] {
  const out: IconMeta[] = [];
  const push = (group: IconGroup, names: string[], colors: string[], base: number) => {
    names.forEach((name, i) => {
      out.push({ id: base + i, group, name, color: colors[i % colors.length] ?? '#94a3b8' });
    });
  };
  push('beats', BEATS, BEAT_COLORS, 0);
  push('effects', EFFECTS, EFFECT_COLORS, 5);
  push('melodies', MELODIES, MELODY_COLORS, 10);
  push('voices', VOICES, VOICE_COLORS, 15);
  return out;
}

export const ICONS: IconMeta[] = build();

if (ICONS.length !== ICON_COUNT) {
  throw new Error(`图标目录数量必须是 ${ICON_COUNT}，当前 ${ICONS.length}`);
}

const ICON_INDEX = new Map<number, IconMeta>(ICONS.map((i) => [i.id, i]));

export function iconMeta(id: number | null | undefined): IconMeta | null {
  if (id === null || id === undefined) return null;
  return ICON_INDEX.get(id) ?? null;
}

/** 分组显示名（Beats / Effects / Melodies / Voices） */
function iconGroupLabel(group: IconGroup): string {
  return ICON_GROUPS.find((g) => g.id === group)?.label ?? group;
}

/**
 * 可追溯的音色标识（editor.md「编辑操作」）：`Melodies #10`。
 *
 * 各版本的真实音色名尚未逐一核实，所以 v2 编辑器只用「分组 + 编号」，
 * 不把通用的 Bass / Bell 之类的名字当成某个版本里的真实声音名称。
 */
export function iconDisplayLabel(iconId: number | null | undefined): string {
  const meta = iconMeta(iconId);
  if (!meta) return iconId === null || iconId === undefined ? '空' : `#${iconId}`;
  return `${iconGroupLabel(meta.group)} #${meta.id}`;
}

export interface VersionPreset {
  id: string;
  label: string;
  beatsPerBar: number;
}

/** 版本名与编号按官方列表 https://www.incredibox.com/app ，拍数仅用于编辑器刻度。 */
export const VERSION_PRESETS: VersionPreset[] = [
  { id: 'V1_Alpha', label: 'V1 Alpha', beatsPerBar: 8 },
  { id: 'V2_LittleMiss', label: 'V2 Little Miss', beatsPerBar: 8 },
  { id: 'V3_Sunrise', label: 'V3 Sunrise', beatsPerBar: 8 },
  { id: 'V4_TheLove', label: 'V4 The Love', beatsPerBar: 8 },
  { id: 'V5_Brazil', label: 'V5 Brazil', beatsPerBar: 8 },
  { id: 'V6_Alive', label: 'V6 Alive', beatsPerBar: 8 },
  { id: 'V7_Jeevan', label: 'V7 Jeevan', beatsPerBar: 8 },
  { id: 'V8_Dystopia', label: 'V8 Dystopia', beatsPerBar: 8 },
  { id: 'V9_Wekiddy', label: 'V9 Wekiddy', beatsPerBar: 16 },
  { id: 'SIM_Test', label: '模拟器测试曲目', beatsPerBar: 8 },
];

export function gameVersionPreset(version: number): VersionPreset | undefined {
  return VERSION_PRESETS.find((preset) => preset.id.startsWith(`V${version}_`));
}

/**
 * 一个循环的拍数基准：编辑时间轴把「1 循环 = 1 小节」划分为 `beatsPerBar` 拍。
 * 未知版本回退 8 拍（不猜拍号，仅作时间轴刻度）。
 */
export function beatsPerCycleFor(versionId: string): number {
  return VERSION_PRESETS.find((preset) => preset.id === versionId)?.beatsPerBar ?? 8;
}
