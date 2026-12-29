import type {
  EkakiDrawerRect,
  EkakiLlmStreamEvent,
  EkakiWindowAction,
  EkakiWindowState,
} from '@/types/ekaki-bridge';

type DesktopLlmStreamEvent =
  | { type: 'headers'; status: number; content_type: string | null; turn_state: string | null }
  | { type: 'chunk'; bytes: number[] }
  | { type: 'done' };

function getBridge() {
  return typeof window !== 'undefined' ? window.ekaki : undefined;
}

export function isDesktopRuntime(): boolean {
  return typeof window !== 'undefined' &&
    (Boolean(window.ekaki?.isDesktop) || '__TAURI_INTERNALS__' in window);
}

export function getDesktopPlatform(): string | null {
  return typeof window !== 'undefined' ? (window.ekaki?.platform ?? null) : null;
}

export async function invokeDesktop<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (typeof window !== 'undefined') {
    const bridge = window.ekaki;
    if (bridge?.invoke) return bridge.invoke<T>(command, args);
    const legacyInvoke = window.__TAURI_INTERNALS__?.invoke;
    if (legacyInvoke) return legacyInvoke<T>(command, args);
  }
  throw new Error('请在 Ekaki 桌面端运行该功能');
}

export function buildMediaUrl(
  scheme: 'comfy-output' | 'image-output' | 'session-ref',
  path: string,
  query?: URLSearchParams,
): string {
  const cleanPath = path.replace(/^\/+/, '');
  const qs = query && query.toString() ? `?${query.toString()}` : '';
  if (typeof window !== 'undefined' && Boolean(window.ekaki?.isDesktop)) {
    const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/');
    return `${scheme}://local/${encodedPath}${qs}`;
  }
  if (typeof window !== 'undefined' && window.__TAURI_INTERNALS__?.convertFileSrc) {
    return `${window.__TAURI_INTERNALS__.convertFileSrc(cleanPath, scheme)}${qs}`;
  }
  return `http://${scheme}.localhost/${cleanPath}${qs}`;
}

export function subscribeDesktopEvents(
  handler: (event: string, payload: unknown) => void,
): () => void {
  const bridge = getBridge();
  if (bridge?.subscribeEvents) return bridge.subscribeEvents(handler);

  const legacy = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : undefined;
  const legacyInvoke = legacy?.invoke;
  const transformCallback = legacy?.transformCallback;
  if (legacyInvoke && typeof transformCallback === 'function') {
    const events = ['comfy:progress', 'comfy:preview', 'comfy:completed', 'comfy:error'];
    let cancelled = false;
    const registrations = events.map((eventName) => {
      const handlerId = transformCallback((raw: unknown) => {
        if (cancelled) return;
        const payload =
          raw && typeof raw === 'object' && 'payload' in raw
            ? (raw as { payload: unknown }).payload
            : raw;
        handler(eventName, payload);
      });
      return {
        eventName,
        pendingId: legacyInvoke<number>('plugin:event|listen', {
          event: eventName,
          target: { kind: 'Any' },
          handler: handlerId,
        }).catch(() => undefined),
      };
    });
    return () => {
      cancelled = true;
      for (const { eventName, pendingId } of registrations) {
        void pendingId.then((id) => {
          if (typeof id === 'number') {
            window.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener?.(eventName, id);
          }
        });
      }
    };
  }

  return () => {};
}

export function streamDesktopLlm(
  request: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const bridge = getBridge();
  if (bridge?.openLlmStream) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }

    return new Promise<Response>((resolve, reject) => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let abortBridge: (() => void) | undefined;
      let headersSettled = false;
      let finished = false;

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        if (finished) return;
        finished = true;
        cleanup();
        abortBridge?.();
        const reason = signal?.reason ?? new DOMException('Aborted', 'AbortError');
        if (headersSettled) {
          try {
            controller?.error(reason);
          } catch {
            // Ignore already closed stream.
          }
        } else {
          headersSettled = true;
          reject(reason);
        }
      };

      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          controller = ctrl;
        },
        cancel() {
          if (finished) return;
          finished = true;
          cleanup();
          abortBridge?.();
        },
      });

      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        abortBridge = bridge.openLlmStream(request, (event: EkakiLlmStreamEvent) => {
          if (finished) return;
          switch (event.type) {
            case 'headers': {
              if (headersSettled) break;
              headersSettled = true;
              const headers = new Headers();
              if (event.contentType) headers.set('content-type', event.contentType);
              if (event.turnState) headers.set('x-codex-turn-state', event.turnState);
              resolve(
                new Response([204, 205, 304].includes(event.status) ? null : stream, {
                  status: event.status,
                  headers,
                }),
              );
              break;
            }
            case 'chunk':
              controller?.enqueue(
                event.bytes instanceof Uint8Array ? event.bytes : new Uint8Array(event.bytes),
              );
              break;
            case 'done':
              finished = true;
              cleanup();
              try {
                controller?.close();
              } catch {
                // Ignore already closed stream.
              }
              break;
            case 'error': {
              finished = true;
              cleanup();
              const err = new Error(event.error);
              if (headersSettled) {
                try {
                  controller?.error(err);
                } catch {
                  // Ignore already closed stream.
                }
              } else {
                headersSettled = true;
                reject(err);
              }
              break;
            }
          }
        });
      } catch (error) {
        finished = true;
        cleanup();
        if (!headersSettled) {
          headersSettled = true;
          reject(error);
        }
      }
    });
  }

  return new Promise<Response>((resolve, reject) => {
    const channel: { onmessage?: (event: DesktopLlmStreamEvent) => void } = {};
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let finished = false;
    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abort);
      if (error !== undefined) {
        controller.error(error);
        reject(error);
      } else {
        controller.close();
      }
    };
    const abort = () => finish(signal?.reason);
    const stream = new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      cancel() {
        finished = true;
        signal?.removeEventListener('abort', abort);
      },
    });
    signal?.addEventListener('abort', abort, { once: true });
    channel.onmessage = (event) => {
      if (finished) return;
      switch (event.type) {
        case 'headers': {
          const headers = new Headers();
          if (event.content_type) headers.set('content-type', event.content_type);
          if (event.turn_state) headers.set('x-codex-turn-state', event.turn_state);
          resolve(new Response([204, 205, 304].includes(event.status) ? null : stream, {
            status: event.status,
            headers,
          }));
          break;
        }
        case 'chunk':
          controller.enqueue(Uint8Array.from(event.bytes));
          break;
        case 'done':
          finish();
          break;
      }
    };
    void invokeDesktop('fetch_llm_completion', { request, channel })
      .catch((error: unknown) => finish(new Error(String(error))));
  });
}

export async function pickDesktopWorkspaceFolder(): Promise<string | null> {
  const bridge = getBridge();
  if (bridge) return bridge.pickWorkspaceFolder();
  return invokeDesktop<string | null>('pick_workspace_folder');
}

export async function syncDesktopComfyDrawer(
  url: string,
  rect: EkakiDrawerRect,
  visible: boolean,
): Promise<void> {
  const bridge = getBridge();
  if (bridge) {
    await bridge.syncComfyDrawer({ endpoint: url, bounds: rect, visible });
    return;
  }
  await invokeDesktop('sync_comfy_webview', { url, rect, visible });
}

export async function hideDesktopComfyDrawer(): Promise<void> {
  const bridge = getBridge();
  if (bridge) {
    await bridge.hideComfyDrawer();
    return;
  }
  await invokeDesktop('hide_comfy_webview');
}

export async function getDesktopComfyDrawerSnapshot(): Promise<string | null> {
  const bridge = getBridge();
  if (bridge) return bridge.getComfyDrawerSnapshot();
  return null;
}

export function setDesktopTitleBarTone(
  tone: 'surface' | 'drawer-dark' | 'drawer-idle',
): void {
  getBridge()?.setTitleBarTone?.(tone);
}

export async function controlDesktopWindow(action: EkakiWindowAction): Promise<void> {
  await getBridge()?.windowControl?.(action);
}

export async function getDesktopWindowState(): Promise<EkakiWindowState> {
  const getState = getBridge()?.getWindowState;
  if (getState) return getState();
  return { maximized: false, fullScreen: false };
}

export function subscribeDesktopWindowState(
  handler: (state: EkakiWindowState) => void,
): () => void {
  const subscribe = getBridge()?.subscribeWindowState;
  if (subscribe) return subscribe(handler);
  return () => {};
}

export async function setDesktopAutoCreationActive(active: boolean): Promise<void> {
  await getBridge()?.setAutoCreationActive?.(active);
}

export async function getDesktopAppVersion(): Promise<string> {
  const getVersion = getBridge()?.getAppVersion;
  if (getVersion) {
    try {
      const version = await getVersion();
      if (typeof version === 'string' && version.trim()) return version.trim();
    } catch {
      // Fall back to build-time package version.
    }
  }
  return typeof __EKAKI_APP_VERSION__ === 'string' ? __EKAKI_APP_VERSION__ : '0.1.3';
}

export async function openDesktopExternalUrl(url: string): Promise<void> {
  const openUrl = getBridge()?.openExternalUrl;
  if (openUrl) {
    await openUrl(url);
    return;
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export async function installDesktopUpdate(installerPath: string): Promise<void> {
  const install = getBridge()?.installDownloadedUpdate;
  if (!install) {
    throw new Error('请在 Ekaki 桌面端安装更新');
  }
  await install(installerPath);
}

export function getDesktopFilePath(file: File): string | null {
  try {
    const value = getBridge()?.getPathForFile?.(file);
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}
