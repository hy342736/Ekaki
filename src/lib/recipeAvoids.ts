import { listAvoidRules } from '@/lib/s1Api';
import type { RecipeData } from '@/types/studio';

export function promptTerms(text: string): string[] {
  return text.split(/[,，\n]/).map((term) => term.trim()).filter(Boolean);
}

export async function loadProjectAvoids(projectId: string | null) {
  const rules = await listAvoidRules(projectId);
  return rules.filter((rule) => rule.project_id === null || rule.project_id === projectId);
}

export function applyRecipeAvoids<T extends Pick<RecipeData, 'negative' | 'injectedAvoidTerms'>>(recipe: T, texts: string[]) {
  const previous = new Set(recipe.injectedAvoidTerms ?? []);
  const base = promptTerms(recipe.negative).filter((term) => !previous.has(term));
  const seen = new Set(base.map((term) => term.toLowerCase()));
  const injectedAvoidTerms = texts.flatMap(promptTerms).filter((term) => {
    const key = term.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const negative = previous.size || injectedAvoidTerms.length ? [...base, ...injectedAvoidTerms].join(', ') : recipe.negative;
  return { ...recipe, negative, injectedAvoidTerms };
}
