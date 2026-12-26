import { useEffect, useId, useState } from 'react';
import { ArrowLeftRight, ChevronDown, Dices, Ellipsis, RotateCcw, Sparkles, X, Zap } from 'lucide-react';
import { LoraControls } from '@/components/comfy/LoraControls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { recipeAllowsLoraEditing, workflowFieldLabels, type WorkflowField } from '@/lib/customWorkflows';
import { compositionLabel, samplingLimits } from '@/lib/generationOverrides';
import { FileExportDialog } from './FileExportDialog';
import { exportWorkflow } from '@/lib/studioLibrary';
import { promptTerms } from '@/lib/recipeAvoids';
import { isTauriRuntime, listComfyLoras } from '@/lib/tauri-ipc';
import { loraTriggers, syncLoraTriggers } from '@/lib/loraTriggers';
import { useStudioStore } from '@/stores/studioStore';
import type { LoraCategory, LoraSelection, RecipeData } from '@/types/studio';

const SOURCE_LABEL = { rejected_shot: '弃用成图', chat: '对话', manual: '手动添加' };
const LORA_CATEGORY_LABEL: Record<LoraCategory, string> = { character: '角色', style: '画风', lighting: '光影', other: '其他' };
const DEFAULT_LORA_WEIGHT = 0.75;
const fieldClass = 'field-sizing-content block max-h-56 min-h-16 w-full resize-y rounded-control border border-border-subtle bg-surface px-2.5 py-1.5 font-mono text-[12px] leading-5 text-ink';
const loraSelectClass = 'mt-1.5 h-8 w-full min-w-0 rounded-control border border-border-subtle bg-surface px-2 text-[12px] text-ink disabled:opacity-60';

const loraName = (filename: string) => filename.split(/[\\/]/).pop() ?? filename;

export function WhiteboxRecipeCard({ messageId, recipe }: { messageId: string; recipe: RecipeData }) {
  const update = useStudioStore((s) => s.updateRecipeField);
  const rerun = useStudioStore((s) => s.rerunFromRecipe);
  const [exporting, setExporting] = useState(false);
  const savePreset = useStudioStore((s) => s.saveRecipePreset);
  const avoidRules = useStudioStore((s) => s.avoidRules);
  const projectId = useStudioStore((s) => {
    const message = s.messages.find((entry) => entry.id === messageId);
    return s.sessions.find((session) => session.id === message?.sessionId)?.projectId;
  });
  const pushOverlay = useStudioStore((s) => s.pushOverlay);
  const popOverlay = useStudioStore((s) => s.popOverlay);
  const endpoint = useStudioStore((s) => s.comfyEndpoint);
  const installPath = useStudioStore((s) => s.comfyInstallPath);
  const connected = useStudioStore((s) => s.comfyConnected);
  const [expanded, setExpanded] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [presetName, setPresetName] = useState<string | null>(null);
  const [inventory, setInventory] = useState<{ request: string; items: LoraSelection[]; error?: string }>();
  const contentId = useId();

  useEffect(() => {
    if (!actionsOpen) return;
    pushOverlay();
    return popOverlay;
  }, [actionsOpen, pushOverlay, popOverlay]);

  const custom = recipe.customWorkflow;
  const loraEditable = recipeAllowsLoraEditing(recipe);
  const modelId = recipe.checkpoint ? `${recipe.modelKind ?? 'checkpoint'}::${recipe.checkpoint}` : '';
  const request = JSON.stringify([endpoint, installPath, modelId]);

  useEffect(() => {
    if (!expanded || !loraEditable || !connected || !modelId || !isTauriRuntime()) return;
    let active = true;
    void listComfyLoras(endpoint, installPath, modelId).then((result) => {
      if (!active) return;
      setInventory({
        request,
        items: Object.values(result.groups).flat().map((entry) => ({
          filename: entry.filename,
          triggers: loraTriggers(entry),
          category: entry.category,
          weight: entry.profile.recommended_weights[result.model_id] ?? DEFAULT_LORA_WEIGHT,
          enabled: true,
        })),
      });
    }, (failure: unknown) => {
      if (active) setInventory({ request, items: [], error: String(failure) });
    });
    return () => { active = false; };
  }, [connected, endpoint, expanded, installPath, loraEditable, modelId, request]);

  const loadedInventory = inventory?.request === request ? inventory : undefined;
  const compatibleLoras = loadedInventory?.items ?? [];
  const loras = recipe.loras ?? [];
  const changeLoras = (next: typeof loras) => {
    const synced = syncLoraTriggers(recipe.positive, next, recipe.injectedTriggers);
    update(messageId, 'positive', synced.positive);
    update(messageId, 'injectedTriggers', synced.injectedTriggers);
    if (!custom && [...loras, ...next].some((item) => item.filename === recipe.loraName)) {
      update(messageId, 'loraWeight', next.find((item) => item.filename === recipe.loraName && item.enabled)?.weight ?? 0);
    }
    update(messageId, 'loras', next);
  };
  const addableLoras = compatibleLoras.filter((entry) => !loras.some((lora) => lora.filename === entry.filename));
  const loraHint = !loraEditable ? '此工作流的 LoRA 由原图谱决定。'
    : !isTauriRuntime() ? '在 Ekaki 桌面端才能读取本机 LoRA 清单。'
    : !connected ? '连接 ComfyUI 后可从兼容清单新增 LoRA。'
    : !modelId ? '此配方未记录底模，无法列出兼容 LoRA。'
    : loadedInventory?.error ? `读取 LoRA 清单失败 · ${loadedInventory.error}`
    : loadedInventory && compatibleLoras.length === 0 ? '当前底模暂无兼容 LoRA。'
    : null;
  const commitDimension = (field: 'width' | 'height', input: HTMLInputElement) => {
    if (!input.value || !input.validity.valid) {
      input.value = String(recipe[field]);
    } else if (input.valueAsNumber !== recipe[field]) {
      update(messageId, field, input.valueAsNumber);
    }
  };
  const shows = (field: WorkflowField) => !custom || Boolean(custom.bindings[field]);
  const boundCustomField = (field: 'character' | 'style') => Boolean(custom?.bindings[field]);
  const checkpoint = recipe.checkpoint?.split(/[\\/]/).pop();
  const shortModel = checkpoint?.replace(/\.(safetensors|ckpt)$/i, '');
  const summary = [
    recipe.workflowName || shortModel || recipe.profileLabel,
    recipe.width && recipe.height && (recipe.finalSize ? `${recipe.width} × ${recipe.height}` : '工作流尺寸'),
    shows('steps') && recipe.steps && `${recipe.steps} 步`,
  ].filter(Boolean).join(' · ');
  const negativeTerms = new Set(promptTerms(recipe.negative).map((term) => term.toLowerCase()));
  const matchedAvoids = expanded && !custom && shows('negative')
    ? avoidRules.filter((rule) => (rule.project_id === null || rule.project_id === projectId) &&
      promptTerms(rule.text).every((term) => negativeTerms.has(term.toLowerCase())))
    : [];
  const hasPrompt = shows('positive') || shows('negative') || boundCustomField('character') || boundCustomField('style');
  const currentPipeline = recipe.pipelineMode ?? 'single_pass';
  const pipelineBadge = recipe.composition
    ? { label: compositionLabel(recipe.composition), className: 'bg-primary-soft text-primary-text' }
    : !custom && recipe.pipelineMode
    ? recipe.pipelineMode === 'two_stage_hires'
      ? { label: '双采直出', className: 'bg-keep-soft text-keep-text' }
      : { label: '单采快验', className: 'bg-primary-soft text-primary-text' }
    : null;

  return (
    <section className="@container overflow-hidden rounded-[16px] border border-border-subtle/65 bg-surface shadow-subtle">
      <div className="flex min-h-10 items-center gap-1 px-2.5 py-0.5">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? contentId : undefined}
          onClick={() => setExpanded(!expanded)}
          className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-control px-1.5 text-left hover:bg-surface-subtle/60"
        >
          <span className="shrink-0 text-[13.5px] font-semibold tracking-[-0.01em] text-ink">创作配方</span>
          {pipelineBadge && (
            <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium', pipelineBadge.className)}>{pipelineBadge.label}</span>
          )}
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-secondary tabular-nums" title={summary}>{summary}</span>
          <ChevronDown className={cn('size-4 shrink-0 text-ink-secondary transition-transform', expanded && 'rotate-180')} aria-hidden="true" />
        </button>
        {!expanded && (
          <button type="button" title="同配方重跑" aria-label="同配方重跑" onClick={() => rerun(messageId)} className="grid size-8 shrink-0 place-items-center rounded-control text-primary-text hover:bg-primary-soft">
            <RotateCcw className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>
      {expanded && (
        <div id={contentId} className="border-t border-border-subtle/70 bg-app/35 px-3 py-3">
          {recipe.replacedFromCheckpoint && (
            <p className="mb-3 rounded-control bg-warn-soft px-2 py-1.5 text-[12px] text-warn-text">
              {recipe.checkpointReplacementReason === 'missing' ? '本机缺少原底模，已换用' : '本次使用'} {checkpoint}（原为 {recipe.replacedFromCheckpoint}）
            </p>
          )}
          <div className={cn('grid gap-4', hasPrompt && '@min-[540px]:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]')}>
            {hasPrompt && (
              <div className="min-w-0 space-y-2.5">
                {shows('positive') && (
                  <label className="block text-[12px] font-medium text-ink-secondary">
                    <span className="mb-1 block">正向提示词</span>
                    <textarea value={recipe.positive} onChange={(event) => update(messageId, 'positive', event.target.value)} className={fieldClass} />
                  </label>
                )}
                {shows('negative') && (
                  <label className="block text-[12px] font-medium text-ink-secondary">
                    <span className="mb-1 block">负向提示词</span>
                    <textarea value={recipe.negative} onChange={(event) => update(messageId, 'negative', event.target.value)} className={fieldClass} />
                  </label>
                )}
                {boundCustomField('character') && (
                  <label className="block text-[12px] font-medium text-ink-secondary">
                    <span className="mb-1 block">{workflowFieldLabels.character}</span>
                    <textarea value={recipe.character ?? ''} onChange={(event) => update(messageId, 'character', event.target.value)} className={fieldClass} />
                  </label>
                )}
                {boundCustomField('style') && (
                  <label className="block text-[12px] font-medium text-ink-secondary">
                    <span className="mb-1 block">{workflowFieldLabels.style}</span>
                    <textarea value={recipe.style ?? ''} onChange={(event) => update(messageId, 'style', event.target.value)} className={fieldClass} />
                  </label>
                )}
                {matchedAvoids.length > 0 && (
                  <p className="text-[11px] text-danger-text">
                    雷区
                    {matchedAvoids.map((rule) => <span key={rule.id} title={SOURCE_LABEL[rule.source]} className="ml-2 break-words">{rule.text}</span>)}
                  </p>
                )}
              </div>
            )}

            <div className={cn('min-w-0 space-y-3 text-[12px] text-ink-secondary', hasPrompt && 'border-t border-border-subtle pt-3 @min-[540px]:border-t-0 @min-[540px]:border-l @min-[540px]:pt-0 @min-[540px]:pl-4')}>
              <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
                {checkpoint && <><dt>底模</dt><dd className="break-all font-mono text-[11px] text-ink">{checkpoint}</dd></>}
                {recipe.workflowName && <><dt>工作流</dt><dd className="break-words text-ink">{recipe.workflowName}</dd></>}
                {!custom && <><dt>方言</dt><dd className="text-ink">{recipe.profileLabel}</dd></>}
                {recipe.sampler && <><dt>采样</dt><dd className="break-words font-mono text-[11px] text-ink">{[recipe.sampler, recipe.scheduler].filter(Boolean).join(' / ')}</dd></>}
                {recipe.ipAdapter && <><dt>IPAdapter</dt><dd>角色卡 · {recipe.ipAdapter.weight.toFixed(2)}</dd></>}
              </dl>
              {(shows('steps') || shows('cfg') || shows('seed')) && (
                <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums">
                  {shows('steps') && (
                    <label className="flex items-center gap-1.5 rounded-control border border-border-subtle bg-surface px-2 py-1">
                      步数
                      <input type="number" min={1} max={80} value={recipe.steps} onChange={(event) => update(messageId, 'steps', Math.max(1, Number(event.target.value) || 1))} className="w-10 rounded-chip text-ink" />
                    </label>
                  )}
                  {shows('cfg') && (
                    <label className="flex items-center gap-1.5 rounded-control border border-border-subtle bg-surface px-2 py-1">
                      CFG
                      <input type="number" min={custom ? 1 : samplingLimits.cfg.minimum} max={samplingLimits.cfg.maximum} step={custom ? 0.5 : 'any'} value={recipe.cfg} onChange={(event) => update(messageId, 'cfg', custom ? Number(event.target.value) : Math.max(samplingLimits.cfg.minimum, Number(event.target.value) || samplingLimits.cfg.minimum))} className="w-10 rounded-chip text-ink" />
                    </label>
                  )}
                  {shows('seed') && (
                    <div className="flex min-w-0 items-center gap-1.5 rounded-control border border-border-subtle bg-surface px-2 py-1">
                      <span className="truncate" title={String(recipe.seed)}>Seed {recipe.seed}</span>
                      <button type="button" aria-label="随机更换 Seed" title="随机更换 Seed" onClick={() => update(messageId, 'seed', Math.floor(Math.random() * 2_147_483_647) + 1)} className="shrink-0 rounded-chip text-primary-text hover:text-primary">
                        <Dices className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>
              )}
              {!custom && (
                <>
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
                  <label className="flex items-center gap-1 rounded-control border border-border-subtle bg-surface px-2 py-1">
                    {recipe.finalSize ? '成图宽' : '工作流宽'}
                    <input
                      type="number"
                      min={256}
                      max={samplingLimits.dimension.maximum}
                      step={1}
                      key={recipe.width}
                      defaultValue={recipe.width}
                      onBlur={(event) => commitDimension('width', event.currentTarget)}
                      className="w-16 rounded-chip text-ink"
                    />
                  </label>
                  <button
                    type="button"
                    aria-label="互换宽高"
                    title="互换宽高"
                    onClick={() => {
                      const prevWidth = recipe.width;
                      update(messageId, 'width', recipe.height);
                      update(messageId, 'height', prevWidth);
                    }}
                    className="grid size-6 place-items-center rounded-chip text-ink-muted hover:bg-surface-subtle hover:text-primary-text"
                  >
                    <ArrowLeftRight className="size-3" aria-hidden="true" />
                  </button>
                  <label className="flex items-center gap-1 rounded-control border border-border-subtle bg-surface px-2 py-1">
                    {recipe.finalSize ? '成图高' : '工作流高'}
                    <input
                      type="number"
                      min={256}
                      max={samplingLimits.dimension.maximum}
                      step={1}
                      key={recipe.height}
                      defaultValue={recipe.height}
                      onBlur={(event) => commitDimension('height', event.currentTarget)}
                      className="w-16 rounded-chip text-ink"
                    />
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-ink-muted">出图档位</span>
                  {recipe.composition ? compositionLabel(recipe.composition) : ([
                    { value: 'single_pass', label: '单采快验', icon: Zap, activeClass: 'border-primary/40 bg-primary-soft font-semibold text-primary-text' },
                    { value: 'two_stage_hires', label: '双采直出', icon: Sparkles, activeClass: 'border-keep/40 bg-keep-soft font-semibold text-keep-text' },
                  ] as const).map((option) => {
                    const Icon = option.icon;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={currentPipeline === option.value}
                        onClick={() => update(messageId, 'pipelineMode', option.value)}
                        className={cn(
                          'inline-flex items-center gap-1 rounded-chip border px-2 py-0.5 transition-colors',
                          currentPipeline === option.value
                            ? option.activeClass
                            : 'border-border-subtle bg-surface text-ink-secondary hover:border-border-strong hover:text-ink',
                        )}
                      >
                        <Icon className="size-3" aria-hidden="true" />
                        <span>{option.label}</span>
                      </button>
                    );
                  })}
                </div>
                </>
              )}
              {loraEditable || loras.length ? (
                <div>
                  <p className="text-[12px] font-medium">LoRA</p>
                  {loras.length > 0 && (
                    <ul className="max-h-48 divide-y divide-border-subtle/70 overflow-y-auto overscroll-contain pr-1">
                      {loras.map((lora, index) => (
                        <li key={lora.filename} className="flex min-w-0 items-start gap-1">
                          <div className="min-w-0 flex-1">
                            {lora.reason && <p className="text-xs text-ink-secondary">{lora.reason}</p>}
                            {loraEditable ? (
                              <LoraControls lora={lora} onChange={(value) => changeLoras(loras.map((entry, position) => position === index ? value : entry))} />
                            ) : (
                              <p className="truncate py-1.5 font-mono text-[11px] text-ink" title={lora.filename}>
                                {loraName(lora.filename)} · {lora.weight.toFixed(2)}{lora.enabled ? '' : ' · 已关闭'}
                              </p>
                            )}
                          </div>
                          {loraEditable && (
                            <button
                              type="button"
                              aria-label={`移除 LoRA ${loraName(lora.filename)}`}
                              title="移除 LoRA"
                              onClick={() => changeLoras(loras.filter((_, position) => position !== index))}
                              className="mt-1 grid size-6 shrink-0 place-items-center rounded-chip text-ink-muted hover:bg-surface-subtle hover:text-danger-text"
                            >
                              <X className="size-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {loraEditable && compatibleLoras.length > 0 && (
                    <select
                      value=""
                      aria-label="新增 LoRA"
                      disabled={addableLoras.length === 0}
                      onChange={(event) => {
                        const picked = compatibleLoras.find((entry) => entry.filename === event.target.value);
                        if (picked) changeLoras([...loras, picked]);
                      }}
                      className={loraSelectClass}
                    >
                      <option value="">{addableLoras.length > 0 ? '＋ 新增 LoRA' : '可选 LoRA 已全部加入'}</option>
                      {addableLoras.map((entry) => (
                        <option key={entry.filename} value={entry.filename}>
                          {loraName(entry.filename)} · {LORA_CATEGORY_LABEL[entry.category]}
                        </option>
                      ))}
                    </select>
                  )}
                  {loraHint && (
                    <p className={cn('mt-1 text-[11px]', loadedInventory?.error ? 'text-warn-text' : 'text-ink-muted')}>{loraHint}</p>
                  )}
                </div>
              ) : null}
              {!custom && recipe.loraName && recipe.loraName !== '无' && !loras.some((item) => item.filename === recipe.loraName) && (
                <label className="block">
                  <span className="block break-all">LoRA · {recipe.loraName} · {recipe.loraWeight.toFixed(2)}</span>
                  <input type="range" min={0} max={1.5} step={0.05} value={recipe.loraWeight} aria-label="LoRA 权重" onChange={(event) => update(messageId, 'loraWeight', Number(event.target.value))} className="w-full accent-primary" />
                </label>
              )}
              {custom && (
                <details className="border-t border-border-subtle pt-2">
                  <summary className="cursor-pointer rounded-chip text-[11px] text-primary-text">工作流节点</summary>
                  <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 font-mono text-[11px]">
                    <span>输出 #{custom.outputId}</span>
                    {custom.changedFields.map((field) => {
                      const binding = custom.bindings[field];
                      return binding && <span key={field}>{workflowFieldLabels[field]} #{binding.nodeId}.{binding.input}</span>;
                    })}
                  </div>
                </details>
              )}
            </div>
          </div>

          <div className="mt-3 flex items-center justify-end gap-1.5 border-t border-border-subtle/70 pt-2">
            <DropdownMenu modal={false} open={actionsOpen} onOpenChange={setActionsOpen}>
              <DropdownMenuTrigger asChild>
                <button type="button" aria-label="更多配方操作" title="更多配方操作" className="grid size-8 place-items-center rounded-control text-ink-secondary hover:bg-surface-subtle">
                  <Ellipsis className="size-4" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end">
                <DropdownMenuItem onSelect={() => setPresetName('')}>另存为预设</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setExporting(true)}>保存完整配方</DropdownMenuItem>
                {recipe.workflowJson && <DropdownMenuItem onSelect={() => exportWorkflow(recipe)}>导出已执行的工作流</DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>
            <button type="button" onClick={() => rerun(messageId)} className="inline-flex h-8 items-center gap-1.5 rounded-control bg-primary px-3 text-[12px] font-semibold text-ink-on-dark hover:bg-primary-hover">
              <RotateCcw className="size-3.5" aria-hidden="true" />按配方重跑
            </button>
          </div>
          {exporting && <FileExportDialog data={{ recipe }} onClose={() => setExporting(false)} />}
          {presetName !== null && (
            <form className="mt-2 flex items-center gap-2" onSubmit={(event) => {
              event.preventDefault();
              savePreset(messageId, presetName);
              setPresetName(null);
            }}>
              <input autoFocus aria-label="配方预设名称" placeholder="配方预设名称" value={presetName} onChange={(event) => setPresetName(event.target.value)} className="h-8 min-w-0 flex-1 rounded-control border border-border-subtle bg-surface px-2 text-[12px] text-ink" />
              <button type="submit" disabled={!presetName.trim()} className="h-8 shrink-0 rounded-control bg-primary px-2 text-[12px] text-ink-on-dark disabled:opacity-50">保存</button>
              <button type="button" onClick={() => setPresetName(null)} className="h-8 shrink-0 rounded-control px-2 text-[12px] text-ink-secondary hover:bg-surface-subtle">取消</button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
