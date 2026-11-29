import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_RUNTIME_OPTIONS, type RuntimeOptions } from '@ic/shared';
import { Button, cx } from '../components/ui.tsx';
import { CycleWorkspace } from './CycleWorkspace.tsx';
import { LegacyWorkspace } from './LegacyWorkspace.tsx';
import { useBridge } from './useBridge.ts';

const OPTIONS_KEY = 'ib-composer:options:v2';
const LEGACY_OPTIONS_KEY = 'ib-composer:options:v1';
const VIEW_KEY = 'ib-composer:view';

type WorkspaceView = 'cycle' | 'legacy';

function loadOptions(): RuntimeOptions {
  try {
    const current = localStorage.getItem(OPTIONS_KEY);
    if (current) {
      return { ...DEFAULT_RUNTIME_OPTIONS, ...(JSON.parse(current) as Partial<RuntimeOptions>) };
    }
    // 从 v1 迁移：v1 时代 autoBonus 的默认值是「关」，落盘的 false 并不代表用户的选择，
    // 沿用下来会让「自动接 bonus」看起来永远不生效，因此丢掉该字段、改用新默认。
    const legacy = localStorage.getItem(LEGACY_OPTIONS_KEY);
    if (legacy) {
      const parsed = JSON.parse(legacy) as Partial<RuntimeOptions>;
      delete parsed.autoBonus;
      return { ...DEFAULT_RUNTIME_OPTIONS, ...parsed };
    }
    return { ...DEFAULT_RUNTIME_OPTIONS };
  } catch {
    return { ...DEFAULT_RUNTIME_OPTIONS };
  }
}

function loadView(): WorkspaceView {
  try {
    return localStorage.getItem(VIEW_KEY) === 'legacy' ? 'legacy' : 'cycle';
  } catch {
    return 'cycle';
  }
}

/**
 * 应用外壳：Bridge 连接与运行时参数由这里持有，两个工作区共用。
 * 默认入口是 v2 循环片段编辑器；旧 7×N 网格保留为「旧格式」诊断视图。
 */
export default function App() {
  const bridge = useBridge();
  const [view, setView] = useState<WorkspaceView>(loadView);
  const [options, setOptions] = useState<RuntimeOptions>(loadOptions);

  useEffect(() => {
    try {
      localStorage.setItem(OPTIONS_KEY, JSON.stringify(options));
    } catch {
      /* ignore */
    }
  }, [options]);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      /* ignore */
    }
  }, [view]);

  const syncedRef = useRef(false);
  useEffect(() => {
    if (!bridge.connected) {
      syncedRef.current = false;
      return;
    }
    if (syncedRef.current) return;
    syncedRef.current = true;
    bridge.send({ type: 'options:set', options });
  }, [bridge, options]);

  const patchOptions = useCallback(
    (patch: Partial<RuntimeOptions>) => {
      setOptions((prev) => ({ ...prev, ...patch }));
      bridge.send({ type: 'options:set', options: patch });
    },
    [bridge],
  );

  const tabs = useMemo(
    () =>
      [
        { id: 'cycle' as const, label: '片段编排', hint: 'v2 · 一个片段 = 一轮循环' },
        { id: 'legacy' as const, label: '旧网格', hint: 'v1 旧格式诊断视图' },
      ] as const,
    [],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-slate-800 bg-slate-950 px-2 py-1">
        {tabs.map((tab) => (
          <Button
            key={tab.id}
            variant={view === tab.id ? 'active' : 'ghost'}
            className={cx('px-2 py-1 text-[11px]')}
            onClick={() => setView(tab.id)}
            title={tab.hint}
          >
            {tab.label}
          </Button>
        ))}
        <span className="ml-auto text-[10px] text-slate-600">
          {view === 'cycle'
            ? '默认入口：循环片段作品（schemaVersion 2）'
            : '旧格式只用于诊断历史 JSON，不再作为可写主数据源'}
        </span>
        {!bridge.connected && (
          <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">Bridge 未连接</span>
        )}
      </div>

      {view === 'cycle' ? (
        <CycleWorkspace bridge={bridge} options={options} onOptions={patchOptions} />
      ) : (
        <LegacyWorkspace bridge={bridge} options={options} onOptions={patchOptions} />
      )}
    </div>
  );
}
