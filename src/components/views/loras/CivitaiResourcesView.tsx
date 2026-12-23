import { useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import { isTauriRuntime, searchCivitaiResources, type CivitaiResourceKind, type CivitaiResourcePage, type CivitaiResourceSort } from '@/lib/tauri-ipc';
import { CivitaiResourceCard } from './CivitaiResourceCard';

const field = 'h-9 min-w-0 rounded-control border border-border-strong bg-surface px-3 text-[13px] text-ink';
const action = 'inline-flex min-h-9 items-center gap-1.5 rounded-control border border-border-strong bg-surface px-3 text-[12px] font-semibold text-primary-text hover:border-primary disabled:opacity-50';
const bases = ['Anima', 'Krea 2', 'Illustrious', 'NoobAI', 'SDXL 1.0', 'Pony', 'Flux.1 D'];
const sortOptions = [
  ['relevant', '相关性优先'],
  ['most_downloaded', '下载最多'],
  ['highest_rated', '评分最高'],
  ['newest', '最新发布'],
] as const;

export function CivitaiResourcesView({ onBack }: { onBack: () => void }) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<CivitaiResourceKind>('LORA');
  const [baseModel, setBaseModel] = useState('');
  const [sort, setSort] = useState<CivitaiResourceSort>('relevant');
  const [result, setResult] = useState<CivitaiResourcePage>();
  const [submitted, setSubmitted] = useState({ query, kind, baseModel, sort });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const grid = useRef<HTMLUListElement>(null);
  const resultsPane = useRef<HTMLDivElement>(null);
  const desktop = isTauriRuntime();

  async function search(event?: FormEvent) {
    event?.preventDefault();
    if (loading || !grid.current) return;
    const filters = event ? { query: query.trim(), kind, baseModel, sort } : submitted;
    const previous = event ? [] : result?.items ?? [];
    let cursor = event ? null : result?.next_cursor ?? null;
    const columns = getComputedStyle(grid.current).gridTemplateColumns.split(' ').length;
    const target = Math.ceil((previous.length + 12) / columns) * columns;
    const items = new Map(previous.map((item) => [item.id, item]));
    const visited = new Set<string | null>();
    let received = false;
    setLoading(true);
    setError('');
    if (event) {
      setResult(undefined);
      if (resultsPane.current) resultsPane.current.scrollTop = 0;
    }
    try {
      // A filtered or overlapping API page can return fewer items than requested.
      do {
        visited.add(cursor);
        const page = await searchCivitaiResources(filters.query, filters.kind, filters.baseModel, filters.sort, cursor, target - items.size);
        for (const item of page.items) {
          if (!items.has(item.id)) items.set(item.id, item);
        }
        cursor = page.next_cursor;
        received = true;
      } while (items.size < target && cursor && !visited.has(cursor) && visited.size < 3);
      if (visited.has(cursor)) cursor = null;
      if (cursor && items.size === previous.length) setError('这批没有新的匹配结果。可继续搜索下一批。');
    } catch (failure) {
      setError(String(failure));
    } finally {
      if (received) {
        setSubmitted(filters);
        setResult({ items: [...items.values()], next_cursor: cursor });
      }
      setLoading(false);
    }
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden bg-app">
      <div className="mx-auto grid w-full max-w-7xl shrink-0 gap-3 px-4 pt-4 pb-3 sm:px-8">
        <header className="flex items-center gap-3 border-b border-border-subtle pb-4">
          <button type="button" onClick={onBack} className={action}>
            <ArrowLeft className="size-4" aria-hidden="true" /> 本地 LoRA
          </button>
          <h1 className="font-serif text-[22px] font-bold text-ink">Civitai 资源</h1>
        </header>
        <form onSubmit={(event) => void search(event)} className="flex flex-wrap items-center gap-2">
          <input type="search" aria-label="搜索 Civitai 资源" placeholder="角色、画风或模型名" value={query}
            onChange={(event) => setQuery(event.target.value)} className={`${field} min-w-40 flex-1`} />
          <select aria-label="资源类型" value={kind} onChange={(event) => setKind(event.target.value === 'Checkpoint' ? 'Checkpoint' : 'LORA')} className={field}>
            <option value="LORA">LoRA</option>
            <option value="Checkpoint">底模</option>
          </select>
          <select aria-label="兼容底模" value={baseModel} onChange={(event) => setBaseModel(event.target.value)} className={field}>
            <option value="">全部底模</option>
            {bases.map((base) => <option key={base}>{base}</option>)}
          </select>
          <select aria-label="排序" value={sort} onChange={(event) => {
            const selected = sortOptions.find(([value]) => value === event.target.value);
            if (selected) setSort(selected[0]);
          }} className={field}>
            {sortOptions.map(([value, label]) => <option value={value} key={value}>
              {value === 'relevant' && !query.trim() ? '默认排序' : label}
            </option>)}
          </select>
          <button type="submit" disabled={!desktop || loading} className="inline-flex h-9 items-center gap-1.5 rounded-control bg-primary-text px-3 text-[12px] font-semibold text-ink-on-dark disabled:opacity-50">
            <Search className="size-4" aria-hidden="true" /> 搜索
          </button>
        </form>
        {!desktop && <p role="status" className="text-[13px] text-ink-secondary">在 Ekaki 桌面端搜索 Civitai。</p>}
      </div>
      <div ref={resultsPane} aria-label="Civitai 结果区" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        <div className="mx-auto w-full max-w-7xl px-4 pb-5 sm:px-8">
          {result?.items.length ? (
            <p className="mb-3 text-[12px] text-ink-secondary">
              {submitted.query && <>「{submitted.query}」 · </>}仅显示非成人模型，预览限 PG 和 PG-13。下载后将文件放入 ComfyUI 的 {submitted.kind === 'LORA' ? 'models/loras' : '对应模型目录（常见为 models/checkpoints 或 models/diffusion_models）'}。
            </p>
          ) : null}
          <ul ref={grid} aria-label="资源搜索结果" className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,12rem),1fr))] gap-3">
            {result?.items.map((item) => <CivitaiResourceCard key={item.id} item={item} />)}
          </ul>
          <div className="mt-3 flex flex-wrap items-center gap-3 text-[13px] text-ink-secondary">
            {result?.next_cursor && <button type="button" disabled={loading} onClick={() => void search()} className={action}>{loading ? '正在加载…' : '加载更多'}</button>}
            <p role="status">
              {loading && !result ? '正在读取 Civitai…' : result?.items.length
                ? `已显示 ${result.items.length} 个资源${result.next_cursor ? '' : ' · 已到末尾'}`
                : result && !result.next_cursor ? '暂无匹配结果。' : ''}
            </p>
            {error && <p role="alert" className="min-w-0 break-words rounded-control border border-danger/30 bg-danger-soft px-3 py-2 text-danger-text">{error}</p>}
          </div>
        </div>
      </div>
    </section>
  );
}
