import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import { getComfyOutputRoot, setComfyOutputRoot } from '@/lib/s11Api';
import type { ComfyOutputRoot, ComfyOutputRootSource } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';

const ROOT_SOURCE_META: Record<
  ComfyOutputRootSource,
  { label: string; variant: 'primary' | 'keep' | 'warn' }
> = {
  manual: { label: '手动指定', variant: 'primary' },
  detected: { label: '自动识别', variant: 'keep' },
  unknown: { label: '未定位', variant: 'warn' },
};

export function ComfyOutputRootSettings({
  endpoint,
  connected,
  historical,
}: {
  endpoint: string;
  connected: boolean;
  historical: boolean;
}) {
  const bumpEndpointShotsReload = useStudioStore((s) => s.bumpEndpointShotsReload);
  const showToast = useStudioStore((s) => s.showToast);
  const isLocal = isLoopbackEndpoint(endpoint);
  const [effectiveRoot, setEffectiveRoot] = useState<ComfyOutputRoot | null>(null);
  const [draftPath, setDraftPath] = useState<string | null>(null);
  const [rootSettled, setRootSettled] = useState(false);
  const [rootSaving, setRootSaving] = useState(false);
  const [rootError, setRootError] = useState<string | null>(null);

  useEffect(() => {
    if (!isLocal) return;
    let cancelled = false;
    void getComfyOutputRoot(endpoint)
      .then((root) => {
        if (!cancelled) setEffectiveRoot(root);
      })
      .catch((error: unknown) => {
        if (!cancelled) setRootError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) setRootSettled(true);
      });
    return () => {
      cancelled = true;
    };
  }, [endpoint, connected, isLocal]);

  const saveRoot = async (path: string | null) => {
    if (path === '') {
      setRootError('请填写本机 ComfyUI 输出目录的绝对路径');
      return;
    }
    setRootSaving(true);
    setRootError(null);
    try {
      const root = await setComfyOutputRoot(endpoint, path);
      setEffectiveRoot(root);
      setDraftPath(null);
      bumpEndpointShotsReload(endpoint);
      showToast(path ? '已保存本机输出目录' : '已恢复自动识别', path ? 'keep' : 'info');
    } catch (error) {
      setRootError(error instanceof Error ? error.message : String(error));
    } finally {
      setRootSaving(false);
    }
  };

  const rootInput = draftPath ?? (effectiveRoot?.source === 'manual' ? effectiveRoot.path ?? '' : '');
  const sourceMeta = ROOT_SOURCE_META[effectiveRoot?.source ?? 'unknown'];

  return (
    <div className="flex flex-col gap-3 rounded-card border border-border-subtle bg-surface p-5 shadow-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="grid size-8 shrink-0 place-items-center rounded-control bg-primary-soft text-primary-text"
          >
            <FolderOpen className="size-4" />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-serif text-[16px] font-bold text-ink">
                本机输出目录（离线回看原图）
              </h2>
              {isLocal ? (
                <Badge variant={sourceMeta.variant}>
                  {!rootSettled ? '读取中…' : sourceMeta.label}
                </Badge>
              ) : (
                <Badge variant="default">远程端点</Badge>
              )}
            </div>
            {historical ? (
              <p className="mt-0.5 font-mono text-[11.5px] text-ink-secondary">
                原图端点 {endpoint}
              </p>
            ) : null}
            <p className="mt-0.5 text-[12px] text-ink-muted">
              {isLocal
                ? '停止 ComfyUI 后，Ekaki 直接从以下输出目录按相对路径读取原图，不重复拷贝文件。'
                : '远程端点继续通过原 ComfyUI HTTP 服务查看原图，无需设置本机目录。'}
            </p>
          </div>
        </div>
      </div>

      {isLocal ? (
        <>
          <div className="flex flex-wrap items-center gap-2 rounded-control border border-border-subtle bg-canvas px-3 py-2 text-[12px]">
            <span className="shrink-0 font-medium text-ink-muted">当前生效目录</span>
            <code className="min-w-0 flex-1 truncate font-mono text-ink">
              {effectiveRoot?.path ?? '尚未定位（连接过该端点一次或手动填写绝对路径）'}
            </code>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="text"
              aria-label="自定义 ComfyUI 输出目录"
              value={rootInput}
              disabled={!rootSettled}
              onChange={(e) => {
                setDraftPath(e.target.value);
                if (rootError) setRootError(null);
              }}
              placeholder={
                effectiveRoot?.path
                  ? `留空沿用：${effectiveRoot.path}`
                  : '填写绝对路径，如 D:\\ComfyUI_windows_portable\\ComfyUI\\output'
              }
              className="min-w-[260px] flex-1 bg-canvas font-mono focus:bg-surface"
            />
            <Button
              variant="soft"
              size="lg"
              disabled={!rootSettled || rootSaving}
              onClick={() => void saveRoot(rootInput.trim())}
            >
              {rootSaving ? '保存中…' : '保存目录'}
            </Button>
            {effectiveRoot?.source === 'manual' ? (
              <Button
                variant="secondary"
                size="lg"
                disabled={!rootSettled || rootSaving}
                onClick={() => void saveRoot(null)}
              >
                清除并恢复自动识别
              </Button>
            ) : null}
          </div>

          {rootError ? (
            <p
              role="alert"
              className="rounded-control bg-danger-soft px-3 py-2 text-[12px] text-danger-text"
            >
              {rootError}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
