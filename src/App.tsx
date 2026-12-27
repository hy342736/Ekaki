import { useEffect, useState } from 'react';
import { ShotLightboxModal } from '@/components/comfy/ShotLightboxModal';
import { LightweightMaskModal } from '@/components/inpaint/LightweightMaskModal';
import { AgentApprovalDialog } from '@/components/layout/AgentApprovalDialog';
import { CenterStage } from '@/components/layout/CenterStage';
import { LeftSidebar } from '@/components/layout/LeftSidebar';
import { RightComfyDrawer } from '@/components/layout/RightComfyDrawer';
import { OnePageSetupChecklist } from '@/components/setup/OnePageSetupChecklist';
import { ComfyInstallerModal } from '@/components/setup/ComfyInstallerModal';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useAgentApprovals } from '@/lib/agentPermissions';
import {
  controlDesktopWindow,
  getDesktopWindowState,
  isDesktopRuntime,
} from '@/lib/desktop-ipc';
import { listDownloads, subscribeDownloadProgress } from '@/lib/modelHubApi';
import { isTauriRuntime, subscribeComfyEvents } from '@/lib/tauri-ipc';
import { initializeStudioLibrary } from '@/lib/studioLibrary';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import { useUpdateStore } from '@/stores/updateStore';

export function App() {
  const toast = useStudioStore((s) => s.toast);
  const [libraryReady, setLibraryReady] = useState(false);

  useEffect(() => {
    void initializeStudioLibrary().finally(() => setLibraryReady(true));
  }, []);

  useEffect(() => {
    if (!libraryReady) return;
    void useUpdateStore.getState().initUpdater();
  }, [libraryReady]);

  // Poll GPU VRAM & ComfyUI health in desktop runtime
  useEffect(() => {
    if (!libraryReady || !isTauriRuntime()) return;
    void useStudioStore.getState().initLocalComfyDiscovery();
    const poll = () => {
      const state = useStudioStore.getState();
      const visible = document.visibilityState === 'visible';
      if (visible) void state.pollHardwareAndComfy();
      if (visible || state.autoCreationRuns.some((run) => run.currentShotId)) void state.recoverQueuedComfyJobs();
    };
    poll();
    const id = window.setInterval(poll, 3000);
    return () => window.clearInterval(id);
  }, [libraryReady]);

  // Subscribe to real-time ComfyUI WS events emitted from Rust backend
  useEffect(() => {
    return subscribeComfyEvents({
      onProgress: (ev) => useStudioStore.getState().handleComfyProgress(ev),
      onPreview: (ev) => useStudioStore.getState().handleComfyPreview(ev),
      onCompleted: (ev) => useStudioStore.getState().handleComfyCompleted(ev),
      onError: (ev) => useStudioStore.getState().handleComfyError(ev),
    });
  }, []);

  // Track global background model downloads across all views
  useEffect(() => {
    if (!libraryReady || !isTauriRuntime()) return;
    let active = true;
    const notifiedCompleted = new Set<string>();
    const notifiedFailed = new Set<string>();
    void listDownloads().then(
      (tasks) => {
        if (!active) return;
        for (const task of tasks) {
          if (task.status === 'completed') notifiedCompleted.add(task.id);
          if (task.status === 'failed') notifiedFailed.add(task.id);
        }
        useStudioStore.getState().setActiveDownloads(tasks);
      },
      () => undefined,
    );
    const unlisten = subscribeDownloadProgress((task) => {
      const store = useStudioStore.getState();
      store.upsertDownloadTask(task);
      if (task.status === 'completed' && !notifiedCompleted.has(task.id)) {
        notifiedCompleted.add(task.id);
        store.showToast(
          `已下载并归档 ${task.file_name}${task.profile_saved ? '（已自动填入 LoRA 档案）' : ''}`,
          'keep',
          { label: '查看本地 LoRA', onClick: () => useStudioStore.getState().setNavSection('loras') },
        );
        if (store.comfyConnected) {
          void store.refreshComfyEnvironment();
        }
      } else if (task.status === 'failed' && !notifiedFailed.has(task.id)) {
        notifiedFailed.add(task.id);
        store.showToast(
          `下载失败：${task.file_name}${task.error ? ` · ${task.error}` : ''}`,
          'warn',
          { label: '查看队列', onClick: () => useStudioStore.getState().openModelHub({ tab: 'civitai' }) },
        );
      }
    });
    return () => {
      active = false;
      unlisten();
    };
  }, [libraryReady]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'F11' &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.shiftKey &&
        isDesktopRuntime()
      ) {
        e.preventDefault();
        void controlDesktopWindow('toggle-fullscreen');
        return;
      }
      const state = useStudioStore.getState();
      if (state.setupOverlayOpen || useAgentApprovals.getState().pending.length) return;
      const target = e.target as HTMLElement | null;
      const isTyping = Boolean(
        target?.closest('input, textarea, select, [contenteditable="true"]'),
      );

      if (state.inpaintShotId || e.defaultPrevented || target?.closest('[data-creation-dialog]')) return;
      const inMenu = target?.closest('[role="menu"], [role="dialog"][aria-label="创作设置"], [role="dialog"][aria-label="创作指令"], [data-conversation-context]');
      if (e.key === 'Escape') {
        if (state.lightboxShotId) {
          state.closeLightbox();
          return;
        }
        if (!isTyping && !inMenu && !state.overlayCount && isDesktopRuntime()) {
          void getDesktopWindowState().then((winState) => {
            if (winState.fullScreen) void controlDesktopWindow('exit-fullscreen');
          });
        }
        return;
      }

      if (isTyping || inMenu || e.altKey || e.ctrlKey || e.metaKey) return;

      const key = e.key.toLowerCase();

      // Rightmost ComfyUI drawer quick toggle
      if (key === ']') {
        e.preventDefault();
        state.toggleComfyDrawer();
        return;
      }

      // Left sidebar quick toggle
      if (key === '[') {
        e.preventDefault();
        state.toggleLeftSidebar();
        return;
      }

      if (!['k', 'x', 'r', 'e'].includes(key)) return;
      let activeId = state.lightboxShotId;
      if (!activeId && state.navSection === 'workspace' && !state.overlayCount) {
        const shot = document.querySelector<HTMLElement>('[data-gallery-shot]:hover')
          ?? target?.closest<HTMLElement>('[data-gallery-shot]')
          ?? document.querySelector<HTMLElement>('[data-gallery-primary]');
        activeId = shot?.dataset.galleryShot ?? null;
        if (!activeId && state.sessionTab === 'chat') {
          activeId = state.shots.find(shot => shot.id === state.heroShotId && shot.sessionId === state.activeSessionId)?.id ?? null;
        }
      }
      if (!activeId) return;

      if (key === 'k') {
        e.preventDefault();
        state.toggleKeepShot(activeId);
      } else if (key === 'x') {
        e.preventDefault();
        state.toggleDropShot(activeId);
      } else if (key === 'r') {
        e.preventDefault();
        state.rerollShot(activeId);
      } else if (key === 'e') {
        e.preventDefault();
        state.openInpaint(activeId);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  if (!libraryReady) return <div role="status" className="p-4 text-ink-muted">正在打开配方库…</div>;

  return (
    <TooltipProvider delayDuration={300}>
      <div className="fixed inset-0 flex min-h-0 min-w-0 overflow-hidden bg-app text-ink">
        {/* Left: Workspaces / Projects, Character Cards, Profiles, Settings */}
        <LeftSidebar />

        {/* Center: Main Agent Stage (Upper Stream/Gallery + Bottom Composer) */}
        <CenterStage />

        {/* Rightmost: On-Demand Collapsible ComfyUI Native Webview Split Pane */}
        <RightComfyDrawer />

        <LightweightMaskModal />
        <ShotLightboxModal />
        <OnePageSetupChecklist />
        <ComfyInstallerModal />
        <AgentApprovalDialog />

        {toast ? (
          <div
            role="status"
            aria-live="polite"
            className={cn(
              'fixed top-14 left-1/2 z-50 max-w-[min(560px,calc(100vw-2rem))] -translate-x-1/2 rounded-full bg-surface shadow-float',
              toast.action ? 'pointer-events-auto' : 'pointer-events-none',
            )}
          >
            <div
              className={cn(
                'flex items-center gap-3 rounded-full border px-4 py-1.5 text-[12.5px] font-semibold',
                toast.tone === 'keep'
                  ? 'border-keep/70 bg-keep-soft text-keep-text'
                  : toast.tone === 'warn'
                    ? 'border-warn/70 bg-warn-soft text-warn-text'
                    : 'border-primary/45 bg-surface text-ink',
              )}
            >
              <span className="truncate">{toast.text}</span>
              {toast.action ? (
                <button
                  type="button"
                  onClick={() => {
                    toast.action?.onClick();
                    useStudioStore.getState().dismissToast();
                  }}
                  className="shrink-0 underline hover:opacity-80"
                >
                  {toast.action.label}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </TooltipProvider>
  );
}
