import { useEffect, useRef, useState } from 'react';
import { gameVersionPreset, type RuntimeOptions } from '@ic/shared';
import { CycleWorkspace, type EditorPosition } from './CycleWorkspace.tsx';
import { ProjectLibrary } from '../components/ProjectLibrary.tsx';
import { useCycleProject } from './useCycleProject.ts';
import type { BridgeApi } from './useBridge.ts';

/** 工程库和编排共用一次读写会话。打开哪个页面不属于项目库的持久化状态。 */
export function Workspace({ bridge, options, onOptions }: {
  bridge: BridgeApi;
  options: RuntimeOptions;
  onOptions: (patch: Partial<RuntimeOptions>) => void;
}) {
  const store = useCycleProject(bridge.libraryEvent);
  const [editing, setEditing] = useState<string | null>(null);
  const lastPosition = useRef<{ id: string; position: EditorPosition } | null>(null);
  const wasConnected = useRef(bridge.connected);
  useEffect(() => {
    if (bridge.connected && !wasConnected.current && store.loadState !== 'ready') void store.retryLoad();
    wasConnected.current = bridge.connected;
  }, [bridge.connected, store.loadState, store.retryLoad]);

  const currentId = store.currentProjectId;
  const keyFor = (projectId: string) => JSON.stringify([store.location?.libraryId, projectId]);
  const id = currentId && store.canEdit ? keyFor(currentId) : null;
  useEffect(() => {
    if (editing !== id) setEditing(null);
    if (lastPosition.current?.id !== id) lastPosition.current = null;
  }, [id, editing]);

  // 仅进入编辑器后同步运行偏好，浏览工程库时不下发游戏指令。
  const synced = useRef<RuntimeOptions | null>(null);
  useEffect(() => {
    if (!bridge.connected || !bridge.guest || !editing || editing !== id) {
      synced.current = null;
    } else if (synced.current !== options && (!bridge.tick || ['idle', 'error'].includes(bridge.tick.mode))) {
      if (bridge.send({ type: 'options:set', options })) synced.current = options;
    }
  }, [bridge, options, id, editing]);

  if (editing && editing === id) {
    return <CycleWorkspace store={store} bridge={bridge} options={options} onOptions={onOptions}
      position={lastPosition.current?.id === id ? lastPosition.current.position : undefined}
      onBack={position => { lastPosition.current = { id, position }; setEditing(null); }} />;
  }

  const tick = bridge.tick;
  const running = tick && !['idle', 'error', 'stopping'].includes(tick.mode);
  return <ProjectLibrary store={store}
    gameVersionId={gameVersionPreset(bridge.guest?.gameVersion ?? 0)?.id}
    onOpen={projectId => {
      store.openProject(projectId);
      setEditing(keyFor(projectId));
    }}
    playback={running ? {
      name: tick.cursor?.clipName || '正在准备演奏',
      stop: () => bridge.send({ type: 'composition:stop', ...(tick.cursor?.runId ? { runId: tick.cursor.runId } : {}) }),
    } : undefined}
  />;
}
