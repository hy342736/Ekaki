import { useEffect, useState } from 'react';
import {
  controlDesktopWindow,
  getDesktopWindowState,
  subscribeDesktopWindowState,
} from '@/lib/desktop-ipc';
import { cn } from '@/lib/utils';
import type { EkakiWindowState } from '@/types/ekaki-bridge';

interface WindowControlsProps {
  tone?: 'light' | 'dark';
  className?: string;
}

export function WindowControls({ tone = 'light', className }: WindowControlsProps) {
  const [state, setState] = useState<EkakiWindowState>({
    maximized: false,
    fullScreen: false,
  });

  useEffect(() => {
    let active = true;
    void getDesktopWindowState()
      .then((initial) => {
        if (active) setState(initial);
      })
      .catch(() => undefined);
    const unsubscribe = subscribeDesktopWindowState((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const dark = tone === 'dark';
  const baseButtonClass =
    'grid h-full w-[46px] place-items-center transition-colors focus-visible:outline-none';
  const neutralButtonClass = dark
    ? 'text-ink-on-dark/80 hover:bg-ink-on-dark/15 hover:text-ink-on-dark active:bg-ink-on-dark/25'
    : 'text-ink-secondary hover:bg-surface-hover hover:text-ink active:bg-border-subtle';

  const restoreOrMaxLabel = state.fullScreen
    ? '退出全屏'
    : state.maximized
      ? '向下还原'
      : '最大化';
  const restoreOrMaxTitle = state.fullScreen
    ? '退出全屏（F11）'
    : state.maximized
      ? '向下还原'
      : '最大化';
  const showRestoreGlyph = state.maximized || state.fullScreen;

  return (
    <div
      className={cn('app-no-drag flex h-12 shrink-0 items-stretch', className)}
      role="group"
      aria-label="窗口控制"
    >
      <span
        aria-hidden="true"
        className={cn(
          'my-auto mr-1 h-5 w-px',
          dark ? 'bg-ink-on-dark/15' : 'bg-border-subtle',
        )}
      />

      <button
        type="button"
        data-window-control="minimize"
        aria-label="最小化"
        title="最小化"
        onClick={() => void controlDesktopWindow('minimize')}
        className={cn(baseButtonClass, neutralButtonClass)}
      >
        <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden="true">
          <path d="M0 5H10" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>

      <button
        type="button"
        data-window-control="toggle-maximize"
        aria-label={restoreOrMaxLabel}
        title={restoreOrMaxTitle}
        onClick={() => void controlDesktopWindow('toggle-maximize')}
        className={cn(
          baseButtonClass,
          state.fullScreen
            ? dark
              ? 'bg-ink-on-dark/10 text-primary-sky hover:bg-ink-on-dark/20'
              : 'bg-primary-soft/60 text-primary-text hover:bg-primary-soft'
            : neutralButtonClass,
        )}
      >
        {showRestoreGlyph ? (
          <svg viewBox="0 0 10 10" className="size-2.5" fill="none" aria-hidden="true">
            <path d="M2.5 2.5V0.5H9.5V7.5H7.5" stroke="currentColor" strokeWidth="1.15" />
            <rect x="0.5" y="2.5" width="7" height="7" stroke="currentColor" strokeWidth="1.15" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" className="size-2.5" fill="none" aria-hidden="true">
            <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        )}
      </button>

      <button
        type="button"
        data-window-control="close"
        aria-label="关闭"
        title="关闭"
        onClick={() => void controlDesktopWindow('close')}
        className={cn(
          baseButtonClass,
          dark
            ? 'text-ink-on-dark/80 hover:bg-danger hover:text-ink-on-dark active:bg-danger/90'
            : 'text-ink-secondary hover:bg-danger hover:text-ink-on-dark active:bg-danger/90',
        )}
      >
        <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden="true">
          <path d="M1 1L9 9M9 1L1 9" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>
    </div>
  );
}
