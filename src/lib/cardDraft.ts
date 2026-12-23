import type { CardLora, LoraSelection, PortableCard, RecipeData } from '@/types/studio';

type CardKind = PortableCard['type'];
type DraftLora = CardLora & Pick<LoraSelection, 'category' | 'triggers' | 'reason'>;
type CardFields = {
  name: string;
  trigger?: string;
  prompt: string;
  loras: CardLora[];
};

export type CardDraft = CardFields & {
  kind: CardKind;
  extraction?: { state: 'pending' | 'done' | 'failed' | 'skipped'; message?: string };
  source?: {
    terms: string[];
    loras: CardLora[];
    alternate: CardFields;
    initialStyle: CardFields;
    input: {
      styleTerms: string[];
      dialect?: RecipeData['dialect'];
      loras: DraftLora[];
    };
  };
};

export function cardTerms(text: string) {
  return text.split(/[,，\n]/).map((term) => term.trim()).filter(Boolean);
}

// Only preselect recognizable tags. Free-form descriptions remain available for manual selection.
function termKind(term: string): CardKind | undefined {
  const tag = term.toLowerCase().replaceAll('_', ' ').replace(/^\((.+?):[\d.]+\)$/, '$1');
  if (/^(?:watercolou?r(?: \(medium\))?|gouache|oil painting|ink wash|(?:pencil )?sketch|line ?art|(?:soft|cel) shading|(?:flat|pastel) colou?rs?|anime (?:style|colou?ring)|pixel art|impasto|film grain|(?:soft|rim|volumetric|cinematic|dramatic|ambient) light(?:ing)?|backlighting|水彩(?:画|风格)?|厚涂|薄涂|油画|水墨|线稿|赛璐璐|柔光|逆光|轮廓光|电影感光影)$/.test(tag)) return 'style';
  if (/^(?:\d+(?:girls?|boys?|women|men)|solo|(?:[\w-]+ ){0,3}(?:hair|eyes|braid|ponytail|dress|uniform|ribbon|jacket|scarf|hat)|bangs|twintails|女孩|男孩|少女|少年|单人|[黑白金蓝红银粉紫绿棕灰]色?(?:长发|短发|发|眼睛|瞳)|双马尾|长发|短发)$/.test(tag)) return 'character';
}

export function uniqueCardName(base: string, type: CardKind, cards: { kind: CardKind; name: string }[]) {
  let name = base;
  for (let n = 2; cards.some((card) => card.kind === type && card.name === name); n++) name = base + ' ' + n;
  return name;
}

export function draftFromRecipe(
  recipe: Pick<RecipeData, 'positive' | 'style' | 'character' | 'loras' | 'injectedTriggers'> &
    Partial<Pick<RecipeData, 'loraName' | 'loraWeight' | 'dialect'>>,
  kind: CardKind,
  title: string,
  cards: { kind: CardKind; name: string }[],
): CardDraft {
  const positive = cardTerms(recipe.positive);
  const terms = [...new Set([...positive, ...cardTerms(recipe.style ?? ''), ...cardTerms(recipe.character ?? '')])];
  const active = (recipe.loras ?? []).filter((item) => item.enabled && item.weight !== 0);
  const loras: DraftLora[] = active.map(({ filename, weight, category, triggers, reason }) => ({ filename, default_weight: weight, category, triggers, reason }));
  if (recipe.loraName && recipe.loraName !== '无' && recipe.loraWeight &&
      !recipe.loras?.some((item) => item.filename === recipe.loraName)) {
    loras.push({ filename: recipe.loraName, default_weight: recipe.loraWeight, category: 'other' });
  }
  const triggers = new Set([...(recipe.injectedTriggers ?? []), ...active.flatMap((item) => item.triggers ?? [])]);
  const binding = ({ filename, default_weight }: CardLora) => ({ filename, default_weight });
  function fields(type: CardKind): CardFields {
    const separate = recipe[type]?.trim();
    const opposite = cardTerms((type === 'style' ? recipe.character : recipe.style) ?? '');
    const selected = [...new Set(separate ? cardTerms(separate) : positive)].filter((term) => {
      if (triggers.has(term) || opposite.includes(term)) return false;
      const category = termKind(term);
      return category === type || (separate && !category);
    });
    const base = type === 'style' ? (selected[0]?.slice(0, 24).trim() || '新画风') : title.trim();
    return {
      name: uniqueCardName(base, type, cards),
      trigger: '',
      prompt: selected.join(', '),
      loras: loras.filter(({ category }) => type === 'style' ? category !== 'character' : category === 'character').map(binding),
    };
  }
  const initialStyle = fields('style');
  const character = fields('character');
  return {
    extraction: { state: 'pending' },
    kind, ...(kind === 'style' ? initialStyle : character),
    source: {
      terms, loras: loras.map(binding), initialStyle, alternate: kind === 'style' ? character : initialStyle,
      input: {
        styleTerms: [...new Set([
          ...positive.filter((term) => termKind(term) === 'style'),
          ...cardTerms(recipe.style ?? '').filter((term) => termKind(term) !== 'character'),
        ])],
        dialect: recipe.dialect,
        loras: loras.filter((item) => item.category !== 'character'),
      },
    },
  };
}

export function switchCardKind(draft: CardDraft, kind: CardKind): CardDraft {
  const { source, name, trigger, prompt, loras } = draft;
  if (!source || kind === draft.kind) return { ...draft, kind };
  return { kind, extraction: draft.extraction, ...source.alternate, source: { ...source, alternate: { name, trigger, prompt, loras } } };
}
