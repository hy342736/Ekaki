import { ArrowUpCircle, CheckCircle2, Download, ExternalLink, ShieldCheck, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useStudioStore } from '@/stores/studioStore';
import { useUpdateStore } from '@/stores/updateStore';

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatReleaseExcerpt(notes: string): string[] {
  return notes
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*]\s+/, '• ')
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .trim(),
    )
    .filter(Boolean)
    .slice(0, 3);
}

export function UpdateNotificationCard() {
  const navSection = useStudioStore((s) => s.navSection);
  const setupOverlayOpen = useStudioStore((s) => s.setupOverlayOpen);
  const inpaintShotId = useStudioStore((s) => s.inpaintShotId);
  const lightboxShotId = useStudioStore((s) => s.lightboxShotId);

  const currentVersion = useUpdateStore((s) => s.currentVersion);
  const phase = useUpdateStore((s) => s.phase);
  const release = useUpdateStore((s) => s.release);
  const popupVisible = useUpdateStore((s) => s.popupVisible);
  const downloadProgress = useUpdateStore((s) => s.downloadProgress);
  const downloadedVerified = useUpdateStore((s) => s.downloadedVerified);
  const confirmInstallWithAutoCreation = useUpdateStore((s) => s.confirmInstallWithAutoCreation);
  const message = useUpdateStore((s) => s.message);

  const dismissPopup = useUpdateStore((s) => s.dismissPopup);
  const startDownload = useUpdateStore((s) => s.startDownload);
  const cancelDownload = useUpdateStore((s) => s.cancelDownload);
  const installAndRestart = useUpdateStore((s) => s.installAndRestart);
  const cancelInstallConfirm = useUpdateStore((s) => s.cancelInstallConfirm);
  const openReleasePage = useUpdateStore((s) => s.openReleasePage);

  if (
    !popupVisible ||
    !release ||
    navSection === 'settings' ||
    setupOverlayOpen ||
    inpaintShotId !== null ||
    lightboxShotId !== null
  ) {
    return null;
  }

  const excerptLines = formatReleaseExcerpt(release.notes);
  const pct = downloadProgress?.percent ?? null;

  return (
    <aside
      role="region"
      aria-label="软件更新提示"
      className="ekaki-enter absolute right-5 bottom-5 z-40 w-[344px] max-w-[calc(100%-2.5rem)] rounded-float border border-border-strong bg-surface p-4 shadow-float"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="grid size-8 shrink-0 place-items-center rounded-control bg-primary-soft text-primary-text"
          >
            <ArrowUpCircle className="size-4" />
          </span>
          <div className="min-w-0">
            <h2 className="text-[13.5px] font-bold text-ink">发现新版本</h2>
            <p className="mt-0.5 font-mono text-[11px] text-ink-muted tabular-nums">
              v{currentVersion} → <span className="font-semibold text-primary-text">v{release.version}</span>
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void dismissPopup()}
          aria-label="忽略此版本更新提示"
          className="grid size-7 shrink-0 place-items-center rounded-chip text-ink-muted transition-colors hover:bg-app hover:text-ink"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      {excerptLines.length > 0 && (
        <div className="mt-3 space-y-1 text-[12px] leading-relaxed text-ink-secondary">
          {excerptLines.map((line, index) => (
            <p key={index} className="line-clamp-1">
              {line}
            </p>
          ))}
        </div>
      )}

      <div className="mt-3 flex items-center gap-1.5 text-[11.5px] text-ink-muted">
        <ShieldCheck className="size-3.5 shrink-0 text-keep" aria-hidden="true" />
        <span>仅更新程序文件，完整保留记忆、卡片与本地设置</span>
      </div>

      {phase === 'downloading' && (
        <div className="mt-3 space-y-1.5">
          <div className="flex items-center justify-between font-mono text-[11px] text-ink-secondary tabular-nums">
            <span>正在下载安装包…</span>
            <span>
              {pct !== null ? `${pct}%` : ''}
              {downloadProgress?.total_bytes
                ? ` · ${formatBytesMb(downloadProgress.downloaded_bytes)} / ${formatBytesMb(downloadProgress.total_bytes)}`
                : downloadProgress
                  ? ` · ${formatBytesMb(downloadProgress.downloaded_bytes)}`
                  : ''}
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-app">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-150"
              style={{ width: `${pct ?? 12}%` }}
            />
          </div>
          <div className="flex justify-end pt-1">
            <Button variant="ghost" size="sm" onClick={() => void cancelDownload()}>
              取消下载
            </Button>
          </div>
        </div>
      )}

      {phase === 'ready' && !confirmInstallWithAutoCreation && (
        <div className="mt-3 space-y-2.5">
          <div className="flex items-center gap-1.5 rounded-control border border-keep/40 bg-keep-soft px-2.5 py-1.5 text-[11.5px] font-medium text-keep-text">
            <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{downloadedVerified ? '已通过 SHA-256 安全校验，准备就绪' : '安装包已就绪'}</span>
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => void dismissPopup()}>
              稍后
            </Button>
            <Button variant="primary" size="sm" onClick={() => void installAndRestart()}>
              安装并重启
            </Button>
          </div>
        </div>
      )}

      {confirmInstallWithAutoCreation && (
        <div className="mt-3 space-y-2.5 rounded-control border border-warn/45 bg-warn-soft px-3 py-2.5 text-[11.5px] text-warn-text">
          <p className="leading-relaxed">
            当前仍有自动创作任务在运行。立即重启将先保存进度并暂停任务，安装后可继续恢复。
          </p>
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={cancelInstallConfirm}>
              先不重启
            </Button>
            <Button variant="primary" size="sm" onClick={() => void installAndRestart(true)}>
              保存并重启安装
            </Button>
          </div>
        </div>
      )}

      {phase === 'installing' && (
        <p className="mt-3 text-[12px] font-medium text-primary-text">
          {message ?? '正在保存工作区并启动安装程序…'}
        </p>
      )}

      {phase === 'error' && message && (
        <p className="mt-3 rounded-control border border-warn/45 bg-warn-soft px-2.5 py-1.5 text-[11.5px] text-warn-text">
          {message}
        </p>
      )}

      {(phase === 'available' || phase === 'error') && (
        <div className="mt-3.5 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => void dismissPopup()}
            className="text-[11.5px] font-medium text-ink-muted transition-colors hover:text-ink"
          >
            忽略此版本
          </button>
          <div className="flex items-center gap-1.5">
            <Button variant="secondary" size="sm" onClick={() => void openReleasePage()}>
              <ExternalLink className="size-3" aria-hidden="true" />
              <span>更新日志</span>
            </Button>
            <Button variant="primary" size="sm" onClick={() => void startDownload()}>
              <Download className="size-3" aria-hidden="true" />
              <span>立即更新</span>
            </Button>
          </div>
        </div>
      )}
    </aside>
  );
}
