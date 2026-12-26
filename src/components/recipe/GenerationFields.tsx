import { useId } from 'react';
import { Sparkles, Zap } from 'lucide-react';
import { ASPECT_RATIO_PRESETS, samplingLimits, type GenerationDraft, type SamplingErrors } from '@/lib/generationOverrides';
import { cn } from '@/lib/utils';
import type { WorkflowBindings } from '@/lib/customWorkflows';

const fieldClass = 'w-full min-w-0 rounded-control border border-border-subtle bg-canvas px-2 py-1.5 text-ink focus-visible:outline-2 focus-visible:outline-primary';

export function GenerationFields({ draft, errors, positiveRequired = false, showPipeline = false, supportsNegative = true, bindings, onChange }: {
  draft: GenerationDraft;
  errors: SamplingErrors;
  positiveRequired?: boolean;
  showPipeline?: boolean;
  supportsNegative?: boolean;
  bindings?: WorkflowBindings;
  onChange: (field: keyof GenerationDraft, value: string) => void;
}) {
  const id = useId();
  const batchValue = Number(draft.batchCount) || 1;
  const currentPipeline = draft.pipelineMode ?? '';
  const pipelineOptions = [
    { value: '', label: '跟随工作区', icon: null, activeClass: 'border-border-subtle bg-surface-subtle font-semibold text-ink' },
    { value: 'single_pass', label: '单采快验', icon: Zap, activeClass: 'border-primary/40 bg-primary-soft font-semibold text-primary-text' },
    { value: 'two_stage_hires', label: '双采直出', icon: Sparkles, activeClass: 'border-keep/40 bg-keep-soft font-semibold text-keep-text' },
  ];

  return (
    <div className="grid gap-2.5 text-[12px] text-ink-secondary">
      {(['positive', 'negative'] as const).filter((field) => (field !== 'negative' || supportsNegative) && (!bindings || bindings[field])).map((field) => (
        <label key={field} className="grid gap-1">
          {field === 'positive' ? '正向提示词' : '负向提示词'}
          <textarea rows={2} value={draft[field] ?? ''} onChange={(event) => onChange(field, event.target.value)}
            required={field === 'positive' && positiveRequired}
            placeholder={field === 'positive' ? positiveRequired ? undefined : '自动' : '支持负向提示词的工作流才会使用'} className={fieldClass} />
        </label>
      ))}

      {showPipeline && <div className="grid gap-1.5">
        <span>生图档位</span>
        <div className="flex flex-wrap gap-1">
          {pipelineOptions.map((option) => {
            const active = currentPipeline === option.value;
            return (
              <button
                key={option.value || 'follow'}
                type="button"
                aria-pressed={active}
                onClick={() => onChange('pipelineMode', option.value)}
                className={cn(
                  'inline-flex items-center gap-1 rounded-chip border px-2 py-0.5 text-[11px] transition-colors',
                  active ? option.activeClass : 'border-border-subtle bg-canvas text-ink-secondary hover:border-primary/50 hover:text-ink',
                )}
              >
                {option.icon && <option.icon className="size-3 shrink-0" aria-hidden="true" />}
                {option.label}
              </button>
            );
          })}
        </div>
      </div>}

      {(!bindings || (bindings.width && bindings.height)) && <div className="grid gap-1.5">
        <span>成图尺寸（像素）</span>
        <div className="flex flex-wrap gap-1">
          {ASPECT_RATIO_PRESETS.map((preset) => {
            const active = draft.width === String(preset.width) && draft.height === String(preset.height);
            return (
              <button
                key={preset.ratio}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  if (active) {
                    onChange('width', '');
                    onChange('height', '');
                  } else {
                    onChange('width', String(preset.width));
                    onChange('height', String(preset.height));
                  }
                }}
                className={cn(
                  'rounded-chip border px-2 py-0.5 font-mono text-[11px] transition-colors',
                  active
                    ? 'border-primary bg-primary-soft font-semibold text-primary-text'
                    : 'border-border-subtle bg-canvas text-ink-secondary hover:border-primary/50 hover:text-ink',
                )}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
        <div className="grid grid-cols-2 gap-2">
          {(['width', 'height'] as const).map((field) => (
            <div key={field}>
              <label className="grid gap-1">
                {field === 'width' ? '宽度' : '高度'}
                <input
                  inputMode="numeric"
                  value={draft[field] ?? ''}
                  placeholder="自动"
                  aria-invalid={errors[field]}
                  aria-describedby={errors[field] ? `${id}-${field}` : undefined}
                  onChange={(event) => onChange(field, event.target.value)}
                  className={`${fieldClass} font-mono tabular-nums`}
                />
              </label>
              {errors[field] && (
                <p id={`${id}-${field}`} className="mt-1 text-danger-text">
                  请输入 {bindings ? 1 : samplingLimits.dimension.minimum}–{samplingLimits.dimension.maximum} 的整数
                </p>
              )}
            </div>
          ))}
        </div>
        {!errors.width && !errors.height && Number(draft.width) * Number(draft.height) > 2048 * 2048 && (
          <p className="text-[11px] text-ink-muted">大尺寸采样需要更多显存。</p>
        )}
      </div>}

      <div className="grid grid-cols-3 gap-2">
        {(['cfg', 'steps'] as const).filter((field) => !bindings || bindings[field]).map((field) => (
          <div key={field}>
            <label className="grid gap-1">
              {field === 'cfg' ? 'CFG' : '步数'}
              <input inputMode={field === 'cfg' ? 'decimal' : 'numeric'} value={draft[field] ?? ''} placeholder="自动"
                aria-invalid={errors[field]} aria-describedby={errors[field] ? `${id}-${field}` : undefined}
                onChange={(event) => onChange(field, event.target.value)} className={`${fieldClass} font-mono tabular-nums`} />
            </label>
            {errors[field] && <p id={`${id}-${field}`} className="mt-1 text-danger-text">
              {samplingLimits[field].minimum}–{samplingLimits[field].maximum}
            </p>}
          </div>
        ))}
        {!bindings && <div>
          <span className="mb-1 block">连抽张数</span>
          <div className="grid grid-cols-4 gap-0.5 rounded-control border border-border-subtle bg-canvas p-0.5 font-mono text-[11px] tabular-nums">
            {[1, 2, 3, 4].map((count) => (
              <button
                key={count}
                type="button"
                aria-pressed={batchValue === count}
                onClick={() => onChange('batchCount', count === 1 ? '' : String(count))}
                className={cn(
                  'h-7 rounded-chip transition-colors',
                  batchValue === count
                    ? 'bg-primary-soft font-semibold text-primary-text'
                    : 'text-ink-secondary hover:bg-surface-subtle hover:text-ink',
                )}
              >
                {count}
              </button>
            ))}
          </div>
        </div>}
      </div>
    </div>
  );
}
