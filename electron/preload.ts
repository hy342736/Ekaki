import { contextBridge, ipcRenderer, webUtils } from 'electron';

type LlmStreamMsg =
  | { streamId: string; type: 'headers'; status: number; contentType: string | null; turnState: string | null }
  | { streamId: string; type: 'chunk'; bytes: Uint8Array }
  | { streamId: string; type: 'done' }
  | { streamId: string; type: 'error'; error: string };

type LlmStreamEvent =
  | { type: 'headers'; status: number; contentType: string | null; turnState: string | null }
  | { type: 'chunk'; bytes: Uint8Array }
  | { type: 'done' }
  | { type: 'error'; error: string };

const activeStreams = new Map<string, (event: LlmStreamEvent) => void>();

ipcRenderer.on('ekaki:llm-stream-event', (_event, msg: LlmStreamMsg) => {
  const handler = activeStreams.get(msg.streamId);
  if (!handler) return;

  if (msg.type === 'done' || msg.type === 'error') {
    activeStreams.delete(msg.streamId);
  }

  switch (msg.type) {
    case 'headers':
      handler({
        type: 'headers',
        status: msg.status,
        contentType: msg.contentType,
        turnState: msg.turnState,
      });
      break;
    case 'chunk':
      handler({
        type: 'chunk',
        bytes: msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes),
      });
      break;
    case 'done':
      handler({ type: 'done' });
      break;
    case 'error':
      handler({ type: 'error', error: msg.error });
      break;
  }
});

let nextStreamSeq = 1;

contextBridge.exposeInMainWorld('ekaki', {
  isDesktop: true as const,
  platform: process.platform,

  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    return ipcRenderer.invoke('ekaki:invoke', command, args ?? {}) as Promise<T>;
  },

  openLlmStream(
    request: Record<string, unknown>,
    onEvent: (event: LlmStreamEvent) => void,
  ): () => void {
    const streamId = `llm_${Date.now()}_${nextStreamSeq++}`;
    let closed = false;
    activeStreams.set(streamId, (event) => {
      if (closed) return;
      if (event.type === 'done' || event.type === 'error') {
        closed = true;
      }
      onEvent(event);
    });
    ipcRenderer.send('ekaki:llm-stream-start', streamId, request);
    return () => {
      if (closed) return;
      closed = true;
      activeStreams.delete(streamId);
      ipcRenderer.send('ekaki:llm-stream-abort', streamId);
    };
  },

  subscribeEvents(handler: (event: string, payload: unknown) => void): () => void {
    const listener = (_ipcEvent: Electron.IpcRendererEvent, eventName: string, payload: unknown) => {
      handler(eventName, payload);
    };
    ipcRenderer.on('ekaki:event', listener);
    return () => {
      ipcRenderer.removeListener('ekaki:event', listener);
    };
  },

  pickWorkspaceFolder(): Promise<string | null> {
    return ipcRenderer.invoke('ekaki:pick-folder') as Promise<string | null>;
  },

  syncComfyDrawer(params: {
    endpoint: string;
    bounds: { x: number; y: number; width: number; height: number };
    visible: boolean;
  }): Promise<void> {
    return ipcRenderer.invoke('ekaki:comfy-sync', params) as Promise<void>;
  },

  hideComfyDrawer(): Promise<void> {
    return ipcRenderer.invoke('ekaki:comfy-hide') as Promise<void>;
  },

  getComfyDrawerSnapshot(): Promise<string | null> {
    return ipcRenderer.invoke('ekaki:comfy-snapshot') as Promise<string | null>;
  },

  setTitleBarTone(tone: 'surface' | 'drawer-dark' | 'drawer-idle') {
    ipcRenderer.send('ekaki:titlebar-tone', tone);
  },

  windowControl(
    action: 'minimize' | 'toggle-maximize' | 'toggle-fullscreen' | 'exit-fullscreen' | 'close',
  ): Promise<void> {
    return ipcRenderer.invoke('ekaki:window-control', action) as Promise<void>;
  },

  getWindowState(): Promise<{ maximized: boolean; fullScreen: boolean }> {
    return ipcRenderer.invoke('ekaki:window-state-get') as Promise<{
      maximized: boolean;
      fullScreen: boolean;
    }>;
  },

  subscribeWindowState(
    handler: (state: { maximized: boolean; fullScreen: boolean }) => void,
  ): () => void {
    const listener = (
      _ipcEvent: Electron.IpcRendererEvent,
      state: { maximized: boolean; fullScreen: boolean },
    ) => {
      handler(state);
    };
    ipcRenderer.on('ekaki:window-state', listener);
    return () => {
      ipcRenderer.removeListener('ekaki:window-state', listener);
    };
  },

  setAutoCreationActive(active: boolean): Promise<void> {
    return ipcRenderer.invoke('ekaki:auto-creation-active', active) as Promise<void>;
  },

  getAppVersion(): Promise<string> {
    return ipcRenderer.invoke('ekaki:app-version') as Promise<string>;
  },

  openExternalUrl(url: string): Promise<void> {
    return ipcRenderer.invoke('ekaki:open-external', url) as Promise<void>;
  },

  installDownloadedUpdate(installerPath: string): Promise<void> {
    return ipcRenderer.invoke('ekaki:install-update', installerPath) as Promise<void>;
  },

  getPathForFile(file: File): string | null {
    try {
      const value = webUtils.getPathForFile(file);
      return typeof value === 'string' && value.trim() ? value.trim() : null;
    } catch {
      return null;
    }
  },
});
