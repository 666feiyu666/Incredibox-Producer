import { Glyph } from './Glyph.tsx';
import { useEffect, useRef } from 'react';
import type { RuntimeOptions } from '@ic/shared';
import { Button, Field, NumberInput, Select, TextInput } from './ui.tsx';

export function SidePanel({
  title,
  onClose,
  onStop,
  notice,
  children,
}: {
  title: string;
  onClose: () => void;
  onStop?: () => void;
  notice?: string;
  children: React.ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog ref={dialog} aria-label={title} className="studio-drawer" onCancel={onClose}
      onClick={e => { if (e.target === e.currentTarget && e.clientX < e.currentTarget.getBoundingClientRect().left) onClose(); }}>
      <div className="drawer-heading">
        <h2>{title}</h2>
        <Button variant="ghost" aria-label="关闭面板" onClick={onClose}><Glyph name="close" /></Button>
      </div>
      {notice && <div role="status">{notice}</div>}
      {onStop && <Button variant="danger" onClick={onStop}><Glyph name="stop" />停止</Button>}
      <div className="drawer-body">{children}</div>
    </dialog>
  );
}

export function Settings({ options, onOptions }: {
  options: RuntimeOptions;
  onOptions: (patch: Partial<RuntimeOptions>) => void;
}) {
  return (
    <div className="play-settings">
      <Field label="自动触发 Bonus" hint="仅用于手动舞台，演奏时按片段标记">
        <span className="flex items-center gap-1.5 text-[11px] text-slate-300">
          <input
            type="checkbox"
            checked={options.autoBonus}
            onChange={(e) => onOptions({ autoBonus: e.target.checked })}
            className="accent-cyan-400"
          />
          {options.autoBonus ? '开' : '关'}
        </span>
      </Field>
      <Field label="循环时长覆盖" hint="秒，0=自动">
        <NumberInput
          value={options.loopOverrideSec ?? 0}
          min={0}
          max={60}
          step={0.05}
          onChange={(e) => {
            const value = Number(e.target.value);
            onOptions({ loopOverrideSec: value > 0 ? value : null });
          }}
        />
      </Field>
      <Field label="全局偏移" hint="−50 ~ +50ms">
        <span className="flex items-center gap-2">
          <input
            type="range"
            min={-50}
            max={50}
            value={options.offsetMs}
            onChange={(e) => onOptions({ offsetMs: Number(e.target.value) })}
            className="w-28 accent-cyan-400"
          />
          <span className="w-12 text-right text-[11px] text-slate-300">{options.offsetMs}ms</span>
        </span>
      </Field>
      <Field label="换装提前量" hint="拍，时间不足时自动提早">
        <NumberInput
          value={options.equipLeadBeats}
          min={0}
          max={4}
          step={0.25}
          onChange={(e) => onOptions({ equipLeadBeats: Number(e.target.value) })}
        />
      </Field>
      <details>
        <summary>高级设置</summary>
        <Field label="前瞻窗口" hint="ms">
          <NumberInput
            value={options.lookaheadMs}
            min={10}
            max={300}
            step={5}
            onChange={(e) => onOptions({ lookaheadMs: Number(e.target.value) })}
          />
        </Field>
        <Field label="调度轮询" hint="ms">
          <NumberInput
            value={options.tickMs}
            min={4}
            max={100}
            step={1}
            onChange={(e) => onOptions({ tickMs: Number(e.target.value) })}
          />
        </Field>
        <Field label="适配层">
          <Select
            value={options.adapterMode}
            onChange={(e) => onOptions({ adapterMode: e.target.value as RuntimeOptions['adapterMode'] })}
          >
            <option value="auto">auto（自动）</option>
            <option value="sim">sim（模拟器）</option>
            <option value="api">api（游戏高层 API）</option>
            <option value="dom">dom（Steam 真机）</option>
          </Select>
        </Field>
        <Field label="槽位选择器">
          <TextInput
            value={options.domProfile?.slotSelector ?? ''}
            placeholder=".polo[data-polo-id]"
            onChange={(e) =>
              onOptions({ domProfile: { ...(options.domProfile ?? {}), slotSelector: e.target.value || undefined } })
            }
            className="w-40"
          />
        </Field>
        <Field label="音色选择器">
          <TextInput
            value={options.domProfile?.iconSelector ?? ''}
            placeholder="[data-picto-num]"
            onChange={(e) =>
              onOptions({ domProfile: { ...(options.domProfile ?? {}), iconSelector: e.target.value || undefined } })
            }
            className="w-40"
          />
        </Field>
      </details>
    </div>
  );
}
