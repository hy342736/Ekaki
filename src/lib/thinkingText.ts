const LEADING_CLOSED_NORMAL_RE = /^\s*<(?:think|thinking|thought)(?:\s[^>]*)?>[\s\S]*?<\/(?:think|thinking|thought)\s*>/i;
const LEADING_CLOSED_MALFORMED_RE = /^\s*<(?:[Tt][Hh][Ii][Nn][Kk][Ii][Nn][Gg](?=[A-Za-z\u4e00-\u9fff\s:])|[Tt][Hh][Ii][Nn][Kk](?=[A-Z\u4e00-\u9fff]))[\s\S]*?<\/(?:[Tt][Hh][Ii][Nn][Kk]|[Tt][Hh][Ii][Nn][Kk][Ii][Nn][Gg])\s*>/;
const LEADING_UNCLOSED_NORMAL_RE = /^\s*<(?:think|thinking|thought)(?:\s[^>]*)?>[\s\S]*$/i;
const LEADING_UNCLOSED_MALFORMED_RE = /^\s*<(?:[Tt][Hh][Ii][Nn][Kk][Ii][Nn][Gg](?=[A-Za-z\u4e00-\u9fff\s:])|[Tt][Hh][Ii][Nn][Kk](?=[A-Z\u4e00-\u9fff]))[\s\S]*$/;
const STREAMING_PARTIAL_OPEN_RE = /^\s*<(?:t|th|thi|thin|think|thinki|thinkin|thinking|tho|thou|thoug|though|thought)?$/i;
const CLOSED_THINK_BLOCK_RE = /<\s*(?:think|thinking|thought)(?:\s[^>]*)?>[\s\S]*?<\/\s*(?:think|thinking|thought)\s*>/gi;
const ORPHAN_CLOSE_TAG_RE = /<\/\s*(?:think|thinking|thought)\s*>/gi;
const UNCLOSED_OPEN_TAG_RE = /<(?:think|thinking|thought)(?:\s[^>]*)?>/i;
const FENCED_CODE_SPLIT_RE = /(```[\s\S]*?```)/g;

export interface StripThinkingOptions {
  streaming?: boolean;
}

/**
 * Removes `<think>`, `<thinking>`, `<thought>` reasoning blocks (including malformed
 * leading `<thinkingWe need...` without `>` and orphan closing tags) outside fenced code blocks.
 */
export function stripThinkingText(text: string, options?: StripThinkingOptions): string {
  if (!text) return '';

  let current = text;
  let removed = false;

  // Strip leading closed normal or malformed thinking blocks (even if they mention backticks).
  while (true) {
    const normalMatch = LEADING_CLOSED_NORMAL_RE.exec(current);
    if (normalMatch) {
      current = current.slice(normalMatch[0].length);
      removed = true;
      continue;
    }
    const malformedMatch = LEADING_CLOSED_MALFORMED_RE.exec(current);
    if (malformedMatch) {
      current = current.slice(malformedMatch[0].length);
      removed = true;
      continue;
    }
    break;
  }

  if (LEADING_UNCLOSED_NORMAL_RE.test(current) || LEADING_UNCLOSED_MALFORMED_RE.test(current)) {
    return '';
  }

  if (options?.streaming && STREAMING_PARTIAL_OPEN_RE.test(current)) {
    return '';
  }

  // Outside fenced code blocks, strip closed tags, orphan closing tags, and unclosed trailing tags.
  let segments = current.split(FENCED_CODE_SPLIT_RE);
  for (let i = 0; i < segments.length; i += 2) {
    const cleaned = segments[i].replace(CLOSED_THINK_BLOCK_RE, () => {
      removed = true;
      return '';
    });
    segments[i] = cleaned;
  }

  // Orphan closing tag: drop everything up through the last `</think(ing|thought)>` outside code fences.
  let lastOrphanSegIdx = -1;
  let lastOrphanEnd = -1;
  for (let i = 0; i < segments.length; i += 2) {
    ORPHAN_CLOSE_TAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null = ORPHAN_CLOSE_TAG_RE.exec(segments[i]);
    while (m !== null) {
      lastOrphanSegIdx = i;
      lastOrphanEnd = m.index + m[0].length;
      m = ORPHAN_CLOSE_TAG_RE.exec(segments[i]);
    }
  }
  if (lastOrphanSegIdx >= 0) {
    segments = [segments[lastOrphanSegIdx].slice(lastOrphanEnd), ...segments.slice(lastOrphanSegIdx + 1)];
    removed = true;
  }

  // Unclosed `<think>`/`<thinking>`/`<thought>` outside code fences: drop from tag to end.
  for (let i = 0; i < segments.length; i += 2) {
    const openMatch = UNCLOSED_OPEN_TAG_RE.exec(segments[i]);
    if (openMatch) {
      segments = [...segments.slice(0, i), segments[i].slice(0, openMatch.index)];
      removed = true;
      break;
    }
  }

  const result = segments.join('');
  if (options?.streaming && removed && STREAMING_PARTIAL_OPEN_RE.test(result)) {
    return '';
  }
  return removed ? result.trimStart() : result;
}
