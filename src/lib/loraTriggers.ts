import type { LoraEntry } from '@/lib/tauri-ipc';
import type { LoraSelection } from '@/types/studio';

export function loraTriggers(entry: LoraEntry) {
  return (entry.profile.trigger_words || entry.detected_trigger_words || '')
    .split(/[,，\n]/).map((word) => word.trim()).filter(Boolean);
}

export function syncLoraTriggers(positive: string, loras: LoraSelection[], previous: string[] = []) {
  const desired = new Set(loras.filter((item) => item.enabled && item.weight !== 0).flatMap((item) => item.triggers ?? []));
  const removed = previous.filter((word) => !desired.has(word));
  if (removed.length) {
    positive = positive.split(/([,，\n])/).reduce((text, part, index, parts) => {
      if (index % 2 || removed.includes(part.trim())) return text;
      return text ? text + parts[index - 1] + part : part.trimStart();
    }, '');
  }
  const added = [...desired].filter((word) => !positive.toLowerCase().includes(word.toLowerCase()));
  return {
    positive: [...added, positive].filter(Boolean).join(', '),
    injectedTriggers: [...new Set([...previous.filter((word) => desired.has(word)), ...added])],
  };
}
