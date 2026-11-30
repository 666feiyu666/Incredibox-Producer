import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_RUNTIME_OPTIONS, type RuntimeOptions } from '@ic/shared';
import { CycleWorkspace } from './CycleWorkspace.tsx';
import { useBridge } from './useBridge.ts';

const OPTIONS_KEY = 'ib-composer:options:v2';
const LEGACY_OPTIONS_KEY = 'ib-composer:options:v1';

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

/**
 * 应用外壳：Bridge 连接与运行时参数由这里持有。
 * 唯一入口是 v2 循环片段编辑器（旧 7×N 网格视图已移除，历史 v1 JSON 可在编辑器里导入迁移）。
 */
export default function App() {
  const bridge = useBridge();
  const [options, setOptions] = useState<RuntimeOptions>(loadOptions);

  useEffect(() => {
    try {
      localStorage.setItem(OPTIONS_KEY, JSON.stringify(options));
    } catch {
      /* ignore */
    }
  }, [options]);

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

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-slate-800 bg-slate-950 px-2 py-1">
        <span className="text-[11px] text-slate-300">片段编排</span>
        <span className="text-[10px] text-slate-600">一个片段 = 游戏自身的一轮循环</span>
        <span className="ml-auto text-[10px] text-slate-600">循环片段作品（schemaVersion 2）</span>
        {!bridge.connected && (
          <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">Bridge 未连接</span>
        )}
      </div>

      <CycleWorkspace bridge={bridge} options={options} onOptions={patchOptions} />
    </div>
  );
}
