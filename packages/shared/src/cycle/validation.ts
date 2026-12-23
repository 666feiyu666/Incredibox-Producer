import { ICON_COUNT, SLOT_COUNT } from '../types.ts';
import {
  MAX_CLIP_REPEAT, MAX_TOTAL_CYCLES, slotOf, totalCycleCount, type CycleClip, type CycleComposition, type ValidationIssue,
} from './model.ts';
import { isValidRange, rangeOverlap } from './time.ts';

export interface ValidateOptions {
  /** 正式播放/录制时把「参考时长未确认」也算作阻塞 */
  requireConfirmedTiming?: boolean;
}

function issue(
  severity: ValidationIssue['severity'],
  code: string,
  message: string,
  extra: Partial<ValidationIssue> = {},
): ValidationIssue {
  return { severity, code, message, ...extra };
}

/**
 * 严格校验：不做任何修正。`normalizeClip` 只负责排序与合并，其余问题全部作为 issue 上报。
 */
export function validateComposition(
  project: CycleComposition,
  options: ValidateOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (project.schemaVersion !== 2) {
    issues.push(issue('error', 'schema-version', `schemaVersion 必须是 2，当前 ${String(project.schemaVersion)}`));
  }
  if (typeof project.title !== 'string' || project.title.trim() === '') {
    issues.push(issue('warning', 'title-empty', '作品标题为空'));
  }
  if (typeof project.versionId !== 'string' || project.versionId === '') {
    issues.push(issue('error', 'version-missing', '作品必须固定一个 Incredibox 版本'));
  }

  const timing = project.timing;
  if (timing === null || typeof timing !== 'object') {
    issues.push(issue('error', 'timing-missing', '缺少 timing 参考时钟信息'));
  } else {
    if (timing.referenceDurationSec !== null) {
      if (typeof timing.referenceDurationSec !== 'number' || !(timing.referenceDurationSec > 0)) {
        issues.push(issue('error', 'timing-value', '参考循环时长必须是正数或 null'));
      }
    }
    if (timing.confirmed && timing.referenceDurationSec === null) {
      issues.push(issue('error', 'timing-confirmed-without-value', '已确认的时钟必须有参考循环时长'));
    }
    if (!timing.confirmed) {
      issues.push(
        issue(
          options.requireConfirmedTiming ? 'error' : 'warning',
          'timing-unconfirmed',
          timing.referenceDurationSec === null
            ? '循环时长未知：只能按 0–100% 相对位置编辑，禁用秒数输入与正式演奏'
            : `循环时长 ${timing.referenceDurationSec}s 尚未确认（来源 ${timing.source}），正式演奏前需校准`,
        ),
      );
    }
  }

  if (!Array.isArray(project.clips)) {
    issues.push(issue('error', 'clips-missing', 'clips 必须是数组（它就是排列）'));
    return issues;
  }
  if (project.clips.length === 0) {
    issues.push(issue('warning', 'clips-empty', '作品还没有任何片段：可以保存，但无法播放'));
  }

  const clipIds = new Set<string>();
  for (const clip of project.clips) {
    if (typeof clip.id !== 'string' || clip.id === '') {
      issues.push(issue('error', 'clip-id', '片段缺少稳定 ID'));
    } else if (clipIds.has(clip.id)) {
      issues.push(issue('error', 'clip-id-duplicate', `片段 ID 重复：${clip.id}`, { clipId: clip.id }));
    } else {
      clipIds.add(clip.id);
    }
    issues.push(...validateClip(clip));
  }

  const cycles = totalCycleCount(project);
  if (cycles > MAX_TOTAL_CYCLES) {
    issues.push(
      issue('error', 'cycles-overflow', `展开后共 ${cycles} 轮，超过上限 ${MAX_TOTAL_CYCLES} 轮`, {}),
    );
  }

  return issues;
}

export function validateClip(clip: CycleClip): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const at = (extra: Partial<ValidationIssue>) => ({ clipId: clip.id, ...extra });

  if (typeof clip.name !== 'string' || clip.name.trim() === '') {
    issues.push(issue('warning', 'clip-name', '片段名称为空', at({})));
  }
  if (!Number.isInteger(clip.repeat) || clip.repeat < 1 || clip.repeat > MAX_CLIP_REPEAT) {
    issues.push(
      issue('error', 'clip-repeat', `重复轮数必须是 1–${MAX_CLIP_REPEAT} 的整数，当前 ${String(clip.repeat)}`, at({})),
    );
  }
  if (!Array.isArray(clip.slots) || clip.slots.length !== SLOT_COUNT) {
    issues.push(issue('error', 'slot-count', `片段必须包含 ${SLOT_COUNT} 个槽位`, at({})));
    return issues;
  }

  const seen = new Set<number>();
  const icons = new Map<number, number>();
  for (const slot of clip.slots) {
    if (!Number.isInteger(slot.slotIndex) || slot.slotIndex < 0 || slot.slotIndex >= SLOT_COUNT) {
      issues.push(issue('error', 'slot-index', `非法槽位编号 ${String(slot.slotIndex)}`, at({})));
      continue;
    }
    if (seen.has(slot.slotIndex)) {
      issues.push(issue('error', 'slot-duplicate', `槽位 ${slot.slotIndex} 重复`, at({ slotIndex: slot.slotIndex })));
      continue;
    }
    seen.add(slot.slotIndex);

    const mode = slot.mode;
    const iconId = slot.iconId;
    if (mode !== 'hold' && mode !== 'set' && mode !== 'clear') {
      issues.push(
        issue('error', 'slot-mode', `槽位 ${slot.slotIndex} 的取值方式 ${String(mode)} 非法`, at({ slotIndex: slot.slotIndex })),
      );
      continue;
    }
    if (mode === 'set') {
      if (iconId === null) {
        issues.push(
          issue('error', 'slot-icon-missing', `槽位 ${slot.slotIndex} 指定了音色但没有 iconId`, at({ slotIndex: slot.slotIndex })),
        );
      } else if (!Number.isInteger(iconId) || iconId < 0 || iconId >= ICON_COUNT) {
        issues.push(
          issue('error', 'icon-range', `槽位 ${slot.slotIndex} 的音色编号 ${String(iconId)} 越界`, at({ slotIndex: slot.slotIndex })),
        );
      } else if (icons.has(iconId)) {
        // MVP 限制：同一个 iconId 同时只能配置到一个槽位（仅对静态可判的 set 成立）
        issues.push(
          issue(
            'error',
            'icon-duplicate',
            `音色 #${iconId} 已配置在槽位 ${icons.get(iconId)}，同一片段内不能重复使用`,
            at({ slotIndex: slot.slotIndex }),
          ),
        );
      } else {
        icons.set(iconId, slot.slotIndex);
      }
    } else if (iconId !== null) {
      issues.push(
        issue(
          'error',
          'slot-icon-ignored',
          `槽位 ${slot.slotIndex} 是「${mode === 'hold' ? '沿用' : '撤下'}」，不应带 iconId`,
          at({ slotIndex: slot.slotIndex }),
        ),
      );
    }

    if (!Array.isArray(slot.muteRanges)) {
      issues.push(issue('error', 'mute-ranges-missing', `槽位 ${slot.slotIndex} 缺少 muteRanges`, at({ slotIndex: slot.slotIndex })));
    } else if (mode === 'clear' && slot.muteRanges.length > 0) {
      issues.push(
        issue('error', 'mute-on-empty', `槽位 ${slot.slotIndex} 是「撤下」，不能带静音区间`, at({ slotIndex: slot.slotIndex })),
      );
    } else {
      let previousEnd = -1;
      for (const range of slot.muteRanges) {
        if (!isValidRange(range)) {
          issues.push(
            issue(
              'error',
              'range-bounds',
              `槽位 ${slot.slotIndex} 的静音区间 [${String(range.start)},${String(range.end)}) 非法`,
              at({ slotIndex: slot.slotIndex, at: Number.isFinite(range.start) ? range.start : 0 }),
            ),
          );
          continue;
        }
        if (range.start < previousEnd) {
          issues.push(
            issue('warning', 'range-overlap', `槽位 ${slot.slotIndex} 的静音区间重叠或未合并`, at({ slotIndex: slot.slotIndex, at: range.start })),
          );
        }
        previousEnd = Math.max(previousEnd, range.end);
      }
    }
  }

  if (seen.size !== SLOT_COUNT) {
    const missing = Array.from({ length: SLOT_COUNT }, (_, i) => i).filter((i) => !seen.has(i));
    issues.push(issue('error', 'slot-missing', `缺少槽位 ${missing.join(', ')}`, at({})));
  }

  if (!Array.isArray(clip.soloRanges)) {
    issues.push(issue('error', 'solo-missing', '缺少 soloRanges', at({})));
    return issues;
  }

  for (const range of clip.soloRanges) {
    if (!isValidRange(range)) {
      issues.push(
        issue('error', 'solo-bounds', `独奏区间 [${String(range.start)},${String(range.end)}) 非法`, at({ at: Number.isFinite(range.start) ? range.start : 0 })),
      );
      continue;
    }
    const target = slotOf(clip, range.slotIndex);
    if (!target || target.mode === 'clear') {
      issues.push(
        issue('error', 'solo-target-empty', `独奏指向空槽位 ${String(range.slotIndex)}`, at({ slotIndex: range.slotIndex, at: range.start })),
      );
      continue;
    }
    for (const other of clip.soloRanges) {
      if (other === range) continue;
      if (!isValidRange(other)) continue;
      const overlap = rangeOverlap(range, other);
      if (overlap) {
        issues.push(
          issue(
            'error',
            'solo-overlap',
            other.slotIndex === range.slotIndex
              ? `独奏目标 ${range.slotIndex} 区间重叠 [${overlap.start},${overlap.end})（应合并）`
              : `独奏目标冲突：槽位 ${range.slotIndex} 与 ${other.slotIndex} 在 [${overlap.start},${overlap.end}) 重叠`,
            at({ slotIndex: range.slotIndex, at: overlap.start }),
          ),
        );
      }
    }
    // 独奏目标自身被静音 → 会变成全场静音
    for (const mute of target.muteRanges) {
      if (!isValidRange(mute)) continue;
      const overlap = rangeOverlap(range, mute);
      if (overlap) {
        issues.push(
          issue(
            'warning',
            'solo-all-muted',
            `槽位 ${range.slotIndex} 在独奏区间 [${overlap.start},${overlap.end}) 内自身被静音，结果会是全场静音`,
            at({ slotIndex: range.slotIndex, at: overlap.start }),
          ),
        );
      }
    }
  }

  return issues;
}

export function blockingIssues(issues: ValidationIssue[]): ValidationIssue[] {
  return issues.filter((i) => i.severity === 'error');
}

export function describeIssueLocation(issue: ValidationIssue, project: CycleComposition): string {
  const parts: string[] = [];
  if (issue.clipId) {
    const index = project.clips.findIndex(clip => clip.id === issue.clipId);
    const clip = project.clips[index];
    parts.push(index >= 0 ? `片段 ${index + 1}${clip ? `「${clip.name}」` : ''}` : `片段 ${issue.clipId}`);
  }
  if (issue.repeatIndex !== undefined) parts.push(`第 ${issue.repeatIndex + 1} 轮`);
  if (issue.slotIndex !== undefined) parts.push(`槽位 ${issue.slotIndex + 1}`);
  if (issue.at !== undefined) parts.push(`位置 ${issue.at}/1000`);
  return parts.join(' · ');
}
