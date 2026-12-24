import { create } from 'zustand';
import { asksForWebResearch, asksForWebSearch, declinesWebSearchOrLocalOnly } from '@/skills/intent';

export const webSearchModes = ['off', 'auto'] as const;
type WebSearchMode = typeof webSearchModes[number];
export const WEB_SEARCH_MODE_OPTIONS = {
  off: { label: '关闭', description: '暂停联网搜索，包括 /search。' },
  auto: { label: '自动', description: '仅在缺少必要信息或你要求时搜索。原生搜索可能计费。' },
};

const key = 'ekaki.webSearchMode';
const stored = localStorage.getItem(key);
export const useWebSearchMode = create<WebSearchMode>(() => stored === 'off' ? 'off' : 'auto');
export const getWebSearchMode = useWebSearchMode.getState;
window.addEventListener('storage', ({ key: changed, newValue }) => {
  if (changed === key) useWebSearchMode.setState(newValue === 'off' ? 'off' : 'auto');
});

export function setWebSearchMode(mode: WebSearchMode) {
  localStorage.setItem(key, mode);
  useWebSearchMode.setState(mode);
}

export function webSearchDecision(text: string, chat = false) {
  const mode = getWebSearchMode();
  if (mode === 'off' || declinesWebSearchOrLocalOnly(text)) return 'none';
  if (asksForWebSearch(text)) return 'required';
  return chat || asksForWebResearch(text) ? 'optional' : 'none';
}
