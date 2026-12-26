import { useEffect, useRef, useState } from 'react';
import { Brain, Cpu, Globe, Info, Monitor, Moon, Server, Sparkles, Sun } from 'lucide-react';
import { AboutSettingsSection } from '@/components/views/settings/AboutSettingsSection';
import { ApiSettingsSection } from '@/components/views/settings/ApiSettingsSection';
import { ComfySettingsSection } from '@/components/views/settings/ComfySettingsSection';
import { MemorySettingsSection } from '@/components/views/settings/MemorySettingsSection';
import { NetworkSettingsSection } from '@/components/views/settings/NetworkSettingsSection';
import { useTheme, type ThemeMode } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import { useUpdateStore } from '@/stores/updateStore';
import type { SettingsAnchor } from '@/stores/types';

type LocalSettingsAnchor = Exclude<SettingsAnchor, 'image-api'>;

const ANCHORS: Array<{
  id: LocalSettingsAnchor;
  label: string;
  subtitle: string;
  icon: typeof Server;
}> = [
  { id: 'comfy', label: 'ComfyUI', subtitle: '本地引擎与输出目录', icon: Server },
  { id: 'network', label: '网络', subtitle: '统一代理与连通诊断', icon: Globe },
  { id: 'llm', label: '对话 API', subtitle: '策划与提示词编译模型', icon: Sparkles },
  { id: 'memory', label: '创作记忆', subtitle: '长期喜好与避坑雷区', icon: Brain },
  { id: 'about', label: '关于与日志', subtitle: '软件更新、版本信息与日志', icon: Info },
];

export function SettingsView() {
  const settingsAnchor = useStudioStore((s) => s.settingsAnchor);
  const settingsOutputEndpoint = useStudioStore((s) => s.settingsOutputEndpoint);
  const setSettingsAnchor = useStudioStore((s) => s.setSettingsAnchor);
  const comfyConnected = useStudioStore((s) => s.comfyConnected);
  const comfyEndpoint = useStudioStore((s) => s.comfyEndpoint);
  const gpuName = useStudioStore((s) => s.gpuName);
  const vramUsedGb = useStudioStore((s) => s.vramUsedGb);
  const vramTotalGb = useStudioStore((s) => s.vramTotalGb);
  const networkSettings = useStudioStore((s) => s.networkSettings);
  const avoidRules = useStudioStore((s) => s.avoidRules);
  const updatePhase = useUpdateStore((s) => s.phase);
  const { mode: themeMode, setTheme } = useTheme();
  const hasUpdate =
    updatePhase === 'available' || updatePhase === 'downloading' || updatePhase === 'ready';

  const [outputEndpoint, setOutputEndpoint] = useState<string | null>(settingsOutputEndpoint);
  const [activeAnchor, setActiveAnchor] = useState<LocalSettingsAnchor>('comfy');
  const [openedAnchors, setOpenedAnchors] = useState<LocalSettingsAnchor[]>(['comfy']);
  const scrollHostRef = useRef<HTMLDivElement | null>(null);

  const selectAnchor = (anchor: LocalSettingsAnchor) => {
    setActiveAnchor(anchor);
    setOpenedAnchors((opened) => opened.includes(anchor) ? opened : [...opened, anchor]);
    if (scrollHostRef.current) {
      scrollHostRef.current.scrollTop = 0;
    }
  };

  useEffect(() => {
    if (!settingsAnchor) return;
    setOutputEndpoint(settingsOutputEndpoint);
    selectAnchor(settingsAnchor === 'image-api' ? 'comfy' : settingsAnchor);
    setSettingsAnchor(null);
  }, [settingsAnchor, settingsOutputEndpoint, setSettingsAnchor]);

  const sections: Record<LocalSettingsAnchor, React.ReactNode> = {
    comfy: <ComfySettingsSection outputEndpoint={outputEndpoint} />,
    network: <NetworkSettingsSection />,
    llm: <ApiSettingsSection activeTab="llm" />,
    memory: <MemorySettingsSection />,
    about: <AboutSettingsSection />,
  };

  const vramPct =
    vramTotalGb && vramTotalGb > 0 && vramUsedGb !== null
      ? Math.min(100, Math.round((vramUsedGb / vramTotalGb) * 100))
      : null;
  const shortGpu = gpuName ? gpuName.replace(/^NVIDIA\s+(GeForce\s+)?/i, '') : null;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      <div className="relative z-10 flex min-h-0 flex-1 flex-col px-5 pt-6 sm:px-8">
        <div className="mx-auto flex min-h-0 w-full max-w-[1040px] flex-1 flex-col gap-5">
          <header className="flex shrink-0 flex-wrap items-end justify-between gap-4 border-b border-border-subtle/55 pb-4">
            <div className="flex flex-col gap-1">
              <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-ink">
                工作台设置
              </h1>
              <p className="text-[12.5px] text-ink-secondary">
                管理本机 ComfyUI 引擎、代理网络、对话模型与创作记忆
              </p>
            </div>

            <div
              aria-label="运行状态遥测"
              className="flex flex-wrap items-center gap-2 font-mono text-[11px]"
            >
              <div className="flex items-center gap-2 rounded-full bg-app px-3 py-1">
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-2 rounded-full',
                    comfyConnected ? 'bg-keep' : 'bg-ink-muted/55',
                  )}
                />
                <span className="font-semibold text-ink">
                  {comfyConnected ? 'ComfyUI 在线' : 'ComfyUI 离线'}
                </span>
                <span className="text-ink-muted">
                  {comfyEndpoint.replace(/^https?:\/\//, '')}
                </span>
              </div>

              {(shortGpu || vramTotalGb) && (
                <div className="flex items-center gap-2 rounded-full bg-app px-3 py-1">
                  <Cpu className="size-3.5 shrink-0 text-primary-text" aria-hidden="true" />
                  <span className="max-w-36 truncate font-semibold text-ink">
                    {shortGpu ?? 'GPU'}
                  </span>
                  {vramUsedGb !== null && vramTotalGb ? (
                    <>
                      <span className="text-ink-secondary tabular-nums">
                        {vramUsedGb.toFixed(1)} / {vramTotalGb.toFixed(1)} GB
                      </span>
                      {vramPct !== null && (
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-12 overflow-hidden rounded-full bg-surface-subtle"
                        >
                          <span
                            style={{ width: `${vramPct}%` }}
                            className={cn(
                              'block h-full rounded-full transition-all',
                              vramPct >= 90
                                ? 'bg-danger'
                                : vramPct >= 70
                                  ? 'bg-warn'
                                  : 'bg-keep',
                            )}
                          />
                        </span>
                      )}
                    </>
                  ) : null}
                </div>
              )}

              <div className="flex items-center gap-1.5 rounded-full bg-app px-3 py-1">
                <Globe
                  className={cn(
                    'size-3.5 shrink-0',
                    networkSettings.proxy_enabled ? 'text-primary-text' : 'text-ink-muted',
                  )}
                  aria-hidden="true"
                />
                <span
                  className={cn(
                    'font-semibold',
                    networkSettings.proxy_enabled ? 'text-primary-text' : 'text-ink-muted',
                  )}
                >
                  {networkSettings.proxy_enabled ? '代理已开启' : '直连模式'}
                </span>
              </div>

              <div role="group" aria-label="界面主题" className="inline-flex items-center gap-0.5 rounded-full border border-border-subtle/55 bg-app p-0.5 font-sans">
                {([
                  { id: 'light' as ThemeMode, label: '浅色', icon: Sun },
                  { id: 'dark' as ThemeMode, label: '深色', icon: Moon },
                  { id: 'system' as ThemeMode, label: '跟随系统', icon: Monitor },
                ]).map(({ id, label, icon: ThemeIcon }) => {
                  const active = themeMode === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setTheme(id)}
                      className={cn(
                        'inline-flex h-6.5 items-center gap-1 rounded-full px-2.5 text-[11px] transition-all',
                        active
                          ? 'bg-surface font-semibold text-ink shadow-pill'
                          : 'font-medium text-ink-muted hover:text-ink',
                      )}
                    >
                      <ThemeIcon className="size-3" aria-hidden="true" />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </header>

          <div className="flex min-h-0 flex-1 flex-col gap-5 md:flex-row md:gap-7">
            <nav
              aria-label="设置分组导航"
              className="flex shrink-0 flex-row flex-wrap gap-1.5 md:w-[224px] md:flex-col md:overflow-y-auto md:pb-8"
            >
              {ANCHORS.map((item) => {
                const active = activeAnchor === item.id;
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => selectAnchor(item.id)}
                    className={cn(
                      'group relative flex items-center gap-2.5 overflow-hidden rounded-[10px] px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                      active
                        ? 'bg-app text-ink'
                        : 'text-ink-secondary hover:bg-app/60 hover:text-ink',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'grid size-7 shrink-0 place-items-center rounded-control transition-colors',
                        active
                          ? 'bg-surface text-primary-text shadow-subtle'
                          : 'text-ink-muted group-hover:text-ink',
                      )}
                    >
                      <Icon className="size-3.5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          'block truncate text-[12.5px]',
                          active ? 'font-semibold text-ink' : 'font-medium',
                        )}
                      >
                        {item.label}
                      </span>
                      <span className="hidden truncate text-[10.5px] text-ink-muted md:block">
                        {item.subtitle}
                      </span>
                    </span>
                    {item.id === 'comfy' && (
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-2 shrink-0 rounded-full',
                          comfyConnected ? 'bg-keep' : 'bg-ink-muted/40',
                        )}
                      />
                    )}
                    {item.id === 'network' && (
                      <span
                        className={cn(
                          'hidden rounded-chip px-1.5 py-0.5 font-mono text-[10px] font-semibold md:inline',
                          networkSettings.proxy_enabled
                            ? 'bg-primary-soft text-primary-text'
                            : 'bg-surface-subtle text-ink-muted',
                        )}
                      >
                        {networkSettings.proxy_enabled ? '代理' : '直连'}
                      </span>
                    )}
                    {item.id === 'memory' && avoidRules.length > 0 && (
                      <span className="hidden rounded-chip bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] font-semibold text-ink-secondary tabular-nums md:inline">
                        {avoidRules.length}
                      </span>
                    )}
                    {item.id === 'about' && hasUpdate && (
                      <span
                        aria-label="有新版本可更新"
                        className="size-2 shrink-0 rounded-full bg-primary"
                      />
                    )}
                  </button>
                );
              })}
            </nav>

            <div
              ref={scrollHostRef}
              className="min-h-0 min-w-0 flex-1 overflow-y-auto pb-10 pr-2 [scrollbar-width:thin] [scrollbar-color:var(--color-border-subtle)_transparent]"
            >
              <div className="max-w-[780px]">
                {openedAnchors.map((anchor) => (
                  <div key={anchor} hidden={activeAnchor !== anchor}>
                    {sections[anchor]}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
