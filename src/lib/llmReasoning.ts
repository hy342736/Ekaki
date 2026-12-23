import type { ModelThinkingLevel, ThinkingLevelMap } from '@earendil-works/pi-ai';
import { DEEPSEEK_MODELS } from '@earendil-works/pi-ai/providers/deepseek.models';
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models';
import type { LlmConfig } from '@/lib/tauri-ipc';

export const REASONING_LABELS = {
  default: '默认',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
} as const;

export type PlannerReasoning = keyof typeof REASONING_LABELS;

type ReasoningModel = { reasoning: boolean; thinkingLevelMap?: ThinkingLevelMap };
const openaiModels: Readonly<Partial<Record<string, ReasoningModel>>> = OPENAI_MODELS;
const deepseekModels: Readonly<Partial<Record<string, (typeof DEEPSEEK_MODELS)[keyof typeof DEEPSEEK_MODELS]>>> = DEEPSEEK_MODELS;

export function plannerReasoningProfile(config: LlmConfig) {
  if (config.api !== 'openai-completions' && config.api !== 'openai-responses') return;
  const deepseek = config.api === 'openai-completions'
    ? deepseekModels[/^deepseek-v4\.1-flash(?:-|$)/.test(config.model) ? 'deepseek-flash' : config.model]
    : undefined;
  const levels = ['off', 'low', 'medium', 'high'] as const satisfies readonly ModelThinkingLevel[];
  const configured = config.reasoning_levels;
  if (configured) {
    const options = levels.filter((level) => configured[level] !== undefined);
    if (!options.length) return;
    return { options, thinkingLevelMap: configured, compat: deepseek?.compat };
  }
  const known = deepseek ?? openaiModels[config.model];
  if (!known?.reasoning) return;
  const options = levels
    .filter((level) => level === 'off'
      ? deepseek !== undefined || typeof known.thinkingLevelMap?.off === 'string'
      : known.thinkingLevelMap?.[level] !== null);
  return { options, thinkingLevelMap: known.thinkingLevelMap, compat: deepseek?.compat };
}
