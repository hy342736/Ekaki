import type { DownloadTask } from '@/lib/modelHubApi';
import type { StudioSliceCreator, UiSlice } from '@/stores/types';

const ACTIVE_DOWNLOAD_STATUSES = new Set<DownloadTask['status']>(['queued', 'downloading', 'paused']);
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export const createUiSlice: StudioSliceCreator<UiSlice> = (set) => ({
  leftSidebarCollapsed: false,
  navSection: 'workspace',
  sessionTab: 'chat',
  comfyDrawerOpen: false,
  toast: null,
  overlayCount: 0,
  setupOverlayOpen: false,
  comfyInstallerOpen: false,
  modelHubLaunch: null,
  settingsAnchor: null,
  settingsOutputEndpoint: null,
  activeDownloads: [],

  toggleLeftSidebar: () =>
    set((s) => ({ leftSidebarCollapsed: !s.leftSidebarCollapsed })),
  setNavSection: (navSection) => set({ navSection, galleryRunId: undefined }),
  setSessionTab: (sessionTab, galleryRunId) => set({ sessionTab, galleryRunId, ...(galleryRunId && { outputFilter: 'all' }) }),
  toggleComfyDrawer: () =>
    set((s) => ({ comfyDrawerOpen: !s.comfyDrawerOpen })),
  setComfyDrawerOpen: (comfyDrawerOpen) => set({ comfyDrawerOpen }),

  showToast: (text, tone = 'info', action) => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toast: { id: Date.now(), text, tone, action } });
    toastTimer = setTimeout(() => {
      set({ toast: null });
    }, action ? 4800 : 2800);
  },

  dismissToast: () => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toast: null });
  },

  pushOverlay: () => set((s) => ({ overlayCount: s.overlayCount + 1 })),
  popOverlay: () =>
    set((s) => ({ overlayCount: Math.max(0, s.overlayCount - 1) })),
  setSetupOverlayOpen: (setupOverlayOpen) => set({ setupOverlayOpen }),
  setComfyInstallerOpen: (comfyInstallerOpen) => set({ comfyInstallerOpen }),
  openModelHub: (req) => set({
    setupOverlayOpen: false,
    comfyInstallerOpen: false,
    navSection: 'loras',
    galleryRunId: undefined,
    modelHubLaunch: req ?? { tab: 'kits' },
  }),
  consumeModelHubLaunch: () => set({ modelHubLaunch: null }),
  setSettingsAnchor: (settingsAnchor) => set({ settingsAnchor, settingsOutputEndpoint: null }),
  openSettingsAt: (anchor, outputEndpoint) =>
    set({
      setupOverlayOpen: false,
      navSection: 'settings',
      settingsAnchor: anchor,
      settingsOutputEndpoint: outputEndpoint ?? null,
    }),
  setActiveDownloads: (tasks) =>
    set({ activeDownloads: tasks.filter((task) => ACTIVE_DOWNLOAD_STATUSES.has(task.status)) }),
  upsertDownloadTask: (task) =>
    set((s) => {
      const rest = s.activeDownloads.filter((item) => item.id !== task.id);
      return {
        activeDownloads: ACTIVE_DOWNLOAD_STATUSES.has(task.status) ? [task, ...rest] : rest,
      };
    }),
});
