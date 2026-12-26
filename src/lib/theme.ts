import { useSyncExternalStore } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'ekaki.theme';
const listeners = new Set<() => void>();

let currentMode: ThemeMode = 'light';
let currentResolved: ResolvedTheme = 'light';
let initialized = false;

function readStoredMode(): ThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return 'light';
}

export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

export function applyTheme(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  currentMode = mode;
  currentResolved = resolved;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.style.colorScheme = resolved;
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('ekaki-theme-change', { detail: { mode, resolved } }),
    );
  }
  return resolved;
}

function notify() {
  for (const listener of listeners) listener();
}

export function initTheme(): void {
  const mode = readStoredMode();
  applyTheme(mode);
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
  mq?.addEventListener?.('change', () => {
    if (currentMode === 'system') {
      applyTheme('system');
      notify();
    }
  });
}

export function setThemeMode(mode: ThemeMode): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // Ignore storage access errors.
    }
  }
  applyTheme(mode);
  notify();
}

export function toggleLightDark(): void {
  setThemeMode(currentResolved === 'dark' ? 'light' : 'dark');
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let cachedSnapshot: { mode: ThemeMode; resolved: ResolvedTheme } = {
  mode: currentMode,
  resolved: currentResolved,
};
function getSnapshot() {
  if (cachedSnapshot.mode !== currentMode || cachedSnapshot.resolved !== currentResolved) {
    cachedSnapshot = { mode: currentMode, resolved: currentResolved };
  }
  return cachedSnapshot;
}

export function useTheme() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return {
    mode: snap.mode,
    resolved: snap.resolved,
    setTheme: setThemeMode,
    toggle: toggleLightDark,
  };
}
