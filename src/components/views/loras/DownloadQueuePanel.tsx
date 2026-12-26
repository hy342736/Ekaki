import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  cancelDownload,
  clearFinishedDownloads,
  formatBytes,
  listDownloads,
  pauseDownload,
  removeDownload,
  resumeDownload,
  subscribeDownloadProgress,
  type DownloadStatus,
  type DownloadTask,
} from '@/lib/modelHubApi';
import { isTauriRuntime } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';

const STATUS_LABEL: Record<DownloadStatus, string> = {
  queued: '排队中',
  downloading: '下载中',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const SOURCE_LABEL = {
  civitai: 'Civitai',
  huggingface: 'Hugging Face',
  modelscope: 'ModelScope',
  github: 'GitHub',
  direct: '直链',
} as const;

export function DownloadQueuePanel({
  refreshSignal = 0,
  onCompleted,
}: {
  refreshSignal?: number;
  onCompleted?: (task: DownloadTask) => void;
}) {
  const desktop = isTauriRuntime();
  const showToast = useStudioStore((s) => s.showToast);
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void listDownloads().then(
      (list) => { if (active) setTasks(list); },
      () => undefined,
    );
    return () => { active = false; };
  }, [desktop, refreshSignal]);

  useEffect(() => {
    if (!desktop) return;
    return subscribeDownloadProgress((incoming) => {
      setTasks((prev) => {
        const idx = prev.findIndex((item) => item.id === incoming.id);
        const wasDone = idx >= 0 && prev[idx].status === 'completed';
        if (incoming.status === 'completed' && !wasDone) {
          onCompleted?.(incoming);
        }
        if (idx < 0) return [incoming, ...prev];
        const next = [...prev];
        next[idx] = incoming;
        return next;
      });
    });
  }, [desktop, onCompleted]);

  if (!desktop || tasks.length === 0) return null;

  const activeCount = tasks.filter(
    (t) => t.status === 'downloading' || t.status === 'queued',
  ).length;
  const finishedCount = tasks.filter(
    (t) => t.status === 'completed' || t.status === 'cancelled',
  ).length;
  const hasOfficialHfUnfinished = tasks.some(
    (t) =>
      t.source === 'huggingface' &&
      t.url.startsWith('https://huggingface.co/') &&
      (t.status === 'downloading' || t.status === 'queued' || t.status === 'paused' || t.status === 'failed'),
  );

  async function act(id: string, fn: () => Promise<unknown>, errorLabel: string) {
    setBusyId(id);
    try {
      await fn();
      setTasks(await listDownloads());
    } catch (error) {
      showToast(`${errorLabel}：${String(error)}`, 'warn');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section
      aria-label="下载队列"
      className="overflow-hidden rounded-card border border-border-subtle/85 bg-surface shadow-subtle"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
        <div className="flex items-center gap-2 text-[12.5px] font-semibold text-ink">
          <Download className="size-3.5 text-primary-text" aria-hidden="true" />
          <span>下载队列（{tasks.length}）</span>
          {activeCount > 0 && (
            <span className="rounded-chip bg-primary-soft px-2 py-0.5 font-mono text-[11px] font-medium text-primary-text tabular-nums">
              进行中 {activeCount}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void listDownloads().then(setTasks, () => undefined)}
          >
            <RefreshCw className="size-3" aria-hidden="true" />
            <span>刷新</span>
          </Button>
          {finishedCount > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() =>
                void clearFinishedDownloads()
                  .then(() => listDownloads().then(setTasks))
                  .catch((e) => showToast(`清理失败：${String(e)}`, 'warn'))
              }
            >
              <Trash2 className="size-3" aria-hidden="true" />
              <span>清理已完成</span>
            </Button>
          )}
        </div>
      </div>

      {hasOfficialHfUnfinished && (
        <p className="border-b border-border-subtle/75 bg-canvas/75 px-4 py-1.5 text-[11.5px] text-ink-secondary">
          Hugging Face 下载较慢？可开启右上角「HF 国内镜像」开关（已暂停或排队的任务会自动切换源，下载中任务暂停后继续即可保留进度切换）。
        </p>
      )}
      <ul className="max-h-60 divide-y divide-border-subtle overflow-y-auto">
        {tasks.map((task) => {
          const pct = task.percent ?? 0;
          const busy = busyId === task.id;
          const sourceLabel =
            task.source === 'huggingface'
              ? task.url.includes('hf-mirror.com')
                ? 'HF 镜像'
                : 'HF 官方'
              : SOURCE_LABEL[task.source];
          return (
            <li key={task.id} className="grid gap-1.5 px-4 py-2.5 text-[12px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="truncate font-medium text-ink">{task.title}</span>
                    <span className="font-mono text-[10.5px] text-ink-muted">
                      {sourceLabel} · models/{task.target_folder}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 font-mono text-[11px] text-ink-secondary tabular-nums">
                    <span
                      className={
                        task.status === 'completed'
                          ? 'text-keep-text'
                          : task.status === 'failed'
                            ? 'text-danger-text'
                            : task.status === 'downloading'
                              ? 'text-primary-text'
                              : 'text-ink-muted'
                      }
                    >
                      {STATUS_LABEL[task.status]}
                    </span>
                    <span>
                      {formatBytes(task.downloaded_bytes)}
                      {task.total_bytes != null ? ` / ${formatBytes(task.total_bytes)}` : ''}
                    </span>
                    {task.status === 'downloading' && task.speed_bps != null && (
                      <span>{formatBytes(task.speed_bps)}/s</span>
                    )}
                    {task.percent != null && <span>{task.percent}%</span>}
                    {task.profile_saved && (
                      <span className="inline-flex items-center gap-1 text-keep-text">
                        <CheckCircle2 className="size-3" aria-hidden="true" />
                        已填档案
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {(task.status === 'downloading' || task.status === 'queued') && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => void act(task.id, () => pauseDownload(task.id), '暂停失败')}
                    >
                      <Pause className="size-3" aria-hidden="true" />
                      <span>暂停</span>
                    </Button>
                  )}
                  {(task.status === 'paused' || task.status === 'failed' || task.status === 'cancelled') && (
                    <Button
                      type="button"
                      variant="soft"
                      size="sm"
                      disabled={busy}
                      onClick={() => void act(task.id, () => resumeDownload(task.id), '继续失败')}
                    >
                      <Play className="size-3" aria-hidden="true" />
                      <span>{task.status === 'failed' ? '重试' : '继续'}</span>
                    </Button>
                  )}
                  {(task.status === 'downloading' || task.status === 'queued' || task.status === 'paused') && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      aria-label={`取消 ${task.file_name}`}
                      onClick={() =>
                        void act(task.id, () => cancelDownload(task.id, false), '取消失败')
                      }
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  )}
                  {task.status !== 'downloading' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      aria-label={`移除 ${task.file_name}`}
                      onClick={() =>
                        void act(task.id, () => removeDownload(task.id, false), '移除失败')
                      }
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  )}
                </div>
              </div>

              {(task.status === 'downloading' || task.status === 'paused' || task.status === 'queued') && (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                  <div
                    className={
                      task.status === 'paused'
                        ? 'h-full bg-ink-muted transition-all'
                        : 'h-full bg-primary transition-all'
                    }
                    style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                  />
                </div>
              )}

              {task.error && task.status !== 'cancelled' && (
                <p className="text-[11.5px] text-danger-text">{task.error}</p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
