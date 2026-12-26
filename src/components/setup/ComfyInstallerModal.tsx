import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FolderOpen,
  HardDrive,
  Loader2,
  Play,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  cancelComfyInstall,
  checkDiskSpace,
  formatBytes,
  inspectComfyInstallEnvironment,
  installComfyPortable,
  subscribeComfyInstallProgress,
  type ComfyInstallPreflight,
  type ComfyInstallProgressEvent,
  type DiskSpaceInfo,
} from '@/lib/modelHubApi';
import { isTauriRuntime, pickWorkspaceFolder } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';

function formatErrorMessage(failure: unknown): string {
  const raw = failure instanceof Error ? failure.message : String(failure);
  return raw.replace(/^Error:\s*/i, '').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim() || raw;
}

export function ComfyInstallerModal({
  onInstalled,
}: {
  onInstalled?: (installPath: string) => void;
}) {
  const open = useStudioStore((s) => s.comfyInstallerOpen);
  const setOpen = useStudioStore((s) => s.setComfyInstallerOpen);
  const setComfyInstallPath = useStudioStore((s) => s.setComfyInstallPath);
  const launchLocalComfy = useStudioStore((s) => s.launchLocalComfy);
  const openModelHub = useStudioStore((s) => s.openModelHub);
  const showToast = useStudioStore((s) => s.showToast);

  const [preflight, setPreflight] = useState<ComfyInstallPreflight | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [targetDir, setTargetDir] = useState('D:\\ComfyUI_windows_portable');
  const [disk, setDisk] = useState<DiskSpaceInfo | null>(null);
  const [selectedAssetUrl, setSelectedAssetUrl] = useState('');
  const [installManager, setInstallManager] = useState(true);
  const [mirrorPrefix, setMirrorPrefix] = useState('');
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<ComfyInstallProgressEvent | null>(null);
  const [installedPath, setInstalledPath] = useState<string | null>(null);

  const desktop = isTauriRuntime();

  const inspect = useCallback(async (dir?: string) => {
    if (!desktop) return;
    setLoading(true);
    setError('');
    try {
      const info = await inspectComfyInstallEnvironment(dir);
      setPreflight(info);
      setTargetDir((prev) => dir ?? (prev || info.defaultTargetDir));
      setDisk(info.disk);
      const rec = info.assets.find((a) => a.recommended) ?? info.assets[0];
      setSelectedAssetUrl((prev) =>
        info.assets.some((a) => a.url === prev) ? prev : rec?.url ?? '',
      );
    } catch (failure) {
      setError(formatErrorMessage(failure));
    } finally {
      setLoading(false);
    }
  }, [desktop]);

  useEffect(() => {
    if (!open) return;
    setProgress(null);
    setInstalledPath(null);
    setError('');
    void inspect();
  }, [open, inspect]);

  useEffect(() => {
    if (!open || !desktop) return;
    return subscribeComfyInstallProgress((ev) => {
      setProgress(ev);
      if (ev.stage === 'completed' && ev.installPath) {
        setInstalledPath(ev.installPath);
      }
    });
  }, [open, desktop]);

  useEffect(() => {
    if (!open || !desktop || !targetDir.trim()) return;
    const timer = window.setTimeout(() => {
      void checkDiskSpace(targetDir.trim()).then(setDisk, () => undefined);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [open, desktop, targetDir]);

  const selectedAsset =
    preflight?.assets.find((a) => a.url === selectedAssetUrl) ??
    preflight?.assets[0];

  async function handlePickFolder() {
    try {
      const chosen = await pickWorkspaceFolder();
      if (chosen) {
        setTargetDir(chosen);
      }
    } catch (failure) {
      showToast(`打开目录选择失败：${String(failure)}`, 'warn');
    }
  }

  async function handleInstall() {
    if (!selectedAsset || !preflight?.extractor.available || installing) return;
    setInstalling(true);
    setError('');
    setInstalledPath(null);
    try {
      const result = await installComfyPortable({
        targetDir: targetDir.trim(),
        assetUrl: selectedAsset.url,
        assetName: selectedAsset.name,
        assetSize: selectedAsset.sizeBytes,
        releaseTag: preflight.releaseTag,
        installManager,
        mirrorPrefix: mirrorPrefix.trim() || null,
      });
      setComfyInstallPath(result.launcherPath || result.installPath);
      setInstalledPath(result.installPath);
      onInstalled?.(result.installPath);
      showToast(
        result.managerInstalled
          ? 'ComfyUI 与 ComfyUI-Manager 安装完成'
          : 'ComfyUI 安装完成',
        'keep',
      );
    } catch (failure) {
      setError(formatErrorMessage(failure));
    } finally {
      setInstalling(false);
    }
  }

  async function copyAssetUrl() {
    if (!selectedAsset?.url) return;
    try {
      await navigator.clipboard.writeText(selectedAsset.url);
      showToast('已复制浏览器下载直链（解压后在设置里选择目录即可）', 'keep');
    } catch {
      showToast(`请手动复制：${selectedAsset.url}`, 'warn');
    }
  }

  const canStart =
    desktop &&
    !loading &&
    !installing &&
    Boolean(selectedAsset) &&
    Boolean(preflight?.extractor.available) &&
    Boolean(targetDir.trim());

  return (
    <Dialog open={open} onOpenChange={(next) => !installing && setOpen(next)}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto bg-surface text-ink">
        <DialogHeader className="app-no-drag pr-8">
          <DialogTitle className="font-serif text-[20px] font-bold text-ink">
            一键安装 ComfyUI 官方便携版
          </DialogTitle>
          <DialogDescription className="text-[12.5px] text-ink-secondary">
            自动从官方 GitHub Releases 下载自带 Python + PyTorch 的独立便携包，不污染系统环境，支持断点续传。
          </DialogDescription>
        </DialogHeader>

        {!desktop ? (
          <p role="status" className="text-[13px] text-ink-secondary">
            请在 Ekaki 桌面端使用一键安装功能。
          </p>
        ) : (
          <div className="flex flex-col gap-4 pt-1 text-[12.5px]">
            {/* Hardware & Extractor status */}
            <div className="grid gap-2 divide-y divide-border-subtle border-y border-border-subtle py-2">
              <div className="flex items-start justify-between gap-2 pb-2">
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-ink">显卡与显存检测</div>
                  <div className="text-[12px] text-ink-secondary">
                    {loading && !preflight
                      ? '正在检测显卡与最新版本…'
                      : preflight?.gpuAvailable
                        ? `${preflight.gpuName ?? 'NVIDIA GPU'} · ${preflight.recommendedTier}`
                        : '未检测到 NVIDIA 显卡（仍可继续查看或先配置已有目录）'}
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="shrink-0"
                  disabled={loading || installing}
                  onClick={() => void inspect(targetDir)}
                >
                  <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
                  <span>刷新检测</span>
                </Button>
              </div>

              {preflight && (
                <div className="pt-2 text-[12px]">
                  <span className={preflight.extractor.available ? 'text-keep-text' : 'text-danger-text'}>
                    解压环境：{preflight.extractor.message}
                  </span>
                </div>
              )}
            </div>

            {/* Install Directory */}
            <div className="flex flex-col gap-2">
              <label className="font-semibold text-ink" htmlFor="comfy-install-dir">
                安装目录（推荐非 C 盘、纯英文无空格路径）
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id="comfy-install-dir"
                  value={targetDir}
                  disabled={installing}
                  onChange={(e) => setTargetDir(e.target.value)}
                  placeholder="D:\ComfyUI_windows_portable"
                  className="flex-1 bg-canvas font-mono"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={installing}
                  onClick={() => void handlePickFolder()}
                >
                  <FolderOpen className="size-3.5" aria-hidden="true" />
                  <span>浏览</span>
                </Button>
              </div>
              {disk && (
                <div className="flex flex-col gap-1 text-[11.5px]">
                  <span className="inline-flex items-center gap-1.5 font-mono text-ink-secondary tabular-nums">
                    <HardDrive className="size-3.5" aria-hidden="true" />
                    当前磁盘可用：{formatBytes(disk.available_bytes)}
                    {disk.total_bytes != null ? ` / 共 ${formatBytes(disk.total_bytes)}` : ''}
                  </span>
                  {disk.warnings.map((w, i) => (
                    <span key={i} className="inline-flex items-start gap-1.5 text-warn-text">
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                      <span>{w}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Asset picker */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="font-semibold text-ink" htmlFor="comfy-asset-select">
                  官方版本{preflight?.releaseTag ? `（${preflight.releaseTag}）` : ''}
                </label>
                {selectedAsset && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void copyAssetUrl()}
                  >
                    <Copy className="size-3" aria-hidden="true" />
                    <span>复制直链</span>
                  </Button>
                )}
              </div>
              {preflight?.releaseError ? (
                <p role="alert" className="rounded-control bg-warn-soft px-3 py-2 text-[12px] text-warn-text">
                  {preflight.releaseError}
                </p>
              ) : (
                <select
                  id="comfy-asset-select"
                  disabled={loading || installing || !preflight?.assets.length}
                  value={selectedAssetUrl}
                  onChange={(e) => setSelectedAssetUrl(e.target.value)}
                  className="h-9 w-full rounded-control border border-border-strong bg-surface px-3 text-[12.5px] text-ink"
                >
                  {preflight?.assets.map((asset) => (
                    <option key={asset.url} value={asset.url}>
                      {asset.recommended ? '【推荐】' : ''}
                      {asset.label} · {asset.name}
                      {asset.sizeBytes != null ? ` (${formatBytes(asset.sizeBytes)})` : ''}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {/* Options */}
            <div className="flex flex-col gap-3 rounded-control border border-border-subtle bg-canvas p-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="font-medium text-ink">同时预装 ComfyUI-Manager 插件管理器</div>
                  <div className="text-[11.5px] text-ink-muted">
                    后续导入第三方工作流缺节点时，可直接一键补装。
                  </div>
                </div>
                <Switch
                  checked={installManager}
                  disabled={installing}
                  onCheckedChange={setInstallManager}
                  aria-label="预装 ComfyUI-Manager"
                />
              </div>

              <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
                <span>GitHub 下载加速前缀（可选，国内无代理用户可填自定义镜像前缀）</span>
                <Input
                  value={mirrorPrefix}
                  disabled={installing}
                  onChange={(e) => setMirrorPrefix(e.target.value)}
                  placeholder="留空则直连 GitHub 或走「设置 → 网络」代理"
                  className="h-8 bg-surface font-mono text-[12px]"
                />
              </label>
            </div>

            {/* Progress */}
            {progress && (
              <div
                role="status"
                className="flex flex-col gap-2 rounded-control border border-border-subtle bg-primary-soft/50 p-3"
              >
                <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-ink">
                  <span className="inline-flex items-center gap-1.5">
                    {progress.stage === 'completed' ? (
                      <CheckCircle2 className="size-4 text-keep-text" aria-hidden="true" />
                    ) : progress.stage === 'failed' ? (
                      <AlertTriangle className="size-4 text-danger-text" aria-hidden="true" />
                    ) : (
                      <Loader2 className="size-4 animate-spin text-primary-text" aria-hidden="true" />
                    )}
                    <span>{progress.message}</span>
                  </span>
                  {progress.percent != null && (
                    <span className="font-mono text-[11.5px] text-primary-text tabular-nums">
                      {progress.percent}%
                    </span>
                  )}
                </div>
                {(progress.stage === 'downloading' || progress.stage === 'queued') && (
                  <>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface">
                      <div
                        className={progress.stage === 'queued' ? 'h-full bg-ink-muted transition-all' : 'h-full bg-primary transition-all'}
                        style={{ width: `${Math.min(100, Math.max(0, progress.percent ?? 0))}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-ink-secondary tabular-nums">
                      <span>
                        {formatBytes(progress.downloadedBytes)}
                        {progress.totalBytes != null ? ` / ${formatBytes(progress.totalBytes)}` : ''}
                      </span>
                      <span>
                        {progress.stage === 'queued'
                          ? '可在「模型中心 → 下载队列」查看前序任务'
                          : progress.speedBps != null && progress.speedBps > 0
                            ? `${formatBytes(progress.speedBps)}/s`
                            : progress.downloadedBytes === 0
                              ? '等待首包…'
                              : ''}
                      </span>
                    </div>
                  </>
                )}
              </div>
            )}

            {error && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-danger-soft px-3 py-2 text-[12px] text-danger-text">
                <span className="min-w-0 flex-1 break-words">{error}</span>
                {selectedAsset && (
                  <Button type="button" variant="secondary" size="sm" onClick={() => void copyAssetUrl()}>
                    <Copy className="size-3" aria-hidden="true" />
                    <span>复制浏览器直链</span>
                  </Button>
                )}
              </div>
            )}

            {/* Actions */}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              {installing ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  onClick={() => void cancelComfyInstall()}
                >
                  取消安装
                </Button>
              ) : installedPath ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    onClick={() => {
                      setOpen(false);
                      openModelHub({ tab: 'kits' });
                    }}
                  >
                    <Sparkles className="size-3.5" aria-hidden="true" />
                    <span>下载新手底模套装</span>
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    onClick={() => {
                      setOpen(false);
                      void launchLocalComfy();
                    }}
                  >
                    <Play className="size-3.5" aria-hidden="true" />
                    <span>立即启动 ComfyUI</span>
                  </Button>
                </>
              ) : (
                <>
                  <Button type="button" variant="ghost" size="md" onClick={() => setOpen(false)}>
                    关闭
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    disabled={!canStart}
                    onClick={() => void handleInstall()}
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                    <span>开始一键安装</span>
                  </Button>
                </>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
