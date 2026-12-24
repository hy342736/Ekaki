import { useState } from 'react';
import {
  isTauriRuntime, searchCivitaiResources,
  type CivitaiResource, type CivitaiResourcePage, type CivitaiResourceVersion, type LoraProfile,
} from '@/lib/tauri-ipc';

function defaultQuery(filename: string) {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? base.slice(0, dot) : base).trim();
}

export function LoraCivitaiNameLookup({ id, filename, profile, readAuthorText, onApply }: {
  id: string;
  filename: string;
  profile: LoraProfile;
  readAuthorText: (html: string) => string;
  onApply: (patch: Partial<LoraProfile>) => void;
}) {
  const [query, setQuery] = useState(() => defaultQuery(filename));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<CivitaiResourcePage>();
  const [selected, setSelected] = useState<{ model: CivitaiResource; version: CivitaiResourceVersion }>();
  const [applied, setApplied] = useState(false);
  const desktop = isTauriRuntime();

  async function search() {
    const trimmed = query.trim();
    if (!desktop || loading || !trimmed) return;
    setLoading(true); setError(''); setResult(undefined); setSelected(undefined); setApplied(false);
    try {
      setResult(await searchCivitaiResources(trimmed, 'LORA', '', 'relevant', null, 12));
    } catch (failure) {
      setError(String(failure));
    } finally {
      setLoading(false);
    }
  }

  const url = selected ? `https://civitai.com/models/${selected.model.id}?modelVersionId=${selected.version.id}` : '';
  const triggers = selected?.version.trigger_words.map((word) => word.trim()).filter(Boolean).join(', ') ?? '';
  const effect = selected ? (readAuthorText(selected.version.description) || readAuthorText(selected.model.description)).slice(0, 1200) : '';
  const patch: Partial<LoraProfile> = {};
  if (selected) {
    if (!profile.model_notes.trim() && selected.version.base_model.trim()) patch.model_notes = selected.version.base_model.trim();
    if (!profile.trigger_words.trim() && triggers) patch.trigger_words = triggers;
    if (!profile.effect.trim() && effect) patch.effect = effect;
    if (!profile.source_detail.trim()) patch.source_detail = url;
    if (Object.keys(patch).length && !profile.source) patch.source = 'civitai';
  }

  return (
    <section id={id} aria-label="按名称查找" className="grid min-w-0 gap-2 border-y border-border-subtle py-2 text-[12px]">
      <div className="flex min-w-0 gap-2">
        <input type="search" aria-label="按名称查找关键词" value={query} disabled={loading} onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void search(); } }}
          className="min-h-8 min-w-0 flex-1 rounded-control border border-border-strong bg-surface px-2 py-1 text-ink" />
        <button type="button" disabled={!desktop || loading || !query.trim()} onClick={() => void search()}
          className="h-8 shrink-0 rounded-control border border-border-strong bg-surface px-2.5 font-medium text-primary-text hover:border-primary disabled:opacity-50">
          {loading ? '搜索中…' : '搜索'}
        </button>
      </div>
      {error && <p role="alert" className="break-words text-[11.5px] text-danger-text">{error}</p>}
      {result && !result.items.length && <p role="status" className="text-[11.5px] text-ink-muted">未找到匹配的 LoRA。</p>}
      {result && result.items.length > 0 && (
        <ul aria-label="按名称查找结果" className="max-h-48 divide-y divide-border-subtle overflow-y-auto overscroll-contain border-y border-border-subtle">
          {result.items.map((model) => (
            <li key={model.id} className="grid gap-1 py-1.5">
              <span className="break-words font-medium text-ink">{model.name}{model.creator ? ` · @${model.creator}` : ''}</span>
              {model.versions.map((version) => (
                <button key={version.id} type="button" aria-pressed={selected?.model.id === model.id && selected.version.id === version.id}
                  onClick={() => { setSelected({ model, version }); setApplied(false); }}
                  className="grid w-full min-w-0 rounded-control px-2 py-1 text-left text-[11.5px] text-ink-secondary hover:bg-surface-subtle aria-pressed:bg-primary-soft aria-pressed:text-ink">
                  <span className="break-words">{version.name} · {version.base_model}</span>
                  <span className="truncate font-mono text-[11px] text-ink-muted">{version.trigger_words.join(', ') || '无触发词'}</span>
                </button>
              ))}
            </li>
          ))}
        </ul>
      )}
      {selected && (
        <section aria-label="版本预览" className="grid min-w-0 gap-1.5 text-[11.5px]">
          <p className="break-words font-medium text-ink">{selected.model.name} / {selected.version.name} · {selected.version.base_model}</p>
          <a href={url} target="_blank" rel="noreferrer" className="break-all font-mono text-[11px] text-primary-text hover:underline">{url}</a>
          {triggers && <p className="break-words font-mono text-[11px] text-ink-secondary">触发词：{triggers}</p>}
          {effect && <p className="max-h-20 overflow-y-auto whitespace-pre-wrap break-words text-ink-secondary">{effect}</p>}
          {selected.version.prompt_examples.length > 0 && (
            <details className="text-ink-secondary">
              <summary className="cursor-pointer">作者提示词示例</summary>
              <p className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px]">{selected.version.prompt_examples.join('\n')}</p>
            </details>
          )}
          <button type="button" disabled={!Object.keys(patch).length} onClick={() => { onApply(patch); setApplied(true); }}
            className="justify-self-start rounded-control border border-border-strong bg-surface px-2.5 py-1 text-[12px] font-semibold text-primary-text hover:border-primary disabled:opacity-50">
            采用到空白字段
          </button>
          {applied && <p role="status" className="text-keep-text">已填入草稿，保存档案后生效。</p>}
        </section>
      )}
    </section>
  );
}
