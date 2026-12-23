import { CYCLE_UNITS, describeIssueLocation, type CycleComposition, type ExecutionPlan, type ValidationIssue } from '@ic/shared';
import { Badge, Panel, cx } from './ui.tsx';

function IssueList({ issues, project, onLocate }: {
  issues: ValidationIssue[];
  project: CycleComposition;
  onLocate: (id: string) => void;
}) {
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
              {issue.clipId && <button type="button" className="ml-auto truncate text-cyan-200 underline underline-offset-4"
                onClick={() => onLocate(issue.clipId!)}>{location || '定位片段'}</button>}
            </div>
            {issue.message}
          </div>
        );
      })}
    </div>
  );
}

const names = { prepare: '装载', clear: '撤下', reuse: '换槽', replace: '换装', same: '沿用' };

export function TransitionInspector({ execution, project, onLocate }: {
  execution: ExecutionPlan;
  project: CycleComposition;
  onLocate: (id: string) => void;
}) {
  const changes = execution.transitions.filter(t => t.kind !== 'same');
  const seconds = project.timing.confirmed ? project.timing.referenceDurationSec : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {execution.issues.length > 0 && (
        <Panel title="问题" bodyClassName="overflow-auto">
          <IssueList issues={execution.issues} project={project} onLocate={onLocate} />
        </Panel>
      )}
      <Panel title="角色变化" bodyClassName="overflow-auto p-2 text-[10.5px] text-slate-400">
        {changes.length === 0 && <div className="px-1 py-1 text-emerald-400/80">相邻循环之间没有需要换装的转场</div>}
        {changes.some(t => t.kind === 'replace' || t.kind === 'reuse') && (
          <p className="mb-2">换装时会提前撤下旧角色，尾音可能缩短。无需手动添加静音。</p>
        )}
        {changes.map(t => {
          const unit = execution.prepareAt.get(t.cycleIndex);
          const lead = unit !== undefined && seconds && t.kind !== 'clear' ? seconds * (1 - unit / CYCLE_UNITS) : null;
          return (
            <button type="button" key={t.cycleIndex + '/' + t.slotIndex + '/' + t.kind} onClick={() => onLocate(t.clipId)}
              className="flex w-full items-center justify-between border-b border-slate-800/60 px-1 py-1 last:border-0">
              <span>第 {t.cycleIndex + 1} 轮 · 槽位 {t.slotIndex + 1} · {names[t.kind]}</span>
              {!t.ok ? <Badge tone="rose">阻塞</Badge> : lead !== null && <span>提前 {lead.toFixed(2)} 秒准备</span>}
            </button>
          );
        })}
      </Panel>
    </div>
  );
}
