import { compositionLabel } from '@/lib/generationOverrides';
import { useEffect, useId, useState } from 'react';
import { ChevronDown, Play, Sparkles, X, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { isCustomWorkflow, workflowFieldLabels, type WorkflowField } from '@/lib/customWorkflows';
import { isTauriRuntime, listComfyLoras } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';
import { loraTriggers, syncLoraTriggers } from '@/lib/loraTriggers';
import { samplingLimits } from '@/lib/generationOverrides';
import { cn } from '@/lib/utils';
import type { LoraCategory, LoraSelection, PipelineMode, PortableCard, RecipeProposalVariant } from '@/types/studio';

interface RecipeProposalListProps {
  proposals: RecipeProposalVariant[];
  generatedVariantIds?: ReadonlySet<string>;
  generatingVariantIds?: ReadonlySet<string>;
  disabled?: boolean;
  workflowId: string;
  onRunOne: (variant: RecipeProposalVariant) => void;
  onRunAll: (variants: RecipeProposalVariant[]) => void;
  onSaveCard?: (variant: RecipeProposalVariant, kind: PortableCard['type']) => void;
}

const canEditField = (source: RecipeProposalVariant, field: WorkflowField) =>
  !source.editableFields || (field === 'width' || field === 'height'
    ? !!(source.editableFields.width && source.editableFields.height)
    : !!source.editableFields[field]);

const LORA_CATEGORY_LABEL: Record<LoraCategory, string> = {
  character: '角色',
  style: '画风',
  lighting: '光影',
  other: '其他',
};

const PIPELINE_OPTIONS: Array<{ value: PipelineMode; label: string; icon: typeof Zap; activeClass: string }> = [
  { value: 'single_pass', label: '单采快验', icon: Zap, activeClass: 'border-primary/40 bg-primary-soft font-semibold text-primary-text' },
  { value: 'two_stage_hires', label: '双采直出', icon: Sparkles, activeClass: 'border-keep/40 bg-keep-soft font-semibold text-keep-text' },
];

const HIRES_SCALE_LIMIT = { minimum: 1.2, maximum: 2, fallback: 1.5 };
const HIRES_DENOISE_LIMIT = { minimum: 0.2, maximum: 0.75, fallback: 0.36 };
const DEFAULT_LORA_WEIGHT = 0.75;

const fieldClass = 'w-full min-w-0 rounded-control border border-border-subtle bg-surface px-2 py-1 text-[12px] text-ink focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60';

interface VariantDraft {
  injectedTriggers?: string[];
  positive: string;
  character: string;
  style: string;
  negative: string;
  width: string;
  height: string;
  finalSize?: boolean;
  steps: string;
  cfg: string;
  pipelineMode: PipelineMode;
  hiresScale: string;
  hiresDenoise: string;
  loras: LoraSelection[];
}

interface DraftErrors {
  positive?: string;
  width?: string;
  height?: string;
  steps?: string;
  cfg?: string;
  hiresScale?: string;
  hiresDenoise?: string;
  loras?: string;
}

function shortLoraName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  return base.replace(/\.(safetensors|ckpt|pt|bin)$/i, '');
}

const ARCHIVE_REASON_PREFIX = /^(?:作者(?:示例图|发布|称|描述|主打|介绍|标注)|据作者介绍|This style makes)/;

function shortLoraReason(reason?: string): string | undefined {
  const cleaned = reason?.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 60 || ARCHIVE_REASON_PREFIX.test(cleaned)) return undefined;
  return cleaned;
}

function toDraft(variant: RecipeProposalVariant): VariantDraft {
  const source = variant;
  return {
    positive: variant.positive,
    injectedTriggers: variant.injectedTriggers,
    character: variant.character ?? '',
    style: variant.style ?? '',
    negative: variant.negative ?? '',
    finalSize: variant.finalSize,
    width: String(variant.width),
    height: String(variant.height),
    steps: String(variant.steps),
    cfg: String(variant.cfg),
    pipelineMode: variant.pipelineMode,
    hiresScale: source.hiresScale === undefined ? '' : String(source.hiresScale),
    hiresDenoise: source.hiresDenoise === undefined ? '' : String(source.hiresDenoise),
    loras: variant.loras,
  };
}

function readNumber(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function checkInteger(raw: string, minimum: number, maximum: number): string | undefined {
  const value = readNumber(raw);
  if (value === null || !Number.isInteger(value) || value < minimum || value > maximum) {
    return Number.isFinite(maximum) ? `需为 ${minimum}–${maximum} 的整数` : `需为不小于 ${minimum} 的整数`;
  }
  return undefined;
}

function checkRange(raw: string, minimum: number, maximum: number): string | undefined {
  const value = readNumber(raw);
  if (value === null || value < minimum || value > maximum) return `需在 ${minimum}–${maximum} 之间`;
  return undefined;
}

function resolveVariant(
  source: RecipeProposalVariant,
  draft: VariantDraft,
): { variant: RecipeProposalVariant | null; errors: DraftErrors } {
  const errors: DraftErrors = {};
  const positive = draft.positive.trim();
  const custom = !!source.editableFields;
  const bound = (field: WorkflowField) => canEditField(source, field);
  if (!positive) errors.positive = '正向提示词不能为空';
  for (const field of ['width', 'height'] as const) {
    if (bound(field)) errors[field] = checkInteger(draft[field],
      custom ? 1 : samplingLimits.dimension.minimum, samplingLimits.dimension.maximum);
  }
  if (bound('steps')) errors.steps = checkInteger(draft.steps, 1, custom ? Infinity : samplingLimits.steps.maximum);
  if (bound('cfg')) errors.cfg = custom
    ? (readNumber(draft.cfg) === null ? '请输入 CFG 数值' : undefined)
    : checkRange(draft.cfg, samplingLimits.cfg.minimum, samplingLimits.cfg.maximum);
  if (!custom && draft.loras.some((lora) => lora.enabled && (lora.weight < 0 || lora.weight > 2))) {
    errors.loras = '内置工作流的 LoRA 权重需在 0–2 之间';
  }

  const twoStage = draft.pipelineMode === 'two_stage_hires';
  if (twoStage && source.canChangePipeline !== false && draft.hiresScale.trim()) {
    errors.hiresScale = checkRange(draft.hiresScale, custom ? 0.1 : HIRES_SCALE_LIMIT.minimum, custom ? 10 : HIRES_SCALE_LIMIT.maximum);
  }
  if (twoStage && source.canChangePipeline !== false && draft.hiresDenoise.trim()) {
    errors.hiresDenoise = checkRange(draft.hiresDenoise, custom ? 0 : HIRES_DENOISE_LIMIT.minimum, custom ? 1 : HIRES_DENOISE_LIMIT.maximum);
  }
  if (Object.values(errors).some(Boolean)) return { variant: null, errors };

  const variant: RecipeProposalVariant = {
    ...source,
    injectedTriggers: draft.injectedTriggers,
    positive,
    character: source.editableFields?.character ? draft.character.trim() : undefined,
    style: source.editableFields?.style ? draft.style.trim() : undefined,
    negative: source.supportsNegative !== false && bound('negative') ? draft.negative.trim() : undefined,
    loras: draft.loras,
    finalSize: draft.finalSize,
    width: bound('width') ? Number(draft.width) : source.width,
    height: bound('height') ? Number(draft.height) : source.height,
    steps: bound('steps') ? Number(draft.steps) : source.steps,
    cfg: bound('cfg') ? Number(draft.cfg) : source.cfg,
    pipelineMode: draft.pipelineMode,
    hiresScale: twoStage && source.canChangePipeline !== false ? readNumber(draft.hiresScale) ?? undefined : undefined,
    hiresDenoise: twoStage && source.canChangePipeline !== false ? readNumber(draft.hiresDenoise) ?? undefined : undefined,
  };
  return { variant, errors };
}

function NumberField({ label, value, error, inputMode = 'numeric', placeholder, disabled, onChange }: {
  label: string;
  value: string;
  error?: string;
  inputMode?: 'numeric' | 'decimal';
  placeholder?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="grid min-w-0 gap-1 text-[11px] text-ink-muted">
      {label}
      <input
        inputMode={inputMode}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={Boolean(error)}
        onChange={(event) => onChange(event.target.value)}
        className={cn(fieldClass, 'font-mono tabular-nums', error && 'border-danger')}
      />
      {error ? <span className="text-[10.5px] text-danger-text">{error}</span> : null}
    </label>
  );
}

export function RecipeProposalList({
  proposals,
  generatedVariantIds,
  generatingVariantIds,
  disabled = false,
  workflowId,
  onRunOne,
  onRunAll,
  onSaveCard,
}: RecipeProposalListProps) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, VariantDraft>>({});
  const baseId = useId();
  const endpoint = useStudioStore((s) => s.comfyEndpoint);
  const installPath = useStudioStore((s) => s.comfyInstallPath);
  const connected = useStudioStore((s) => s.comfyConnected);
  const modelId = proposals.find((item) => expandedIds[item.id])?.modelId;
  const [inventory, setInventory] = useState<{ key: string; items: LoraSelection[]; error?: string }>();
  const key = JSON.stringify([endpoint, installPath, modelId, workflowId]);
  const availableLoras = inventory?.key === key ? inventory.items : [];
  useEffect(() => {
    if (!modelId || !connected || !isTauriRuntime()) return;
    let active = true;
    void listComfyLoras(endpoint, installPath, modelId).then((result) => {
      const entries = Object.values(result.groups).flat();
      if (isCustomWorkflow(workflowId)) entries.push(...result.pending);
      if (active) setInventory({ key, items: entries.map((entry) => ({
        filename: entry.filename,
        triggers: loraTriggers(entry),
        reason: '手动添加',
        category: entry.category,
        weight: entry.profile.recommended_weights[result.model_id] ?? DEFAULT_LORA_WEIGHT,
        enabled: true,
      })) });
    }, (failure: unknown) => {
      if (active) setInventory({ key, items: [], error: String(failure) });
    });
    return () => { active = false; };
  }, [connected, endpoint, installPath, key, modelId, workflowId]);

  if (proposals.length === 0) {
    return null;
  }

  const updateDraft = (source: RecipeProposalVariant, patch: Partial<VariantDraft>) => {
    setDrafts((prev) => {
      const draft = prev[source.id] ?? toDraft(source);
      const prompt = patch.loras && syncLoraTriggers(draft.positive, patch.loras, draft.injectedTriggers);
      return { ...prev, [source.id]: { ...draft, ...patch, ...prompt } };
    });
  };

  const resolved = proposals.map((source) => {
    const draft = drafts[source.id] ?? toDraft(source);
    const stale = source.workflowId
      ? source.workflowId !== workflowId || (isCustomWorkflow(workflowId) && !source.editableFields)
      : isCustomWorkflow(workflowId);
    const result = resolveVariant(source, draft);
    return { source, draft, ...result, cardVariant: result.variant, variant: stale ? null : result.variant, stale };
  });
  const pendingEntries = resolved.filter((entry) => !generatedVariantIds?.has(entry.source.id));
  const pendingRunnable = pendingEntries.flatMap((entry) => (entry.variant ? [entry.variant] : []));
  const pendingAllValid = pendingEntries.length > 0 && pendingRunnable.length === pendingEntries.length;
  const multiple = proposals.length > 1;
  const title = multiple ? '多版创作提案' : '创作方案';
  const runAllLabel = pendingEntries.length === 0
    ? '已全部试跑'
    : pendingEntries.length < proposals.length
      ? `试跑其余 ${pendingEntries.length} 版`
      : '全部试跑对比';

  return (
    <section
      aria-label={title}
      className="@container rounded-[16px] border border-border-subtle/65 bg-surface px-4 py-3 shadow-subtle"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <h3 className="truncate text-[14px] font-semibold tracking-[-0.01em] text-ink">
            {title}
          </h3>
          {multiple && <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-muted">{proposals.length} 版</span>}
        </div>
        {multiple && <Button
          variant="soft"
          size="sm"
          disabled={disabled || !pendingAllValid}
          onClick={() => {
            if (pendingAllValid) onRunAll(pendingRunnable);
          }}
        >
          {runAllLabel}
        </Button>}
      </div>

      <ul className="divide-y divide-border-subtle/50 border-t border-border-subtle/55">
        {resolved.map(({ source, draft, variant, cardVariant, errors, stale }) => {
          const isGenerated = Boolean(generatedVariantIds?.has(source.id));
          const isGenerating = Boolean(generatingVariantIds?.has(source.id));
          const isExpanded = Boolean(expandedIds[source.id]);
          const panelId = `${baseId}-${source.id}`;
          const supportsNegative = source.supportsNegative !== false && canEditField(source, 'negative');
          const canChangePipeline = source.canChangePipeline !== false;
          const canEditLoras = source.canEditLoras !== false;
          const twoStage = draft.pipelineMode === 'two_stage_hires';
          const pipelineLabel = source.composition ? compositionLabel(source.composition) : twoStage ? '双采直出' : '单采快验';
          const enabledLoras = draft.loras.filter((lora) => lora.enabled);
          const loraSummary = enabledLoras.length > 0 ? `${enabledLoras.length} 个 LoRA` : '无 LoRA';
          const addableLoras = availableLoras.filter(
            (lora) => !draft.loras.some((entry) => entry.filename === lora.filename),
          );

          return (
            <li key={source.id} className="py-3">
              <div className="flex flex-col gap-2.5 @min-[560px]:flex-row @min-[560px]:items-start @min-[560px]:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-[14.5px] font-semibold leading-snug tracking-[-0.01em] text-ink">
                      {source.title}
                    </h4>
                    {isGenerating ? (
                      <span className="rounded-chip bg-primary-soft px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-primary-text">
                        生成中
                      </span>
                    ) : isGenerated ? (
                      <span className="rounded-chip bg-keep-soft px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-keep-text">
                        已生成
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-ink-secondary">
                    {source.rationale}
                  </p>
                  {enabledLoras.length > 0 && (() => {
                    const items = enabledLoras.map((item) => ({ item, shortReason: shortLoraReason(item.reason) }));
                    return items.some((entry) => entry.shortReason) ? (
                      items.map(({ item, shortReason }) => (
                        <p key={item.filename} className="mt-1 break-words text-[12px] leading-relaxed text-ink-secondary">
                          <span
                            title={item.filename}
                            className="inline-block rounded-chip bg-surface-subtle/90 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-ink tabular-nums"
                          >
                            {shortLoraName(item.filename)} × {item.weight}
                          </span>
                          {shortReason && <span className="ml-1.5">{shortReason}</span>}
                        </p>
                      ))
                    ) : (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {items.map(({ item }) => (
                          <span
                            key={item.filename}
                            title={item.filename}
                            className="inline-block rounded-chip bg-surface-subtle/90 px-2 py-0.5 font-mono text-[11px] font-semibold text-ink tabular-nums"
                          >
                            {shortLoraName(item.filename)} × {item.weight}
                          </span>
                        ))}
                      </div>
                    );
                  })()}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={disabled || !variant}
                    aria-label={`一键生图：${source.title}`}
                    onClick={() => {
                      if (variant) onRunOne(variant);
                    }}
                  >
                    <Play className="size-3.5" aria-hidden="true" />
                    一键生图{source.batchCount && source.batchCount > 1 ? ` × ${source.batchCount}` : ''}
                  </Button>
                </div>
              </div>

              <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="font-mono text-[11px] tabular-nums text-ink-muted">
                  {pipelineLabel} · {loraSummary} · {draft.finalSize ? `${draft.width || '—'} × ${draft.height || '—'}` : '工作流尺寸'}
                </span>
                {onSaveCard && (
                  <div className="flex flex-wrap gap-1">
                    <Button variant="ghost" size="sm" disabled={!cardVariant} onClick={() => { if (cardVariant) onSaveCard(cardVariant, 'style'); }}>存为画风卡</Button>
                    <Button variant="ghost" size="sm" disabled={!cardVariant} onClick={() => { if (cardVariant) onSaveCard(cardVariant, 'character'); }}>存为角色卡</Button>
                  </div>
                )}
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  aria-controls={isExpanded ? panelId : undefined}
                  onClick={() => setExpandedIds((prev) => ({ ...prev, [source.id]: !prev[source.id] }))}
                  className="inline-flex items-center gap-1 rounded-chip px-1.5 py-0.5 text-[11px] font-medium text-primary-text transition-colors hover:bg-primary-soft"
                >
                  <span>{isExpanded ? '收起编辑' : '就地编辑'}</span>
                  <span className="sr-only">：{source.title}</span>
                  <ChevronDown
                    className={cn('size-3 transition-transform', isExpanded && 'rotate-180')}
                    aria-hidden="true"
                  />
                </button>
              </div>

              {stale && <p className="mt-1 text-[11px] text-warn-text">请用当前工作流重新生成方案。</p>}
              {isExpanded ? (
                <div
                  id={panelId}
                  className="mt-2.5 grid gap-3 border-t border-border-subtle/70 pt-2.5 @min-[560px]:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] @min-[560px]:gap-x-5"
                >
                  <div className="min-w-0 space-y-2">
                    <label className="block text-[11px] font-medium text-ink-muted">
                      <span className="mb-1 block">正向提示词</span>
                      <textarea
                        rows={3}
                        value={draft.positive}
                        disabled={disabled || stale || !canEditField(source, 'positive')}
                        aria-invalid={Boolean(errors.positive)}
                        onChange={(event) => updateDraft(source, { positive: event.target.value })}
                        className={cn(fieldClass, 'font-mono text-[11.5px] leading-relaxed', errors.positive && 'border-danger')}
                      />
                      {errors.positive ? (
                        <span className="mt-1 block text-[10.5px] text-danger-text">{errors.positive}</span>
                      ) : null}
                    </label>
                    {(['character', 'style'] as const).map((field) => source.editableFields?.[field] && (
                      <label key={field} className="block text-[11px] font-medium text-ink-muted">
                        <span className="mb-1 block">{workflowFieldLabels[field]}</span>
                        <textarea rows={2} value={draft[field]} disabled={disabled || stale}
                          onChange={(event) => updateDraft(source, { [field]: event.target.value })}
                          className={cn(fieldClass, 'font-mono text-[11.5px] leading-relaxed')} />
                      </label>
                    ))}
                    {supportsNegative ? (
                      <label className="block text-[11px] font-medium text-ink-muted">
                        <span className="mb-1 block">负向提示词</span>
                        <textarea
                          rows={2}
                          value={draft.negative}
                          disabled={disabled}
                          onChange={(event) => updateDraft(source, { negative: event.target.value })}
                          className={cn(fieldClass, 'font-mono text-[11.5px] leading-relaxed text-ink-secondary')}
                        />
                      </label>
                    ) : null}
                  </div>

                  <div className="min-w-0 space-y-2 border-t border-border-subtle/70 pt-2 @min-[560px]:border-l @min-[560px]:border-t-0 @min-[560px]:pl-5 @min-[560px]:pt-0">
                    <div className="grid gap-1">
                      <span className="text-[11px] font-medium text-ink-muted">出图档位</span>
                      {source.composition ? <span className="text-primary-text">{pipelineLabel}</span> : canChangePipeline ? (
                        <div className="flex flex-wrap gap-1">
                          {PIPELINE_OPTIONS.map((option) => {
                            const Icon = option.icon;
                            return (
                              <button
                                key={option.value}
                                type="button"
                                disabled={disabled}
                                aria-pressed={draft.pipelineMode === option.value}
                                onClick={() => updateDraft(source, { pipelineMode: option.value })}
                                className={cn(
                                  'inline-flex items-center gap-1 rounded-chip border px-2 py-0.5 text-[11px] transition-colors disabled:opacity-60',
                                  draft.pipelineMode === option.value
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
                      ) : (
                        <p className="text-[11.5px] text-ink">
                          {pipelineLabel}
                          <span className="text-ink-muted"> · 按工作流图谱固定</span>
                        </p>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <NumberField
                        label={draft.finalSize ? '成图宽度' : '工作流宽度'}
                        value={draft.width}
                        error={errors.width}
                        disabled={disabled || stale || !canEditField(source, 'width')}
                        onChange={(value) => updateDraft(source, { width: value, finalSize: true })}
                      />
                      <NumberField
                        label={draft.finalSize ? '成图高度' : '工作流高度'}
                        value={draft.height}
                        error={errors.height}
                        disabled={disabled || stale || !canEditField(source, 'height')}
                        onChange={(value) => updateDraft(source, { height: value, finalSize: true })}
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <NumberField
                        label="步数"
                        value={draft.steps}
                        error={errors.steps}
                        disabled={disabled || stale || !canEditField(source, 'steps')}
                        onChange={(value) => updateDraft(source, { steps: value })}
                      />
                      <NumberField
                        label="CFG"
                        value={draft.cfg}
                        error={errors.cfg}
                        inputMode="decimal"
                        disabled={disabled || stale || !canEditField(source, 'cfg')}
                        onChange={(value) => updateDraft(source, { cfg: value })}
                      />
                    </div>

                    {twoStage && !source.composition ? (
                      <div className="grid gap-1.5 border-t border-border-subtle/70 pt-2">
                        <div className="grid grid-cols-2 gap-2">
                          <NumberField
                            label="二采倍率"
                            value={draft.hiresScale}
                            error={errors.hiresScale}
                            inputMode="decimal"
                            placeholder={source.editableFields ? '沿用工作流' : `默认 ${HIRES_SCALE_LIMIT.fallback}`}
                            disabled={disabled || stale || !canChangePipeline}
                            onChange={(value) => updateDraft(source, { hiresScale: value })}
                          />
                          <NumberField
                            label="二采重绘"
                            value={draft.hiresDenoise}
                            error={errors.hiresDenoise}
                            inputMode="decimal"
                            placeholder={source.editableFields ? '沿用工作流' : `默认 ${HIRES_DENOISE_LIMIT.fallback}`}
                            disabled={disabled || stale || !canChangePipeline}
                            onChange={(value) => updateDraft(source, { hiresDenoise: value })}
                          />
                        </div>
                      </div>
                    ) : null}

                    <div className="border-t border-border-subtle/70 pt-2">
                      <p className="text-[11px] font-medium text-ink-muted">LoRA</p>
                      {draft.loras.length > 0 ? (
                        <ul className="mt-1 space-y-1">
                          {draft.loras.map((lora, index) => {
                            const name = shortLoraName(lora.filename);
                            return (
                              <li
                                key={lora.filename}
                                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 py-1"
                              >
                                <span className="min-w-0 truncate font-mono text-[11.5px] text-ink" title={lora.filename}>
                                  {name}
                                  <span className="ml-1 font-sans text-[10.5px] text-ink-muted">
                                    {LORA_CATEGORY_LABEL[lora.category]}
                                  </span>
                                </span>
                                <span className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={disabled || stale || !canEditLoras}
                                    aria-label={`移除 LoRA ${name}`}
                                    onClick={() => updateDraft(source, {
                                      loras: draft.loras.filter((_, position) => position !== index),
                                    })}
                                    className="grid size-5 place-items-center rounded-chip text-ink-muted hover:bg-surface-subtle hover:text-danger-text disabled:opacity-50"
                                  >
                                    <X className="size-3" aria-hidden="true" />
                                  </button>
                                </span>
                                <input
                                  type="number"
                                  step="any"
                                  value={lora.weight}
                                  disabled={disabled || stale || !canEditLoras}
                                  aria-label={`${name} 权重`}
                                  onChange={(event) => updateDraft(source, {
                                    loras: draft.loras.map((entry, position) =>
                                      position === index ? { ...entry, weight: Number(event.target.value) } : entry,
                                    ),
                                  })}
                                  className={cn(fieldClass, 'col-span-2 font-mono')}
                                />
                                {typeof lora.clipWeight === 'number' && (
                                  <label className="col-span-2 grid grid-cols-[auto_1fr] items-center gap-2 text-[11px] text-ink-muted">
                                    CLIP 权重
                                    <input type="number" step="any" value={lora.clipWeight}
                                      disabled={disabled || stale || !canEditLoras}
                                      aria-label={`${name} CLIP 权重`}
                                      onChange={(event) => updateDraft(source, {
                                        loras: draft.loras.map((entry, position) =>
                                          position === index ? { ...entry, clipWeight: Number(event.target.value) } : entry,
                                        ),
                                      })}
                                      className={cn(fieldClass, 'font-mono')} />
                                  </label>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      ) : (
                        <p className="mt-1 text-[11.5px] text-ink-muted">未加入 LoRA，按提示词直出</p>
                      )}

                      {errors.loras && <p className="mt-1 text-[11px] text-danger-text">{errors.loras}</p>}
                      {canEditLoras && inventory?.key === key && inventory.error && (
                        <p className="mt-1 text-[11px] text-warn-text">读取 LoRA 清单失败 · {inventory.error}</p>
                      )}
                      {canEditLoras && availableLoras.length > 0 ? (
                        <select
                          value=""
                          disabled={disabled || stale || addableLoras.length === 0}
                          aria-label={`新增 LoRA：${source.title}`}
                          onChange={(event) => {
                            const picked = availableLoras.find((lora) => lora.filename === event.target.value);
                            if (picked) {
                              updateDraft(source, {
                                loras: [...draft.loras, { ...picked, enabled: true }],
                              });
                            }
                          }}
                          className={cn(fieldClass, 'mt-1.5')}
                        >
                          <option value="">
                            {addableLoras.length > 0 ? '＋ 新增 LoRA' : '可选 LoRA 已全部加入'}
                          </option>
                          {addableLoras.map((lora) => (
                            <option key={lora.filename} value={lora.filename}>
                              {shortLoraName(lora.filename)} · {LORA_CATEGORY_LABEL[lora.category]}
                            </option>
                          ))}
                        </select>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
