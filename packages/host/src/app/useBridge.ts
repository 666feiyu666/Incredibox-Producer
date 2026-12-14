import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type BridgeEvent,
  type GuestInfo,
  type HostCommand,
  type PlaybackState,
  type ValidationIssue,
  type VersionSwitchState,
} from '@ic/shared';

export interface BridgeState {
  connected: boolean;
  error: string | null;
  guest: GuestInfo | null;
  tick: PlaybackState | null;
  /** 切版本流程状态 */
  version: VersionSwitchState | null;
  /** v2 播放前/播放中的可定位问题（来自 Guest 或本地拒绝原因） */
  issues: ValidationIssue[];
  /**
   * 项目库清单被提交（本页或其他会话）：同一库的其他页面据此重载或进入冲突。
   * `at` 只用于让 React 能区分两次相同修订的广播。
   */
  libraryEvent: {
    libraryId: string;
    revision: number;
    operationId: string;
    source: 'commit' | 'restore' | 'rebuild';
    at: number;
  } | null;
}

const EMPTY: BridgeState = {
  connected: false,
  error: null,
  guest: null,
  tick: null,
  version: null,
  issues: [],
  libraryEvent: null,
};

function bridgeUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/host`;
}

/**
 * 与 Bridge 的 WebSocket 长连接。
 * 断线自动重连；重连成功后 Bridge 会重发 welcome + 当前 tick，UI 不需要自己补偿。
 */
export function useBridge() {
  const [state, setState] = useState<BridgeState>(EMPTY);
  const socketRef = useRef<WebSocket | null>(null);
  const retryRef = useRef<number | null>(null);

  const applyEvent = useCallback((event: BridgeEvent) => {
    setState((prev) => {
      switch (event.type) {
        case 'welcome':
          return { ...prev, connected: true, guest: event.guest, error: null };
        case 'status':
          return { ...prev, guest: event.guest, tick: event.guest ? prev.tick : null };
        case 'tick':
          return { ...prev, tick: event.state };
        case 'version':
          return { ...prev, version: event.state };
        case 'issues':
          return { ...prev, issues: event.issues };
        case 'library':
          return {
            ...prev,
            libraryEvent: {
              libraryId: event.libraryId,
              revision: event.revision,
              operationId: event.operationId,
              source: event.source,
              at: Date.now(),
            },
          };
        case 'error':
          return { ...prev, error: event.message };
        default:
          return prev;
      }
    });
  }, []);

  const connect = useCallback(() => {
    const ready = socketRef.current?.readyState;
    if (ready === WebSocket.CONNECTING || ready === WebSocket.OPEN) return;
    const socket = new WebSocket(bridgeUrl());
    socketRef.current = socket;
    socket.addEventListener('open', () => {
      setState((prev) => ({ ...prev, connected: true }));
    });
    socket.addEventListener('message', (event) => {
      try {
        applyEvent(JSON.parse(String(event.data)) as BridgeEvent);
      } catch {
        /* ignore */
      }
    });
    socket.addEventListener('close', () => {
      socketRef.current = null;
      setState((prev) => ({ ...prev, connected: false, guest: null, tick: null, version: null }));
      if (retryRef.current === null) {
        retryRef.current = window.setTimeout(() => {
          retryRef.current = null;
          connect();
        }, 1200);
      }
    });
    socket.addEventListener('error', () => {
      socket.close();
    });
  }, [applyEvent]);

  useEffect(() => {
    connect();
    return () => {
      if (retryRef.current !== null) window.clearTimeout(retryRef.current);
      retryRef.current = null;
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [connect]);

  const send = useCallback((command: HostCommand): boolean => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(command));
    if (command.type === 'version:select') {
      const { versionId, versionIndex } = command;
      setState((prev) => ({ ...prev, version: { versionId, versionIndex, phase: 'selecting' } }));
    }
    return true;
  }, []);

  const clearError = useCallback(() => setState((prev) => ({ ...prev, error: null })), []);

  return useMemo(() => ({ ...state, send, clearError }), [state, send, clearError]);
}

export type BridgeApi = ReturnType<typeof useBridge>;
