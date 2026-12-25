import { create } from 'zustand';
import {
  getDesktopAppVersion,
  installDesktopUpdate,
  isDesktopRuntime,
  openDesktopExternalUrl,
} from '@/lib/desktop-ipc';
import { flushStudioLibrarySave } from '@/lib/studioLibrary';
import {
  cancelUpdateDownload,
  checkForUpdates as checkForUpdatesApi,
  dismissUpdateVersion,
  downloadUpdate,
  getMockUpdateVersion,
  getUpdateSettings,
  saveUpdateSettings,
  subscribeUpdaterProgress,
  type UpdateDownloadProgressEvent,
  type UpdateReleaseInfo,
  type UpdateSettings,
} from '@/lib/updaterApi';
import { useStudioStore } from '@/stores/studioStore';

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error';

const RELEASES_PAGE_URL = 'https://github.com/hy342736/Ekaki/releases';

interface UpdateStoreState {
  currentVersion: string;
  settings: UpdateSettings;
  phase: UpdatePhase;
  release: UpdateReleaseInfo | null;
  message: string | null;
  downloadProgress: UpdateDownloadProgressEvent | null;
  downloadedPath: string | null;
  downloadedSha256: string | null;
  downloadedVerified: boolean;
  popupVisible: boolean;
  autoCheckScheduled: boolean;
  confirmInstallWithAutoCreation: boolean;

  initUpdater: () => Promise<void>;
  checkForUpdates: (options?: { manual?: boolean }) => Promise<void>;
  dismissPopup: () => Promise<void>;
  setAutoCheck: (enabled: boolean) => Promise<void>;
  startDownload: () => Promise<void>;
  cancelDownload: () => Promise<void>;
  cancelInstallConfirm: () => void;
  installAndRestart: (forceStopAutoCreation?: boolean) => Promise<void>;
  openReleasePage: () => Promise<void>;
}

let progressUnsubscribe: (() => void) | null = null;
let initStarted = false;

function extractErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+': Error:\s*/, '');
}

const defaultVersion =
  typeof __EKAKI_APP_VERSION__ === 'string' ? __EKAKI_APP_VERSION__ : '0.1.2';

export const useUpdateStore = create<UpdateStoreState>()((set, get) => ({
  currentVersion: defaultVersion,
  settings: {
    auto_check: true,
    dismissed_version: null,
    last_checked_at: null,
  },
  phase: 'idle',
  release: null,
  message: null,
  downloadProgress: null,
  downloadedPath: null,
  downloadedSha256: null,
  downloadedVerified: false,
  popupVisible: false,
  autoCheckScheduled: false,
  confirmInstallWithAutoCreation: false,

  initUpdater: async () => {
    if (initStarted) return;
    initStarted = true;

    if (!progressUnsubscribe) {
      progressUnsubscribe = subscribeUpdaterProgress((event) => {
        set((state) => {
          if (state.phase !== 'downloading' && state.phase !== 'ready') return state;
          return { downloadProgress: event };
        });
      });
    }

    const [version, settings] = await Promise.all([
      getDesktopAppVersion().catch(() => defaultVersion),
      getUpdateSettings().catch(() => get().settings),
    ]);
    set({ currentVersion: version, settings });

    const hasMockUpdate = Boolean(getMockUpdateVersion());
    if (!settings.auto_check || (!isDesktopRuntime() && !hasMockUpdate)) {
      return;
    }

    set({ autoCheckScheduled: true });
    const delayMs = hasMockUpdate ? 200 : 3500;
    window.setTimeout(() => {
      void get().checkForUpdates({ manual: false });
    }, delayMs);
  },

  checkForUpdates: async ({ manual = true } = {}) => {
    const state = get();
    if (
      state.phase === 'checking' ||
      state.phase === 'downloading' ||
      state.phase === 'installing'
    ) {
      return;
    }

    set({
      phase: 'checking',
      message: manual ? '正在检查新版本…' : state.message,
    });

    try {
      const result = await checkForUpdatesApi(state.currentVersion);
      const nextSettings: UpdateSettings = {
        ...get().settings,
        last_checked_at: result.checked_at,
      };

      if (result.status === 'update_available' && result.release) {
        const sameReady =
          get().downloadedPath &&
          get().release?.version === result.release.version;
        set({
          settings: nextSettings,
          phase: sameReady ? 'ready' : 'available',
          release: result.release,
          message: result.message,
          popupVisible: manual ? false : !result.dismissed,
        });
        return;
      }

      if (result.status === 'up_to_date') {
        set({
          settings: nextSettings,
          phase: 'up_to_date',
          release: result.release,
          message: result.message,
          popupVisible: false,
        });
        return;
      }

      set({
        phase: manual ? 'error' : 'idle',
        message: manual ? result.message : null,
      });
    } catch (error) {
      const message = extractErrorMessage(error);
      set({
        phase: manual ? 'error' : 'idle',
        message: manual ? `检查更新失败：${message}` : null,
      });
    }
  },

  dismissPopup: async () => {
    const version = get().release?.version ?? null;
    set({ popupVisible: false });
    if (!version) return;
    try {
      const saved = await dismissUpdateVersion(version);
      set({ settings: saved });
    } catch {
      set((state) => ({
        settings: { ...state.settings, dismissed_version: version },
      }));
    }
  },

  setAutoCheck: async (enabled) => {
    const next: UpdateSettings = { ...get().settings, auto_check: enabled };
    set({ settings: next });
    try {
      const saved = await saveUpdateSettings(next);
      set({ settings: saved });
    } catch (error) {
      useStudioStore
        .getState()
        .showToast(`保存自动更新设置失败：${extractErrorMessage(error)}`, 'warn');
    }
  },

  startDownload: async () => {
    const release = get().release;
    if (!release) return;
    if (!release.asset_url) {
      await get().openReleasePage();
      return;
    }
    if (get().phase === 'downloading' || get().phase === 'installing') return;

    set({
      phase: 'downloading',
      message: `正在下载 v${release.version}…`,
      downloadProgress: {
        version: release.version,
        downloaded_bytes: 0,
        total_bytes: release.asset_size,
        percent: release.asset_size ? 0 : null,
      },
      confirmInstallWithAutoCreation: false,
    });

    try {
      const result = await downloadUpdate({
        version: release.version,
        assetUrl: release.asset_url,
        assetName: release.asset_name,
        expectedSha256: release.sha256,
      });
      set({
        phase: 'ready',
        downloadedPath: result.file_path,
        downloadedSha256: result.sha256,
        downloadedVerified: result.verified,
        message: result.verified
          ? `v${result.version} 已下载并通过 SHA-256 校验，可随时安装并重启`
          : `v${result.version} 已下载完成，可随时安装并重启`,
        downloadProgress: {
          version: result.version,
          downloaded_bytes: result.file_size,
          total_bytes: result.file_size,
          percent: 100,
        },
      });
    } catch (error) {
      const msg = extractErrorMessage(error);
      if (msg.includes('取消')) {
        set({
          phase: 'available',
          message: '已取消下载，可随时重新开始',
          downloadProgress: null,
        });
        return;
      }
      set({
        phase: 'error',
        message: msg,
        downloadProgress: null,
      });
    }
  },

  cancelDownload: async () => {
    try {
      await cancelUpdateDownload();
    } catch {
      // Download may have already finished.
    }
  },

  cancelInstallConfirm: () => {
    set({ confirmInstallWithAutoCreation: false });
  },

  installAndRestart: async (forceStopAutoCreation = false) => {
    const path = get().downloadedPath;
    if (!path) return;
    const hasActiveRun = useStudioStore
      .getState()
      .autoCreationRuns.some((run) => run.status === 'running');
    if (hasActiveRun && !forceStopAutoCreation) {
      set({ confirmInstallWithAutoCreation: true });
      return;
    }

    set({
      phase: 'installing',
      confirmInstallWithAutoCreation: false,
      message: '正在保存工作区并启动安装程序…',
    });

    try {
      await flushStudioLibrarySave();
      await installDesktopUpdate(path);
    } catch (error) {
      set({
        phase: 'ready',
        message: extractErrorMessage(error),
      });
      useStudioStore
        .getState()
        .showToast(`无法启动安装程序：${extractErrorMessage(error)}`, 'warn');
    }
  },

  openReleasePage: async () => {
    const url = get().release?.release_url ?? RELEASES_PAGE_URL;
    try {
      await openDesktopExternalUrl(url);
    } catch (error) {
      useStudioStore
        .getState()
        .showToast(`无法打开发布页：${extractErrorMessage(error)}`, 'warn');
    }
  },
}));
