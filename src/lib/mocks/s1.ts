import type {
  AvoidRule,
  ExportResult,
  LlmRole,
  NetworkSettings,
  NetworkTarget,
  NetworkTestResult,
  NewAvoidRule,
  SetupCheckItem,
  SetupState,
  ToolCallingTestResult,
  UserPreferences,
} from '@/lib/tauri-ipc';

type MockScenario = 'all_ok' | 'comfy_offline' | 'no_gpu_no_llm';

let networkSettings: NetworkSettings = {
  proxy_enabled: false,
  proxy_url: null,
};

let setupState: SetupState = {
  completed: false,
  skipped: false,
};

let avoidRules: AvoidRule[] = [
  {
    id: 'avoid_mock_1',
    project_id: null,
    text: 'extra fingers',
    source: 'rejected_shot',
    shot_id: null,
    created_at: '2026-11-27T08:30:00Z',
  },
];

let preferences: UserPreferences = {
  system_prompt: '',
  liked_elements: '',
  preferred_style: '',
  default_width: 832,
  default_height: 1216,
  batch_size: 1,
  favorite_profile: 'illustrious_xl',
  default_backend: 'comfy',
};

function readScenario(): MockScenario {
  if (typeof window === 'undefined') return 'comfy_offline';
  const param = new URLSearchParams(window.location.search).get('mockScenario');
  if (param === 'all_ok' || param === 'comfy_offline' || param === 'no_gpu_no_llm') {
    return param;
  }
  return 'comfy_offline';
}

export async function mockGetNetworkSettings(): Promise<NetworkSettings> {
  return { ...networkSettings };
}

export async function mockSaveNetworkSettings(
  settings: NetworkSettings,
): Promise<NetworkSettings> {
  const trimmed = settings.proxy_url?.trim() || null;
  if (trimmed) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('代理地址格式无效，请输入完整 URL（如 http://127.0.0.1:7890）');
    }
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
      throw new Error('代理协议仅支持 http / https / socks5 / socks5h');
    }
    if (parsed.username || parsed.password) {
      throw new Error('代理地址不支持内嵌账号密码');
    }
  }
  networkSettings = {
    proxy_enabled: settings.proxy_enabled,
    proxy_url: trimmed,
  };
  return { ...networkSettings };
}

export async function mockTestNetwork(
  target: NetworkTarget,
): Promise<NetworkTestResult> {
  await new Promise((r) => window.setTimeout(r, 240));
  if (networkSettings.proxy_enabled && !networkSettings.proxy_url) {
    return {
      target,
      ok: false,
      latency_ms: null,
      message: '已开启代理但未填写代理地址',
    };
  }
  return {
    target,
    ok: true,
    latency_ms: target === 'llm' ? 118 : target === 'civitai' ? 286 : 194,
    message:
      networkSettings.proxy_enabled && networkSettings.proxy_url
        ? `经代理 ${networkSettings.proxy_url} 连通正常`
        : '直连连通正常',
  };
}

export async function mockRunSetupChecks(
  endpoint: string,
): Promise<SetupCheckItem[]> {
  await new Promise((r) => window.setTimeout(r, 320));
  const scenario = readScenario();
  const proxyItem: SetupCheckItem = networkSettings.proxy_enabled
    ? {
        id: 'proxy',
        group: 'network',
        title: '网络与代理连通性',
        status: networkSettings.proxy_url ? 'ok' : 'fail',
        detail: networkSettings.proxy_url
          ? `代理 ${networkSettings.proxy_url} 可达`
          : '已启用代理但地址为空',
        fix_hint: networkSettings.proxy_url ? null : '填写有效代理地址或关闭代理开关',
        fix_action: networkSettings.proxy_url ? null : 'open_settings_network',
      }
    : {
        id: 'proxy',
        group: 'network',
        title: '网络与代理连通性',
        status: 'skipped',
        detail: '当前使用直连模式（未开启代理）',
        fix_hint: null,
        fix_action: null,
      };

  if (scenario === 'all_ok') {
    return [
      {
        id: 'gpu',
        group: 'hardware',
        title: 'NVIDIA 显卡与显存',
        status: 'ok',
        detail: 'NVIDIA GeForce RTX 4070 Ti · 可用 12.0 GB 显存',
        fix_hint: null,
        fix_action: null,
      },
      proxyItem,
      {
        id: 'comfy_connection',
        group: 'comfy',
        title: '本地 ComfyUI 服务',
        status: 'ok',
        detail: `已连接 ${endpoint}`,
        fix_hint: null,
        fix_action: null,
      },
      {
        id: 'comfy_models',
        group: 'comfy',
        title: '底模与 LoRA 资产',
        status: 'ok',
        detail: '检测到 3 个底模、5 个 LoRA',
        fix_hint: null,
        fix_action: null,
      },
      {
        id: 'comfy_nodes',
        group: 'comfy',
        title: '角色一致性关键节点',
        status: 'ok',
        detail: 'IPAdapter 与 FaceDetailer 均已就绪',
        fix_hint: null,
        fix_action: null,
      },
      {
        id: 'llm_configured',
        group: 'llm',
        title: 'Ekaki 对话模型',
        status: 'ok',
        detail: '已配置 deepseek-chat（可测试工具调用）',
        fix_hint: null,
        fix_action: null,
      },
      {
        id: 'first_image_ready',
        group: 'first_image',
        title: '首图生成前置检查',
        status: 'ok',
        detail: '已具备可用底模与在线 ComfyUI',
        fix_hint: null,
        fix_action: null,
      },
    ];
  }

  if (scenario === 'no_gpu_no_llm') {
    return [
      {
        id: 'gpu',
        group: 'hardware',
        title: 'NVIDIA 显卡与显存',
        status: 'warn',
        detail: '未检测到 NVIDIA GPU / NVML 驱动，本地生图可能较慢',
        fix_hint: '确认已安装最新 NVIDIA 驱动，或先跳过体检使用外部图片 API',
        fix_action: 'retry',
      },
      proxyItem,
      {
        id: 'comfy_connection',
        group: 'comfy',
        title: '本地 ComfyUI 服务',
        status: 'fail',
        detail: `无法连接到 ${endpoint}`,
        fix_hint: '拉起本地 ComfyUI 或前往设置检查端口与路径',
        fix_action: 'launch_comfy',
      },
      {
        id: 'comfy_models',
        group: 'comfy',
        title: '底模与 LoRA 资产',
        status: 'skipped',
        detail: 'ComfyUI 离线，已跳过模型扫描',
        fix_hint: null,
        fix_action: null,
      },
      {
        id: 'comfy_nodes',
        group: 'comfy',
        title: '角色一致性关键节点',
        status: 'skipped',
        detail: 'ComfyUI 离线，已跳过节点体检',
        fix_hint: null,
        fix_action: null,
      },
      {
        id: 'llm_configured',
        group: 'llm',
        title: 'Ekaki 对话模型',
        status: 'warn',
        detail: '尚未配置对话策划 LLM',
        fix_hint: '前往设置配置 DeepSeek / OpenRouter / Ollama',
        fix_action: 'open_settings_llm',
      },
      {
        id: 'first_image_ready',
        group: 'first_image',
        title: '首图生成前置检查',
        status: 'skipped',
        detail: 'ComfyUI 连接就绪后即可一键出首图',
        fix_hint: null,
        fix_action: null,
      },
    ];
  }

  return [
    {
      id: 'gpu',
      group: 'hardware',
      title: 'NVIDIA 显卡与显存',
      status: 'ok',
      detail: 'NVIDIA GeForce RTX 4060 · 8.0 GB 显存',
      fix_hint: null,
      fix_action: null,
    },
    proxyItem,
    {
      id: 'comfy_connection',
      group: 'comfy',
      title: '本地 ComfyUI 服务',
      status: 'fail',
      detail: `未检测到 ${endpoint} 响应`,
      fix_hint: '点击「拉起本地 ComfyUI」或检查安装路径设置',
      fix_action: 'launch_comfy',
    },
    {
      id: 'comfy_models',
      group: 'comfy',
      title: '底模与 LoRA 资产',
      status: 'skipped',
      detail: '等待 ComfyUI 连接后扫描',
      fix_hint: null,
      fix_action: null,
    },
    {
      id: 'comfy_nodes',
      group: 'comfy',
      title: '角色一致性关键节点',
      status: 'skipped',
      detail: '等待 ComfyUI 连接后检测',
      fix_hint: null,
      fix_action: null,
    },
    {
      id: 'llm_configured',
      group: 'llm',
      title: 'Ekaki 对话模型',
      status: 'ok',
      detail: '已配置 deepseek-chat',
      fix_hint: null,
      fix_action: null,
    },
    {
      id: 'first_image_ready',
      group: 'first_image',
      title: '首图生成前置检查',
      status: 'skipped',
      detail: '需先连接本地 ComfyUI',
      fix_hint: '请先启动本地 ComfyUI',
      fix_action: 'open_settings_comfy',
    },
  ];
}

export async function mockTestLlmToolCalling(
  role: LlmRole,
): Promise<ToolCallingTestResult> {
  await new Promise((r) => window.setTimeout(r, 260));
  const scenario = readScenario();
  if (scenario === 'no_gpu_no_llm') {
    return {
      ok: false,
      supports_tools: false,
      latency_ms: null,
      message: `尚未配置 ${role === 'planner' ? '对话策划' : '提示词编译'} 模型`,
    };
  }
  return {
    ok: true,
    supports_tools: true,
    latency_ms: 342,
    message: '模型支持 Tool Calling，ping 工具调用验证通过',
  };
}

export async function mockGetSetupState(): Promise<SetupState> {
  return { ...setupState };
}

export async function mockSetSetupState(state: SetupState): Promise<void> {
  setupState = { ...state };
}

export async function mockListAvoidRules(
  projectId: string | null,
): Promise<AvoidRule[]> {
  if (projectId === null) return [...avoidRules];
  return avoidRules.filter((r) => r.project_id === null || r.project_id === projectId);
}

export async function mockAddAvoidRule(rule: NewAvoidRule): Promise<AvoidRule> {
  const text = rule.text.trim();
  if (!text) {
    throw new Error('雷区关键词不能为空');
  }
  const existing = avoidRules.find(
    (r) =>
      (r.project_id ?? '') === (rule.project_id ?? '') &&
      r.text.toLowerCase() === text.toLowerCase(),
  );
  if (existing) return existing;
  const created: AvoidRule = {
    id: `avoid_${crypto.randomUUID()}`,
    project_id: rule.project_id,
    text,
    source: rule.source,
    shot_id: rule.shot_id,
    created_at: new Date().toISOString(),
  };
  avoidRules = [created, ...avoidRules];
  return created;
}

export async function mockDeleteAvoidRule(id: string): Promise<void> {
  avoidRules = avoidRules.filter((r) => r.id !== id);
}

export async function mockGetPreferences(): Promise<UserPreferences> {
  return { ...preferences };
}

export async function mockSavePreferences(
  next: UserPreferences,
): Promise<UserPreferences> {
  if (next.batch_size < 1 || next.batch_size > 8) {
    throw new Error('每次生图张数必须在 1 到 8 之间');
  }
  preferences = { ...next };
  return { ...preferences };
}

export async function mockExportLibraryJson(
  targetPath: string | null,
): Promise<ExportResult> {
  const path =
    targetPath ??
    'C:\\Users\\Ekaki\\AppData\\Roaming\\Ekaki\\exports\\ekaki-library-mock.json';
  return { path, bytes: 4096 };
}

export async function mockGetLogDir(): Promise<string> {
  return 'C:\\Users\\Ekaki\\AppData\\Local\\Ekaki\\logs';
}
