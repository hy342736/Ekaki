import type { ContextSource } from '@/lib/creativeMemory';
import type { StudioState } from '@/stores/types';

// Only discard card defaults for explicit replacements. Other edits keep the original outfit.
const upper = /\b(?:blazer|jacket|coat|shirt|blouse|hoodie|sweater|necktie|(?<!hair )tie|cardigan|vest|tank top)\b|上衣|外套|衬衫|毛衣|领带|夹克|卫衣|西装/;
const lower = /\b(?:skirt|pants|shorts|trousers|jeans)\b|裙子|短裙|长裙|百褶裙|裤/;
const outfit = /\b(?:uniform|serafuku|dress|raincoat|gown|kimono|outfit|clothes|costume)\b|换装|衣服|服装|校服|制服|雨衣|连衣裙|礼服|和服|汉服/;

function replacedClothing(text: string) {
  const changes = text.toLowerCase().replaceAll('_', ' ').match(
    /(?<!不要|别|不|不用|无需)(?:换|改穿|改成|改为|穿上|change into|switch to|wearing)[^，。,！!？?\n]{0,24}/g,
  );
  if (!changes) return [];
  return changes.some((part) => outfit.test(part))
    ? [upper, lower, outfit]
    : [upper, lower].filter((pattern) => changes.some((part) => pattern.test(part)));
}

function requestsEmptyScene(text: string) {
  if (/(?:不要|不画|不含|没有|不出现|去掉|移除)(?:任何)?(?:人物|角色|人像|人)(?=[，。！、\s]|$)|纯风景|\bno[ _](?:humans|people)\b|\bwithout people\b/i.test(text)) return true;
  // “走在无人的街道上” describes the background, not the requested subject.
  return /(?:^|[，。！、\s]|画|生成|换成|只要|一片|一座|一张)无人(?:的|空镜|风景|场景|街|雪山|海滩|山谷|[，。！、\s]|$)/.test(text)
    && !/人物|角色|女孩|男孩|少女|少年|站在|走在|行走/.test(text);
}

export function resolveMentions(promptBody: string, characters: StudioState['characters'], inherited: string[] = [], excluded: ContextSource[] = []) {
  const mention = (name: string) => new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s,，。！？!?])`, 'g');
  let barePrompt = promptBody;
  const explicitCards = [...characters].sort((a, b) => b.name.length - a.name.length).filter((card) => {
    const explicit = mention(`${card.kind === 'style' ? '画风卡' : '角色'}/${card.name}`);
    const legacy = mention(card.name);
    if (!explicit.test(barePrompt) && !legacy.test(barePrompt)) return false;
    barePrompt = barePrompt.replace(explicit, '').replace(legacy, '');
    return true;
  });
  // An explicit selection replaces the previous turn's cards of the same kind.
  const carryStyle = !explicitCards.some((card) => card.kind === 'style');
  const carryCharacter = !explicitCards.some((card) => card.kind === 'character');
  const carriedCards = inherited.length ? characters.filter((card) =>
    (card.kind === 'style' ? carryStyle : carryCharacter) && inherited.includes(`card:${card.id}`)) : [];
  const noPeople = requestsEmptyScene(barePrompt);
  const replaced = replacedClothing(barePrompt);
  const cards = [...explicitCards, ...carriedCards]
    .filter((card) => !excluded.includes(`card:${card.id}`) && !(noPeople && card.kind === 'character'))
    .map((card) => {
      if (card.kind !== 'character' || !replaced.length) return card;
      const appearanceTags = card.appearanceTags.flatMap((part) => part.split(/[,，\n]/)).map((tag) => tag.trim())
        .filter((tag) => tag && !replaced.some((pattern) => pattern.test(tag.toLowerCase().replaceAll('_', ' '))));
      return { ...card, appearanceTags };
    });
  const references: { id: ContextSource; label: string; name: string; detail: string; inherited: boolean }[] =
    cards.map((card) => ({
      id: `card:${card.id}` as const,
      label: card.kind === 'style' ? '画风卡' : '角色卡',
      name: card.name,
      inherited: carriedCards.some((item) => item.id === card.id),
      detail: [
        `@${card.name}（${card.kind === 'style' ? '画风卡' : '角色'}）`,
        card.triggerWord && (card.kind !== 'style' || card.triggerWord !== card.name) && `触发词：${card.triggerWord}`,
        card.appearanceTags.join(', '),
        card.portable?.loras?.length && `LoRA：${JSON.stringify(card.portable.loras)}`,
      ].filter(Boolean).join('\n'),
    }));
  return { cards, barePrompt, references, noPeople };
}
