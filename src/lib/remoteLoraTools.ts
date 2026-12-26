import type { AgentTool } from '@earendil-works/pi-agent-core';
import Type from 'typebox';
import {
  enqueueModelDownload,
  formatBytes,
  listHfRepoFiles,
  parseModelUrl,
  searchHfModels,
  type EnqueueModelFileRequest,
} from '@/lib/modelHubApi';
import { searchCivitaiResources, type CivitaiResourceFile } from '@/lib/tauri-ipc';
import { getWebSearchMode } from '@/lib/webSearchMode';
import type { StudioState } from '@/stores/types';
import type { LoraCategory } from '@/types/studio';

const MAX_CANDIDATES = 64;
const MAX_HF_LORA_BYTES = 2.5 * 1024 * 1024 * 1024;
const CATEGORY_LABELS: Record<LoraCategory, string> = {
  character: '角色',
  style: '画风',
  lighting: '光影',
  other: '其他',
};

const KNOWN_CIVITAI_BASES = [
  'Krea 2',
  'Anima',
  'Illustrious',
  'NoobAI',
  'Pony',
  'SDXL 1.0',
  'Flux.1 D',
  'Flux.1 S',
] as const;

export interface RemoteLoraCandidate {
  id: string;
  source: 'civitai' | 'huggingface';
  title: string;
  creator?: string;
  versionName?: string;
  baseModel: string;
  category: LoraCategory;
  fileName: string;
  downloadUrl: string;
  sizeBytes: number | null;
  sha256: string | null;
  triggerWords: string[];
  downloads: number | null;
  likes: number | null;
  summary?: string;
  civitaiMeta?: EnqueueModelFileRequest['civitaiMeta'];
}

const candidateCache = new Map<string, RemoteLoraCandidate>();

function rememberCandidate(candidate: RemoteLoraCandidate): void {
  candidateCache.delete(candidate.id);
  candidateCache.set(candidate.id, candidate);
  while (candidateCache.size > MAX_CANDIDATES) {
    const oldest = candidateCache.keys().next().value;
    if (oldest === undefined) break;
    candidateCache.delete(oldest);
  }
}

export function getRemoteLoraCandidate(id: string): RemoteLoraCandidate | undefined {
  const entry = candidateCache.get(id);
  if (!entry) return undefined;
  candidateCache.delete(id);
  candidateCache.set(id, entry);
  return entry;
}

export function clearRemoteLoraCandidates(): void {
  candidateCache.clear();
}

function stripHtml(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export function inferCivitaiBaseModel(raw?: string): string {
  const text = raw?.trim();
  if (!text) return '';
  const exact = KNOWN_CIVITAI_BASES.find((label) => label.toLowerCase() === text.toLowerCase());
  if (exact) return exact;
  const lower = text.toLowerCase();
  if (/krea[\s_-]?2/.test(lower)) return 'Krea 2';
  if (/anima/.test(lower)) return 'Anima';
  if (/illustrious|\bwai\b/.test(lower)) return 'Illustrious';
  if (/noobai|\bnoob\b/.test(lower)) return 'NoobAI';
  if (/pony/.test(lower)) return 'Pony';
  if (/flux.*schnell/.test(lower)) return 'Flux.1 S';
  if (/flux/.test(lower)) return 'Flux.1 D';
  if (/sdxl/.test(lower)) return 'SDXL 1.0';
  return '';
}

export function inferRemoteLoraCategory(tags: string[], name: string, description: string): LoraCategory {
  const normalizedTags = tags.map((tag) => tag.trim().toLowerCase());
  const hasExact = (words: string[]) => normalizedTags.some((tag) => words.includes(tag));
  if (hasExact(['lighting', 'light', '光影', '打光', '逆光'])) return 'lighting';
  if (hasExact(['character', 'characters', '角色', '人物', 'outfit', 'costume', 'cosplay', 'vtuber'])) return 'character';
  if (hasExact(['style', 'artstyle', 'art style', 'styles', '画风', '风格'])) return 'style';
  const combined = `${normalizedTags.join(' ')} ${name.toLowerCase()} ${stripHtml(description).toLowerCase()}`;
  if (['lighting', 'backlight', 'rim light', '光影', '逆光', '打光'].some((kw) => combined.includes(kw))) return 'lighting';
  if (['character', '角色', '人物', 'cosplay', 'vtuber', 'outfit', 'costume'].some((kw) => combined.includes(kw))) return 'character';
  if (['style', 'artstyle', 'watercolor', 'lineart', 'sketch', '2.5d', '画风', '风格', '厚涂', '水彩'].some((kw) => combined.includes(kw))) return 'style';
  return 'other';
}

function pickPrimaryFile(files: CivitaiResourceFile[]): CivitaiResourceFile | undefined {
  const isSafetensors = (file: CivitaiResourceFile) => file.name.toLowerCase().endsWith('.safetensors');
  return files.find((file) => file.primary && isSafetensors(file))
    ?? files.find((file) => file.primary)
    ?? files.find(isSafetensors)
    ?? files[0];
}

function installedLoraSet(state: StudioState): Set<string> {
  return new Set(
    (state.comfyEnv?.loras ?? [])
      .map((name) => name.replace(/\\/g, '/').split('/').pop()?.toLowerCase())
      .filter((name): name is string => Boolean(name)),
  );
}

function sanitizeQuery(raw: string): string {
  const query = raw.trim().replace(/\s+/g, ' ');
  if (!query || /(?:[a-z]:[\\/]|\\\\|\/Users\/|\/home\/|\bsk-[\w-]{12,})/i.test(query)) {
    throw new Error('请仅使用公开的画风、角色或技法关键词，不要包含本地路径或 API 密钥。');
  }
  return query;
}

const searchParameters = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 160, description: '公开英文关键词' }),
  source: Type.Optional(Type.Union([Type.Literal('civitai'), Type.Literal('huggingface')], {
    description: '默认 civitai，可换 huggingface',
  })),
  baseModel: Type.Optional(Type.String({
    description: '底模名；省略自动推断，"" 不限',
  })),
  sort: Type.Optional(Type.Union([
    Type.Literal('relevant'),
    Type.Literal('most_downloaded'),
    Type.Literal('highest_rated'),
    Type.Literal('newest'),
  ])),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: '默认 6' })),
}, { additionalProperties: false });

const downloadParameters = Type.Object({
  candidateId: Type.Optional(Type.String({ description: '检索返回的 candidateId' })),
  url: Type.Optional(Type.String({ description: '模型文件直链' })),
  category: Type.Optional(Type.Union([
    Type.Literal('character'),
    Type.Literal('style'),
    Type.Literal('lighting'),
    Type.Literal('other'),
  ], { description: '归档分类' })),
  baseModel: Type.Optional(Type.String({ description: '归档底模名' })),
}, { additionalProperties: false });

function formatTargetSubdir(baseModel: string, category: LoraCategory): string {
  const parts = ['models/loras'];
  if (baseModel.trim()) parts.push(baseModel.trim());
  parts.push(CATEGORY_LABELS[category]);
  return parts.join(' / ');
}

function summarizeCandidate(candidate: RemoteLoraCandidate, installed: Set<string>) {
  const alreadyInstalled = installed.has(candidate.fileName.toLowerCase());
  return {
    candidateId: candidate.id,
    source: candidate.source,
    title: candidate.title,
    creator: candidate.creator,
    versionName: candidate.versionName,
    baseModel: candidate.baseModel || '未标注',
    category: candidate.category,
    fileName: candidate.fileName,
    size: formatBytes(candidate.sizeBytes),
    triggerWords: candidate.triggerWords.length ? candidate.triggerWords : undefined,
    downloads: candidate.downloads ?? undefined,
    likes: candidate.likes ?? undefined,
    alreadyInstalled,
    summary: candidate.summary || undefined,
  };
}

export function createRemoteLoraTools({
  getState,
  activeBaseModelHint,
}: {
  getState: () => StudioState;
  activeBaseModelHint: () => string | undefined;
}) {
  let searchCount = 0;
  let downloadCount = 0;

  const searchTool: AgentTool<typeof searchParameters> = {
    name: 'search_remote_loras',
    label: '搜索远程 LoRA',
    description: '搜 Civitai/HF 公开 LoRA，返回 candidateId 与触发词。',
    parameters: searchParameters,
    execute: async (_id, { query, source = 'civitai', baseModel, sort = 'relevant', limit = 6 }, signal) => {
      if (getWebSearchMode() === 'off') {
        throw new Error('联网已关闭，请在输入框的地球菜单中开启联网后再搜索远程 LoRA。');
      }
      if (++searchCount > 3) {
        throw new Error('本轮已检索 3 次远程 LoRA，请基于已有结果推荐或让用户缩小关键词。');
      }
      const cleanQuery = sanitizeQuery(query);
      const effectiveBaseModel = baseModel !== undefined
        ? (baseModel.trim() ? inferCivitaiBaseModel(baseModel) || baseModel.trim() : '')
        : inferCivitaiBaseModel(activeBaseModelHint());
      const installed = installedLoraSet(getState());
      const candidates: RemoteLoraCandidate[] = [];

      if (source === 'civitai') {
        const fetchLimit = Math.min(12, Math.max(6, limit * 2));
        const page = await searchCivitaiResources(cleanQuery, 'LORA', effectiveBaseModel, sort, null, fetchLimit);
        signal?.throwIfAborted();
        for (const item of page.items) {
          const version = item.versions[0];
          if (!version) continue;
          const file = pickPrimaryFile(version.files);
          if (!file) continue;
          const summary = stripHtml(item.description || version.description).slice(0, 180);
          const candidate: RemoteLoraCandidate = {
            id: `civitai:${item.id}:${version.id}:${file.id}`,
            source: 'civitai',
            title: item.name,
            creator: item.creator ?? undefined,
            versionName: version.name,
            baseModel: version.base_model || effectiveBaseModel,
            category: inferRemoteLoraCategory(item.tags, item.name, item.description),
            fileName: file.name,
            downloadUrl: `https://civitai.com/api/download/models/${version.id}?type=Model&fileId=${file.id}`,
            sizeBytes: file.size_kb != null ? Math.round(file.size_kb * 1024) : null,
            sha256: null,
            triggerWords: version.trigger_words,
            downloads: item.downloads,
            likes: item.likes,
            summary: summary || undefined,
            civitaiMeta: {
              modelId: item.id,
              versionId: version.id,
              modelName: item.name,
              versionName: version.name,
              description: item.description,
              versionDescription: version.description,
              triggerWords: version.trigger_words,
              tags: item.tags,
            },
          };
          rememberCandidate(candidate);
          candidates.push(candidate);
          if (candidates.length >= limit) break;
        }
      } else {
        const repos = await searchHfModels(cleanQuery, 8);
        signal?.throwIfAborted();
        const inferredBase = effectiveBaseModel;
        for (const repo of repos.slice(0, 4)) {
          if (candidates.length >= limit) break;
          let files;
          try {
            files = await listHfRepoFiles(repo.id);
          } catch {
            continue;
          }
          signal?.throwIfAborted();
          for (const file of files) {
            if (!file.fileName.toLowerCase().endsWith('.safetensors')) continue;
            const looksLikeLora = file.inferredKind === 'lora'
              || /lora/i.test(repo.id)
              || /lora/i.test(file.path);
            if (!looksLikeLora) continue;
            if (file.sizeBytes != null && file.sizeBytes > MAX_HF_LORA_BYTES) continue;
            const candidate: RemoteLoraCandidate = {
              id: `hf:${repo.id}::${file.path}`,
              source: 'huggingface',
              title: `${repo.id} · ${file.fileName}`,
              creator: repo.author || undefined,
              baseModel: inferCivitaiBaseModel(`${repo.id} ${repo.tags.join(' ')}`) || inferredBase,
              category: inferRemoteLoraCategory(repo.tags, `${repo.id} ${file.fileName}`, ''),
              fileName: file.fileName,
              downloadUrl: file.downloadUrl,
              sizeBytes: file.sizeBytes,
              sha256: file.sha256,
              triggerWords: [],
              downloads: repo.downloads,
              likes: repo.likes,
            };
            rememberCandidate(candidate);
            candidates.push(candidate);
            if (candidates.length >= limit) break;
          }
        }
      }

      const hint = candidates.length === 0
        ? (effectiveBaseModel
            ? `在 ${source} 的「${effectiveBaseModel}」筛选下未找到结果。可改用更简短的英文关键词、传 baseModel: "" 放宽筛选，或改用 source: "${source === 'civitai' ? 'huggingface' : 'civitai'}"。`
            : `在 ${source} 未找到匹配 LoRA，可换用更简洁的英文关键词或切换来源。`)
        : '向用户简要列出名称、适配底模、体积、触发词与推荐理由；用户确认后使用对应的 candidateId 调用 download_remote_lora。';

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            source,
            baseModelFilter: effectiveBaseModel || '不限底模',
            candidates: candidates.map((entry) => summarizeCandidate(entry, installed)),
            hint,
          }),
        }],
        details: undefined,
      };
    },
  };

  function formatDownloadApproval(rawArgs: unknown): Record<string, string | undefined> {
    const args = (rawArgs ?? {}) as { candidateId?: string; url?: string; category?: LoraCategory; baseModel?: string };
    const candidate = args.candidateId ? getRemoteLoraCandidate(args.candidateId) : undefined;
    if (candidate) {
      const category = args.category ?? candidate.category;
      const baseModel = args.baseModel?.trim() || candidate.baseModel || inferCivitaiBaseModel(activeBaseModelHint());
      return {
        来源: candidate.source === 'civitai' ? 'Civitai' : 'Hugging Face',
        名称: candidate.title,
        文件名: candidate.fileName,
        体积: formatBytes(candidate.sizeBytes),
        适配底模: baseModel || '未标注',
        归档分类: CATEGORY_LABELS[category],
        目标位置: formatTargetSubdir(baseModel, category),
        触发词: candidate.triggerWords.length ? candidate.triggerWords.join(', ') : undefined,
      };
    }
    const category = args.category ?? 'other';
    const baseModel = args.baseModel?.trim() || inferCivitaiBaseModel(activeBaseModelHint());
    return {
      下载链接: args.url ?? '未指定',
      归档分类: CATEGORY_LABELS[category],
      适配底模: baseModel || '未标注',
      目标位置: formatTargetSubdir(baseModel, category),
    };
  }

  const downloadTool: AgentTool<typeof downloadParameters> = {
    name: 'download_remote_lora',
    label: '下载并整理 LoRA',
    description: '将候选 candidateId 或直链加入下载队列并自动归档建档。',
    parameters: downloadParameters,
    execute: async (_id, { candidateId, url, category, baseModel }, signal) => {
      if (getWebSearchMode() === 'off') {
        throw new Error('联网已关闭，请在输入框的地球菜单中开启联网后再下载远程 LoRA。');
      }
      if (!candidateId && !url) {
        throw new Error('请提供 search_remote_loras 返回的 candidateId 或直链 url。');
      }
      if (++downloadCount > 4) {
        throw new Error('本轮最多加入 4 个 LoRA 下载任务。');
      }

      const state = getState();
      const installed = installedLoraSet(state);
      let request: EnqueueModelFileRequest;
      let resolvedCategory: LoraCategory;
      let resolvedBaseModel: string;
      let triggerWords: string[] = [];

      if (candidateId) {
        const candidate = getRemoteLoraCandidate(candidateId);
        if (!candidate) {
          throw new Error('找不到该候选 LoRA 记录（可能已过期或未检索），请先调用 search_remote_loras。');
        }
        if (installed.has(candidate.fileName.toLowerCase())) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                alreadyInstalled: true,
                fileName: candidate.fileName,
                message: `本机已存在 ${candidate.fileName}，无需重复下载。`,
              }),
            }],
            details: undefined,
          };
        }
        resolvedCategory = category ?? candidate.category;
        resolvedBaseModel = baseModel?.trim() || candidate.baseModel || inferCivitaiBaseModel(activeBaseModelHint());
        triggerWords = candidate.triggerWords;
        request = {
          endpoint: state.comfyEndpoint,
          installPath: state.comfyInstallPath,
          source: candidate.source,
          title: candidate.title,
          url: candidate.downloadUrl,
          fileName: candidate.fileName,
          kind: 'lora',
          totalBytes: candidate.sizeBytes,
          expectedSha256: candidate.sha256,
          baseModel: resolvedBaseModel || undefined,
          loraCategory: resolvedCategory,
          civitaiMeta: candidate.civitaiMeta,
        };
      } else {
        const parsed = await parseModelUrl(url!.trim());
        signal?.throwIfAborted();
        if (parsed.needsRepoBrowse) {
          throw new Error('这是仓库页面而非单个模型文件直链，请先用 search_remote_loras（source: "huggingface"）检索仓库内文件。');
        }
        if (installed.has(parsed.fileName.toLowerCase())) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                alreadyInstalled: true,
                fileName: parsed.fileName,
                message: `本机已存在 ${parsed.fileName}，无需重复下载。`,
              }),
            }],
            details: undefined,
          };
        }
        resolvedCategory = category ?? inferRemoteLoraCategory([], `${parsed.title} ${parsed.fileName}`, '');
        resolvedBaseModel = baseModel?.trim() || inferCivitaiBaseModel(`${parsed.title} ${parsed.fileName}`) || inferCivitaiBaseModel(activeBaseModelHint());
        request = {
          endpoint: state.comfyEndpoint,
          installPath: state.comfyInstallPath,
          source: parsed.source,
          title: parsed.title,
          url: parsed.downloadUrl,
          fileName: parsed.fileName,
          kind: 'lora',
          totalBytes: parsed.sizeBytes,
          expectedSha256: parsed.sha256,
          baseModel: resolvedBaseModel || undefined,
          loraCategory: resolvedCategory,
        };
      }

      const task = await enqueueModelDownload(request);
      signal?.throwIfAborted();
      const latest = getState();
      latest.upsertDownloadTask(task);
      latest.showToast(`已加入后台下载：${task.file_name}`, 'info', {
        label: '查看下载队列',
        onClick: () => latest.openModelHub({ tab: 'civitai' }),
      });

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            taskId: task.id,
            status: task.status,
            fileName: task.file_name,
            destDir: task.dest_dir,
            targetFolder: task.target_folder,
            source: task.source,
            baseModel: resolvedBaseModel || undefined,
            category: resolvedCategory,
            triggerWords: triggerWords.length ? triggerWords : undefined,
            note: '已加入后台断点下载队列；完成后会自动校验 .safetensors、填入 LoRA 档案并刷新本机模型清单。',
          }),
        }],
        details: undefined,
      };
    },
  };

  return { searchTool, downloadTool, formatDownloadApproval };
}
