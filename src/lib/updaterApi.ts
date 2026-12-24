import {
  invokeDesktop,
  isDesktopRuntime,
  subscribeDesktopEvents,
} from '@/lib/desktop-ipc';

export interface UpdateSettings {
  auto_check: boolean;
  dismissed_version: string | null;
  last_checked_at: string | null;
}

export interface UpdateReleaseInfo {
  version: string;
  tag: string;
  name: string;
  notes: string;
  published_at: string | null;
  release_url: string;
  asset_name: string | null;
  asset_url: string | null;
  asset_size: number | null;
  sha256: string | null;
}

export type UpdateCheckStatus = 'update_available' | 'up_to_date' | 'error';

export interface UpdateCheckResult {
  current_version: string;
  status: UpdateCheckStatus;
  update_available: boolean;
  dismissed: boolean;
  checked_at: string;
  release: UpdateReleaseInfo | null;
  message: string;
}

export interface UpdateDownloadProgressEvent {
  version: string;
  downloaded_bytes: number;
  total_bytes: number | null;
  percent: number | null;
}

export interface UpdateDownloadResult {
  version: string;
  file_path: string;
  file_size: number;
  sha256: string;
  verified: boolean;
}

const MOCK_STORAGE_KEY = 'ekaki.mockUpdateSettings';
const mockProgressListeners = new Set<(event: UpdateDownloadProgressEvent) => void>();
let mockDownloadCancelled = false;

declare global {
  interface Window {
    __EKAKI_MOCK_UPDATE__?: string;
  }
}

function useMock(): boolean {
  return !isDesktopRuntime() || import.meta.env.VITE_S1_MOCK === '1';
}

export function getMockUpdateVersion(): string | null {
  if (typeof window === 'undefined' || !useMock()) return null;
  if (typeof window.__EKAKI_MOCK_UPDATE__ === 'string' && window.__EKAKI_MOCK_UPDATE__.trim()) {
    return window.__EKAKI_MOCK_UPDATE__.trim().replace(/^v/i, '');
  }
  const param = new URLSearchParams(window.location.search).get('mockUpdate');
  if (param && param.trim()) return param.trim().replace(/^v/i, '');
  return null;
}

function readMockSettings(): UpdateSettings {
  try {
    const raw = window.localStorage.getItem(MOCK_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<UpdateSettings>;
      return {
        auto_check: parsed.auto_check !== false,
        dismissed_version:
          typeof parsed.dismissed_version === 'string' ? parsed.dismissed_version : null,
        last_checked_at:
          typeof parsed.last_checked_at === 'string' ? parsed.last_checked_at : null,
      };
    }
  } catch {
    // Ignore storage read errors in mock mode.
  }
  return { auto_check: true, dismissed_version: null, last_checked_at: null };
}

function writeMockSettings(settings: UpdateSettings): UpdateSettings {
  try {
    window.localStorage.setItem(MOCK_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage write errors in mock mode.
  }
  return { ...settings };
}

export function getUpdateSettings(): Promise<UpdateSettings> {
  if (useMock()) return Promise.resolve(readMockSettings());
  return invokeDesktop<UpdateSettings>('get_update_settings');
}

export function saveUpdateSettings(settings: UpdateSettings): Promise<UpdateSettings> {
  if (useMock()) return Promise.resolve(writeMockSettings(settings));
  return invokeDesktop<UpdateSettings>('save_update_settings', { settings });
}

export function dismissUpdateVersion(version: string | null): Promise<UpdateSettings> {
  if (useMock()) {
    const current = readMockSettings();
    const normalized = version?.trim().replace(/^v/i, '') || null;
    return Promise.resolve(writeMockSettings({ ...current, dismissed_version: normalized }));
  }
  return invokeDesktop<UpdateSettings>('dismiss_update_version', { version });
}

export async function checkForUpdates(currentVersion: string): Promise<UpdateCheckResult> {
  if (useMock()) {
    const mockVer = getMockUpdateVersion();
    const checkedAt = new Date().toISOString();
    const current = readMockSettings();
    writeMockSettings({ ...current, last_checked_at: checkedAt });
    await new Promise((resolve) => window.setTimeout(resolve, 60));
    if (mockVer && mockVer !== currentVersion.replace(/^v/i, '')) {
      const dismissed = current.dismissed_version === mockVer;
      return {
        current_version: currentVersion,
        status: 'update_available',
        update_available: true,
        dismissed,
        checked_at: checkedAt,
        release: {
          version: mockVer,
          tag: `v${mockVer}`,
          name: `Ekaki v${mockVer}`,
          notes:
            '## 更新亮点\n- 新增桌面端自动更新检查与一次性右下角提示\n- 优化工作台会话导航与参数抽屉细节\n- 覆盖升级完整保留本地记忆、卡片与设置',
          published_at: checkedAt,
          release_url: `https://github.com/hy342736/Ekaki/releases/tag/v${mockVer}`,
          asset_name: `Ekaki-Setup-${mockVer}.exe`,
          asset_url: `https://github.com/hy342736/Ekaki/releases/download/v${mockVer}/Ekaki-Setup-${mockVer}.exe`,
          asset_size: 136_000_000,
          sha256: '436b6d3322b2952991e5df6aad2786a1b9dafd4948e6c84ab434f37f5fa47561',
        },
        message: `发现新版本 v${mockVer}（当前 v${currentVersion}）`,
      };
    }
    return {
      current_version: currentVersion,
      status: 'up_to_date',
      update_available: false,
      dismissed: false,
      checked_at: checkedAt,
      release: null,
      message: `当前已是最新版本（v${currentVersion}）`,
    };
  }
  return invokeDesktop<UpdateCheckResult>('check_for_updates', { currentVersion });
}

export async function downloadUpdate(params: {
  version: string;
  assetUrl: string;
  assetName?: string | null;
  expectedSha256?: string | null;
}): Promise<UpdateDownloadResult> {
  if (useMock()) {
    mockDownloadCancelled = false;
    const total = 136_000_000;
    for (const pct of [22, 54, 83, 100]) {
      await new Promise((resolve) => window.setTimeout(resolve, 90));
      if (mockDownloadCancelled) throw new Error('已取消更新下载');
      const event: UpdateDownloadProgressEvent = {
        version: params.version,
        downloaded_bytes: Math.round((total * pct) / 100),
        total_bytes: total,
        percent: pct,
      };
      for (const listener of mockProgressListeners) listener(event);
    }
    return {
      version: params.version,
      file_path: `C:\\Users\\Mock\\AppData\\Local\\Temp\\ekaki-updates\\Ekaki-Setup-${params.version}.exe`,
      file_size: total,
      sha256:
        params.expectedSha256 ??
        '436b6d3322b2952991e5df6aad2786a1b9dafd4948e6c84ab434f37f5fa47561',
      verified: Boolean(params.expectedSha256),
    };
  }
  return invokeDesktop<UpdateDownloadResult>('download_update', {
    version: params.version,
    assetUrl: params.assetUrl,
    assetName: params.assetName ?? null,
    expectedSha256: params.expectedSha256 ?? null,
  });
}

export function cancelUpdateDownload(): Promise<boolean> {
  if (useMock()) {
    mockDownloadCancelled = true;
    return Promise.resolve(true);
  }
  return invokeDesktop<boolean>('cancel_update_download');
}

export function subscribeUpdaterProgress(
  handler: (event: UpdateDownloadProgressEvent) => void,
): () => void {
  if (useMock()) {
    mockProgressListeners.add(handler);
    return () => {
      mockProgressListeners.delete(handler);
    };
  }
  return subscribeDesktopEvents((event, payload) => {
    if (event === 'updater:progress') {
      handler(payload as UpdateDownloadProgressEvent);
    }
  });
}
