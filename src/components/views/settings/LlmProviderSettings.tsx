import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { LlmModelPicker } from './LlmModelPicker';
import {
  deleteLlmProvider, fetchLlmModels, isTauriRuntime, listLlmServices, saveLlmProvider, selectLlmService,
  type LlmApi, type LlmProviderModelInput, type LlmRole, type LlmSettings,
} from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';

const protocols = [
  { id: 'openai-completions', label: 'OpenAI Chat Completions' },
  { id: 'openai-responses', label: 'OpenAI Responses' },
  { id: 'anthropic-messages', label: 'Anthropic Messages' },
  { id: 'google-generative-ai', label: 'Gemini Generate Content' },
] as const satisfies readonly { id: LlmApi; label: string }[];
const protocolBadge: Record<LlmApi, string> = {
  'openai-completions': 'Chat',
  'openai-responses': 'Responses',
  'anthropic-messages': 'Anthropic',
  'google-generative-ai': 'Gemini',
};

const supportsReasoningLevels = (api: LlmApi) =>
  api === 'openai-completions' || api === 'openai-responses';
const presets: { name: string; url: string; model?: string; api?: LlmApi }[] = [
  { name: 'Ollama', url: 'http://127.0.0.1:11434/v1' },
  { name: 'LM Studio', url: 'http://127.0.0.1:1234/v1' },
  { name: 'DeepSeek', url: 'https://api.deepseek.com', model: 'deepseek-flash' },
  { name: 'OpenRouter', url: 'https://openrouter.ai/api/v1' },
  { name: '硅基流动', url: 'https://api.siliconflow.cn/v1' },
  { name: 'Claude', url: 'https://api.anthropic.com', api: 'anthropic-messages' },
  { name: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta', api: 'google-generative-ai' },
];
const reasoningLevels = ['off', 'low', 'medium', 'high'] as const;
const reasoningModes = [
  { id: 'preset', label: '按模型预设', value: undefined },
  { id: 'disabled', label: '隐藏推理档位', value: {} },
  { id: 'custom', label: '自定义 API 参数', value: { low: 'low', high: 'high' } },
] as const;
type Level = typeof reasoningLevels[number];
type Reasoning = Partial<Record<Level, string>>;

interface DraftModel {
  key: string;
  id: string | null;
  model: string;
  label: string;
  context: string;
  output: string;
  compactionThreshold?: string;
  reasoning?: Reasoning;
}

interface DraftProvider {
  id: string | null;
  name: string;
  baseUrl: string;
  api: LlmApi;
  key: string;
  savedBaseUrl?: string;
  models: DraftModel[];
}

const selectClass = 'min-w-0 border-border-subtle bg-surface [&>span]:min-w-0 [&>span]:truncate';
const menuClass = 'max-h-[min(16rem,var(--radix-select-content-available-height))] max-w-[var(--radix-select-content-available-width)]';
const fieldClass = 'flex min-w-0 flex-col gap-1 text-[12.5px] text-ink-secondary';
const modelLabel = (entry: LlmSettings) => entry.display_name ?? entry.config.model;

function newModel(model = ''): DraftModel {
  return { key: crypto.randomUUID(), id: null, model, label: '', context: '', output: '' };
}

function editProvider(models: LlmSettings[]): DraftProvider {
  const first = models[0];
  return {
    id: first.provider_id, name: first.name, baseUrl: first.config.base_url, api: first.config.api,
    key: '', savedBaseUrl: first.has_api_key ? first.config.base_url : undefined,
    models: models.map(({ id, display_name, config }) => ({
      key: id, id, model: config.model, label: display_name ?? '',
      context: String(config.context_window ?? ''), output: String(config.max_output_tokens ?? ''),
      compactionThreshold: String(config.compaction_threshold ?? ''),
      reasoning: config.reasoning_levels,
    })),
  };
}

function parseTokens(value: string): number | undefined {
  if (!value.trim()) return;
  const parsed = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(value.trim());
  const scale = { k: 1000, m: 1_000_000 }[parsed?.[2]?.toLowerCase() ?? ''] ?? 1;
  const tokens = parsed ? Number(parsed[1]) * scale : NaN;
  if (!Number.isInteger(tokens) || tokens < 1 || tokens > 0xffffffff) {
    throw new Error('请输入正整数 token 数，例如 128000 或 128K。');
  }
  return tokens;
}

export function LlmProviderSettings({ role }: { role: LlmRole }) {
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof listLlmServices>>>();
  const [draft, setDraft] = useState<DraftProvider>();
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [fetched, setFetched] = useState<string[]>([]);
  const [testModel, setTestModel] = useState('');
  const [cache, setCache] = useState<Awaited<ReturnType<typeof import('@/lib/studioAgent')['testStudioCache']>>>();
  const [cacheModel, setCacheModel] = useState('');
  const [deleting, setDeleting] = useState<LlmSettings>();
  const services = catalog?.services ?? [];
  const groups = new Map<string, LlmSettings[]>();
  for (const entry of services) {
    const models = groups.get(entry.provider_id);
    if (models) models.push(entry);
    else groups.set(entry.provider_id, [entry]);
  }

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let current = true;
    void listLlmServices(role).then(
      (list) => { if (current) setCatalog(list); },
      (error: unknown) => { if (current) setFeedback({ text: String(error), error: true }); },
    );
    return () => { current = false; };
  }, [role]);

  function openEditor(models?: LlmSettings[]) {
    setFeedback(undefined);
    setCache(undefined);
    setCacheModel('');
    setFetched([]);
    setTestModel(models?.find((item) => item.id === catalog?.active_id)?.id ?? models?.[0].id ?? '');
    setDraft(models ? editProvider(models) : {
      id: null, name: '', baseUrl: '', api: 'openai-completions', key: '', models: [newModel()],
    });
  }

  async function perform(label: string, task: () => Promise<void>) {
    setFeedback(undefined);
    setBusy(label);
    try {
      await task();
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setBusy('');
    }
  }

  async function save(provider: DraftProvider, checkTools: boolean) {
    const models: LlmProviderModelInput[] = provider.models.map((model) => ({
      id: model.id, model: model.model, display_name: model.label,
      context_window: parseTokens(model.context), max_output_tokens: parseTokens(model.output),
      compaction_threshold: parseTokens(model.compactionThreshold ?? ''),
      reasoning_levels: supportsReasoningLevels(provider.api) && model.reasoning
        ? Object.fromEntries(Object.entries(model.reasoning).filter(([, value]) => value.trim()))
        : undefined,
    }));
    const saved = await saveLlmProvider(provider.id, provider.name, provider.baseUrl, provider.api, models, provider.key || null, role);
    const savedModels = saved.services.filter((item) => item.provider_id === saved.saved_provider_id);
    setCatalog(saved);
    const target = savedModels.find((item) => item.id === testModel) ?? savedModels[0];
    setTestModel(target.id);
    if (checkTools) {
      openEditor(savedModels);
      const { testStudioAgent } = await import('@/lib/studioAgent');
      await testStudioAgent(target.config, null, role, target.id);
    }
    setDraft(undefined);
    const message = checkTools ? '已保存，工具调用测试通过。' : '已保存模型目录。';
    setFeedback({ text: message });
    useStudioStore.getState().showToast(checkTools ? '已保存，工具调用测试通过' : '已保存模型配置', 'keep');
  }

  const disabled = !isTauriRuntime() || Boolean(busy);

  function editor(provider: DraftProvider) {
    const saved = provider.id ? groups.get(provider.id) : undefined;
    const change = (patch: Partial<DraftProvider>) => setDraft({ ...provider, ...patch });
    const patchModel = (key: string, patch: Partial<DraftModel>) => change({
      models: provider.models.map((model) => model.key === key ? { ...model, ...patch } : model),
    });
    const addModels = (models: DraftModel[]) => change({
      models: provider.models.length === 1 && !provider.models[0].id && !provider.models[0].model.trim()
        ? models : [...provider.models, ...models],
    });
    const canSave = provider.name.trim() && provider.baseUrl.trim() && provider.models.every(({ model }) => model.trim());
    return (
      <fieldset className="flex min-w-0 flex-col gap-4 border-t border-border-subtle bg-canvas/70 px-4 py-4" disabled={disabled}>
        <legend className="sr-only">供应商设置</legend>
        {!provider.id && (
          <label className={`${fieldClass} max-w-60`}>服务预设
            <Select disabled={disabled} value={presets.some(({ url }) => url === provider.baseUrl) ? provider.baseUrl : ''} onValueChange={(value) => {
              const preset = presets.find(({ url }) => url === value);
              if (preset) {
                setFetched([]);
                change({ name: preset.name, baseUrl: preset.url, api: preset.api ?? 'openai-completions', key: '',
                  models: provider.models.length === 1 && !provider.models[0].model && preset.model ? [newModel(preset.model)] : provider.models });
              }
            }}>
              <SelectTrigger className={selectClass}><SelectValue placeholder="自定义服务" /></SelectTrigger>
              <SelectContent className={menuClass}>
                {presets.map(({ name, url }) => <SelectItem key={url} value={url}>{name}</SelectItem>)}
              </SelectContent>
            </Select>
          </label>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={fieldClass}>供应商名称
            <Input value={provider.name} onChange={(event) => change({ name: event.target.value })} />
          </label>
          <label className={fieldClass}>API 协议
            <Select disabled={disabled} value={provider.api} onValueChange={(value) => {
              const protocol = protocols.find(({ id }) => id === value);
              if (!protocol) return;
              setFetched([]);
              change({ api: protocol.id });
            }}>
              <SelectTrigger className={selectClass}><SelectValue /></SelectTrigger>
              <SelectContent className={menuClass}>
                {protocols.map(({ id, label }) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
              </SelectContent>
            </Select>
          </label>
          <label className={fieldClass}>API 地址（Base URL）
            <Input
              value={provider.baseUrl}
              placeholder={
                provider.api === 'anthropic-messages'
                  ? 'https://api.anthropic.com（不带 /v1，填了也会自动兼容）'
                  : provider.api === 'google-generative-ai'
                    ? 'https://generativelanguage.googleapis.com/v1beta'
                    : 'https://api.example.com/v1（通常以 /v1 结尾）'
              }
              onChange={(event) => {
                setFetched([]);
                change({ baseUrl: event.target.value });
              }}
            />
          </label>
          <label className={fieldClass}>API 密钥
            <Input type="password" autoComplete="off" value={provider.key}
              placeholder={provider.savedBaseUrl === provider.baseUrl ? '留空沿用已保存密钥' : '本机服务可留空'}
              onChange={(event) => { setFetched([]); change({ key: event.target.value }); }} />
          </label>
        </div>

        <div className="border-t border-border-subtle">
          <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <h3 className="text-[13px] font-semibold text-ink">模型目录</h3>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="sm" disabled={!provider.baseUrl.trim()} onClick={() => void perform('获取模型中', async () => {
                const models = await fetchLlmModels(provider.id, provider.baseUrl, provider.api, provider.key || null);
                setFetched(models);
                if (!models.length) setFeedback({ text: '接口未返回模型，可手工填写模型 ID。' });
              })}>获取可用模型</Button>
              {fetched.length > 0 && (
                <LlmModelPicker
                  models={fetched.filter((id) => !provider.models.some((model) => model.model === id))}
                  onAdd={(id) => addModels([newModel(id)])}
                  disabled={disabled}
                />
              )}
            </div>
          </div>
          {provider.models.map((model, index) => {
            const reasoningMode = !model.reasoning ? 'preset' : Object.keys(model.reasoning).length ? 'custom' : 'disabled';
            return (
              <div key={model.key} className="grid gap-2 border-b border-border-subtle py-2.5">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex min-w-0 items-end gap-1.5">
                    <label className={`${fieldClass} flex-1`}>模型 ID
                      <Input value={model.model} onChange={(event) => patchModel(model.key, { model: event.target.value })} />
                    </label>
                    {provider.models.length > 1 && (
                      <Button variant="ghost" size="icon" className="mb-1 shrink-0"
                        aria-label={`移除模型 ${model.model || index + 1}`}
                        onClick={() => change({ models: provider.models.filter((item) => item.key !== model.key) })}>
                        <Trash2 className="size-4" aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                  <label className={fieldClass}>显示名称
                    <Input value={model.label} placeholder="留空使用模型 ID" onChange={(event) => patchModel(model.key, { label: event.target.value })} />
                  </label>
                  <label className={fieldClass}>上下文窗口
                    <Input value={model.context} placeholder="8192" onChange={(event) => patchModel(model.key, { context: event.target.value })} />
                  </label>
                  <label className={fieldClass}>最大输出 token 数
                    <Input value={model.output} placeholder={Number(model.context) >= 32768 ? '8192' : '2048'} onChange={(event) => patchModel(model.key, { output: event.target.value })} />
                  </label>
                  {role === 'planner' && (
                    <label className={fieldClass}>自动压缩阈值（token）
                      <Input value={model.compactionThreshold ?? ''} placeholder="默认 · 可用输入的 80%"
                        onChange={(event) => patchModel(model.key, { compactionThreshold: event.target.value })} />
                    </label>
                  )}
                </div>
                {supportsReasoningLevels(provider.api) && (
                  <details className="text-[12.5px] text-ink-secondary">
                    <summary className="w-fit cursor-pointer rounded-chip py-1 font-medium hover:text-primary-text">推理档位</summary>
                    <div role="group" aria-label="推理档位设置" className="mt-1 flex flex-wrap gap-1.5">
                      {reasoningModes.map(({ id, label, value }) => (
                        <button key={id} type="button" aria-pressed={reasoningMode === id}
                          className="rounded-control border border-border-subtle px-2.5 py-1.5 hover:bg-app aria-pressed:border-primary/35 aria-pressed:bg-primary-soft aria-pressed:text-primary-text disabled:opacity-50"
                          onClick={() => { if (reasoningMode !== id) patchModel(model.key, { reasoning: value }); }}>
                          {label}
                        </button>
                      ))}
                    </div>
                    {reasoningMode === 'custom' && (
                      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                        {reasoningLevels.map((level) => (
                          <label key={level} className={fieldClass}>{level}
                            <Input value={model.reasoning?.[level] ?? ''} placeholder="留空隐藏"
                              onChange={(event) => patchModel(model.key, { reasoning: { ...model.reasoning, [level]: event.target.value } })} />
                          </label>
                        ))}
                      </div>
                    )}
                  </details>
                )}
              </div>
            );
          })}
          <Button variant="ghost" size="sm" className="mt-1" onClick={() => change({ models: [...provider.models, newModel()] })}>
            <Plus className="size-3.5" aria-hidden="true" />手动添加模型
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => { setDraft(undefined); setFeedback(undefined); }}>取消</Button>
          <Button variant="secondary" size="sm" disabled={!canSave}
            onClick={() => void perform('测试工具调用中', () => save(provider, true))}>保存并测试工具调用</Button>
          <Button variant="primary" size="sm" disabled={!canSave}
            onClick={() => void perform('保存中', () => save(provider, false))}>保存</Button>
        </div>
        {saved && (
          <div className="grid gap-2 border-t border-border-subtle pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <Select disabled={disabled} value={testModel} onValueChange={(value) => {
                setTestModel(value);
                setCache(undefined);
                setCacheModel('');
              }}>
                <SelectTrigger className={`${selectClass} w-56 max-w-full`} aria-label="选择测试缓存的模型"><SelectValue /></SelectTrigger>
                <SelectContent className={menuClass}>
                  {saved.map((entry) => <SelectItem key={entry.id} value={entry.id}>{modelLabel(entry)}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button variant="secondary" size="sm" onClick={() => void perform('缓存测试中', async () => {
                setCache(undefined);
                const target = saved.find((entry) => entry.id === testModel) ?? saved[0];
                setCacheModel(target.config.model);
                const { testStudioCache } = await import('@/lib/studioAgent');
                setCache(await testStudioCache(target, role));
              })}>测试缓存命中</Button>
            </div>
            <p className="text-[12px] text-ink-muted">向所选模型发送两次请求，前文相同、末尾问题不同。按供应商费率计费。</p>
            {cache && (
              <p className="text-[11px] text-ink-secondary">测试模型：{cacheModel}</p>
            )}
            {cache && (
              <ol aria-live="polite" className="grid gap-1 text-[12.5px] text-ink-secondary">
                {cache.map(({ input, cacheRead }, index) => (
                  <li key={index}>第 {index + 1} 次 · 输入 {input || '未报告'} · 缓存读取 {cacheRead ?? '未报告'}{cacheRead === null ? '' : ' token'}</li>
                ))}
              </ol>
            )}
            {cache?.[1]?.cacheRead === 0 && (
              <p className="text-[12px] text-ink-muted">供应商报告第二次未命中。可在中转站核对两次请求的上游渠道和缓存用量。</p>
            )}
          </div>
        )}
      </fieldset>
    );
  }

  return (
    <div className="grid gap-3.5">
      <div className="rounded-control border border-border-subtle bg-canvas px-4 py-3">
        <label className={`${fieldClass} max-w-sm font-medium`}>{role === 'planner' ? '当前对话策划模型' : '当前提示词编译模型'}
          <Select value={catalog?.active_id ?? 'none'} disabled={disabled} onValueChange={(value) => {
            const id = value === 'none' ? null : value;
            void perform('切换模型中', async () => {
              await selectLlmService(role, id);
              setCatalog({ active_id: id, services });
            });
          }}>
            <SelectTrigger className={selectClass}><SelectValue /></SelectTrigger>
            <SelectContent className={menuClass}>
              <SelectItem value="none">{role === 'compiler' ? '沿用对话模型' : '未选择'}</SelectItem>
              {Array.from(groups, ([id, models]) => (
                <SelectGroup key={id} aria-label={models[0].name}>
                  <div aria-hidden="true" className="px-2.5 pt-2 pb-1 text-[11px] text-ink-muted">{models[0].name}</div>
                  {models.map((entry) => <SelectItem key={entry.id} value={entry.id}>{modelLabel(entry)}</SelectItem>)}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
        </label>
      </div>
      {groups.size > 0 && (
        <div className="divide-y divide-border-subtle overflow-hidden rounded-control border border-border-subtle bg-surface">
          {Array.from(groups, ([id, models]) => {
            const first = models[0];
            const expanded = draft?.id === id;
            const Chevron = expanded ? ChevronDown : ChevronRight;
            return (
              <div key={id}>
                <div className="flex min-w-0 items-center gap-2 px-3.5 py-2.5 transition-colors hover:bg-canvas/70">
                  <button type="button" aria-expanded={expanded} disabled={disabled}
                    className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left focus-visible:outline-primary"
                    onClick={() => expanded ? setDraft(undefined) : openEditor(models)}>
                    <Chevron className="size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
                    <span className="truncate text-[13px] font-semibold text-ink">{first.name}</span>
                    <Badge variant="default">{protocolBadge[first.config.api]}</Badge>
                    <span className="shrink-0 font-mono text-[11.5px] text-ink-muted">{models.length} 个模型</span>
                    {first.has_api_key && (
                      <Badge variant="keep" aria-label="已保存密钥">
                        <span className="size-1.5 rounded-full bg-keep" aria-hidden="true" />
                        已存密钥
                      </Badge>
                    )}
                  </button>
                  <Button variant="ghost" size="icon" disabled={disabled} aria-label={`删除供应商 ${first.name}`} onClick={() => setDeleting(first)}>
                    <Trash2 className="size-4" aria-hidden="true" />
                  </Button>
                </div>
                {expanded && editor(draft)}
              </div>
            );
          })}
        </div>
      )}
      {draft?.id === null && (
        <div className="overflow-hidden rounded-control border border-border-subtle bg-surface">
          {editor(draft)}
        </div>
      )}
      {!draft && (
        <Button variant="soft" size="sm" className="justify-self-start" disabled={disabled} onClick={() => openEditor()}>
          <Plus className="size-3.5" aria-hidden="true" />添加供应商
        </Button>
      )}
      {(busy || feedback || (isTauriRuntime() && !catalog)) && (
        <p role="status" className={`text-[12.5px] ${feedback?.error ? 'text-danger' : 'text-ink-secondary'}`}>
          {busy || feedback?.text || '正在读取供应商…'}
        </p>
      )}
      <Dialog open={Boolean(deleting)} onOpenChange={(open) => { if (!open) setDeleting(undefined); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>删除供应商</DialogTitle>
            <DialogDescription>移除「{deleting?.name}」及其模型目录。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" disabled={disabled} onClick={() => setDeleting(undefined)}>取消</Button>
            <Button variant="danger" disabled={disabled} onClick={() => {
              if (!deleting) return;
              void perform('删除中', async () => {
                setCatalog(await deleteLlmProvider(deleting.provider_id, role));
                if (draft?.id === deleting.provider_id) setDraft(undefined);
                setDeleting(undefined);
              });
            }}>删除</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
