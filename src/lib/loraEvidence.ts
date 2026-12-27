import { combinedTasteShots } from '@/lib/aestheticMemory';
import { normalizeEndpointKey } from '@/lib/comfyOutput';
import type { LoraSelection, RecipeData, ShotItem, TasteMemoryEntry } from '@/types/studio';
import type { StudioState } from '@/stores/types';

export function activeStack(recipe: RecipeData) {
  const stack = (recipe.loras ?? []).filter((item) => item.enabled && item.weight !== 0);
  if (recipe.loraName && recipe.loraName !== '无' && recipe.loraWeight &&
      !recipe.loras?.some((item) => item.filename === recipe.loraName)) {
    stack.unshift({ filename: recipe.loraName, weight: recipe.loraWeight, enabled: true, category: 'other' });
  }
  return stack;
}

function matchingRecipe(shot: ShotItem, endpointKey: string, modelId: string) {
  const recipe = shot.recipe;
  if (shot.output && shot.output.source !== 'image-api' && recipe?.checkpoint && shot.comfyEndpoint &&
      normalizeEndpointKey(shot.comfyEndpoint) === endpointKey &&
      `${recipe.modelKind ?? 'checkpoint'}::${recipe.checkpoint}` === modelId) return recipe;
}

// Keep raw gallery and archived taste statistics intact. A hand or composition issue is not a LoRA verdict.
export function loraFeedback(state: Pick<StudioState, 'excludedContext' | 'shots'> & { tasteMemories?: TasteMemoryEntry[] }) {
  if (state.excludedContext.includes('preferences') || state.excludedContext.includes('loras')) return [];
  return combinedTasteShots(state.shots, state.tasteMemories).filter((shot) => !shot.recipe?.refinement &&
    (!shot.issues?.length || shot.issues.some((issue) => issue !== '局部瑕疵' && issue !== '构图')));
}

export function preferredStyleMixes(
  shots: ShotItem[], endpoint: string, modelId: string, candidates: Pick<LoraSelection, 'filename' | 'category'>[],
) {
  const available = new Set(candidates.filter((item) => item.category === 'style' || item.category === 'lighting')
    .map((item) => item.filename));
  if (!available.size) return [];
  const endpointKey = normalizeEndpointKey(endpoint);
  const mixes = new Map<string, { loras: { filename: string; weight: number }[]; count: number; total: number }>();
  for (const shot of shots) {
    if (!shot.rating || shot.status === 'dropped') continue;
    const recipe = matchingRecipe(shot, endpointKey, modelId);
    if (!recipe || recipe.composition?.second?.model || recipe.composition?.second?.loras) continue;
    if (shot.likedAs?.length && !shot.likedAs.some((axis) => axis !== '角色' && axis !== '构图')) continue;
    const loras = activeStack(recipe).filter((item) => item.category === 'style' || item.category === 'lighting')
      .map(({ filename, weight }) => ({ filename, weight }));
    if (!loras.length || !loras.every(({ filename }) => available.has(filename))) continue;
    const key = JSON.stringify([...loras].sort((a, b) => a.filename.localeCompare(b.filename)));
    const mix = mixes.get(key) ?? { loras, count: 0, total: 0 };
    mix.count++;
    mix.total += shot.rating;
    mixes.set(key, mix);
  }
  return [...mixes.values()].filter(({ count, total }) => total >= 4 * count)
    .sort((a, b) => b.total / b.count - a.total / a.count || b.count - a.count)
    .slice(0, 5).map(({ count, total, loras }) => ({ count, average: Number((total / count).toFixed(1)), loras }));
}

function mixKey(recipe: RecipeData, stack = activeStack(recipe)) {
  const filenames = [...new Set(stack.map((item) => item.filename))].sort();
  const pass = recipe.composition?.second;
  const second = pass?.model || pass?.loras ? {
    model: pass.model ?? `${recipe.modelKind ?? 'checkpoint'}::${recipe.checkpoint}`,
    filenames: [...new Set(pass.loras?.filter((item) => item.enabled && item.weight !== 0).map((item) => item.filename))].sort(),
  } : undefined;
  return { filenames, second, key: JSON.stringify([filenames, second]) };
}

type RatedMix = ReturnType<typeof mixKey> & {
  count: number;
  total: number;
  high_rated_example?: {
    shot_id: string;
    rating: number;
    liked_as?: ShotItem['likedAs'];
    loras: { filename: string; weight: number }[];
  };
};

export function ratedLoraMixes(shots: ShotItem[], endpoint: string, modelId: string) {
  const mixes = new Map<string, RatedMix>();
  const endpointKey = normalizeEndpointKey(endpoint);
  for (const shot of shots) {
    if (!shot.rating) continue;
    const recipe = matchingRecipe(shot, endpointKey, modelId);
    if (!recipe) continue;
    const stack = activeStack(recipe);
    const group = mixKey(recipe, stack);
    const mix: RatedMix = mixes.get(group.key) ?? { ...group, count: 0, total: 0 };
    mix.count++;
    mix.total += shot.rating;
    if (!group.second && group.filenames.length && shot.rating >= 4 && shot.rating > (mix.high_rated_example?.rating ?? 0)) {
      mix.high_rated_example = {
        shot_id: shot.id,
        rating: shot.rating,
        liked_as: shot.likedAs,
        loras: stack.map(({ filename, weight }) => ({ filename, weight })),
      };
    }
    mixes.set(group.key, mix);
  }
  return Array.from(mixes.values(), ({ total, ...mix }) => ({
    ...mix, average: Number((total / mix.count).toFixed(1)),
  })).sort((a, b) => b.count - a.count || b.average - a.average);
}

export function shotMixRating(shot: ShotItem, shots: ShotItem[]) {
  if (!shot.recipe?.checkpoint || !shot.comfyEndpoint || shot.output?.source === 'image-api') return;
  const modelId = `${shot.recipe.modelKind ?? 'checkpoint'}::${shot.recipe.checkpoint}`;
  const { key } = mixKey(shot.recipe);
  return ratedLoraMixes(shots, shot.comfyEndpoint, modelId).find((mix) => mix.key === key);
}

export function retainedLoraRuns(shots: ShotItem[], endpoint: string, modelId: string) {
  const runs = new Map<string, Array<{
    shot_id: string; rating?: number; weight: number; clip_weight?: number; paired_with: string[]; liked_as?: ShotItem['likedAs'];
  }>>();
  const endpointKey = normalizeEndpointKey(endpoint);
  for (const shot of shots) {
    if (shot.status !== 'kept') continue;
    const recipe = matchingRecipe(shot, endpointKey, modelId);
    if (!recipe || recipe.composition?.second?.model || recipe.composition?.second?.loras) continue;
    const stack = activeStack(recipe);
    for (const item of stack) {
      const recent = runs.get(item.filename) ?? [];
      if (recent.length >= 5) continue;
      recent.push({
        shot_id: shot.id,
        rating: shot.rating,
        liked_as: shot.likedAs,
        weight: item.weight,
        clip_weight: item.clipWeight,
        paired_with: stack.filter((other) => other !== item).map((other) => other.filename),
      });
      runs.set(item.filename, recent);
    }
  }
  return runs;
}

export type RetainedLoraRuns = ReturnType<typeof retainedLoraRuns>;
