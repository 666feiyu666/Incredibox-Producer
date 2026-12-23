/** chrome-remote-interface 的最小结构（避免在 Node 侧引入完整类型依赖） */
export interface CdpSession {
  Emulation: {
    setFocusEmulationEnabled(params: { enabled: boolean }): Promise<unknown>;
  };
  Runtime: {
    enable(): Promise<unknown>;
    addBinding(params: { name: string }): Promise<unknown>;
    evaluate(params: {
      expression: string;
      returnByValue?: boolean;
      awaitPromise?: boolean;
      userGesture?: boolean;
      includeCommandLineAPI?: boolean;
    }): Promise<{
      result?: { value?: unknown };
      exceptionDetails?: { text?: string };
    }>;
  };
  Page: {
    enable(): Promise<unknown>;
    bringToFront(): Promise<unknown>;
    reload(params?: { ignoreCache?: boolean }): Promise<unknown>;
    addScriptToEvaluateOnNewDocument(params: { source: string }): Promise<{ identifier?: string }>;
    removeScriptToEvaluateOnNewDocument(params: { identifier: string }): Promise<unknown>;
    captureScreenshot(params?: { format?: string; fromSurface?: boolean }): Promise<{ data?: string }>;
  };
  Input: {
    dispatchMouseEvent(params: {
      type: 'mouseMoved' | 'mousePressed' | 'mouseReleased';
      x: number;
      y: number;
      button?: 'none' | 'left' | 'right';
      buttons?: number;
      clickCount?: number;
      pointerType?: string;
    }): Promise<unknown>;
  };
  on(event: string, handler: (...args: never[]) => void): void;
  close(): Promise<void>;
}
