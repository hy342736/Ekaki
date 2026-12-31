import { getDesktopFilePath } from '@/lib/desktop-ipc';
import type { DocumentAttachment } from '@/types/studio';

export const MAX_DOCUMENT_BYTES = 512 * 1024;
export const INLINE_CHAT_DOC_CHARS = 24_000;
export const LARGE_FILE_SNIPPET_BYTES = 16 * 1024;
export const PERSISTED_DOC_PREVIEW_CHARS = 24_000;
export const MAX_DRAFT_DOCUMENTS = 4;

const TEXT_EXTENSIONS = new Set([
  'md', 'markdown', 'txt', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'log',
  'py', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'rs', 'css', 'html',
  'xml', 'ini', 'cfg', 'sh', 'ps1', 'bat', 'sql',
]);

export const SUPPORTED_DOC_ACCEPT =
  '.md,.markdown,.txt,.csv,.tsv,.yaml,.yml,.toml,.log,.py,.ts,.tsx,.js,.jsx,.mjs,.cjs,.rs,.css,.html,.xml,.ini,.cfg,.sh,.ps1,.bat,.sql,text/plain,text/markdown,text/csv';

function getFileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function isSupportedDocumentFile(file: File, allowJson: boolean): boolean {
  if (file.type.startsWith('image/')) return false;
  const ext = getFileExtension(file.name);
  if (ext === 'json') return allowJson;
  if (TEXT_EXTENSIONS.has(ext)) return true;
  if (file.type.startsWith('text/')) return true;
  return false;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function extractDocumentPreviewTitle(content: string, fallbackName: string): string {
  const fallback = fallbackName.replace(/\.[^.]+$/, '') || fallbackName;
  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^(?:#{1,6}\s+|[-*•>]\s+|\d+[.)、]\s*)+/, '')
      .replace(/\*\*/g, '')
      .trim();
    if (cleaned) {
      return cleaned.length > 48 ? `${cleaned.slice(0, 48)}…` : cleaned;
    }
  }
  return fallback;
}

export async function readDocumentAttachment(file: File): Promise<DocumentAttachment> {
  if (file.size === 0) {
    throw new Error(`文件「${file.name}」内容为空。`);
  }
  const localPath = getDesktopFilePath(file) ?? undefined;
  let content: string;
  let truncated = false;
  if (file.size > MAX_DOCUMENT_BYTES) {
    if (!localPath) {
      throw new Error('文件超过 512 KB，请拆分后导入或在桌面端使用本机文件路径读取。');
    }
    content = await file.slice(0, LARGE_FILE_SNIPPET_BYTES).text();
    truncated = true;
  } else {
    content = await file.text();
  }
  if (content.slice(0, 4096).includes('\u0000')) {
    throw new Error('不支持二进制文件，请选择 UTF-8 文本或清单文件。');
  }
  const lineCount = content ? content.split(/\r?\n/).length : 0;
  return {
    id: `doc_${crypto.randomUUID()}`,
    name: file.name,
    sizeBytes: file.size,
    lineCount,
    ...(localPath ? { localPath } : {}),
    content,
    ...(truncated ? { truncated: true } : {}),
    previewTitle: extractDocumentPreviewTitle(content, file.name),
  };
}

export function mergeChecklistDocuments(docs: DocumentAttachment[]): DocumentAttachment | undefined {
  if (docs.length === 0) return undefined;
  if (docs.length === 1) return docs[0];
  const combinedContent = docs.map((doc) => `--- ${doc.name} ---\n${doc.content}`).join('\n\n');
  const totalBytes = docs.reduce((sum, doc) => sum + doc.sizeBytes, 0);
  const totalLines = combinedContent.split(/\r?\n/).length;
  return {
    id: `doc_${crypto.randomUUID()}`,
    name: `${docs[0].name} 等 ${docs.length} 个文件`,
    sizeBytes: totalBytes,
    lineCount: totalLines,
    content: combinedContent,
    ...(docs.some((doc) => doc.truncated) ? { truncated: true } : {}),
    previewTitle: docs[0].previewTitle ?? extractDocumentPreviewTitle(combinedContent, docs[0].name),
  };
}

export function formatChatDocumentContext(docs: DocumentAttachment[]): string {
  if (docs.length === 0) return '';
  const sections = docs.map((doc) => {
    const meta = [
      `文件名：${doc.name}`,
      `${doc.lineCount} 行`,
      formatFileSize(doc.sizeBytes),
      doc.localPath ? `本机路径：${doc.localPath}` : null,
    ].filter(Boolean).join(' · ');
    if ((doc.truncated || doc.content.length > INLINE_CHAT_DOC_CHARS) && doc.localPath) {
      const preview = doc.content.split(/\r?\n/).slice(0, 60).join('\n');
      return [
        `### ${meta}`,
        `\`\`\`\n${preview}\n\`\`\``,
        `提示：该文件较大，请按需先调用 load_toolkit(kit="coding")，再使用 read_local / search_local 按需读取完整路径：${doc.localPath}`,
      ].join('\n');
    }
    if (doc.truncated || doc.content.length > INLINE_CHAT_DOC_CHARS) {
      const snippet = doc.content.slice(0, INLINE_CHAT_DOC_CHARS);
      return [
        `### ${meta}`,
        `\`\`\`\n${snippet}\n\`\`\``,
        `（内容超过 ${INLINE_CHAT_DOC_CHARS} 字符，已截断；如需完整内容请拆分文件或在桌面端以本机路径读取。）`,
      ].join('\n');
    }
    return `### ${meta}\n\`\`\`\n${doc.content}\n\`\`\``;
  });
  return `[本轮附带文件]\n${sections.join('\n\n')}`;
}
