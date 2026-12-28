import vocabJson from '../../profiles/_taste_vocab.json';
import type { CheckpointFamily, FeatureKey, ShotConcept, VocabAxis } from '@/types/taste';

export interface TasteVocabValueDef {
  zh: string;
  aliases: string[];
}

export interface TasteVocabFeatureDef {
  axis: VocabAxis;
  label: string;
  values: Record<string, TasteVocabValueDef>;
}

export interface TasteVocabSchema {
  version: number;
  axes: VocabAxis[];
  features: Record<FeatureKey, TasteVocabFeatureDef>;
  openAxes: Record<string, string>;
}

export const TASTE_VOCAB = vocabJson as TasteVocabSchema;

export const FEATURE_KEYS = Object.keys(TASTE_VOCAB.features) as FeatureKey[];

interface CompiledAlias {
  key: FeatureKey;
  axis: VocabAxis;
  value: string;
  zh: string;
  pattern: RegExp;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPattern(alias: string): RegExp {
  const normalized = alias.trim().toLowerCase();
  const hasCjk = /[\u4e00-\u9fff]/.test(normalized);
  if (hasCjk) {
    const prefix = normalized.startsWith('对称') ? '(?<!非)' : '';
    return new RegExp(prefix + escapeRegExp(normalized), 'i');
  }
  const body = escapeRegExp(normalized).replace(/[\s_-]+/g, '[\\s_-]+');
  return new RegExp(`(?<![a-z0-9])${body}(?![a-z0-9])`, 'i');
}

const COMPILED_ALIASES: CompiledAlias[] = [];
for (const key of FEATURE_KEYS) {
  const feature = TASTE_VOCAB.features[key];
  for (const [value, def] of Object.entries(feature.values)) {
    const sorted = [...new Set([def.zh, ...def.aliases])].sort((a, b) => b.length - a.length);
    for (const alias of sorted) {
      if (!alias.trim()) continue;
      COMPILED_ALIASES.push({
        key,
        axis: feature.axis,
        value,
        zh: def.zh,
        pattern: buildPattern(alias),
      });
    }
  }
}

export function featureValueLabel(key: FeatureKey, value: string): string {
  return TASTE_VOCAB.features[key]?.values[value]?.zh ?? value;
}

export function featureAxis(key: FeatureKey): VocabAxis {
  return TASTE_VOCAB.features[key].axis;
}

export function inferCheckpointFamily(checkpoint?: string): CheckpointFamily {
  const lower = (checkpoint ?? '').toLowerCase();
  if (!lower) return 'other';
  if (lower.includes('krea')) return 'krea2';
  if (lower.includes('anima')) return 'anima';
  if (lower.includes('noobai') || lower.includes('noob_xl') || lower.includes('noob-xl')) return 'noobai_vpred';
  if (lower.includes('illustrious') || lower.includes('wai-nsfw') || lower.includes('ilxl')) return 'illustrious_eps';
  if (lower.includes('pony')) return 'pony_xl';
  if (lower.includes('flux')) return 'flux';
  if (lower.includes('sdxl') || lower.includes('animagine')) return 'sdxl_generic';
  return 'other';
}

export function stripNegatedClauses(text: string, triggers?: string[]): string {
  const triggerSet = new Set((triggers ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean));
  return text
    .toLowerCase()
    .split(/[,，。！!;；\n]/)
    .filter((segment) => {
      const cleaned = segment.trim();
      return cleaned.length > 0 && !triggerSet.has(cleaned);
    })
    .map((segment) =>
      segment
        .replace(/_/g, ' ')
        .split(/\b(?:no|not|without|avoid|exclude|non)\b|不要|避免|排除|拒绝|没有|去掉|不用|不含|不是|不需要|不喜欢|(?<![a-z])无|非(?!对称|常)/)[0]
        .trim(),
    )
    .filter(Boolean)
    .join(', ');
}

/** Extract canonical single-value-per-feature (or multi-value for layout/light/render) tags from text. */
export function extractVocabTags(text: string, triggers?: string[]): Partial<Record<FeatureKey, string>> {
  const result: Partial<Record<FeatureKey, string>> = {};
  if (!text) return result;
  const cleaned = stripNegatedClauses(text, triggers);
  if (!cleaned) return result;
  for (const item of COMPILED_ALIASES) {
    if (result[item.key]) continue;
    if (item.pattern.test(cleaned)) {
      result[item.key] = item.value;
    }
  }
  return result;
}

/** Extract all matching feature:value tokens (supports multiple hits per feature for accurate statistics). */
export function extractAllVocabFeatures(
  text: string,
  triggers?: string[],
): Array<{ key: FeatureKey; axis: VocabAxis; value: string; zh: string }> {
  const seen = new Set<string>();
  const matches: Array<{ key: FeatureKey; axis: VocabAxis; value: string; zh: string }> = [];
  if (!text) return matches;
  const cleaned = stripNegatedClauses(text, triggers);
  if (!cleaned) return matches;
  for (const item of COMPILED_ALIASES) {
    const token = `${item.key}=${item.value}`;
    if (seen.has(token)) continue;
    if (item.pattern.test(cleaned)) {
      seen.add(token);
      matches.push({ key: item.key, axis: item.axis, value: item.value, zh: item.zh });
    }
  }
  return matches;
}

export function normalizeSlotValue(key: FeatureKey, raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const lower = raw.trim().toLowerCase();
  const feature = TASTE_VOCAB.features[key];
  if (lower in feature.values) return lower;
  for (const [value, def] of Object.entries(feature.values)) {
    if (def.zh.toLowerCase() === lower) return value;
    if (def.aliases.some((alias) => alias.toLowerCase() === lower)) return value;
  }
  const hit = extractVocabTags(raw)[key];
  return hit;
}

export function conceptToFeatureMap(concept?: ShotConcept): Partial<Record<FeatureKey, string>> {
  if (!concept) return {};
  const map: Partial<Record<FeatureKey, string>> = {};
  const angle = normalizeSlotValue('camera_angle', concept.cameraAngle);
  const size = normalizeSlotValue('shot_size', concept.shotSize);
  const layout = normalizeSlotValue('layout', concept.layout);
  const light = normalizeSlotValue('light_type', concept.lighting);
  const tod = normalizeSlotValue('time_of_day', concept.timeOfDay);
  if (angle) map.camera_angle = angle;
  if (size) map.shot_size = size;
  if (layout) map.layout = layout;
  if (light) map.light_type = light;
  if (tod) map.time_of_day = tod;
  return map;
}

export function formatConceptLedgerLine(index: number, concept: ShotConcept): string {
  const parts = [
    concept.scene,
    concept.cameraAngle,
    concept.shotSize,
    concept.layout,
    concept.actionProp,
    concept.lighting,
    concept.timeOfDay,
  ]
    .map((part) => (part ?? '').trim())
    .filter(Boolean);
  return `#${index} ${concept.title || '图'} | ${parts.join(' | ')}`;
}

/**
 * Exactly strips known @画风卡 / @角色 prefixes and trigger words from a saved positive prompt
 * so history deduplication sees the real scene description instead of an 860-char style prefix.
 */
export function stripCardPrefixes(
  positive: string,
  cards: ReadonlyArray<{ kind?: string; triggerWord?: string; appearanceTags?: string[] }>,
  extraTriggers?: string[],
): string {
  if (!positive) return '';
  let text = positive.trim();
  const candidates = new Set<string>();
  for (const card of cards) {
    if (card.kind !== 'style' && card.triggerWord?.trim()) {
      candidates.add(card.triggerWord.trim());
    }
    for (const tag of card.appearanceTags ?? []) {
      const trimmed = tag.trim();
      if (trimmed) candidates.add(trimmed);
    }
  }
  for (const trig of extraTriggers ?? []) {
    const trimmed = trig.trim();
    if (trimmed) candidates.add(trimmed);
  }
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  for (const snippet of sorted) {
    const escaped = escapeRegExp(snippet);
    text = text.replace(new RegExp(`^\\s*${escaped}\\s*[,，.]*\\s*`, 'i'), '');
    text = text.replace(new RegExp(`[,，]\\s*${escaped}(?=\\s*[,，]|$)`, 'gi'), '');
  }
  return text.replace(/^[,，.\s]+/, '').replace(/\s{2,}/g, ' ').trim();
}
