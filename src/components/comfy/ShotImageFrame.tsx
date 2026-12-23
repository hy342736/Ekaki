import { useEffect, useState } from 'react';
import { FolderCog, ImageOff, Loader2, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { withImageRetryNonce } from '@/lib/comfyOutput';
import { diagnoseComfyOutput } from '@/lib/s11Api';
import type { ComfyOutputProblem } from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import type { ShotItem } from '@/types/studio';

interface ShotImageFrameProps {
  shot: ShotItem;
  variant: 'chat' | 'stage' | 'lightbox';
  imgClassName?: string;
  draggable?: boolean;
  onDecodedSize?: (width: number, height: number) => void;
  onBeforeNavigateSettings?: () => void;
}

const PROBLEM_COPY: Record<
  ComfyOutputProblem,
  { title: string; hint: string; tone: 'danger' | 'warn' }
> = {
  missing: {
    title: '原文件已移动或删除',
    hint: '放回原输出目录后可点击重试重新读取原图',
    tone: 'danger',
  },
  unknown_root: {
    title: '需设置本机输出目录',
    hint: '当前未连接 ComfyUI 且尚未关联本机输出目录',
    tone: 'warn',
  },
  unavailable: {
    title: '原图暂不可访问',
    hint: '请检查文件权限或原 ComfyUI 服务连通性后重试',
    tone: 'danger',
  },
};

export function ShotImageFrame({
  shot,
  variant,
  imgClassName,
  draggable = true,
  onDecodedSize,
  onBeforeNavigateSettings,
}: ShotImageFrameProps) {
  const retryNonce = useStudioStore((s) => s.shotRetryNonces[shot.id] ?? 0);
  const retryShotImage = useStudioStore((s) => s.retryShotImage);
  const openSettingsAt = useStudioStore((s) => s.openSettingsAt);

  const loadKey = `${shot.id}|${shot.imageUrl}|${retryNonce}`;
  const effectiveSrc = withImageRetryNonce(shot.imageUrl, retryNonce);

  const [errorState, setErrorState] = useState<{
    key: string;
    problem: ComfyOutputProblem | null;
    diagnosing: boolean;
  } | null>(null);

  const activeError = errorState?.key === loadKey ? errorState : null;

  // The placeholder and error states must sit in exactly the box the image would
  // occupy, otherwise their intrinsic height inflates the card row and the
  // overlay spills over neighbouring grid items.
  const frameBoxClass = variant === 'lightbox' ? 'size-full' : 'absolute inset-0';

  useEffect(() => {
    if (!activeError?.diagnosing) return;
    if (!shot.output || shot.output.source === 'image-api') {
      setErrorState({ key: loadKey, problem: 'unavailable', diagnosing: false });
      return;
    }

    let cancelled = false;
    void diagnoseComfyOutput({
      endpoint: shot.comfyEndpoint ?? null,
      subfolder: shot.output.subfolder,
      filename: shot.output.filename,
    })
      .then((problem) => {
        if (!cancelled) {
          setErrorState({ key: loadKey, problem, diagnosing: false });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setErrorState({
            key: loadKey,
            problem: 'unavailable',
            diagnosing: false,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeError?.diagnosing, loadKey, shot.comfyEndpoint, shot.output]);

  if (!shot.imageUrl) {
    return (
      <div className={cn('flex flex-col items-center justify-center gap-1.5 bg-app px-4 text-center text-ink-muted', frameBoxClass)}>
        <ImageOff className="size-5 opacity-70" aria-hidden="true" />
        <span className="text-[12px]">原图暂不可访问</span>
      </div>
    );
  }

  if (activeError) {
    const problem = activeError.problem;
    const meta = problem ? PROBLEM_COPY[problem] : null;
    const isWarn = meta?.tone === 'warn';
    const compact = variant !== 'lightbox';

    return (
      <div
        role="alert"
        className={cn(
          'flex flex-col items-center justify-center overflow-y-auto text-center',
          frameBoxClass,
          compact ? 'px-3 py-3' : 'p-6',
          isWarn ? 'bg-warn-soft/75 text-warn-text' : 'bg-danger-soft/75 text-danger-text',
        )}
      >
        <div
          className={cn(
            'flex max-w-[260px] flex-col items-center gap-1.5 rounded-card border bg-surface/95 px-3.5 py-3 shadow-card',
            isWarn ? 'border-warn/35' : 'border-danger/35',
          )}
        >
          {activeError.diagnosing ? (
            <>
              <Loader2 className="size-4 animate-spin text-primary" aria-hidden="true" />
              <span className="text-[12px] font-semibold text-ink">
                正在检查原图状态…
              </span>
            </>
          ) : (
            <>
              <ImageOff
                className={cn('size-4', isWarn ? 'text-warn' : 'text-danger')}
                aria-hidden="true"
              />
              <span className="text-[12.5px] font-bold text-ink">
                {meta?.title ?? '原图暂不可访问'}
              </span>
              {!compact && meta?.hint ? (
                <span className="text-[11.5px] leading-relaxed text-ink-secondary">
                  {meta.hint}
                </span>
              ) : null}
              <div className="mt-1 flex flex-wrap items-center justify-center gap-1.5">
                {problem === 'unknown_root' && shot.comfyEndpoint ? (
                  <Button
                    variant="soft"
                    size="sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      onBeforeNavigateSettings?.();
                      openSettingsAt('comfy', shot.comfyEndpoint);
                    }}
                  >
                    <FolderCog className="size-3.5" aria-hidden="true" />
                    <span>去设置</span>
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    setErrorState(null);
                    retryShotImage(shot.id);
                  }}
                >
                  <RotateCw className="size-3.5" aria-hidden="true" />
                  <span>重试</span>
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <img
      key={`${shot.id}:${retryNonce}`}
      src={effectiveSrc}
      alt={shot.title}
      draggable={draggable}
      onLoad={(e) => {
        setErrorState(null);
        onDecodedSize?.(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight);
      }}
      onError={() => {
        if (!shot.output || shot.output.source === 'image-api') {
          setErrorState({
            key: loadKey,
            problem: 'unavailable',
            diagnosing: false,
          });
        } else {
          setErrorState({ key: loadKey, problem: null, diagnosing: true });
        }
      }}
      className={imgClassName}
    />
  );
}
