import type { Composition, PipelineMode } from '@/types/studio';

export function compositionLabel(plan: Composition) {
  const scale = plan.upscale && '放大 ' + plan.upscale.scale + '×';
  if (!plan.second) return scale ?? '';
  return scale ? (plan.upscaleLast ? '二采 → ' + scale : scale + ' → 二采') : '原尺寸二采';
}

export interface GenerationOverrides {
  positive?: string;
  negative?: string;
  steps?: number;
  cfg?: number;
  width?: number;
  height?: number;
  batchCount?: number;
  pipelineMode?: PipelineMode;
}

export type GenerationDraft = Partial<Record<Exclude<keyof GenerationOverrides, 'pipelineMode'>, string>> & {
  pipelineMode?: PipelineMode | '';
};
export type SamplingErrors = Record<'cfg' | 'steps' | 'width' | 'height' | 'batchCount', boolean>;

export const samplingLimits = {
  cfg: { minimum: 0.5, maximum: 20 },
  steps: { minimum: 1, maximum: 80 },
  dimension: { minimum: 256, maximum: 16384 },
  batchCount: { minimum: 1, maximum: 4 },
};

export const ASPECT_RATIO_PRESETS: Array<{ label: string; ratio: string; width: number; height: number }> = [
  { label: '2:3 竖图', ratio: '2:3', width: 832, height: 1216 },
  { label: '3:4 竖图', ratio: '3:4', width: 768, height: 1024 },
  { label: '1:1 方图', ratio: '1:1', width: 1024, height: 1024 },
  { label: '4:3 横图', ratio: '4:3', width: 1024, height: 768 },
  { label: '16:9 宽屏', ratio: '16:9', width: 1216, height: 704 },
];

export function readGenerationDraft(draft: GenerationDraft, customWorkflow = false) {
  const positive = draft.positive?.trim();
  const negative = draft.negative?.trim();
  const steps = draft.steps?.trim() ? Number(draft.steps) : undefined;
  const cfg = draft.cfg?.trim() ? Number(draft.cfg) : undefined;
  const width = draft.width?.trim() ? Number(draft.width) : undefined;
  const height = draft.height?.trim() ? Number(draft.height) : undefined;
  const batchCount = draft.batchCount?.trim() ? Number(draft.batchCount) : undefined;
  const pipelineMode = draft.pipelineMode === 'single_pass' || draft.pipelineMode === 'two_stage_hires'
    ? draft.pipelineMode
    : undefined;
  const validDim = (value: number | undefined) =>
    value === undefined ||
    (Number.isInteger(value) && value >= (customWorkflow ? 1 : samplingLimits.dimension.minimum) &&
      value <= samplingLimits.dimension.maximum);
  const errors: SamplingErrors = {
    steps: steps !== undefined && (!Number.isInteger(steps) || steps < samplingLimits.steps.minimum || (!customWorkflow && steps > samplingLimits.steps.maximum)),
    cfg: cfg !== undefined && (customWorkflow
      ? !Number.isFinite(cfg)
      : !(cfg >= samplingLimits.cfg.minimum && cfg <= samplingLimits.cfg.maximum)),
    width: !validDim(width),
    height: !validDim(height),
    batchCount: batchCount !== undefined && (!Number.isInteger(batchCount) || batchCount < samplingLimits.batchCount.minimum || batchCount > samplingLimits.batchCount.maximum),
  };
  return { values: { positive, negative, steps, cfg, width, height, batchCount, pipelineMode }, errors };
}
