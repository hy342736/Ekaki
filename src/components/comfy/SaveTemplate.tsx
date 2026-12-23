import * as Popover from '@radix-ui/react-popover';
import { BookmarkPlus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { saveCustomWorkflow } from '@/lib/customWorkflows';
import { compositionLabel } from '@/lib/generationOverrides';
import { useStudioStore } from '@/stores/studioStore';
import type { ShotItem } from '@/types/studio';

export function SaveTemplate({ shot, expanded }: { shot: ShotItem; expanded?: boolean }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const { pushOverlay, popOverlay } = useStudioStore.getState();
    pushOverlay();
    return popOverlay;
  }, [open]);
  const recipe = shot.recipe;
  if (!recipe?.workflowJson || recipe.refinement || !shot.imageUrl || shot.status === 'generating') return null;
  const workflowJson = recipe.workflowJson;
  const description = [shot.modelShort, recipe.composition && compositionLabel(recipe.composition)].filter(Boolean).join(' · ');
  return (
    <Popover.Root open={open} onOpenChange={(value) => { setOpen(value); setError(''); }}>
      <Popover.Trigger title="另存为模板" aria-label="另存为模板" onClick={(event) => event.stopPropagation()}
        className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-control px-1.5 text-xs text-ink-secondary hover:bg-app hover:text-primary-text">
        <BookmarkPlus className="size-3.5" />{expanded && '另存为模板'}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content aria-label="保存工作流模板" sideOffset={8} collisionPadding={12} onClick={(event) => event.stopPropagation()}
          className="z-[100] w-[min(19rem,calc(100vw-24px))] rounded-card border border-border-subtle bg-surface p-3 text-xs text-ink-secondary shadow-float">
          <form className="space-y-3" onSubmit={async (event) => {
            event.preventDefault();
            setBusy(true);
            try {
              const saved = await saveCustomWorkflow({
                name: name.trim(), workflowJson,
                template: {
                  composition: recipe.composition,
                  targetSize: recipe.finalSize ? [recipe.width, recipe.height] : undefined,
                },
                outputId: recipe.customWorkflow?.outputId ?? '', bindings: recipe.customWorkflow?.bindings ?? {},
              });
              window.dispatchEvent(new Event('ekaki-template-saved'));
              setOpen(false);
              setName('');
              useStudioStore.getState().showToast('已存至「我的模板」 · ' + saved.name, 'keep');
            } catch (reason) {
              setError(String(reason));
            } finally {
              setBusy(false);
            }
          }}>
            <h3 className="font-serif text-base font-semibold text-ink">另存为模板</h3>
            <input aria-label="模板名称" required value={name} placeholder="给模板起个名字" onChange={(event) => setName(event.target.value)}
              className="h-8 w-full rounded-control border border-border-strong bg-canvas px-2 text-ink" />
            <p className="truncate" title={description}>{description}</p>
            {error && <p role="alert" className="text-danger-text">{error}</p>}
            <div className="flex justify-end gap-3">
              <Popover.Close type="button">取消</Popover.Close>
              <button type="submit" disabled={!name.trim() || busy} className="rounded-control bg-primary-text px-4 py-2 font-medium text-ink-on-dark disabled:opacity-50">保存模板</button>
            </div>
          </form>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
