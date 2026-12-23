import { useCallback, useEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2, PanelRightClose, Plug, RefreshCw } from 'lucide-react';
import { WindowControls } from '@/components/layout/WindowControls';
import {
  controlDesktopWindow,
  getDesktopPlatform,
  getDesktopWindowState,
  isDesktopRuntime,
} from '@/lib/desktop-ipc';
import {
  getComfyDrawerSnapshot,
  hideComfyWebview,
  isTauriRuntime,
  syncComfyWebview,
} from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';

const MIN_DRAWER_WIDTH = 340;
const MAX_DRAWER_WIDTH = 980;
const MIN_STAGE_WIDTH = 360;
const DRAWER_WIDTH_KEY = 'ekaki.comfyDrawerWidth';

function clampDrawerWidth(width: number, max: number) {
  return Math.max(MIN_DRAWER_WIDTH, Math.min(Math.max(max, MIN_DRAWER_WIDTH), Math.round(width)));
}

function readSavedWidth() {
  const saved = Number(localStorage.getItem(DRAWER_WIDTH_KEY)?.trim() || NaN);
  return Number.isFinite(saved) ? saved : null;
}

function measureSidebarWidth(collapsed: boolean) {
  const el = document.getElementById('left-sidebar');
  return el ? el.getBoundingClientRect().width : collapsed ? 56 : 252;
}

export function RightComfyDrawer() {
  const open = useStudioStore((s) => s.comfyDrawerOpen);
  const leftSidebarCollapsed = useStudioStore((s) => s.leftSidebarCollapsed);
  const toggleComfyDrawer = useStudioStore((s) => s.toggleComfyDrawer);
  const comfyEndpoint = useStudioStore((s) => s.comfyEndpoint);
  const comfyConnected = useStudioStore((s) => s.comfyConnected);
  const selectedWorkflow = useStudioStore((s) => s.selectedComfyWorkflow);
  const workflowTitle = useStudioStore((s) => s.activeWorkflowTopology?.title);
  const comfyLaunching = useStudioStore((s) => s.comfyLaunching);
  const inpaintShotId = useStudioStore((s) => s.inpaintShotId);
  const lightboxShotId = useStudioStore((s) => s.lightboxShotId);
  const overlayCount = useStudioStore((s) => s.overlayCount);
  const setupOverlayOpen = useStudioStore((s) => s.setupOverlayOpen);
  const syncWorkflowToRecipe = useStudioStore((s) => s.syncWorkflowToRecipe);
  const launchLocalComfy = useStudioStore((s) => s.launchLocalComfy);

  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [sidebarWidth, setSidebarWidth] = useState(() => measureSidebarWidth(leftSidebarCollapsed));
  const [preferredWidth, setPreferredWidth] = useState<number | null>(readSavedWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [focusMode, setFocusMode] = useState(false);
  const dragStart = useRef<{ x: number; width: number } | null>(null);
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const prevShowRef = useRef(false);

  useEffect(() => {
    if (!open) setFocusMode(false);
  }, [open]);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const isWinDesktop = isDesktopRuntime() && getDesktopPlatform() === 'win32';
  const shouldShowNativeWebview =
    isTauriRuntime() &&
    open &&
    comfyConnected &&
    dragWidth === null &&
    inpaintShotId === null &&
    lightboxShotId === null &&
    overlayCount === 0 &&
    !setupOverlayOpen;

  useEffect(() => {
    if (!open) return;
    const measure = () => {
      setViewportWidth(window.innerWidth);
      setSidebarWidth(measureSidebarWidth(leftSidebarCollapsed));
    };
    measure();

    const sidebar = document.getElementById('left-sidebar');
    const ro = sidebar ? new ResizeObserver(measure) : null;
    if (sidebar && ro) ro.observe(sidebar);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [open, leftSidebarCollapsed]);

  const maxWidth = Math.max(
    MIN_DRAWER_WIDTH,
    Math.min(
      MAX_DRAWER_WIDTH,
      Math.floor(viewportWidth * 0.75),
      Math.floor(viewportWidth - sidebarWidth - MIN_STAGE_WIDTH),
    ),
  );
  const defaultWidth = Math.max(MIN_DRAWER_WIDTH, Math.min(MAX_DRAWER_WIDTH, viewportWidth * 0.38));
  const width = focusMode ? viewportWidth : clampDrawerWidth(dragWidth ?? preferredWidth ?? defaultWidth, maxWidth);

  const saveWidth = (nextWidth: number) => {
    setPreferredWidth(nextWidth);
    localStorage.setItem(DRAWER_WIDTH_KEY, String(nextWidth));
  };

  const syncBounds = useCallback(() => {
    if (!isTauriRuntime()) return;
    if (!shouldShowNativeWebview) {
      void hideComfyWebview().catch(() => undefined);
      return;
    }
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;

    void syncComfyWebview(
      comfyEndpoint,
      {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      },
      true,
    ).catch(() => undefined);
  }, [comfyEndpoint, shouldShowNativeWebview]);

  useEffect(() => {
    syncBounds();
    const el = viewportRef.current;
    if (!el || !shouldShowNativeWebview) return;

    const ro = new ResizeObserver(() => syncBounds());
    ro.observe(el);
    window.addEventListener('resize', syncBounds);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', syncBounds);
    };
  }, [shouldShowNativeWebview, syncBounds]);

  useEffect(() => {
    const prev = prevShowRef.current;
    prevShowRef.current = shouldShowNativeWebview;
    if (shouldShowNativeWebview) {
      setSnapshotUrl(null);
      return;
    }
    if (prev && open && comfyConnected && isTauriRuntime()) {
      let cancelled = false;
      void hideComfyWebview()
        .then(() => getComfyDrawerSnapshot())
        .then((snap) => {
          if (!cancelled && snap) setSnapshotUrl(snap);
        })
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }
  }, [shouldShowNativeWebview, open, comfyConnected]);

  useEffect(() => {
    return () => {
      if (isTauriRuntime()) {
        void hideComfyWebview().catch(() => undefined);
      }
    };
  }, []);

  if (!open) return null;

  return (
    <aside
      id="comfy-drawer"
      aria-label="ComfyUI 原生节点画布抽屉"
      style={{ width }}
      className={cn(
        'flex h-full min-h-0 flex-none flex-col border-l border-border-subtle transition-[width,transform,box-shadow] duration-200',
        focusMode ? 'fixed inset-0 z-40 border-l-0 shadow-float' : 'relative',
        comfyConnected ? 'bg-island-dark text-ink-on-dark' : 'bg-surface text-ink',
      )}
    >
      {/* Clean 56px Drawer Header */}
      <div
        onDoubleClick={(event) => {
          if (!isWinDesktop) return;
          const target = event.target as HTMLElement | null;
          if (target?.closest('button, a, input, select, textarea, [role="button"], .app-no-drag')) {
            return;
          }
          void getDesktopWindowState().then((winState) => {
            if (winState.fullScreen) void controlDesktopWindow('exit-fullscreen');
          });
        }}
        className={cn(
          'flex h-14 flex-none items-center justify-between border-b pl-3.5 font-mono text-[12px]',
          isWinDesktop ? 'app-drag pr-0' : 'pr-3.5',
          comfyConnected
            ? 'border-primary-sky/20 bg-island-bar text-ink-on-dark'
            : 'sky-diag-stripe border-border-subtle bg-primary-soft/75 text-ink',
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              'size-2 shrink-0 rounded-full',
              comfyConnected ? 'bg-keep' : 'bg-ink-muted/55',
            )}
            aria-hidden="true"
          />
          <span className="truncate font-bold">ComfyUI 原生画布</span>
          <span
            className={cn(
              'truncate text-[11px]',
              comfyConnected ? 'text-ink-on-dark/65' : 'text-ink-muted',
            )}
          >
            {comfyEndpoint.replace(/^https?:\/\//, '')}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => void syncWorkflowToRecipe()}
            disabled={!comfyConnected}
            title={
              comfyConnected
                ? '同步最近完成的任务到配方（读取最近完成的任务，与画布当前标签页无关）'
                : '未连接本地 ComfyUI'
            }
            aria-label="同步最近完成的工作流到配方"
            className={cn(
              'grid size-7 place-items-center rounded-chip transition-colors disabled:cursor-not-allowed disabled:opacity-35',
              comfyConnected
                ? 'text-ink-on-dark/80 hover:bg-ink-on-dark/15 hover:text-ink-on-dark'
                : 'text-ink-secondary hover:bg-surface hover:text-primary',
            )}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-pressed={focusMode}
            onClick={() => setFocusMode((value) => !value)}
            title={focusMode ? '还原 Ekaki 工作台' : '专注编辑 ComfyUI 画布'}
            aria-label={focusMode ? '还原 Ekaki 工作台' : '专注编辑 ComfyUI 画布'}
            className={cn(
              'grid size-7 place-items-center rounded-chip transition-colors',
              comfyConnected
                ? 'text-ink-on-dark/80 hover:bg-ink-on-dark/15 hover:text-ink-on-dark'
                : 'text-ink-secondary hover:bg-surface hover:text-primary',
            )}
          >
            {focusMode ? <Minimize2 className="size-3.5" aria-hidden="true" /> : <Maximize2 className="size-3.5" aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={toggleComfyDrawer}
            title="收起右侧 ComfyUI 画布（快捷键 ]）"
            aria-label="收起右侧 ComfyUI 画布"
            className={cn(
              'grid size-7 place-items-center rounded-chip transition-colors',
              comfyConnected
                ? 'text-ink-on-dark/80 hover:bg-ink-on-dark/15 hover:text-ink-on-dark'
                : 'text-ink-secondary hover:bg-surface hover:text-primary',
            )}
          >
            <PanelRightClose className="size-4" aria-hidden="true" />
          </button>
          {isWinDesktop ? (
            <WindowControls tone={comfyConnected ? 'dark' : 'light'} className="ml-1" />
          ) : null}
        </div>
      </div>

      {comfyConnected && (
        <div className="flex h-7 flex-none items-center border-b border-primary-sky/20 bg-island-bar px-3.5 text-[11px] text-ink-on-dark/65">
          <span className="truncate" title={workflowTitle || selectedWorkflow}>当前配方 · {selectedWorkflow ? workflowTitle || selectedWorkflow : '自动匹配工作流'}</span>
        </div>
      )}

      {/* Native Child Webview Viewport Mount Area */}
      <div
        ref={viewportRef}
        className={cn(
          'relative flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center',
          !comfyConnected && 'sky-tech-grid',
        )}
      >
        {comfyConnected ? (
          isTauriRuntime() ? (
            <>
              {!shouldShowNativeWebview && snapshotUrl && (
                <img
                  src={snapshotUrl}
                  alt="ComfyUI 画布暂存快照"
                  className="pointer-events-none absolute inset-0 size-full object-cover opacity-85"
                />
              )}
              <span
                className={cn(
                  'font-mono text-[12px]',
                  !shouldShowNativeWebview && snapshotUrl
                    ? 'absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-chip bg-island-bar/85 px-2.5 py-1 text-ink-on-dark'
                    : 'text-ink-on-dark/45',
                )}
              >
                正在投影 {comfyEndpoint} …
              </span>
            </>
          ) : (
            <span className="font-mono text-[12px] text-ink-on-dark/70">
              {comfyEndpoint} 在线，请在桌面端打开画布。
            </span>
          )
        ) : (
          <>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-4 left-4 size-3.5 border-t-2 border-l-2 border-primary/45"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-4 right-4 size-3.5 border-t-2 border-r-2 border-primary/45"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-4 left-4 size-3.5 border-b-2 border-l-2 border-primary/45"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-4 bottom-4 size-3.5 border-r-2 border-b-2 border-primary/45"
            />

            <div className="grid size-11 place-items-center rounded-card border border-primary/30 bg-primary-soft text-primary">
              <Plug className="size-4" aria-hidden="true" />
            </div>
            <h2 className="mt-3 text-[15px] font-bold text-ink">
              {comfyLaunching ? '正在启动本地 ComfyUI…' : '本地 ComfyUI 未连接'}
            </h2>
            <p className="mt-1.5 max-w-[260px] text-[12.5px] leading-relaxed text-ink-secondary">
              {isTauriRuntime() ? '连接后可在这里查看和编辑工作流。' : '请在 Ekaki 桌面端连接本机画布。'}
            </p>
            {isTauriRuntime() ? (
              <button
                type="button"
                disabled={comfyLaunching}
                onClick={() => void launchLocalComfy()}
                className="p3-cut-btn mt-4 inline-flex h-8 items-center bg-primary px-4 text-[12.5px] font-bold text-ink-on-dark shadow-card transition-colors hover:bg-primary-hover disabled:opacity-50"
              >
                {comfyLaunching ? '启动等待中…' : '启动 ComfyUI'}
              </button>
            ) : null}
          </>
        )}
      </div>

      <div
        role="separator"
        aria-label="调整 ComfyUI 画布抽屉宽度"
        aria-orientation="vertical"
        aria-controls="comfy-drawer"
        aria-valuemin={MIN_DRAWER_WIDTH}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
        tabIndex={0}
        className={cn(
          'absolute inset-y-0 -left-1 z-30 w-2 cursor-col-resize touch-none after:absolute after:inset-y-0 after:left-[3px] after:w-px hover:after:bg-primary focus-visible:after:bg-primary',
          dragWidth !== null && 'after:bg-primary',
        )}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          dragStart.current = { x: event.clientX, width };
          setDragWidth(width);
        }}
        onPointerMove={(event) => {
          const start = dragStart.current;
          if (start && event.currentTarget.hasPointerCapture(event.pointerId)) {
            setDragWidth(clampDrawerWidth(start.width + start.x - event.clientX, maxWidth));
          }
        }}
        onPointerUp={(event) => {
          const start = dragStart.current;
          if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const next = clampDrawerWidth(start.width + start.x - event.clientX, maxWidth);
          if (next !== start.width) saveWidth(next);
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onLostPointerCapture={() => {
          dragStart.current = null;
          setDragWidth(null);
        }}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 32 : 8;
          let nextWidth: number;
          switch (event.key) {
            case 'ArrowLeft': nextWidth = width + step; break;
            case 'ArrowRight': nextWidth = width - step; break;
            case 'Home': nextWidth = MIN_DRAWER_WIDTH; break;
            case 'End': nextWidth = maxWidth; break;
            default: return;
          }
          event.preventDefault();
          const next = clampDrawerWidth(nextWidth, maxWidth);
          if (next !== width) saveWidth(next);
        }}
      />
    </aside>
  );
}
