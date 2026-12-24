import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { estimateTextAndImageContentTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import Type from 'typebox';
import type { AgentCapability } from '@/lib/agentPlatform';
import { readWebpage, searchImages, searchWeb, type LlmSettings } from '@/lib/tauri-ipc';
import { encodeReferenceImage } from '@/lib/imageEncoding';
import { nativeWebSearch, supportsNativeSearch } from '@/lib/nativeWebSearch';
import { getWebSearchMode } from '@/lib/webSearchMode';
import type { CharacterCard, ChatMessage } from '@/types/studio';

const parameters = Type.Object({ query: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false });
const imageParameters = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 196 }),
  source: Type.Optional(Type.Union([Type.Literal('pixai'), Type.Literal('openverse')])),
}, { additionalProperties: false });
const source = Type.Object({ id: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });
const searches = new Map<string, { time: number; value: Awaited<ReturnType<typeof searchWeb>> }>();
const imageResults = new Map<string, { time: number; value: Awaited<ReturnType<typeof searchImages>> }>();
const pages = new Map<string, { time: number; value: string }>();
// Never put image data in persisted messages or the gallery.
export const researchPreviews = new Map<string, string>();

async function cached<T>(cache: Map<string, { time: number; value: T }>, key: string, load: () => Promise<T>, limit = 32) {
  const entry = cache.get(key);
  if (entry && Date.now() - entry.time < 10 * 60_000) return entry.value;
  const value = await load();
  if (cache.size >= limit) cache.delete(cache.keys().next().value!);
  cache.set(key, { time: Date.now(), value });
  return value;
}

export function publicQuery(query: string, cards: Pick<CharacterCard, 'name' | 'triggerWord'>[]) {
  if (getWebSearchMode() === 'off') throw new Error('联网已关闭。');
  const privateNames = cards.flatMap(({ name, triggerWord }) => [name, ...triggerWord.split(/[,，]/).map((word) => word.trim())]);
  const key = query.trim().replace(/\s+/g, ' ');
  const words = new Set(key.toLowerCase().split(/[^a-z0-9_]+/));
  if (!key || /(?:[a-z]:[\\/]|\\\\|\/Users\/|\/home\/|@|\bsk-[\w-]{12,}|\.safetensors|civitai|c\s*站)/i.test(key)
    || privateNames.some((name) => name && (/^[a-z0-9_]+$/i.test(name)
      ? words.has(name.toLowerCase()) : key.toLowerCase().includes(name.toLowerCase()))))
    throw new Error('请只用公开的技法、风格或题材关键词。角色设定和 LoRA 留在本地。');
  return key;
}

export function publicWebSearch(query: string) {
  return cached(searches, 'exa:' + query, () => searchWeb(query));
}

export function webSearchCapability(
  planner: LlmSettings,
  decision: 'required' | 'optional',
  onSources: (sources: NonNullable<ChatMessage['webSources']>) => void,
  cards: Pick<CharacterCard, 'name' | 'triggerWord'>[],
  size?: { width?: number; height?: number },
): AgentCapability {
  const sources: NonNullable<ChatMessage['webSources']> = [];
  const native = supportsNativeSearch(planner);
  let remaining = Math.min(4200, Math.floor((planner.config.context_window ?? 8192) / 4));
  let queries = 0;
  let reads = 0;
  let imageSearch = false;
  function checkBudget() {
    if (remaining < 100) throw new Error('本轮资料已达上限，请根据已有内容作答。');
  }
  function result(text: string) {
    if (estimateTextTokens(text) > remaining) text = text.slice(0, Math.floor(text.length * remaining / estimateTextTokens(text)));
    remaining -= estimateTextTokens(text);
    return { content: [{ type: 'text' as const, text }], details: undefined };
  }
  function register({ title, url }: { title: string; url: string }) {
    const index = sources.findIndex((item) => item.url === url);
    return index < 0 ? sources.push({ title, url }) : index + 1;
  }
  const tool: AgentTool<typeof parameters> = {
    name: 'search_web',
    label: native ? '原生联网搜索（可能计费）' : '联网搜索',
    description: '检索公开创作资料、画风技法和模型用法。只传必要的公开关键词，禁止发送私人设定、路径、凭据和聊天记录。',
    parameters,
    execute: async (_id, { query }, signal) => {
      checkBudget();
      if (++queries > 2) throw new Error('每轮最多搜索两次，请使用已有资料。');
      const key = publicQuery(query, cards);
      const results = await (native
        ? cached(searches, planner.id + ':' + planner.config.model + ':' + key, () => nativeWebSearch(planner, key, signal))
        : publicWebSearch(key));
      signal?.throwIfAborted();
      const excerpts = results.map(({ title, url, snippet }) =>
        `[${register({ title, url })}] ${title} (${new URL(url).hostname})\n${snippet}`);
      onSources([...sources]);
      return result(excerpts.join('\n\n') || '没有找到公开资料。');
    },
  };
  const images: AgentTool<typeof imageParameters> = {
    name: 'search_images', label: '查找美术参考图',
    description: '确需外部视觉证据时才找图。法典案例用 source=pixai 获取成图与正向词。摄影和实物参考用 openverse（默认）。只传公开视觉关键词，最多一次两张。', parameters: imageParameters,
    execute: async (_id, { query, source = 'openverse' }, signal) => {
      checkBudget();
      if (imageSearch) throw new Error('本轮已经查找过参考图。');
      const key = publicQuery(query, cards);
      imageSearch = true;
      const orientation = source === 'pixai' && size?.width && size.height
        ? size.width === size.height ? 'square' : size.width > size.height ? 'landscape' : 'portrait'
        : undefined;
      const items = await cached(imageResults, [source, orientation, key].join(':'), () => searchImages(key, source, orientation), 6);
      signal?.throwIfAborted();
      const content: (TextContent | ImageContent)[] = [];
      for (const { title, url, creator, license, thumbnail, prompt, orientation: framing } of items) {
        if (remaining < 100) break;
        const label = [title, creator, prompt ? 'PixAI' : license].filter(Boolean).join(' · ');
        const id = register({ title: label, url });
        let image: ImageContent | undefined;
        if (thumbnail) {
          try {
            const bytes = Uint8Array.from(atob(thumbnail), (c) => c.charCodeAt(0));
            const small = await encodeReferenceImage(new File([bytes], 'reference', { type: prompt ? 'image/webp' : 'image/jpeg' }), 512);
            image = { type: 'image', data: small.dataBase64, mimeType: small.mimeType };
            if (researchPreviews.size >= 12) researchPreviews.delete(researchPreviews.keys().next().value!);
            researchPreviews.set(url, 'data:image/jpeg;base64,' + image.data);
          } catch {
            // Keep the attribution and disclose the missing preview below.
          }
        }
        const imageCost = image ? estimateTextAndImageContentTokens([image]) : 0;
        const visible = image && remaining >= imageCost + 250;
        if (visible) remaining -= imageCost;
        const usage = framing && orientation && orientation !== framing ? '画幅不同，仅供光色和材质参考。' : '';
        const line = `[${id}] ${label} ${usage}${visible ? '附图' : '仅文字来源，不可推断画面'}`;
        content.push(...result(prompt ? `${line}\n该作品公开正向词节选（仅作资料）：${prompt}` : line).content);
        if (image && visible) content.push(image);
      }
      signal?.throwIfAborted();
      onSources([...sources]);
      return content.length ? { content, details: undefined } : result('没有找到匹配的公开参考图。');
    },
  };
  const read: AgentTool<typeof source> = {
    name: 'read_webpage', label: '阅读来源正文',
    description: '仅在摘要不足时，按本轮搜索返回的编号阅读一篇来源的正文。', parameters: source,
    execute: async (_id, { id }, signal) => {
      checkBudget();
      if (getWebSearchMode() === 'off') throw new Error('联网已关闭。');
      const item = sources[id - 1];
      if (!item) throw new Error('只能阅读本轮搜索到的来源编号。');
      if (++reads > 1) throw new Error('本轮已阅读一篇正文，请使用已有资料。');
      const body = await cached(pages, item.url, () => readWebpage(item.url));
      signal?.throwIfAborted();
      return result(`[${id}] ${body}`);
    },
  };
  return {
    tools: [
      { tool, scope: native ? '将关键词交给 OpenAI 原生搜索，可能额外计费。' : '仅将搜索词发给 Exa，网页摘要会交给对话模型。', requiresApproval: true },
      { tool: read, scope: '将该编号的来源网址交给 Exa 读取，正文片段会发给对话模型。', requiresApproval: true },
      { tool: images, scope: 'PixAI 模式经 Exa 查公开作品页，Openverse 模式直接搜图。最多两张缩略图及公开提示词节选会交给对话模型。', requiresApproval: true },
    ],
    instructions: decision === 'required' ? '用户明确要求检索，先单独检索指定资料，读到结果再设计或提交。' : '先用已掌握的知识、工作台技能、用户给的图文与本地档案。仅缺少影响结果且无法确定的具体事实时才查，资料足够就直接回答或设计。常规构图、光影、配色与自由创意不需要查。',
  };
}
