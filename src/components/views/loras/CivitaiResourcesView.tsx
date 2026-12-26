import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Globe, KeyRound, Search } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { getHfTokenStatus, saveHfToken } from '@/lib/modelHubApi';
import { saveNetworkSettings } from '@/lib/s1Api';
import {
  getCivitaiTokenStatus,
  isTauriRuntime,
  saveCivitaiToken,
  searchCivitaiResources,
  type CivitaiResourceKind,
  type CivitaiResourcePage,
  type CivitaiResourceSort,
} from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import type { ModelHubTab } from '@/stores/types';
import { CivitaiResourceCard } from './CivitaiResourceCard';
import { DownloadQueuePanel } from './DownloadQueuePanel';
import { DirectUrlTab, HuggingFaceTab, StarterKitsTab } from './ModelHubPanels';

const field = 'h-9 min-w-0 rounded-control border border-border-subtle/90 bg-surface px-3 text-[13px] text-ink shadow-subtle transition-colors focus:border-primary focus:ring-2 focus:ring-primary/12 focus:outline-none';
const action = 'inline-flex min-h-9 items-center gap-1.5 rounded-control border border-border-subtle/90 bg-surface px-3 text-[12px] font-semibold text-ink-secondary shadow-subtle transition-colors hover:border-primary/50 hover:text-primary-text disabled:opacity-50';
const bases = ['Anima', 'Krea 2', 'Illustrious', 'NoobAI', 'SDXL 1.0', 'Pony', 'Flux.1 D'];
const sortOptions = [
  ['relevant', '相关性优先'],
  ['most_downloaded', '下载最多'],
  ['highest_rated', '评分最高'],
  ['newest', '最新发布'],
] as const;

const KIND_OPTIONS: Array<[CivitaiResourceKind, string]> = [
  ['LORA', 'LoRA'],
  ['Checkpoint', '底模'],
  ['VAE', 'VAE'],
  ['Upscaler', '放大模型'],
  ['Controlnet', 'ControlNet'],
  ['TextualInversion', 'Embedding'],
];

const HUB_TABS: Array<[ModelHubTab, string]> = [
  ['kits', '新手开箱套装'],
  ['civitai', 'Civitai 搜索'],
  ['hf', 'Hugging Face'],
  ['url', '链接直下'],
];

export function CivitaiResourcesView({
  initialTab = 'civitai',
  initialQuery = '',
  initialKind = 'LORA',
  onBack,
}: {
  initialTab?: ModelHubTab;
  initialQuery?: string;
  initialKind?: CivitaiResourceKind;
  onBack: (refresh?: boolean) => void;
}) {
  const [tab, setTab] = useState<ModelHubTab>(initialTab);
  const [query, setQuery] = useState(initialQuery);
  const [kind, setKind] = useState<CivitaiResourceKind>(initialKind);
  const [baseModel, setBaseModel] = useState('');
  const [sort, setSort] = useState<CivitaiResourceSort>('relevant');
  const [result, setResult] = useState<CivitaiResourcePage>();
  const [submitted, setSubmitted] = useState({ query: initialQuery, kind: initialKind, baseModel, sort });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tokenOpen, setTokenOpen] = useState<'civitai' | 'hf' | null>(null);
  const [civitaiTokenInput, setCivitaiTokenInput] = useState('');
  const [hfTokenInput, setHfTokenInput] = useState('');
  const [civitaiTokenConfigured, setCivitaiTokenConfigured] = useState(false);
  const [hfTokenConfigured, setHfTokenConfigured] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [downloadedAny, setDownloadedAny] = useState(false);
  const [queueRefresh, setQueueRefresh] = useState(0);
  const grid = useRef<HTMLUListElement>(null);
  const resultsPane = useRef<HTMLDivElement>(null);
  const desktop = isTauriRuntime();
  const showToast = useStudioStore((s) => s.showToast);
  const networkSettings = useStudioStore((s) => s.networkSettings);
  const setNetworkSettings = useStudioStore((s) => s.setNetworkSettings);

  useEffect(() => {
    setTab(initialTab);
    if (initialQuery) setQuery(initialQuery);
    setKind(initialKind);
  }, [initialTab, initialQuery, initialKind]);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void getCivitaiTokenStatus().then(
      (configured) => { if (active) setCivitaiTokenConfigured(configured); },
      () => undefined,
    );
    void getHfTokenStatus().then(
      (configured) => { if (active) setHfTokenConfigured(configured); },
      () => undefined,
    );
    return () => { active = false; };
  }, [desktop]);

  async function toggleHfMirror(enabled: boolean) {
    try {
      const saved = await saveNetworkSettings({
        ...networkSettings,
        hf_mirror_enabled: enabled,
      });
      setNetworkSettings(saved);
      showToast(enabled ? '已切换至 Hugging Face 国内镜像 (hf-mirror.com)' : '已切回 Hugging Face 官方源', 'keep');
    } catch (failure) {
      showToast(`切换镜像失败：${String(failure)}`, 'warn');
    }
  }

  async function handleSaveCivitaiToken(event: FormEvent) {
    event.preventDefault();
    if (!desktop || tokenBusy) return;
    setTokenBusy(true);
    try {
      const configured = await saveCivitaiToken(civitaiTokenInput.trim() || null);
      setCivitaiTokenConfigured(configured);
      setCivitaiTokenInput('');
      setTokenOpen(null);
      showToast(configured ? '已保存 Civitai Token 到系统凭据管理器' : '已清除 Civitai Token', 'keep');
    } catch (failure) {
      showToast(`保存 Civitai Token 失败：${String(failure)}`, 'warn');
    } finally {
      setTokenBusy(false);
    }
  }

  async function handleSaveHfToken(event: FormEvent) {
    event.preventDefault();
    if (!desktop || tokenBusy) return;
    setTokenBusy(true);
    try {
      const configured = await saveHfToken(hfTokenInput.trim() || null);
      setHfTokenConfigured(configured);
      setHfTokenInput('');
      setTokenOpen(null);
      showToast(configured ? '已保存 Hugging Face Token 到系统凭据管理器' : '已清除 Hugging Face Token', 'keep');
    } catch (failure) {
      showToast(`保存 HF Token 失败：${String(failure)}`, 'warn');
    } finally {
      setTokenBusy(false);
    }
  }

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
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle/80 pb-4">
          <div className="flex items-center gap-3">
            <button type="button" onClick={() => onBack(downloadedAny)} className={action}>
              <ArrowLeft className="size-4" aria-hidden="true" /> 本地 LoRA
            </button>
            <h1 className="font-serif text-[22px] font-bold text-ink">模型中心</h1>
          </div>

          {desktop && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2 rounded-full border border-border-subtle/85 bg-surface px-3 py-1.5 text-[11.5px] text-ink-secondary shadow-subtle">
                <Globe className="size-3.5 text-primary-text" aria-hidden="true" />
                <span>HF 国内镜像</span>
                <Switch
                  checked={Boolean(networkSettings.hf_mirror_enabled)}
                  onCheckedChange={(checked) => void toggleHfMirror(checked)}
                  aria-label="开启 Hugging Face 国内镜像"
                />
              </div>
              <button
                type="button"
                aria-expanded={tokenOpen === 'civitai'}
                onClick={() => setTokenOpen((cur) => (cur === 'civitai' ? null : 'civitai'))}
                className={action}
              >
                <KeyRound className="size-3.5" aria-hidden="true" />
                <span>Civitai Token</span>
                {civitaiTokenConfigured && <span aria-label="已配置" className="size-1.5 rounded-full bg-keep" />}
              </button>
              <button
                type="button"
                aria-expanded={tokenOpen === 'hf'}
                onClick={() => setTokenOpen((cur) => (cur === 'hf' ? null : 'hf'))}
                className={action}
              >
                <KeyRound className="size-3.5" aria-hidden="true" />
                <span>HF Token</span>
                {hfTokenConfigured && <span aria-label="已配置" className="size-1.5 rounded-full bg-keep" />}
              </button>
            </div>
          )}
        </header>

        {tokenOpen === 'civitai' && desktop && (
          <form onSubmit={(e) => void handleSaveCivitaiToken(e)} className="flex flex-wrap items-center gap-2 rounded-control border border-border-subtle bg-surface p-3">
            <input
              type="password"
              aria-label="Civitai API Token"
              placeholder={civitaiTokenConfigured ? '已保存 Token；输入新值可覆盖' : '粘贴 Civitai API Key（仅部分需登录资源需要）'}
              value={civitaiTokenInput}
              onChange={(e) => setCivitaiTokenInput(e.target.value)}
              className={`${field} min-w-52 flex-1 font-mono`}
            />
            <button type="submit" disabled={tokenBusy || !civitaiTokenInput.trim()} className="inline-flex h-9 items-center rounded-control bg-primary-text px-3 text-[12px] font-semibold text-ink-on-dark disabled:opacity-50">
              保存 Token
            </button>
            {civitaiTokenConfigured && (
              <button type="button" disabled={tokenBusy} onClick={() => {
                setTokenBusy(true);
                void saveCivitaiToken(null).then(() => { setCivitaiTokenConfigured(false); setCivitaiTokenInput(''); showToast('已清除 Civitai Token', 'info'); }).finally(() => setTokenBusy(false));
              }} className={action}>清除</button>
            )}
            <p className="w-full text-[11.5px] text-ink-muted">保存在 Windows 凭据管理器中，仅在访问 civitai.com 下载接口时发送。</p>
          </form>
        )}

        {tokenOpen === 'hf' && desktop && (
          <form onSubmit={(e) => void handleSaveHfToken(e)} className="flex flex-wrap items-center gap-2 rounded-control border border-border-subtle bg-surface p-3">
            <input
              type="password"
              aria-label="Hugging Face API Token"
              placeholder={hfTokenConfigured ? '已保存 Token；输入新值可覆盖' : '粘贴 Hugging Face Access Token（仅 gated/私有模型需要）'}
              value={hfTokenInput}
              onChange={(e) => setHfTokenInput(e.target.value)}
              className={`${field} min-w-52 flex-1 font-mono`}
            />
            <button type="submit" disabled={tokenBusy || !hfTokenInput.trim()} className="inline-flex h-9 items-center rounded-control bg-primary-text px-3 text-[12px] font-semibold text-ink-on-dark disabled:opacity-50">
              保存 Token
            </button>
            {hfTokenConfigured && (
              <button type="button" disabled={tokenBusy} onClick={() => {
                setTokenBusy(true);
                void saveHfToken(null).then(() => { setHfTokenConfigured(false); setHfTokenInput(''); showToast('已清除 HF Token', 'info'); }).finally(() => setTokenBusy(false));
              }} className={action}>清除</button>
            )}
            <p className="w-full text-[11.5px] text-ink-muted">保存在 Windows 凭据管理器中，仅向 Hugging Face / hf-mirror.com 源站发送，不会随重定向泄露给第三方存储。</p>
          </form>
        )}

        <nav aria-label="模型中心分区" className="flex flex-wrap items-center gap-1 border-b border-border-subtle">
          {HUB_TABS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={cn(
                'border-b-2 px-3 py-2 text-[13px] font-semibold transition-colors',
                tab === id
                  ? 'border-primary text-primary-text'
                  : 'border-transparent text-ink-secondary hover:text-ink',
              )}
            >
              {label}
            </button>
          ))}
        </nav>

        <DownloadQueuePanel
          refreshSignal={queueRefresh}
          onCompleted={() => {
            setDownloadedAny(true);
            void useStudioStore.getState().refreshComfyEnvironment();
          }}
        />

        {tab === 'civitai' && (
          <>
            <form onSubmit={(event) => void search(event)} className="flex flex-wrap items-center gap-2">
              <input type="search" aria-label="搜索 Civitai 资源" placeholder="角色、画风或模型名" value={query}
                onChange={(event) => setQuery(event.target.value)} className={`${field} min-w-40 flex-1`} />
              <select aria-label="资源类型" value={kind} onChange={(event) => {
                const found = KIND_OPTIONS.find(([v]) => v === event.target.value);
                if (found) setKind(found[0]);
              }} className={field}>
                {KIND_OPTIONS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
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
              <button type="submit" disabled={!desktop || loading} className="inline-flex h-9 items-center gap-1.5 rounded-control bg-primary px-3.5 text-[12px] font-semibold text-ink-on-dark shadow-btn-primary transition-colors hover:bg-primary-hover disabled:opacity-50">
                <Search className="size-4" aria-hidden="true" /> 搜索
              </button>
            </form>
            {!desktop && <p role="status" className="text-[13px] text-ink-secondary">在 Ekaki 桌面端搜索 Civitai。</p>}
          </>
        )}
      </div>

      <div ref={resultsPane} aria-label="模型中心内容区" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        <div className="mx-auto w-full max-w-7xl px-4 pb-5 sm:px-8">
          {tab === 'kits' && <StarterKitsTab onQueued={() => setQueueRefresh((n) => n + 1)} />}
          {tab === 'hf' && <HuggingFaceTab initialQuery={initialQuery} onQueued={() => setQueueRefresh((n) => n + 1)} />}
          {tab === 'url' && <DirectUrlTab onQueued={() => setQueueRefresh((n) => n + 1)} />}
          {tab === 'civitai' && (
            <>
              {result?.items.length ? (
                <p className="mb-3 text-[12px] text-ink-secondary">
                  {submitted.query && <>「{submitted.query}」 · </>}仅显示非成人模型，预览限 PG 和 PG-13。支持 LoRA、底模、VAE、放大模型、ControlNet、Embedding 一键下载并自动归位到 ComfyUI 目录。
                </p>
              ) : null}
              <ul ref={grid} aria-label="资源搜索结果" className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,12rem),1fr))] gap-3">
                {result?.items.map((item) => (
                  <CivitaiResourceCard
                    key={item.id}
                    item={item}
                    kind={submitted.kind}
                    onNeedToken={() => setTokenOpen('civitai')}
                    onDownloaded={() => {
                      setDownloadedAny(true);
                      void useStudioStore.getState().refreshComfyEnvironment();
                    }}
                    onOpenLocalLoras={() => onBack(true)}
                  />
                ))}
              </ul>
              {error && <p role="alert" className="mt-4 text-[13px] text-danger-text">{error}</p>}
              {result && !result.items.length && !loading && !error && <p role="status" className="mt-4 text-[13px] text-ink-secondary">暂无匹配结果。</p>}
              {result?.next_cursor && (
                <button type="button" onClick={() => void search()} disabled={loading} className={`${action} mt-4`}>
                  {loading ? '加载中…' : '加载更多'}
                </button>
              )}
              {loading && !result?.items.length && <p role="status" className="mt-4 text-[13px] text-ink-secondary">正在搜索 Civitai…</p>}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
