import { useState } from 'react';
import { invokeDesktop as invoke } from '@/lib/desktop-ipc';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { downloadFile, exportRecipe } from '@/lib/studioLibrary';
import type { PortableCard, RecipeData } from '@/types/studio';

export type ExportContents = { recipe: RecipeData } | { card: PortableCard; cover: () => Promise<ArrayBuffer> };

export function FileExportDialog({ data, onClose }: { data: ExportContents; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const recipe = 'recipe' in data ? data.recipe : undefined;
  const card = 'card' in data ? { ...data.card, reference_images: [] } : undefined;
  const [includeTags, setIncludeTags] = useState(true);
  const [includeLoras, setIncludeLoras] = useState(true);
  const shared = card && {
    ...card, appearance_tags: includeTags ? card.appearance_tags : [],
    negative_avoid: includeTags ? card.negative_avoid : [], loras: includeLoras ? card.loras : [],
  };

  async function save() {
    setBusy(true);
    try {
      if ('recipe' in data) exportRecipe(data.recipe);
      else if (shared) {
        const pngBytes = Array.from(new Uint8Array(await data.cover()));
        const png = await invoke<ArrayBuffer>('write_card_png', { pngBytes, card: shared });
        downloadFile(shared.name + '.png', new Blob([png], { type: 'image/png' }));
      }
      onClose();
    } catch (failure) {
      setError(String(failure));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent data-creation-dialog aria-describedby={undefined} className="max-h-[85vh] overflow-y-auto">
        <DialogTitle>{recipe ? '保存完整配方' : '分享' + (card?.type === 'style' ? '画风卡' : '角色卡')}</DialogTitle>
        {card && <div className="space-y-2 break-words text-sm">
          <p>{card.name} · 触发词 {card.trigger_word}</p>
          <p className="text-xs text-ink-secondary">保留封面，移除原图的工作流、提示词元数据和参考图路径。</p>
          {!!(card.appearance_tags.length || card.negative_avoid.length) && <>
            <label className="flex items-center gap-2"><input type="checkbox" checked={includeTags} onChange={e => setIncludeTags(e.target.checked)} />包含卡片提示词</label>
            <p className="text-xs text-ink-secondary">{card.appearance_tags.join(', ')}</p>
            {!!card.negative_avoid.length && <p className="text-xs text-ink-secondary">排除 {card.negative_avoid.join(', ')}</p>}
          </>}
          {!!card.loras.length && <>
            <label className="flex items-center gap-2"><input type="checkbox" checked={includeLoras} onChange={e => setIncludeLoras(e.target.checked)} />包含 LoRA 搭配</label>
            {card.loras.map((l, i) => <p key={i} className="text-xs text-ink-secondary">{l.filename} × {l.default_weight}</p>)}
          </>}
        </div>}
        {recipe && <div className="space-y-2 break-words text-sm">
          <p>{recipe.profileLabel}
            {recipe.width > 0 && recipe.height > 0 && <> · {recipe.width} × {recipe.height}</>}
            {' · '}Seed {recipe.seed}
          </p>
          <p className="text-ink-secondary">{recipe.positive}</p>
          {recipe.negative && <p className="text-ink-secondary">排除 {recipe.negative}</p>}
          <p className="text-xs text-warn-text">包含提示词、模型参数{recipe.workflowJson && '和执行工作流'}，可能含本地路径。请核对后再分享。</p>
        </div>}
        <details className="min-w-0 border-t border-border-subtle pt-3 text-xs text-ink-secondary">
          <summary className="cursor-pointer">查看全部导出字段</summary>
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(shared ?? recipe, null, 2)}</pre>
        </details>
        {error && <p role="alert" className="text-sm text-danger-text">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={busy} onClick={() => void save()}>{busy ? '正在导出…' : recipe ? '导出配方 JSON' : '导出卡片 PNG'}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
