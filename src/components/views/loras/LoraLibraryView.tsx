import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, Search } from 'lucide-react';
import { MarineAmbientPixels, MarineCornerHalftone } from '@/components/comfy/MarinePixelBackdrop';
import { LoraProfileEditor } from '@/components/layout/LoraProfileEditor';
import { CivitaiResourcesView } from './CivitaiResourcesView';
import { listLocalModels } from '@/lib/localModels';
import { isTauriRuntime, listComfyLoras, type LoraEntry, type LoraInventory, type LoraProfile } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';
import type { ModelHubTab } from '@/stores/types';
import { LORA_CATEGORIES, type LoraCategory } from '@/types/studio';

const CATEGORY_LABEL: Record<LoraCategory, string> = { character: '角色', style: '画风', lighting: '光影', other: '其他' };
const PENDING_REASON: Record<string, string> = {
  unreadable_header: '文件无法读取',
  unverified_model: '底模暂无适配',
  conflicting_metadata: '元数据冲突',
  unverified_weights: '权重未匹配',
  other_model: '归属其他底模',
};
const SOURCE_LABEL: Record<string, string> = { civitai: 'C 站', self_trained: '自训', cloud_drive: '网盘', other: '其他' };
const customSourceName = (profile: LoraProfile) => profile.source_name?.trim() ?? '';

interface LoraSection {
  key: string;
  label: string;
  entries: LoraEntry[];
  compatibility: (entry: LoraEntry) => string;
}

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

export function LoraLibraryView() {
  const endpoint = useStudioStore((state) => state.comfyEndpoint);
  const installPath = useStudioStore((state) => state.comfyInstallPath);
  const connected = useStudioStore((state) => state.comfyConnected);
  const env = useStudioStore((state) => state.comfyEnv);
  const checkpoint = useStudioStore((state) => state.selectedCheckpoint);
  const kind = useStudioStore((state) => state.selectedModelKind);
  const showToast = useStudioStore((state) => state.showToast);
  const modelHubLaunch = useStudioStore((state) => state.modelHubLaunch);
  const consumeModelHubLaunch = useStudioStore((state) => state.consumeModelHubLaunch);

  const [pickedModelId, setPickedModelId] = useState('');
  const [showResources, setShowResources] = useState<ModelHubTab | null>(null);
  const [hubQuery, setHubQuery] = useState('');
  const [hubKind, setHubKind] = useState<'LORA' | 'Checkpoint' | 'VAE' | 'Upscaler' | 'Controlnet' | 'TextualInversion'>('LORA');

  useEffect(() => {
    if (!modelHubLaunch) return;
    setShowResources(modelHubLaunch.tab ?? 'kits');
    setHubQuery(modelHubLaunch.query ?? '');
    setHubKind(modelHubLaunch.kind ?? 'LORA');
    consumeModelHubLaunch();
  }, [modelHubLaunch, consumeModelHubLaunch]);
  const [query, setQuery] = useState('');
  const [reloads, setReloads] = useState(0);
  const [result, setResult] = useState<{ request: string; value: LoraInventory | string }>();
  const [expanded, setExpanded] = useState<string | null>(null);
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const restoreFocus = useRef<string | null>(null);

  const localModels = env ? listLocalModels(env) : [];
  const storeModelId = checkpoint ? `${kind}::${checkpoint}` : '';
  const modelId = localModels.some((entry) => entry.id === pickedModelId)
    ? pickedModelId
    : localModels.some((entry) => entry.id === storeModelId)
      ? storeModelId
      : localModels[0]?.id ?? '';
  const request = JSON.stringify([endpoint, installPath, connected, modelId, reloads]);

  useEffect(() => {
    if (!isTauriRuntime() || !connected || !modelId) return;
    let current = true;
    void listComfyLoras(endpoint, installPath, modelId).then(
      (value) => { if (current) setResult({ request, value }); },
      (error: unknown) => { if (current) setResult({ request, value: `读取 LoRA 清单失败：${String(error)}` }); },
    );
    return () => { current = false; };
  }, [endpoint, installPath, connected, modelId, request]);

  useEffect(() => {
    const filename = restoreFocus.current;
    restoreFocus.current = null;
    if (!filename || expanded !== null) return;
    const button = rowButtons.current.get(filename);
    if (!button) return;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: 'nearest' });
  }, [expanded, result]);

  const value = result?.request === request ? result.value : undefined;
  const inventory = typeof value === 'string' ? undefined : value;
  const search = query.trim().toLowerCase();
  const matches = (entry: LoraEntry) => !search || [
    entry.filename,
    entry.profile.aliases ?? '',
    entry.profile.effect,
    entry.profile.trigger_words,
    entry.detected_effect,
    entry.detected_trigger_words,
    customSourceName(entry.profile),
  ].some((text) => text.toLowerCase().includes(search));
  const sections: LoraSection[] = inventory ? [
    ...LORA_CATEGORIES.map((category) => ({
      key: category,
      label: CATEGORY_LABEL[category],
      entries: inventory.groups[category].filter(matches),
      compatibility: (entry: LoraEntry) => `已确认兼容 · ${CATEGORY_LABEL[entry.category]}`,
    })),
    {
      key: 'pending',
      label: '待确认兼容性',
      entries: inventory.pending.filter(matches),
      compatibility: (entry: LoraEntry) => (entry.reason ? PENDING_REASON[entry.reason] ?? '待确认' : '待确认'),
    },
    {
      key: 'other_models',
      label: '其他底模的 LoRA',
      entries: inventory.other_models.filter(matches),
      compatibility: (entry: LoraEntry) => (entry.reason ? PENDING_REASON[entry.reason] ?? '待确认' : '待确认'),
    },
  ] : [];
  const visible = sections.filter((section) => section.entries.length > 0);
  const total = visible.reduce((sum, section) => sum + section.entries.length, 0);
  const error = typeof value === 'string' ? value : null;
  const pending = isTauriRuntime() && connected && !!modelId && !inventory && !error;

  function applySaved(filename: string, profile: LoraProfile) {
    setResult((current) => {
      if (!current || typeof current.value === 'string') return current;
      const update = (entry: LoraEntry) => entry.filename === filename ? { ...entry, profile } : entry;
      const value = current.value;
      return {
        ...current,
        value: {
          ...value,
          groups: {
            character: value.groups.character.map(update),
            style: value.groups.style.map(update),
            lighting: value.groups.lighting.map(update),
            other: value.groups.other.map(update),
          },
          pending: value.pending.map(update),
          other_models: value.other_models.map(update),
        },
      };
    });
    showToast('LoRA 档案已保存', 'keep');
    restoreFocus.current = filename;
    setExpanded((current) => current === filename ? null : current);
  }

  if (showResources) return (
    <CivitaiResourcesView
      initialTab={showResources}
      initialQuery={hubQuery}
      initialKind={hubKind}
      onBack={(refresh) => {
        setShowResources(null);
        if (refresh) setReloads((count) => count + 1);
      }}
    />
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-app">
      <MarineAmbientPixels variant="constellation" />
      <MarineCornerHalftone />

      <div className="relative z-10 flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6 sm:px-8">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle/80 pb-4">
            <h1 className="font-serif text-[22px] font-bold tracking-tight text-ink">LoRA 信息管理</h1>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={() => { setHubQuery(''); setShowResources('kits'); }} className="rounded-control border border-primary/35 bg-primary-soft px-3 py-1.5 text-[12px] font-semibold text-primary-text shadow-subtle transition-colors hover:bg-surface-hover">
                模型中心（套装 / HF）
              </button>
              <button type="button" onClick={() => { setHubQuery(''); setHubKind('LORA'); setShowResources('civitai'); }} className="rounded-control border border-border-subtle/90 bg-surface px-3 py-1.5 text-[12px] font-semibold text-ink-secondary shadow-subtle transition-colors hover:border-primary/50 hover:text-primary-text">
                浏览 Civitai 资源
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <label className="grid min-w-0 flex-1 gap-1 text-[12px] font-medium text-ink-secondary sm:max-w-xs">
              底模
              <select
                className="h-8 w-full min-w-0 rounded-control border border-border-subtle/90 bg-surface px-2 text-[12.5px] text-ink shadow-subtle focus:border-primary focus:outline-none disabled:opacity-50"
                value={modelId}
                disabled={!connected || localModels.length === 0}
                onChange={(event) => setPickedModelId(event.target.value)}
              >
                {localModels.length === 0 && <option value="">未列出底模</option>}
                {localModels.map((entry) => <option key={entry.id} value={entry.id}>{fileName(entry.name)}</option>)}
              </select>
            </label>

            <label className="grid min-w-0 flex-1 gap-1 text-[12px] font-medium text-ink-secondary sm:max-w-sm">
              搜索
              <span className="relative flex items-center">
                <Search className="pointer-events-none absolute left-2 size-3.5 text-ink-muted" aria-hidden="true" />
                <input
                  type="search"
                  aria-label="搜索 LoRA"
                  placeholder="文件名、效果或触发词"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  className="h-8 w-full min-w-0 rounded-control border border-border-subtle/90 bg-surface pl-7 pr-2 text-[12.5px] text-ink shadow-subtle focus:border-primary focus:ring-2 focus:ring-primary/12 focus:outline-none"
                />
              </span>
            </label>

            <button
              type="button"
              aria-label="重新读取 LoRA 清单"
              disabled={!connected || !modelId}
              onClick={() => setReloads((count) => count + 1)}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control border border-border-subtle/90 bg-surface px-3 text-[12px] font-medium text-ink-secondary shadow-subtle transition-colors hover:border-primary/50 hover:text-primary-text disabled:opacity-50"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              重新读取
            </button>
          </div>

          {!isTauriRuntime() && (
            <p role="status" className="rounded-card border border-border-subtle bg-surface p-4 text-[12.5px] text-ink-secondary">
              在 Ekaki 桌面端查看本机 LoRA。
            </p>
          )}

          {isTauriRuntime() && !connected && (
            <div role="status" className="rounded-card border border-warn/40 bg-warn-soft p-4 text-[12.5px] text-warn-text">
              <p className="font-semibold">未连接 ComfyUI</p>
              <p className="mt-1">
                LoRA 库读取的是 ComfyUI 在线资产清单。请先启动或连接本地 ComfyUI，连接后本页会自动重新读取。
              </p>
              <p className="mt-1 truncate font-mono text-[11px]">端点 · {endpoint}</p>
            </div>
          )}

          {isTauriRuntime() && connected && !modelId && (
            <p role="status" className="rounded-card border border-border-subtle bg-surface p-4 text-[12.5px] text-ink-secondary">
              当前 ComfyUI 未列出本地底模，先在设置中确认模型目录后重新读取。
            </p>
          )}

          {error && (
            <div role="alert" className="rounded-card border border-danger/40 bg-danger-soft p-4 text-[12.5px] text-danger-text">
              <p className="font-semibold">读取 LoRA 清单失败</p>
              <p className="mt-1 break-words">{error}</p>
              <button
                type="button"
                onClick={() => setReloads((count) => count + 1)}
                className="mt-2 rounded-control border border-danger/40 bg-surface px-2 py-1 text-[12px] font-medium text-danger-text hover:border-danger"
              >
                重试
              </button>
            </div>
          )}

          {pending && (
            <p role="status" className="rounded-card border border-border-subtle bg-surface p-4 text-[12.5px] text-ink-secondary">
              正在读取本机 LoRA…
            </p>
          )}

          {inventory && total === 0 && (
            <p role="status" className="rounded-card border border-border-subtle bg-surface p-4 text-[12.5px] text-ink-secondary">
              {search ? '没有匹配的 LoRA。' : '这个底模暂无可选 LoRA。'}
            </p>
          )}

          {inventory && total > 0 && (
            <p role="status" aria-live="polite" className="text-[11.5px] text-ink-muted">
              <span className="font-mono tabular-nums">{total}</span> 个 LoRA · 底模 {fileName(inventory.model_id.slice(inventory.model_id.indexOf('::') + 2))}
            </p>
          )}

          {inventory && visible.map((section) => (
            <section key={section.key} aria-label={section.label} className="flex min-w-0 flex-col">
              <h2 className="flex items-center justify-between gap-2 border-b border-border-subtle pb-1.5 text-[13px] font-bold text-ink">
                <span>{section.label}</span>
                <span className="font-mono text-[11px] font-normal text-ink-muted tabular-nums">{section.entries.length}</span>
              </h2>
              <ul className="divide-y divide-border-subtle">
                {section.entries.map((entry) => {
                  const open = expanded === entry.filename;
                  const effect = entry.profile.effect || entry.detected_effect;
                  const triggers = entry.profile.trigger_words || entry.detected_trigger_words;
                  const sourceName = customSourceName(entry.profile);
                  const sourceLabel = entry.profile.source === 'other' && sourceName
                    ? sourceName
                    : SOURCE_LABEL[entry.profile.source ?? ''] ?? '其他';
                  const reason = section.key === 'pending' || section.key === 'other_models'
                    ? (entry.reason ? PENDING_REASON[entry.reason] : undefined)
                    : undefined;
                  return (
                    <li key={entry.filename} className="min-w-0">
                      <button
                        ref={(node) => {
                          if (node) rowButtons.current.set(entry.filename, node);
                          else rowButtons.current.delete(entry.filename);
                        }}
                        type="button"
                        aria-expanded={open}
                        onClick={() => setExpanded(open ? null : entry.filename)}
                        className="-mx-2 flex w-[calc(100%+1rem)] min-w-0 items-start gap-2 rounded-control px-2 py-2.5 text-left transition-colors hover:bg-surface/85"
                      >
                        {open
                          ? <ChevronDown className="mt-0.5 size-4 shrink-0 text-primary-text" aria-hidden="true" />
                          : <ChevronRight className="mt-0.5 size-4 shrink-0 text-ink-muted" aria-hidden="true" />}
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span title={entry.filename} className="truncate font-mono text-[12.5px] text-ink">{fileName(entry.filename)}</span>
                            {entry.profile.source && (
                              <span title={sourceLabel} className="max-w-[12rem] shrink-0 truncate rounded-chip bg-surface-subtle px-1.5 py-0.5 text-[10.5px] text-ink-secondary">
                                {sourceLabel}
                              </span>
                            )}
                            {reason && <span className="shrink-0 text-[11px] text-warn-text">{reason}</span>}
                          </span>
                          {(effect || triggers) && (
                            <span className="mt-0.5 block truncate text-[11.5px] text-ink-muted">
                              {[effect, triggers].filter(Boolean).join(' · ')}
                            </span>
                          )}
                        </span>
                      </button>
                      {open && (
                        <div className="border-t border-border-subtle bg-canvas">
                          <LoraProfileEditor
                            key={`${inventory.model_id}:${entry.filename}`}
                            entry={entry}
                            endpoint={endpoint}
                            modelId={inventory.model_id}
                            compatibility={section.compatibility(entry)}
                            onBack={() => setExpanded(null)}
                            onSaved={(profile) => applySaved(entry.filename, profile)}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
