import { useEffect, useEffectEvent } from 'react';
import { encodeReferenceImage, encodeShotReference } from '@/lib/imageEncoding';
import { extractStyleCardDraft } from '@/lib/studioAgent';
import { getLlmSettings } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cardTerms, uniqueCardName, type CardDraft } from '@/lib/cardDraft';
import type { CardLora, ShotItem } from '@/types/studio';

async function coverImage(cover?: ShotItem | File | string) {
  if (!cover) return;
  if (typeof cover === 'string') {
    const response = await fetch(cover);
    if (!response.ok) throw new Error('无法读取参考图');
    cover = new File([await response.blob()], '参考图');
  }
  return cover instanceof File ? encodeReferenceImage(cover) : encodeShotReference(cover);
}

export function CardContentFields({ draft, onChange, available = [], cover }: {
  draft: CardDraft;
  cover?: ShotItem | File | string;
  onChange: (patch: Partial<Pick<CardDraft, 'name' | 'prompt' | 'loras' | 'extraction'>>) => void;
  available?: CardLora[];
}) {
  const { prompt, loras, source } = draft;
  const loading = draft.extraction?.state === 'pending';
  const error = draft.extraction?.message;
  const style = draft.kind === 'style' ? source : undefined;
  const apply = useEffectEvent((result: Awaited<ReturnType<typeof extractStyleCardDraft>>) => {
    if (!style) return;
    const initial = style.initialStyle;
    const retained = initial.loras.filter((item) => !result.exclude.includes(item.filename));
    onChange({
      extraction: {
        state: 'done',
        message: loras === initial.loras && initial.loras.length && !retained.length
          ? 'AI 没有选出画风 LoRA，已保留原搭配，请确认。' : undefined,
      },
      ...(draft.name === initial.name && { name: uniqueCardName(result.name.trim(), 'style', useStudioStore.getState().characters) }),
      ...(prompt === initial.prompt && { prompt: result.prompt.trim() }),
      ...(loras === initial.loras && retained.length && { loras: retained }),
    });
  });
  const fail = useEffectEvent((failure: unknown) => {
    onChange({ extraction: { state: 'failed', message: failure instanceof Error ? failure.message : String(failure) } });
  });
  useEffect(() => {
    if (!style || !loading) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { input } = style;
    async function extract() {
      const route = await getLlmSettings();
      if (!route) throw new Error('未配置对话模型，已保留原配方');
      signal.throwIfAborted();
      const image = await coverImage(cover);
      signal.throwIfAborted();
      const result = await extractStyleCardDraft(route, input, signal,
        image && { type: 'image', data: image.dataBase64, mimeType: image.mimeType });
      if (!signal.aborted) apply(result);
    }
    void extract().catch((failure) => {
      if (!signal.aborted) fail(failure);
    });
    return () => controller.abort();
  }, [style, loading, cover]);

  const selected = new Set(cardTerms(prompt));
  const choices = new Map(available.map((item) => [item.filename, item]));
  for (const item of source?.loras ?? []) choices.set(item.filename, item);
  for (const item of loras) choices.delete(item.filename);
  const input = 'min-w-0 w-full rounded-control border border-border-subtle bg-surface px-2 py-1.5 text-ink';
  return (
    <>
      {style && (loading || error) && (
        <div role="status" aria-live="polite" className={loading
          ? 'flex items-center justify-between gap-2 rounded-control bg-primary-soft px-2 py-1.5 text-primary-text'
          : 'flex items-center justify-between gap-2 break-words rounded-control bg-warn-soft px-2 py-1.5 text-warn-text'}>
          {loading ? <>
            <span>AI 正在提取画风与 LoRA 搭配…</span>
            <Button type="button" variant="ghost" size="sm"
              onClick={() => onChange({ extraction: { state: 'skipped' } })}>停止提取</Button>
          </> : <>
            <span className="min-w-0 break-all">{error}</span>
            {draft.extraction?.state === 'failed' && <Button type="button" variant="ghost" size="sm" aria-label="重新提取画风"
              onClick={() => onChange({ extraction: { state: 'pending' } })}>重试</Button>}
          </>}
        </div>
      )}
      <label className="grid gap-1">设定或提示词
        <textarea value={prompt} rows={3} className={input}
          placeholder={draft.kind === 'style' ? '画材、线条、配色或光影…' : '发型、眼睛、服饰或角色特征…'}
          onChange={(event) => onChange({ prompt: event.target.value })} />
      </label>
      {!!source?.terms.length && (
        <details>
          <summary className="cursor-pointer text-primary-text">从原提示词补充</summary>
          <div className="mt-1.5 flex max-h-36 flex-wrap gap-1 overflow-y-auto">
            {source.terms.map((term) => (
              <button type="button" key={term} disabled={selected.has(term)}
                className="max-w-full break-words rounded-chip border border-border-subtle bg-surface px-1.5 py-1 text-left text-ink-secondary hover:border-primary disabled:bg-primary-soft disabled:text-primary-text"
                onClick={() => onChange({ prompt: [prompt.trim(), term].filter(Boolean).join(', ') })}>
                {term}
              </button>
            ))}
          </div>
        </details>
      )}
      {!!(loras.length || choices.size) && (
        <fieldset className="min-w-0 space-y-1.5">
          <legend>LoRA 搭配</legend>
          {loras.map((lora) => (
            <div key={lora.filename} className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-ink" title={lora.filename}>
                {lora.filename.split(/[\\/]/).pop()?.replace(/\.safetensors$/i, '')}
              </span>
              <input type="number" step="any" required aria-label={`LoRA 权重：${lora.filename}`}
                value={Number.isFinite(lora.default_weight) ? lora.default_weight : ''}
                onChange={(event) => onChange({ loras: loras.map((item) =>
                  item === lora ? { ...item, default_weight: event.target.valueAsNumber } : item) })}
                className="w-16 font-mono tabular-nums rounded-control border border-border-subtle bg-surface px-1.5 py-1 text-ink" />
              <Button type="button" variant="ghost" size="sm" aria-label={`移除 LoRA：${lora.filename}`}
                onClick={() => onChange({ loras: loras.filter((item) => item !== lora) })}>
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          ))}
          {!!choices.size && <select aria-label="添加本机 LoRA" value="" className={input} onChange={(event) => {
            const item = choices.get(event.target.value);
            if (item) onChange({ loras: [...loras, item] });
          }}>
            <option value="" disabled>添加 LoRA</option>
            {Array.from(choices.keys(), (filename) => <option key={filename} value={filename}>{filename}</option>)}
          </select>}
        </fieldset>
      )}
    </>
  );
}
