import { useEffect, useMemo, useRef, useState } from 'react';
import { compileComposition, VERSION_PRESETS, type CycleComposition } from '@ic/shared';
import type { ActionResult, CycleProjectStore, ProjectSummary } from '../app/useCycleProject.ts';
import { CyclePreview } from './Arrangement.tsx';
import { Glyph } from './Glyph.tsx';
import { Button, Select, cx } from './ui.tsx';
import {
  LibraryUnavailablePanel, WorkspaceStatus, saveStateLabel, saveStateTone,
} from './ProjectStatus.tsx';
import './project-library.css';

type Report = (result: ActionResult) => void;
type LibraryProps = {
  store: CycleProjectStore;
  gameVersionId?: string;
  onOpen: (projectId: string) => void;
  playback?: { name: string; stop: () => void };
};
const versionName = (id: string) => VERSION_PRESETS.find(v => v.id === id)?.label ?? id;

function duration(item: ProjectSummary) {
  if (!item.cycles) return '0:00';
  if (item.durationSec === null) return '未校准';
  const seconds = Math.round(item.durationSec);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

const date = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

function ScorePreview({ project }: { project: CycleComposition }) {
  const cycles = useMemo(() => compileComposition(project).cycles, [project]);
  if (!cycles.length) return <div className="score-blank">还没有片段，打开编辑器后可添加</div>;
  if (!cycles.some(c => c.points.some(point => point.stage.some(slot => slot.audible)))) {
    return <div className="score-blank">所有片段均无可听音色</div>;
  }
  return <div className="score-preview" role="img" aria-label={`工程预览，共 ${cycles.length} 轮`}>
    {cycles.map(c => <CyclePreview key={c.occurrence.cycleIndex} cycle={c} />)}
  </div>;
}

function NewProject({ versionId, onCancel, onCreate }: {
  versionId: string;
  onCancel: () => void;
  onCreate: (title: string, version: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState('');
  const [version, setVersion] = useState(versionId);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector('input')?.focus();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="new-project" aria-labelledby="new-project-title" onCancel={onCancel}>
    <form onSubmit={e => { e.preventDefault(); onCreate(title.trim(), version); }}>
      <h2 id="new-project-title">新建工程</h2>
      <label>工程名称
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="未命名作品" />
      </label>
      <label>游戏版本
        <Select value={version} onChange={e => setVersion(e.target.value)}>
          {VERSION_PRESETS.map(v => <option key={v.id} value={v.id}>{v.label}</option>)}
        </Select>
      </label>
      <div className="library-actions">
        <Button variant="ghost" onClick={onCancel}>取消</Button>
        <Button type="submit" variant="primary">创建并编辑</Button>
      </div>
    </form>
  </dialog>;
}

function ProjectRow({ project, store, onOpen, index, onDelete, confirming, onCopy, onConfirm }: {
  project: ProjectSummary;
  store: CycleProjectStore;
  onOpen: LibraryProps['onOpen'];
  index: number | null;
  onDelete: () => void;
  confirming: boolean;
  onCopy: () => void;
  onConfirm: (confirm: boolean) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancel = useRef(false);
  const { projectId, title, updatedAt } = project;
  const display = title || '未命名作品';
  const current = projectId === store.currentProjectId;
  return <li className={cx('project-entry', current && 'current')}>
    <div className="project-row">
      <div className="project-name">
        {draft !== null ? (
          <input autoFocus aria-label="工程名称" value={draft}
            onFocus={e => e.target.select()} onChange={e => setDraft(e.target.value)}
            onBlur={() => {
              if (!cancel.current && draft.trim()) store.renameProject(projectId, draft.trim());
              setDraft(null);
            }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape' || e.key === 'Enter') {
                e.preventDefault();
                cancel.current = e.key === 'Escape';
                e.currentTarget.blur();
              }
            }} />
        ) : (
          <button type="button" title={display} onClick={() => onOpen(projectId)}>
            <Glyph name="wave" size={19} /><strong>{display}</strong>
          </button>
        )}
      </div>
      <span>{versionName(project.versionId)}</span>
      <span>{project.clipCount} 片段 · {project.cycles} 轮</span>
      <span>{duration(project)}</span>
      <time dateTime={new Date(updatedAt).toISOString()}>{date.format(updatedAt)}</time>
      {confirming ? (
        <div key="confirm" className="row-actions confirm-delete" role="group" aria-label={`删除 ${display}`}
          onKeyDown={e => { if (e.key === 'Escape') onConfirm(false); }}>
          <Button variant="danger" onClick={onDelete}>确认删除</Button>
          <Button autoFocus onClick={() => onConfirm(false)}>取消</Button>
        </div>
      ) : <div className="row-actions">
        {index !== null && store.projects.length > 1 && <>
          <Button variant="ghost" title="上移" aria-label={`上移 ${display}`} disabled={index === 0}
            onClick={() => store.reorderProjects(index, index - 1)}><Glyph name="up" /></Button>
          <Button variant="ghost" title="下移" aria-label={`下移 ${display}`} disabled={index === store.projects.length - 1}
            onClick={() => store.reorderProjects(index, index + 1)}><Glyph name="down" /></Button>
        </>}
        <Button variant="ghost" title="重命名" aria-label={`重命名 ${display}`}
          onClick={() => { cancel.current = false; setDraft(title); onConfirm(false); }}><Glyph name="edit" /></Button>
        <Button variant="ghost" title="复制工程" aria-label={`复制 ${display}`} onClick={onCopy}><Glyph name="copy" /></Button>
        <Button variant="ghost" title="导出单个工程" aria-label={`导出 ${display}`}
          onClick={() => store.exportProject(projectId)}><Glyph name="download" /></Button>
        <Button variant="ghost" className="remove-clip" title="删除工程" aria-label={`删除 ${display}`}
          onClick={() => onConfirm(true)}><Glyph name="trash" /></Button>
      </div>}
    </div>
  </li>;
}

function ProjectList({ store, gameVersionId, onOpen, report }: LibraryProps & { report: Report }) {
  const { projects } = store;
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState('manual');
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const current = projects.find(p => p.projectId === store.currentProjectId);
  const term = query.trim().toLocaleLowerCase();
  const rows = projects.filter(p => `${p.title || '未命名作品'} ${versionName(p.versionId)}`.toLocaleLowerCase().includes(term));
  if (order === 'modified') rows.sort((a, b) => b.updatedAt - a.updatedAt);
  if (order === 'title') rows.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  const reset = () => { setQuery(''); setDeleting(null); };
  return <>
    <div className="library-title">
      <h1>工程库</h1>
      <div className="library-actions">
        <Button onClick={async () => {
          const result = await store.importFromFile();
          if (!result) return;
          if (result.ok) reset();
          report(result);
        }}><Glyph name="upload" />导入工程</Button>
        <Button variant="primary" onClick={() => setCreating(true)}><Glyph name="add" />新建工程</Button>
      </div>
    </div>
    {current && <section className="current-project" aria-label="当前工程">
      <div className="current-details">
        <h2 title={current.title}>{current.title || '未命名作品'}</h2>
        <p>{versionName(current.versionId)}　{current.clipCount} 片段　{current.cycles} 轮　{duration(current)}</p>
        <Button onClick={() => onOpen(current.projectId)}>{current.clipCount ? '继续编辑' : '开始编辑'}<Glyph name="forward" /></Button>
      </div>
      <ScorePreview project={store.project} />
    </section>}
    {store.libraryUndo && <div role="status" className="library-undo">
      <span>已{store.libraryUndo.label}</span>
      <Button variant="ghost" onClick={() => { reset(); store.undoLibraryOp(); }}><Glyph name="undo" />撤销</Button>
    </div>}
    {projects.length ? <>
      <div className="list-tools">
        <h2>全部工程 <span>{projects.length}</span></h2>
        <label className="filter-projects"><Glyph name="search" />
          <input type="search" value={query} placeholder="按名称或版本查找" aria-label="查找工程"
            onChange={e => { setQuery(e.target.value); setDeleting(null); }} />
        </label>
        <Select aria-label="工程排序" value={order} onChange={e => { setOrder(e.target.value); setDeleting(null); }}>
          <option value="manual">自定义顺序</option>
          <option value="modified">最近修改</option>
          <option value="title">名称排序</option>
        </Select>
      </div>
      <div className="project-row column-labels" aria-hidden="true">
        <span>工程名称</span><span>版本</span><span>编排</span><span>时长</span><span>修改时间</span><span>操作</span>
      </div>
      <ul aria-label="工程列表">
        {rows.map((project, index) =>
          <ProjectRow key={project.projectId} project={project} index={!term && order === 'manual' ? index : null}
            store={store} onOpen={onOpen}
            onConfirm={value => setDeleting(value ? project.projectId : null)} confirming={deleting === project.projectId}
            onCopy={() => { reset(); store.duplicateProject(project.projectId); }}
            onDelete={() => {
              reset();
              const result = store.deleteProject(project.projectId);
              if (!result.ok) report(result);
            }} />)}
      </ul>
      {!rows.length && <div className="library-placeholder">没有匹配的工程。<Button onClick={reset}>清除搜索</Button></div>}
    </> : <div className="library-placeholder"><Glyph name="folder" size={38} />
      <h2>工程库为空</h2><p>新建一个工程，或导入已有的 .v2.json 文件。</p></div>}
    {creating && <NewProject versionId={gameVersionId ?? current?.versionId ?? 'V1_Alpha'}
      onCancel={() => setCreating(false)}
      onCreate={(title, version) => onOpen(store.createProject(version, title))} />}
  </>;
}

export function ProjectLibrary({ store, gameVersionId, playback, onOpen }: LibraryProps) {
  const [banner, setBanner] = useState<{ tone: 'cyan' | 'rose'; text: string } | null>(null);
  const report: Report = result => setBanner({ tone: result.ok ? 'cyan' : 'rose', text: result.message });
  return <div className="producer library-page">
    <header className="studio-header">
      <div className="wordmark"><Glyph name="wave" size={27} /><span>Incredibox <b>Producer</b></span></div>
      <span className={cx('save-label', 'tone-' + saveStateTone(store.saveState))}>
        {store.saveState === 'saved' && <Glyph name="check" size={15} />}
        {store.loadState === 'loading' ? '读取中' : store.saveState === 'clean' ? '已同步' : saveStateLabel(store.saveState)}
      </span>
      {playback && <div className="library-actions">
        <span>{playback.name}</span>
        <Button variant="danger" onClick={playback.stop}><Glyph name="stop" />停止演奏</Button>
      </div>}
    </header>
    <WorkspaceStatus store={store} banner={banner} onResult={report} onClose={() => setBanner(null)} />
    <main className="library-main">
      {store.loadState === 'loading' || (!store.canEdit && !store.availability) ? <p role="status">正在读取工程库…</p> :
        store.availability && !store.canEdit ? (
          <LibraryUnavailablePanel store={store} onResult={report} />
        ) : <ProjectList store={store} onOpen={onOpen} gameVersionId={gameVersionId} report={report} />}
    </main>
  </div>;
}
