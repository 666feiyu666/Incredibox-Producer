import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_DEVICE_CAPABILITIES,
  SIM_CAPABILITIES,
  VERSION_PRESETS,
  addClip,
  beatsPerCycleFor,
  blockingIssues,
  cloneComposition,
  compileComposition,
  compositionDurationSec,
  describeIssueLocation,
  duplicateClip,
  durationMismatch,
  expandClipRepeats,
  gameVersionPreset,
  moveClipById,
  planExecution,
  removeClip,
  setClipBonus,
  setClipName,
  setClipRepeat,
  setSlotMode,
  setSlotMuteRanges,
  setSoloRanges,
  setTitle,
  setVersionId,
  totalCycleCount,
  type CompositionPlayMode,
  type CycleComposition,
  type CycleRange,
  type CycleSlotMode,
  type GuestInfo,
  type SoloRange,
  type RuntimeOptions,
  type ValidationIssue,
} from '@ic/shared';
import { LogPanel, ProbePanel, ProjectsPanel, Settings, SidePanel, type SideTab } from '../components/SidePanel.tsx';
import {
  ConflictPanel,
  EmptyLibraryPanel,
  LibraryImportDialog,
  LibraryLoadingPanel,
  LibraryUnavailablePanel,
  saveStateLabel,
  saveStateTone,
} from '../components/ProjectStatus.tsx';
import { Arrangement } from '../components/Arrangement.tsx';
import { CycleEditor, type EditorTool } from '../components/CycleEditor.tsx';
import { Badge, Button, NumberInput, Panel, Select, TextInput, cx } from '../components/ui.tsx';
import { useCycleProject } from './useCycleProject.ts';
import type { BridgeApi } from './useBridge.ts';

let runSeq = 0;
function nextRunId(): string {
  runSeq += 1;
  return `run${Date.now().toString(36)}${runSeq.toString(36)}`;
}

/** 版本切换后旧音源仍可能留在时钟中。手动覆盖值不能作为实测值写回作品。 */
function gameDuration(guest: GuestInfo | null): number | null {
  if (!guest) return null;
  const metadata = guest.gameLoopSec && guest.gameLoopSec > 0 ? guest.gameLoopSec : null;
  const measured = guest.clockSource === 'hook' || guest.clockSource === 'game';
  if (measured && guest.loopDuration > 0 && !durationMismatch(metadata, guest.loopDuration)) {
    return guest.loopDuration;
  }
  return metadata;
}

function IssueList({ issues, project }: { issues: ValidationIssue[]; project: CycleComposition }) {
  if (issues.length === 0) {
    return <div className="px-3 py-2 text-[11px] text-emerald-400/80">没有发现问题</div>;
  }
  return (
    <div className="space-y-1 p-2">
      {issues.map((issue, index) => {
        const location = describeIssueLocation(issue, project);
        return (
          <div
            key={`${issue.code}-${index}`}
            className={cx(
              'rounded-md border px-2 py-1.5 text-[10.5px] leading-relaxed',
              issue.severity === 'error'
                ? 'border-rose-900/70 bg-rose-950/40 text-rose-200'
                : 'border-amber-900/60 bg-amber-950/30 text-amber-200',
            )}
          >
            <div className="mb-0.5 flex items-center gap-1.5">
              <Badge tone={issue.severity === 'error' ? 'rose' : 'amber'}>
                {issue.severity === 'error' ? '阻塞' : '提示'}
              </Badge>
              <code className="text-[9.5px] text-slate-500">{issue.code}</code>
              {location && <span className="truncate text-[9.5px] text-slate-400">{location}</span>}
            </div>
            {issue.message}
          </div>
        );
      })}
    </div>
  );
}

export function CycleWorkspace({
  bridge,
  options,
  onOptions,
}: {
  bridge: BridgeApi;
  options: RuntimeOptions;
  onOptions: (patch: Partial<RuntimeOptions>) => void;
}) {
  const store = useCycleProject(bridge.libraryEvent);
  const { project } = store;

  // Bridge 重连后若项目库仍不可用，自动重试一次读取（不必手动点重试）
  const wasConnectedRef = useRef(false);
  useEffect(() => {
    if (bridge.connected && !wasConnectedRef.current && store.loadState !== 'ready') {
      void store.retryLoad();
    }
    wasConnectedRef.current = bridge.connected;
  }, [bridge.connected, store.loadState, store.retryLoad]);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [tool, setTool] = useState<EditorTool>('select');
  const [snap, setSnap] = useState(true);
  const [tab, setTab] = useState<SideTab>('projects');
  const [banner, setBanner] = useState<{ tone: 'cyan' | 'rose' | 'amber'; text: string } | null>(null);
  const [durationInput, setDurationInput] = useState<string>('');
  const playingSnapshot = useRef<string | null>(null);

  const durationSec = project.timing.confirmed ? project.timing.referenceDurationSec : null;
  const guest = bridge.guest;
  const game = guest?.gameVersion ? gameVersionPreset(guest.gameVersion) : undefined;
  const preset = VERSION_PRESETS.find((item) => item.id === project.versionId);
  const real = guest?.adapterKind === 'dom';
  const targetVersion = Number(preset?.id.match(/^V(\d+)_/)?.[1]);
  const version = bridge.version;
  const switching = version?.phase === 'selecting' || version?.phase === 'opening' || version?.phase === 'loading';
  const showSwitch = real && preset && targetVersion > 0 && game?.id !== preset.id;
  const measuredSec = real && (!guest.gameReady || game?.id !== project.versionId) ? null : gameDuration(guest);
  const mismatched = durationMismatch(durationSec, measuredSec);
  const createProject = () => store.createProject(game?.id);

  useEffect(() => {
    if (version?.phase === 'error') {
      setBanner({ tone: 'rose', text: `切换到 V${version.versionIndex + 1} 失败，${version.message ?? '请检查游戏窗口'}` });
    } else if (version?.phase === 'ready') {
      setBanner({ tone: 'cyan', text: `游戏已切到 V${version.versionIndex + 1}` });
    }
  }, [version]);

  const selectedClip = useMemo(() => {
    const byId = project.clips.find((clip) => clip.id === selectedClipId);
    return byId ?? project.clips[0] ?? null;
  }, [project, selectedClipId]);

  useEffect(() => {
    if (project.clips.length > 0 && !project.clips.some((clip) => clip.id === selectedClipId)) {
      setSelectedClipId(project.clips[0]!.id);
    }
  }, [project, selectedClipId]);

  useEffect(() => {
    setDurationInput(project.timing.referenceDurationSec?.toString() ?? '');
  }, [store.currentProjectId, project.versionId, project.timing.referenceDurationSec]);

  const plan = useMemo(() => compileComposition(project), [project]);
  const validation = plan.issues;
  const capabilities = bridge.guest?.adapterKind === 'sim' ? SIM_CAPABILITIES : DEFAULT_DEVICE_CAPABILITIES;

  const { arrangeExecution, issues } = useMemo(() => {
    const common = { equipLeadBeats: options.equipLeadBeats };
    const startCycle = plan.cycles.findIndex((cycle) => cycle.occurrence.clipId === selectedClip?.id);
    const arrangeExecution = planExecution(plan, capabilities, common);
    const fromSelection = startCycle > 0
      ? planExecution(plan, capabilities, { ...common, startCycle })
      : arrangeExecution;
    const single = compileComposition(project, { clipId: selectedClip?.id, maxCycles: 1 });
    return {
      arrangeExecution,
      issues: {
        full: blockingIssues(arrangeExecution.issues)[0]?.message,
        arrange: blockingIssues(fromSelection.issues)[0]?.message,
        once: blockingIssues(planExecution(single, capabilities, common).issues)[0]?.message,
        loop: blockingIssues(planExecution(single, capabilities, { ...common, loop: true }).issues)[0]?.message,
      },
    };
  }, [plan, project, selectedClip, capabilities, options.equipLeadBeats]);

  const tick = bridge.tick;
  const waiting = tick?.mode === 'validating' || tick?.mode === 'preparing' || tick?.mode === 'waitingBoundary';
  const active = waiting || tick?.mode === 'playing';
  const stopping = tick?.mode === 'stopping';
  const stageBusy = active || switching || stopping;
  const cursor = tick?.cursor ?? null;
  const lastFailure = tick?.mode === 'error' ? blockingIssues(bridge.issues)[0]?.message : null;

  const problem = useMemo(() => {
    if (!preset) return `作品版本 ${project.versionId} 无法识别，请重新选择游戏版本`;
    if (!guest) return '游戏未连接，连接后才能试听或演奏';
    if (real) {
      if (!guest.gameReady || !game) return guest.gameBlocker ?? '请打开游戏的混音舞台，保持窗口可见并关闭遮罩';
      if (game.id !== preset.id) return `当前游戏为 ${game.label}，作品为 ${preset.label}，请统一版本`;
      if (guest.clockSource === 'override') return '请在校准面板将循环时长覆盖设为 0';
      if (mismatched) return `游戏循环为 ${measuredSec?.toFixed(3)}s，与作品时长不符，请重新采用`;
    }
    if (!selectedClip) return '请先添加片段';
    if (!project.timing.confirmed) return '请先在顶部采用循环时长';
    return null;
  }, [guest, real, game, preset, mismatched, measuredSec, project, selectedClip]);
  const storyBlocked = store.isEmpty || !store.canEdit;
  const playDisabled = storyBlocked || stageBusy || !!problem;
  const playbackNotice = problem ?? (lastFailure ? `上次播放失败 · ${lastFailure}` : null)
    ?? (issues.full ? `整曲播放受阻 · ${issues.full}` : null);

  const sendPlay = useCallback(
    (mode: CompositionPlayMode | 'full') => {
      if (playDisabled || issues[mode]) return;
      const snapshot = cloneComposition(store.project);
      const runId = nextRunId();
      playingSnapshot.current = JSON.stringify(snapshot);
      bridge.send({
        type: 'composition:play',
        runId,
        composition: snapshot,
        mode: mode === 'full' ? 'arrange' : mode,
        ...(mode !== 'full' && selectedClip ? { startClipId: selectedClip.id } : {}),
        options,
      });
    },
    [playDisabled, issues, bridge, options, selectedClip, store.project],
  );

  const stop = useCallback(() => {
    if (!active) return;
    bridge.send({ type: 'composition:stop', ...(cursor?.runId ? { runId: cursor.runId } : {}) });
    playingSnapshot.current = null;
  }, [active, bridge, cursor?.runId]);

  // ---- 编辑接线：每次调用 = 一次用户动作 = 一次撤销 ----
  const updateMutes = useCallback(
    (clipId: string, slotIndex: number, ranges: CycleRange[]) => {
      store.update((current) => setSlotMuteRanges(current, clipId, slotIndex, ranges).composition, `静音区间 S${slotIndex + 1}`);
    },
    [store],
  );

  const updateSolo = useCallback(
    (clipId: string, ranges: SoloRange[]) => {
      const result = setSoloRanges(store.project, clipId, ranges);
      if (!result.accepted) {
        setBanner({ tone: 'rose', text: result.issues[0]?.message ?? '独奏区间被拒绝' });
        return;
      }
      store.update((current) => {
        const applied = setSoloRanges(current, clipId, ranges);
        return applied.accepted ? applied.composition : current;
      }, '独奏区间');
    },
    [store],
  );

  const setIcon = useCallback(
    (clipId: string, slotIndex: number, mode: CycleSlotMode, iconId: number | null = null) => {
      const result = setSlotMode(store.project, clipId, slotIndex, mode, iconId);
      if (!result.accepted) {
        setBanner({ tone: 'rose', text: result.issues[0]?.message ?? '音色被拒绝' });
        return;
      }
      store.update((current) => {
        const applied = setSlotMode(current, clipId, slotIndex, mode, iconId);
        return applied.accepted ? applied.composition : current;
      }, mode === 'hold' ? `沿用 S${slotIndex + 1}` : mode === 'clear' ? `撤下 S${slotIndex + 1}` : `音色 S${slotIndex + 1}`);
    },
    [store],
  );

  const changeRepeat = useCallback(
    (clipId: string, repeat: number) => {
      const result = setClipRepeat(store.project, clipId, Math.round(repeat));
      if (!result.accepted) {
        setBanner({ tone: 'rose', text: result.issues[0]?.message ?? '重复轮数被拒绝' });
        return;
      }
      store.commit(result.composition, '重复轮数');
    },
    [store],
  );

  const dirtyWhilePlaying = useMemo(() => {
    if (!active || playingSnapshot.current === null) return false;
    return playingSnapshot.current !== JSON.stringify(project);
  }, [active, project]);

  // ---- 键盘 ----
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]')) return;
      const meta = event.ctrlKey || event.metaKey;
      if (meta && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) store.redo();
        else store.undo();
        return;
      }
      if (meta && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        store.redo();
        return;
      }
      if (event.code === 'Space') {
        if (meta || event.altKey || event.shiftKey) return;
        if (target instanceof Element && target.closest('button, [role="button"], a[href]')) return;
        event.preventDefault();
        if (event.repeat) return;
        if (active) stop();
        else if (selectedClip) sendPlay('arrange');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, selectedClip, sendPlay, stop, store]);

  const totalCycles = totalCycleCount(project);
  const totalSec = compositionDurationSec(project);

  const report = useCallback((result: { ok: boolean; message: string }) => {
    setBanner({ tone: result.ok ? 'cyan' : 'rose', text: result.message });
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 顶栏 */}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-slate-800 bg-slate-950/80 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="grid h-7 w-7 place-items-center rounded-lg bg-gradient-to-br from-cyan-400 to-fuchsia-500 text-[13px] font-black text-slate-950">
            IB
          </span>
          <div className="leading-tight">
            <div className="text-[11px] font-semibold tracking-[0.16em] text-cyan-300">循环片段编排</div>
            <div className="text-[10px] text-slate-500">一个片段 = 游戏自身的一轮循环</div>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <Select
            value={store.currentProjectId ?? ''}
            onChange={(event) => store.openProject(event.target.value)}
            className="max-w-[180px]"
            title="切换项目"
          >
            {store.projects.map((preset) => (
              <option key={preset.projectId} value={preset.projectId}>
                {preset.title || '未命名作品'}
              </option>
            ))}
            {store.currentProjectId === null && <option value="">（空）</option>}
          </Select>
          <Button variant="ghost" className="px-1.5 py-0.5 text-[10px]" title="新建项目" onClick={createProject}>
            ＋
          </Button>
          <Button
            variant="ghost"
            className="px-1.5 py-0.5 text-[10px]"
            title="复制当前项目"
            onClick={() => store.currentProjectId && store.duplicateProject(store.currentProjectId)}
          >
            ⎘
          </Button>
          <Button
            variant="ghost"
            className="px-1.5 py-0.5 text-[10px]"
            title="删除当前项目"
            onClick={() => store.currentProjectId && store.deleteProject(store.currentProjectId)}
          >
            ×
          </Button>
        </div>

        <TextInput
          value={project.title}
          onChange={(event) => store.update((p) => setTitle(p, event.target.value), '作品标题')}
          className="w-52"
          placeholder="作品名称"
        />
        <Select
          value={project.versionId}
          title="作品版本"
          onChange={(event) => {
            const versionId = event.target.value;
            store.update((p) => setVersionId(p, versionId), '游戏版本');
          }}
        >
          {!preset && <option value={project.versionId} disabled>{project.versionId}（请重新选择）</option>}
          {VERSION_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
        </Select>

        <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/60 px-2 py-1 text-[10.5px] text-slate-400">
          <span>单循环</span>
          {durationSec !== null ? (
            <span className="text-slate-200">{durationSec.toFixed(2)}s</span>
          ) : (
            <span className="text-amber-400">未确认（相对 0–100%）</span>
          )}
          <Badge tone={project.timing.confirmed ? 'cyan' : 'amber'}>{project.timing.source}</Badge>
          <NumberInput
            className="w-16 px-1 py-0.5 text-[10.5px]"
            value={durationInput}
            min={0.1}
            step="any"
            onChange={(event) => setDurationInput(event.target.value)}
            title="手动输入循环时长（秒）"
          />
          <Button
            variant="ghost"
            className="px-1.5 py-0.5 text-[10px]"
            onClick={() => {
              const value = Number(durationInput);
              if (!Number.isFinite(value) || value <= 0) {
                setBanner({ tone: 'rose', text: '循环时长必须是正数（秒）' });
                return;
              }
              store.adoptDuration(value, 'manual');
              setBanner({ tone: 'cyan', text: `已采用循环时长 ${value.toFixed(2)}s：区间相对位置保持不变` });
            }}
          >
            采用
          </Button>
          {!storyBlocked && measuredSec !== null && (durationSec === null || mismatched) && (
            <Button
              variant="active"
              className="px-1.5 py-0.5 text-[10px]"
              title="采用当前游戏的循环时长"
              onClick={() => {
                store.adoptDuration(measuredSec, 'measured');
                setBanner({ tone: 'cyan', text: `已采用游戏循环时长 ${measuredSec.toFixed(3)}s` });
              }}
            >
              采用游戏时长 {measuredSec.toFixed(3)}s
            </Button>
          )}
        </div>

        <div className="ml-auto flex items-center gap-2 text-[10.5px] text-slate-400">
          <Badge tone={saveStateTone(store.saveState)}>{saveStateLabel(store.saveState)}</Badge>
          <Badge tone={guest ? 'cyan' : 'rose'}>{guest ? `游戏 ${game?.label ?? guest.adapterKind}` : '未连接'}</Badge>
          <Badge tone={project.timing.confirmed ? 'slate' : 'amber'}>
            {totalCycles} 轮{totalSec !== null ? ` · ${totalSec.toFixed(1)}s` : ''}
          </Badge>
          <Button variant="ghost" onClick={store.exportJson} disabled={store.isEmpty}>
            ⇧ 导出
          </Button>
          <Button
            variant="ghost"
            onClick={async () => {
              const outcome = await store.importFromFile();
              setBanner({ tone: outcome.ok ? 'cyan' : 'rose', text: outcome.message });
            }}
          >
            ⇩ 导入
          </Button>
        </div>
      </header>

      {store.conflict && (
        <ConflictPanel
          conflict={store.conflict}
          draftDiff={store.draftDiff}
          onExportDraft={store.exportJson}
          onMerge={store.mergeDraftIntoLatest}
          onReload={store.reloadLatest}
          onResult={report}
        />
      )}

      {(store.saveError || store.draftError || store.availability || (store.saveState === 'draft' && !store.saveError) || banner) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 bg-slate-900/70 px-3 py-1.5 text-[11px]">
          {store.availability && store.canEdit && (
            <span className="flex items-center gap-2">
              <Badge tone="rose">项目库</Badge>
              <span className="text-rose-200">{store.availability.message}</span>
              <Button variant="ghost" onClick={store.retrySave}>
                重连
              </Button>
            </span>
          )}
          {store.draftError && (
            <span className="flex items-center gap-2">
              <Badge tone="rose">草稿</Badge>
              <span className="text-rose-200">{store.draftError}</span>
            </span>
          )}
          {store.saveState === 'draft' && !store.saveError && (
            <span className="flex items-center gap-2">
              <Badge tone="amber">草稿</Badge>
              <span className="text-slate-300">
                {store.draftAvailable
                  ? '编辑已保存在浏览器草稿，等目录回执后显示「已保存到项目目录」'
                  : '浏览器不支持 IndexedDB：草稿只在内存里，请及时导出备份'}
              </span>
            </span>
          )}
          {store.saveError && (
            <span className="flex items-center gap-2">
              <Badge tone="rose">保存</Badge>
              <span className="text-rose-200">{store.saveError}</span>
              <Button variant="ghost" onClick={store.retrySave}>
                重试
              </Button>
              <Button variant="ghost" onClick={store.exportJson}>
                导出当前作品
              </Button>
              <Button variant="ghost" onClick={store.exportLibrary}>
                导出整库
              </Button>
            </span>
          )}
          {banner && (
            <span className="flex items-center gap-2">
              <Badge tone={banner.tone}>{banner.tone === 'rose' ? '错误' : banner.tone === 'amber' ? '提示' : '完成'}</Badge>
              <span className="text-slate-300">{banner.text}</span>
              <Button variant="ghost" onClick={() => setBanner(null)}>
                关闭
              </Button>
            </span>
          )}
        </div>
      )}

      {/* 传输条：空库与读取失败时没有可播放的作品 */}
      {!storyBlocked && (
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 bg-slate-900/50 px-3 py-2">
        <Button
          variant="primary"
          disabled={playDisabled || !!issues.once}
          onClick={() => sendPlay('once')}
          title={problem ?? issues.once ?? '从循环起点试听一次（先静默推演前面的卡片，让「沿用」拿到正确基准）'}
        >
          ▶ 试听一次
        </Button>
        <Button
          disabled={playDisabled || !!issues.loop}
          onClick={() => sendPlay('loop')}
          title={problem ?? issues.loop ?? '无限重复本片段的一个循环（同样会先推演前面的卡片）'}
        >
          ↻ 循环试听
        </Button>
        <Button
          disabled={playDisabled || !!issues.arrange}
          onClick={() => sendPlay('arrange')}
          title={problem ?? issues.arrange ?? '从选中片段开始，播放到作品结尾'}
        >
          ⏵ 从此片段播放
        </Button>
        <Button
          disabled={playDisabled || !!issues.full}
          onClick={() => sendPlay('full')}
          title={problem ?? issues.full ?? '从第一个片段开始，播放到作品结尾'}
        >
          ▶ 整曲播放
        </Button>
        <Button variant={active ? 'danger' : 'default'} disabled={!active} onClick={stop}>
          ⏹ 停止
        </Button>
        <span className="mx-0.5 h-5 w-px bg-slate-800" />
        <Button
          onClick={() => bridge.send({ type: 'stage:clear' })}
          disabled={!guest || stageBusy || (real && !guest.gameReady)}
          title="停止演奏后可清空游戏舞台（会暂时失去循环时钟）"
        >
          ⌫ 清空舞台
        </Button>
        {showSwitch && (
          <div className="flex items-center gap-2">
            <span id="switch-warning" className="text-[11px] text-amber-300">切换版本会清空当前游戏舞台</span>
            <Button
              aria-describedby="switch-warning"
              disabled={stageBusy}
              onClick={() => {
                setBanner(null);
                if (!bridge.send({ type: 'version:select', versionId: preset.id, versionIndex: targetVersion - 1 })) {
                  setBanner({ tone: 'rose', text: 'Bridge 未连接，切换请求未发送' });
                }
              }}
            >
              切到 {preset.label}
            </Button>
          </div>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-2 text-[10.5px] text-slate-400">
          {switching && (
            <span role="status" className="text-amber-300">
              {version.phase === 'selecting' ? '正在选择版本' : version.phase === 'opening' ? '正在打开封面' : '正在加载舞台'}
              {' · '}V{version.versionIndex + 1}
            </span>
          )}
          {waiting && (
            <Badge tone="amber">
              {tick?.mode === 'validating' ? '校验中' : tick?.mode === 'preparing' ? '准备角色' : '等待循环开始'}
            </Badge>
          )}
          {stopping && <span role="status" className="text-amber-300">正在等待游戏完成舞台操作…</span>}
          {active && cursor && (
            <>
              <Badge tone="cyan">
                播放：{cursor.clipName ?? cursor.clipId} · 第 {cursor.repeatIndex + 1}/{cursor.repeatCount} 次
              </Badge>
              <span>
                全曲第 {cursor.cycleIndex + 1}/{cursor.totalCycles} 轮
              </span>
            </>
          )}
          {tick && <span>循环内 {Math.round((tick.progress ?? 0) * 100)}%</span>}
          {dirtyWhilePlaying && <Badge tone="amber">修改将在下次播放生效</Badge>}
          {!stageBusy && playbackNotice && (
            <span className="max-w-[420px] truncate text-rose-300" title={playbackNotice}>
              {playbackNotice}
            </span>
          )}
        </div>
      </div>
      )}

      <div className="flex min-h-0 flex-1 gap-2.5 p-2.5">
        {store.loadState === 'loading' ? (
          <section className="flex min-w-0 flex-1 flex-col">
            <LibraryLoadingPanel />
          </section>
        ) : store.availability && !store.canEdit ? (
          <section className="flex min-w-0 flex-1 flex-col overflow-auto">
            <LibraryUnavailablePanel
              availability={store.availability}
              recoveries={store.recoveries}
              onRetry={store.retryLoad}
              onDownloadRaw={store.downloadManifestRaw}
              onRebuild={store.rebuildEmptyLibrary}
              onPreviewRecovery={store.previewRecovery}
              onRestoreRecovery={store.restoreRecovery}
              onDeleteRecovery={store.deleteRecovery}
              onResult={report}
            />
          </section>
        ) : store.isEmpty ? (
          <section className="flex min-w-0 flex-1 flex-col">
            <EmptyLibraryPanel
              location={store.location}
              onCreate={createProject}
              onImportComposition={() => void store.importFromFile().then(report)}
              onImportLibrary={() =>
                void store.importLibraryFromFile().then((outcome) =>
                  report({ ok: outcome.status === 'preview', message: outcome.message }),
                )
              }
              onExportLibrary={store.exportLibrary}
            />
          </section>
        ) : (
        <section className="flex min-w-0 flex-1 flex-col gap-2.5">
          <Arrangement
            project={project}
            selectedClipId={selectedClip?.id ?? null}
            issues={validation}
            durationSec={durationSec}
            onSelect={setSelectedClipId}
            onAdd={() => {
              const result = addClip(project);
              if (!result.clipId) {
                setBanner({ tone: 'rose', text: '无法新建片段：已达到总轮数上限' });
                return;
              }
              store.commit(result.composition, '新建片段');
              setSelectedClipId(result.clipId);
            }}
            onDuplicate={(clipId) => {
              const result = duplicateClip(project, clipId);
              if (!result || !result.clipId) {
                setBanner({ tone: 'rose', text: '无法复制片段：已达到总轮数上限' });
                return;
              }
              store.commit(result.composition, '复制片段');
              setSelectedClipId(result.clipId);
            }}
            onDelete={(clipId) => {
              store.commit(removeClip(project, clipId), '删除片段');
            }}
            onRename={(clipId, name) => store.update((p) => setClipName(p, clipId, name), '片段名称')}
            onRepeat={changeRepeat}
            onExpand={(clipId) => {
              const result = expandClipRepeats(project, clipId);
              if (!result) return;
              store.commit(result.composition, '展开重复');
              setSelectedClipId(result.clipIds[0] ?? null);
            }}
            onMove={(from, to) => {
              const clip = project.clips[from];
              if (!clip) return;
              store.commit(moveClipById(project, clip.id, to), '调整顺序');
            }}
          />

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-800 bg-slate-900/40">
            {selectedClip ? (
              <CycleEditor
                clip={selectedClip}
                durationSec={durationSec}
                beatsPerCycle={beatsPerCycleFor(project.versionId)}
                snap={snap}
                tool={tool}
                onTool={setTool}
                onToggleSnap={() => setSnap((v) => !v)}
                onSetSlotMode={(slotIndex, mode, iconId) => setIcon(selectedClip.id, slotIndex, mode, iconId)}
                onSetMutes={(slotIndex, ranges) => updateMutes(selectedClip.id, slotIndex, ranges)}
                onSetSolo={(ranges) => updateSolo(selectedClip.id, ranges)}
                onToggleBonus={(bonus) => store.update((p) => setClipBonus(p, selectedClip.id, bonus), '片段 Bonus')}
                issues={validation.filter((issue) => issue.clipId === selectedClip.id)}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center text-[11px] text-slate-500">
                还没有片段：点击「＋ 新建片段」开始
              </div>
            )}
          </div>

          <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-slate-800 bg-slate-900/50 px-3 py-1.5 text-[10.5px] text-slate-500">
            <span>
              循环 <b className="text-slate-200">{tick && tick.playing ? tick.bar : '-'}</b> /{' '}
              {tick && tick.playing ? tick.totalBars : totalCycles}
            </span>
            <span>指令 {tick?.firedCues ?? 0} 条</span>
            <span className={cx((tick?.lateCues ?? 0) > 0 && 'text-amber-400')}>迟到 {tick?.lateCues ?? 0}</span>
            <span>循环时钟 {guest?.hasLoopClock ? '已捕获' : '未捕获'}</span>
            <span>时钟 {bridge.guest?.clockSource ?? '—'}</span>
            <span className="ml-auto">空格 从此片段播放/停止 · Ctrl+Z 撤销 · Ctrl+Shift+Z 重做</span>
            {store.lastLabel && <span className="text-slate-600">最近操作：{store.lastLabel}</span>}
          </footer>
        </section>
        )}

        <SidePanel tab={tab} onTab={setTab}>
          {tab === 'projects' && (
            <ProjectsPanel
              projects={store.projects}
              currentProjectId={store.currentProjectId}
              onCreate={createProject}
              onOpen={store.openProject}
              onDelete={store.deleteProject}
              onDuplicate={store.duplicateProject}
              onRename={store.renameProject}
              onReorder={store.reorderProjects}
              onExportLibrary={store.exportLibrary}
              onImportLibrary={() =>
                void store.importLibraryFromFile().then((outcome) =>
                  report({ ok: outcome.status === 'preview', message: outcome.message }),
                )
              }
              location={store.location}
              recoveries={store.recoveries}
              onPreviewRecovery={store.previewRecovery}
              onRestoreRecovery={store.restoreRecovery}
              libraryUndo={store.libraryUndo}
              onUndoLibraryOp={store.undoLibraryOp}
              onResult={report}
              onPreviewCleanup={store.previewCleanup}
              onCleanup={store.runCleanup}
              otherDraftCount={store.otherDraftCount}
              onDeleteRecovery={store.deleteRecovery}
              onClearLocalDrafts={store.clearLocalDrafts}
            />
          )}
          {tab === 'inspect' && (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              <Panel title="问题" bodyClassName="overflow-auto">
                <IssueList issues={arrangeExecution.issues} project={project} />
              </Panel>
              <Panel title="转场检查" bodyClassName="overflow-auto p-2 text-[10.5px] text-slate-400">
                {arrangeExecution.transitions.filter((t) => t.kind !== 'same').length === 0 ? (
                  <div className="px-1 py-1 text-emerald-400/80">相邻循环之间没有需要换装的转场</div>
                ) : (
                  arrangeExecution.transitions
                    .filter((t) => t.kind !== 'same')
                    .map((t, index) => (
                      <div key={index} className="flex items-center justify-between border-b border-slate-800/60 px-1 py-1 last:border-0">
                        <span>
                          第 {t.cycleIndex + 1} 轮 · 槽位 {t.slotIndex + 1} · {t.kind}
                        </span>
                        <Badge tone={t.ok ? 'cyan' : 'rose'}>{t.ok ? '可执行' : '阻塞'}</Badge>
                      </div>
                    ))
                )}
              </Panel>
            </div>
          )}
          {tab === 'settings' && (
            <Settings options={options} onOptions={onOptions} guest={bridge.guest} onProbe={() => bridge.send({ type: 'probe' })} />
          )}
          {tab === 'log' && <LogPanel logs={bridge.logs} />}
          {tab === 'probe' && <ProbePanel report={bridge.probe} onRefresh={() => bridge.send({ type: 'probe' })} />}
        </SidePanel>
      </div>

      {store.libraryImport && (
        <LibraryImportDialog
          preview={store.libraryImport}
          onConfirm={async () => {
            const result = await store.confirmLibraryImport();
            report(result);
            return result;
          }}
          onCancel={store.cancelLibraryImport}
        />
      )}
    </div>
  );
}
