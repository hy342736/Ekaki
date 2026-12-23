import { BrowserWindow, WebContentsView, shell } from 'electron';

export interface DrawerBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

function normalizeEndpoint(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

export class ComfyViewManager {
  private view: WebContentsView | null = null;
  private mounted = false;
  private currentOrigin: string | null = null;
  private lastSnapshot: string | null = null;
  private pendingHide: Promise<void> | null = null;

  constructor(private readonly window: BrowserWindow) {}

  private ensureView(): WebContentsView {
    if (this.view) return this.view;

    const view = new WebContentsView({
      webPreferences: {
        partition: 'persist:comfyui',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    view.setBackgroundColor('#0F203D');
    view.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          void shell.openExternal(url);
        }
      } catch {
        // Ignore invalid external URLs.
      }
      return { action: 'deny' };
    });

    this.view = view;
    return view;
  }

  async sync(url: string, bounds: DrawerBounds, visible: boolean): Promise<void> {
    if (this.pendingHide) {
      await this.pendingHide;
    }
    if (!visible || bounds.width < 10 || bounds.height < 10) {
      await this.hide();
      return;
    }

    const targetUrl = normalizeEndpoint(url);
    if (!targetUrl) {
      await this.hide();
      return;
    }

    const view = this.ensureView();
    const targetOrigin = new URL(targetUrl).origin;
    if (this.currentOrigin !== targetOrigin) {
      this.currentOrigin = targetOrigin;
      this.lastSnapshot = null;
      await view.webContents.loadURL(targetUrl).catch(() => undefined);
    }

    if (!this.mounted && !this.window.isDestroyed()) {
      this.window.contentView.addChildView(view);
      this.mounted = true;
    }

    view.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(10, Math.round(bounds.width)),
      height: Math.max(10, Math.round(bounds.height)),
    });
  }

  async hide(): Promise<void> {
    if (!this.view || !this.mounted) return;
    if (this.pendingHide) {
      await this.pendingHide;
      return;
    }

    this.pendingHide = (async () => {
      try {
        if (this.view && !this.view.webContents.isDestroyed()) {
          const image = await this.view.webContents.capturePage().catch(() => null);
          if (image && !image.isEmpty()) {
            const jpeg = image.toJPEG(78);
            this.lastSnapshot = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
          }
        }
      } finally {
        if (this.view && this.mounted && !this.window.isDestroyed()) {
          this.window.contentView.removeChildView(this.view);
        }
        this.mounted = false;
        this.pendingHide = null;
      }
    })();

    await this.pendingHide;
  }

  getSnapshot(): string | null {
    return this.lastSnapshot;
  }

  destroy() {
    if (this.view) {
      if (this.mounted && !this.window.isDestroyed()) {
        this.window.contentView.removeChildView(this.view);
      }
      this.mounted = false;
      if (!this.view.webContents.isDestroyed()) {
        this.view.webContents.close();
      }
      this.view = null;
    }
  }
}
