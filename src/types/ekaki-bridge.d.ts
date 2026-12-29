export interface EkakiDrawerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type EkakiWindowAction =
  | 'minimize'
  | 'toggle-maximize'
  | 'toggle-fullscreen'
  | 'exit-fullscreen'
  | 'close';

export interface EkakiWindowState {
  maximized: boolean;
  fullScreen: boolean;
}

export type EkakiLlmStreamEvent =
  | { type: 'headers'; status: number; contentType: string | null; turnState: string | null }
  | { type: 'chunk'; bytes: Uint8Array }
  | { type: 'done' }
  | { type: 'error'; error: string };

export interface EkakiDesktopBridge {
  readonly isDesktop: true;
  readonly platform: string;
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  openLlmStream(
    request: Record<string, unknown>,
    onEvent: (event: EkakiLlmStreamEvent) => void,
  ): () => void;
  subscribeEvents(handler: (event: string, payload: unknown) => void): () => void;
  pickWorkspaceFolder(): Promise<string | null>;
  syncComfyDrawer(params: {
    endpoint: string;
    bounds: EkakiDrawerRect;
    visible: boolean;
  }): Promise<void>;
  hideComfyDrawer(): Promise<void>;
  getComfyDrawerSnapshot(): Promise<string | null>;
  setTitleBarTone?: (tone: 'surface' | 'drawer-dark' | 'drawer-idle') => void;
  windowControl?: (action: EkakiWindowAction) => Promise<void>;
  getWindowState?: () => Promise<EkakiWindowState>;
  subscribeWindowState?: (handler: (state: EkakiWindowState) => void) => () => void;
  setAutoCreationActive?: (active: boolean) => Promise<void>;
  getAppVersion?: () => Promise<string>;
  openExternalUrl?: (url: string) => Promise<void>;
  installDownloadedUpdate?: (installerPath: string) => Promise<void>;
  getPathForFile?: (file: File) => string | null;
}

declare global {
  interface Window {
    ekaki?: EkakiDesktopBridge;
    __TAURI_INTERNALS__?: {
      invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
      convertFileSrc?: (filePath: string, protocol?: string) => string;
      transformCallback?: (callback: (data: unknown) => void) => number;
    };
    __TAURI_EVENT_PLUGIN_INTERNALS__?: {
      unregisterListener?: (event: string, eventId: number) => void;
    };
  }
}

export {};
