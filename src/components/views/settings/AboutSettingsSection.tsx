import { useEffect, useState } from 'react';
import {
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { isDesktopRuntime } from '@/lib/desktop-ipc';
import { getLogDir, setSetupState } from '@/lib/s1Api';
import { useStudioStore } from '@/stores/studioStore';
import { useUpdateStore } from '@/stores/updateStore';

function StudioIdentityMark() {
  return (
    <span aria-hidden="true" className="grid size-11 shrink-0 place-items-center rounded-card border border-primary/20 bg-primary-soft/50 shadow-subtle">
      <span className="relative flex h-5 w-5 -skew-x-12 flex-col justify-between pl-0.5">
        <span className="absolute inset-y-0 left-0 w-[3.5px] rounded-[1px] bg-primary" />
        <span className="h-[3.5px] w-full rounded-[1px] bg-primary" />
        <span className="h-[3.5px] w-3 rounded-[1px] bg-primary" />
        <span className="h-[3.5px] w-full rounded-[1px] bg-primary-text" />
      </span>
    </span>
  );
}

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTimestamp(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function AboutSettingsSection() {
  const setSetupOverlayOpen = useStudioStore((s) => s.setSetupOverlayOpen);
  const setSetupStateLocal = useStudioStore((s) => s.setSetupStateLocal);
  const openSettingsAt = useStudioStore((s) => s.openSettingsAt);
  const showToast = useStudioStore((s) => s.showToast);

  const currentVersion = useUpdateStore((s) => s.currentVersion);
  const settings = useUpdateStore((s) => s.settings);
  const phase = useUpdateStore((s) => s.phase);
  const release = useUpdateStore((s) => s.release);
  const message = useUpdateStore((s) => s.message);
  const downloadProgress = useUpdateStore((s) => s.downloadProgress);
  const downloadedVerified = useUpdateStore((s) => s.downloadedVerified);
  const confirmInstallWithAutoCreation = useUpdateStore((s) => s.confirmInstallWithAutoCreation);

  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates);
  const setAutoCheck = useUpdateStore((s) => s.setAutoCheck);
  const startDownload = useUpdateStore((s) => s.startDownload);
  const cancelDownload = useUpdateStore((s) => s.cancelDownload);
  const installAndRestart = useUpdateStore((s) => s.installAndRestart);
  const cancelInstallConfirm = useUpdateStore((s) => s.cancelInstallConfirm);
  const openReleasePage = useUpdateStore((s) => s.openReleasePage);

  const [logDir, setLogDir] = useState<string>('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let mounted = true;
    void getLogDir()
      .then((dir) => {
        if (mounted) setLogDir(dir);
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, []);

  const handleCopy = () => {
    if (!logDir) return;
    void navigator.clipboard?.writeText(logDir);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const handleRerunSetup = async () => {
    const next = { completed: false, skipped: false };
    try {
      await setSetupState(next);
      setSetupStateLocal(next);
      setSetupOverlayOpen(true);
    } catch (error) {
      showToast(`无法重新运行体检：${String(error)}`, 'warn');
    }
  };

  const desktop = isDesktopRuntime();
  const lastCheckedText = formatTimestamp(settings.last_checked_at);
  const isChecking = phase === 'checking';
  const pct = downloadProgress?.percent ?? null;

  const statusBadge =
    phase === 'available' || phase === 'downloading' || phase === 'ready' ? (
      <Badge variant="primary">有新版本 v{release?.version}</Badge>
    ) : phase === 'up_to_date' ? (
      <Badge variant="keep">已是最新</Badge>
    ) : phase === 'error' ? (
      <Badge variant="warn">检查异常</Badge>
    ) : (
      <Badge variant="default">v{currentVersion}</Badge>
    );

  return (
    <section id="settings-about" className="flex flex-col gap-4 pb-2">
      <div className="overflow-hidden rounded-card border border-border-subtle/60 bg-surface shadow-none">
        <div className="border-b border-border-subtle/55 bg-surface px-6 py-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <StudioIdentityMark />
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="font-display text-[20px] font-extrabold tracking-tight text-ink">
                    Ekaki
                  </h2>
                  <Badge variant="primary">v{currentVersion}</Badge>
                </div>
                <p className="mt-0.5 text-[12.5px] text-ink-secondary">
                  晴空海蓝二次元 ComfyUI 创作工作台
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
              <Badge variant="default">Electron Shell</Badge>
              <Badge variant="default">ekaki-core Rust</Badge>
              <Badge variant="keep">Local ComfyUI</Badge>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-4 p-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1 rounded-control border border-border-subtle/55 bg-app/45 px-3.5 py-2.5">
              <span className="text-[11px] font-semibold text-ink-muted">当前运行时</span>
              <span className="font-mono text-[12.5px] font-semibold text-ink">
                {desktop ? '桌面端（Electron + ekaki-core）' : '浏览器预览模式'}
              </span>
            </div>
            <div className="flex flex-col gap-1 rounded-control border border-border-subtle/55 bg-app/45 px-3.5 py-2.5">
              <span className="text-[11px] font-semibold text-ink-muted">开源协议</span>
              <span className="font-mono text-[12.5px] font-semibold text-ink">
                Apache-2.0 · Pure Local Mode
              </span>
            </div>
          </div>

          {logDir ? (
            <div className="flex flex-wrap items-center gap-2 rounded-control border border-border-subtle/55 bg-app/45 px-3.5 py-2.5">
              <Terminal className="size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
              <span className="text-[12px] font-medium text-ink-muted">日志目录：</span>
              <code className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">
                {logDir}
              </code>
              <Button variant="ghost" size="sm" onClick={handleCopy}>
                {copied ? <Check className="size-3.5 text-keep" /> : <Copy className="size-3.5" />}
                <span>{copied ? '已复制' : '复制路径'}</span>
              </Button>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4">
            <p className="text-[12px] text-ink-muted">
              需要重新核对本机 ComfyUI 路径、节点依赖或对话模型工具调用权限时，可再次打开一页式初始化体检。
            </p>
            <Button
              variant="secondary"
              size="md"
              onClick={() => void handleRerunSetup()}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>重新运行体检</span>
            </Button>
          </div>
        </div>
      </div>

      {/* Sibling Card: Software Updates */}
      <div className="rounded-card border border-border-subtle/60 bg-surface p-5 shadow-none">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle pb-4">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="grid size-9 shrink-0 place-items-center rounded-control bg-primary-soft text-primary-text"
            >
              <ArrowUpCircle className="size-4" />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[14.5px] font-bold text-ink">软件更新</h3>
                {statusBadge}
              </div>
              <p className="mt-0.5 text-[12px] text-ink-secondary">
                通过 GitHub Releases 检查正式版本，外网请求统一遵循「设置 → 网络」代理配置。
              </p>
            </div>
          </div>

          <Button
            variant="secondary"
            size="md"
            disabled={isChecking || phase === 'downloading' || phase === 'installing'}
            onClick={() => void checkForUpdates({ manual: true })}
          >
            {isChecking ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="size-3.5" aria-hidden="true" />
            )}
            <span>{isChecking ? '检查中…' : '检查更新'}</span>
          </Button>
        </div>

        <div className="flex flex-col gap-4 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <label
                htmlFor="ekaki-auto-check-updates"
                className="block cursor-pointer text-[13px] font-semibold text-ink"
              >
                启动时自动检查更新
              </label>
              <p className="mt-0.5 text-[12px] text-ink-muted">
                发现新版本后仅在右下角弹出一次提示，忽略该版本后不再重复打扰。
              </p>
            </div>
            <Switch
              id="ekaki-auto-check-updates"
              aria-label="启动时自动检查更新"
              checked={settings.auto_check}
              onCheckedChange={(checked) => void setAutoCheck(checked)}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-muted">
            <span>
              {lastCheckedText ? `上次检查：${lastCheckedText}` : '尚未执行过更新检查'}
              {phase === 'up_to_date' && message ? ` · ${message}` : ''}
            </span>
            <button
              type="button"
              onClick={() => void openReleasePage()}
              className="inline-flex items-center gap-1 font-medium text-primary-text transition-opacity hover:opacity-80"
            >
              <span>GitHub Releases</span>
              <ExternalLink className="size-3" aria-hidden="true" />
            </button>
          </div>

          {release && (phase === 'available' || phase === 'downloading' || phase === 'ready' || phase === 'installing') && (
            <div className="flex flex-col gap-3 rounded-control border border-border-subtle bg-canvas p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-mono text-[13px] font-bold text-ink tabular-nums">
                    v{currentVersion} → v{release.version}
                  </p>
                  {release.published_at && (
                    <p className="mt-0.5 text-[11.5px] text-ink-muted">
                      发布于 {formatTimestamp(release.published_at)}
                      {release.asset_size ? ` · ${formatBytesMb(release.asset_size)}` : ''}
                    </p>
                  )}
                </div>
                {settings.dismissed_version === release.version && phase === 'available' && (
                  <Badge variant="default">已忽略弹窗提醒</Badge>
                )}
              </div>

              {release.notes && (
                <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-chip border border-border-subtle bg-surface p-3 font-sans text-[12px] leading-relaxed text-ink-secondary">
                  {release.notes}
                </pre>
              )}

              {phase === 'downloading' && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between font-mono text-[11.5px] text-ink-secondary tabular-nums">
                    <span>正在下载 {release.asset_name ?? '安装包'}…</span>
                    <span>
                      {pct !== null ? `${pct}%` : ''}
                      {downloadProgress?.total_bytes
                        ? ` · ${formatBytesMb(downloadProgress.downloaded_bytes)} / ${formatBytesMb(downloadProgress.total_bytes)}`
                        : downloadProgress
                          ? ` · ${formatBytesMb(downloadProgress.downloaded_bytes)}`
                          : ''}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-150"
                      style={{ width: `${pct ?? 12}%` }}
                    />
                  </div>
                </div>
              )}

              {phase === 'ready' && (
                <div className="flex items-center gap-1.5 rounded-chip border border-keep/40 bg-keep-soft px-3 py-1.5 text-[12px] font-medium text-keep-text">
                  <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {downloadedVerified
                      ? '安装包已下载并通过 SHA-256 校验，点击即可关闭当前进程并启动安装。'
                      : '安装包已下载完成，点击即可关闭当前进程并启动安装。'}
                  </span>
                </div>
              )}

              {confirmInstallWithAutoCreation && (
                <div className="space-y-2 rounded-chip border border-warn/45 bg-warn-soft px-3 py-2 text-[12px] text-warn-text">
                  <p>检测到有自动创作任务正在运行。重启安装会先保存进度并暂停任务，是否继续？</p>
                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" size="sm" onClick={cancelInstallConfirm}>
                      先不重启
                    </Button>
                    <Button variant="primary" size="sm" onClick={() => void installAndRestart(true)}>
                      保存并重启安装
                    </Button>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <Button variant="secondary" size="sm" onClick={() => void openReleasePage()}>
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                  <span>查看更新日志</span>
                </Button>
                {phase === 'available' && (
                  <Button variant="primary" size="sm" onClick={() => void startDownload()}>
                    <Download className="size-3.5" aria-hidden="true" />
                    <span>{release.asset_url ? '立即下载更新' : '前往下载'}</span>
                  </Button>
                )}
                {phase === 'downloading' && (
                  <Button variant="secondary" size="sm" onClick={() => void cancelDownload()}>
                    取消下载
                  </Button>
                )}
                {phase === 'ready' && !confirmInstallWithAutoCreation && (
                  <Button variant="primary" size="sm" onClick={() => void installAndRestart()}>
                    安装并重启
                  </Button>
                )}
                {phase === 'installing' && (
                  <Button variant="primary" size="sm" disabled>
                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                    <span>正在启动安装…</span>
                  </Button>
                )}
              </div>
            </div>
          )}

          {phase === 'error' && message && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-warn/45 bg-warn-soft px-3.5 py-2.5 text-[12px] text-warn-text">
              <span>{message}</span>
              <button
                type="button"
                onClick={() => openSettingsAt('network')}
                className="shrink-0 font-semibold underline hover:opacity-80"
              >
                检查网络代理
              </button>
            </div>
          )}

          <div className="flex items-start gap-2 rounded-control border border-border-subtle/55 bg-app/45 px-3.5 py-2.5 text-[12px] leading-relaxed text-ink-secondary">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-keep" aria-hidden="true" />
            <p>
              <span className="font-semibold text-ink">升级不丢失任何创作数据：</span>
              安装覆盖仅替换程序文件，SQLite 配方历史/评分记忆/雷区偏好、角色卡与画风卡、自定义工作流、系统凭据管理器中的 API 密钥以及本地 ComfyUI 原图均完整保留。
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
