import { isLoopbackEndpoint, normalizeEndpointKey } from '@/lib/comfyOutput';
import type { ComfyOutputProblem, ComfyOutputRoot } from '@/lib/tauri-ipc';
import type { ChatMessage, RecipeData, ShotItem } from '@/types/studio';

interface MockRootEntry {
  detected: string | null;
  manual: string | null;
}

const rootMap = new Map<string, MockRootEntry>([
  [
    'http://127.0.0.1:8188',
    { detected: 'D:\\ComfyUI_windows_portable\\ComfyUI\\output', manual: null },
  ],
  ['http://127.0.0.1:18189', { detected: null, manual: null }],
]);

function readEntry(endpoint: string): ComfyOutputRoot {
  if (!isLoopbackEndpoint(endpoint)) {
    return { path: null, source: 'unknown' };
  }
  const key = normalizeEndpointKey(endpoint);
  const entry = rootMap.get(key);
  if (entry?.manual) return { path: entry.manual, source: 'manual' };
  if (entry?.detected) return { path: entry.detected, source: 'detected' };
  return { path: null, source: 'unknown' };
}

export async function mockGetComfyOutputRoot(
  endpoint: string,
): Promise<ComfyOutputRoot> {
  return readEntry(endpoint);
}

export async function mockSetComfyOutputRoot(
  endpoint: string,
  path: string | null,
): Promise<ComfyOutputRoot> {
  if (!isLoopbackEndpoint(endpoint)) {
    throw new Error('仅本机 ComfyUI 可设置输出目录');
  }
  const key = normalizeEndpointKey(endpoint);
  const entry = rootMap.get(key) ?? { detected: null, manual: null };
  if (path === null) {
    rootMap.set(key, { ...entry, manual: null });
    return readEntry(endpoint);
  }
  const trimmed = path.trim();
  const looksAbsolute = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/');
  if (!looksAbsolute) {
    throw new Error('请填写 ComfyUI 输出目录的绝对路径');
  }
  if (/invalid|not-found|missing-dir/i.test(trimmed)) {
    throw new Error('无法读取指定的 ComfyUI 输出目录');
  }
  rootMap.set(key, { ...entry, manual: trimmed });
  return readEntry(endpoint);
}

export async function mockDiagnoseComfyOutput(params: {
  endpoint: string | null;
  subfolder: string;
  filename: string;
}): Promise<ComfyOutputProblem> {
  if (!params.endpoint) return 'unavailable';
  if (params.filename.includes('unavailable')) return 'unavailable';
  const root = readEntry(params.endpoint);
  if (params.filename.includes('unknown_root') || !root.path) {
    return isLoopbackEndpoint(params.endpoint) ? 'unknown_root' : 'unavailable';
  }
  return 'missing';
}

export function buildS11MockFixtures(): {
  messages: ChatMessage[];
  shots: ShotItem[];
} {
  const recipeOk: RecipeData = {
    id: 'rec_s11_ok',
    profileLabel: 'Anima (Split UNET)',
    dialect: 'tag_based',
    supportsNegative: true,
    checkpoint: 'anima-base-v1.0.safetensors',
    modelKind: 'unet',
    sampler: 'euler',
    scheduler: 'simple',
    steps: 30,
    cfg: 4.5,
    width: 832,
    height: 1216,
    loraName: 'anima-rl-v0.1.safetensors',
    loraWeight: 0.85,
    workflowName: 'my-templates/M0_anima_api.json',
    replacedFromCheckpoint: 'anima-preview-missing.safetensors',
    checkpointReplacementReason: 'missing',
    seed: 1029384756,
    positive:
      'masterpiece, best quality, 1girl, white long hair, purple eyes, blue sailor collar, seaside',
    negative: 'lowres, bad anatomy, extra fingers',
  };

  const shots: ShotItem[] = [
    {
      id: 'shot_s11_ok',
      sessionId: 'sess_01',
      messageId: 'msg_s11_a1',
      round: 1,
      title: '海边白发少女 · 离线原图',
      imageUrl: '/mascot/hailan_lily_full.jpg',
      output: { filename: 'ekaki_0001.png', subfolder: 'ekaki/proj_default' },
      comfyEndpoint: 'http://127.0.0.1:8188',
      modelShort: 'anima-base-v1.0',
      seed: 1029384756,
      width: 832,
      height: 1216,
      durationSec: 12.4,
      status: 'kept',
      recipeId: recipeOk.id,
      recipe: recipeOk,
    },
    {
      id: 'shot_s11_missing',
      sessionId: 'sess_01',
      messageId: 'msg_s11_a1',
      round: 2,
      title: '移走后待恢复原图',
      imageUrl: '/__mock_comfy/view?filename=moved_shot.png&subfolder=ekaki&endpoint=http%3A%2F%2F127.0.0.1%3A8188',
      output: { filename: 'moved_shot.png', subfolder: 'ekaki' },
      comfyEndpoint: 'http://127.0.0.1:8188',
      modelShort: 'anima-base-v1.0',
      seed: 987654321,
      width: 832,
      height: 1216,
      durationSec: 11.8,
      status: 'neutral',
      recipeId: recipeOk.id,
      recipe: { ...recipeOk, id: 'rec_s11_missing', seed: 987654321 },
    },
    {
      id: 'shot_s11_unknown_root',
      sessionId: 'sess_01',
      messageId: 'msg_s11_a2',
      round: 3,
      title: '未定位输出目录样例',
      imageUrl: '/__mock_comfy/view?filename=unknown_root.png&subfolder=ekaki&endpoint=http%3A%2F%2F127.0.0.1%3A18189',
      output: { filename: 'unknown_root.png', subfolder: 'ekaki' },
      comfyEndpoint: 'http://127.0.0.1:18189',
      modelShort: 'illustrious_xl',
      seed: 55667788,
      width: 832,
      height: 1216,
      durationSec: 9.2,
      status: 'neutral',
      recipeId: recipeOk.id,
      recipe: { ...recipeOk, id: 'rec_s11_unknown', seed: 55667788 },
    },
    {
      id: 'shot_s11_unavailable',
      sessionId: 'sess_01',
      messageId: 'msg_s11_a2',
      round: 4,
      title: '暂不可访问样例',
      imageUrl: '/__mock_comfy/view?filename=unavailable_shot.png&subfolder=ekaki&endpoint=http%3A%2F%2F127.0.0.1%3A8188',
      output: { filename: 'unavailable_shot.png', subfolder: 'ekaki' },
      comfyEndpoint: 'http://127.0.0.1:8188',
      modelShort: 'illustrious_xl',
      seed: 11223344,
      width: 832,
      height: 1216,
      durationSec: 10.1,
      status: 'dropped',
      recipeId: recipeOk.id,
      recipe: { ...recipeOk, id: 'rec_s11_unavail', seed: 11223344 },
    },
  ];

  const messages: ChatMessage[] = [
    {
      id: 'msg_s11_u1',
      sessionId: 'sess_01',
      role: 'user',
      content: '用我本机的 Anima 和已有的 LoRA，画一张海边白发少女',
      timestamp: '10:15',
    },
    {
      id: 'msg_s11_a1',
      sessionId: 'sess_01',
      role: 'assistant',
      content:
        '已按选定工作流 **my-templates/M0_anima_api.json** 提交到本地 ComfyUI（底模替换：`anima-preview-missing.safetensors` → `anima-base-v1.0.safetensors`）。',
      toolSteps: [
        {
          id: 't1',
          name: 'list_local_models',
          label: '读取 ComfyUI 本地模型',
          status: 'done',
          durationMs: 42,
          summary: '2 个底模 · 3 个 LoRA · 1 个 API 工作流',
        },
        {
          id: 't2',
          name: 'inspect_local_workflow',
          label: '检查本地工作流',
          status: 'done',
          durationMs: 18,
          summary: 'my-templates/M0_anima_api.json（9 个节点）',
        },
        {
          id: 't3',
          name: 'queue_txt2img',
          label: '提交本地 ComfyUI 工作流与预览订阅',
          status: 'done',
          durationMs: 12400,
          summary: '输出 ekaki_0001.png',
        },
      ],
      shotIds: ['shot_s11_ok', 'shot_s11_missing'],
      recipe: recipeOk,
      recipeExpanded: true,
      meta: { model: 'anima-base-v1.0', dialect: '标签方言', steps: 30, durationSec: 12.4 },
      timestamp: '10:15',
    },
    {
      id: 'msg_s11_a2',
      sessionId: 'sess_01',
      role: 'assistant',
      content: '离线目录缺失与不可访问状态对比示例。',
      shotIds: ['shot_s11_unknown_root', 'shot_s11_unavailable'],
      timestamp: '10:16',
    },
  ];

  return { messages, shots };
}
