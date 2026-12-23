/** 作品领域的公共入口。内部模块按依赖方向直接引用，避免回引入口。 */
export {
  CYCLE_UNITS, MAX_CLIP_REPEAT, MAX_TOTAL_CYCLES, DEFAULT_SNAP_SEC,
  type CycleRange, type CycleSlotMode, type CycleSlot, type SoloRange,
  type CycleClip, type TimingSource, type TimingInfo, type CycleComposition,
  type ValidationIssue, type DesiredSlotState, type DesiredStage, newClipId,
  emptySlot, emptyClip, emptyComposition, cloneSlot,
  cloneClip, cloneComposition, clipById, slotOf,
  totalCycleCount, compositionDurationSec,
} from './cycle/model.ts';
export * from './cycle/time.ts';
export * from './cycle/stage.ts';
export * from './cycle/normalize.ts';
export * from './cycle/validation.ts';
