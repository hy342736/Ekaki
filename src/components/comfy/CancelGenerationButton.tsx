import { Square } from 'lucide-react';
import { useStudioStore } from '@/stores/studioStore';
import type { ShotItem } from '@/types/studio';

export function CancelGenerationButton({ shot }: { shot: ShotItem }) {
  const interrupt = useStudioStore((state) => state.interruptGeneration);
  if (!shot.comfyEndpoint) return null;
  return (
    <button
      type="button"
      disabled={shot.cancelRequested}
      onClick={(event) => {
        event.stopPropagation();
        void interrupt(shot.id);
      }}
      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-control px-1.5 font-sans text-xs font-medium text-danger-text hover:bg-danger-soft focus-visible:ring-2 focus-visible:ring-primary disabled:text-ink-muted"
    >
      <Square className="size-2.5 fill-current" aria-hidden="true" />
      {shot.cancelRequested ? '取消中' : '取消生成'}
    </button>
  );
}
