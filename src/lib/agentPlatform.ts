import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import type { ImageContent } from '@earendil-works/pi-ai';
import Type from 'typebox';
import { agentApprovalDenied, approveAgentAction, type AgentAction, type AgentPermissionMode } from '@/lib/agentPermissions';
import type { PlannerReasoning } from '@/lib/llmReasoning';
import { conversationHistory } from '@/lib/conversationHistory';
import { runStudioAgent } from '@/lib/studioAgent';
import { getLlmSettings, type LlmSettings } from '@/lib/tauri-ipc';
import type { AgentToolkitId, ChatMessage, ContextUsage, StudioContextSummary, ToolStep } from '@/types/studio';

export interface AgentCapability {
  instructions: string;
  turnContext?: string;
  requiredTool?: string;
  tools: {
    tool: AgentTool;
    scope: string;
    requiresApproval: boolean | ((args: unknown) => boolean);
    alwaysAsk?: boolean;
    previewOnly?: boolean | ((args: unknown) => boolean);
    disabledReason?: string | ((args: unknown) => string | undefined);
    approvalParameters?: (args: unknown) => unknown;
    codingApproval?: (args: unknown) => AgentAction['codingPreview'];
    generationApproval?: (args: unknown) => AgentAction['generation'];
  }[];
}

interface AgentTurn {
  sessionId: string;
  sessionTitle: string;
  userMessageId: string;
  permissionMode: AgentPermissionMode;
  prompt: string;
  images?: ImageContent[];
  attachmentSummary?: string;
  documentContext?: string;
  signal?: AbortSignal;
  userSystemPrompt?: string;
  memoryInstructions: string[];
  messages: ChatMessage[];
  reasoning: Partial<Record<string, PlannerReasoning>>;
  needsSources?: () => boolean;
  capabilities: (compiler: LlmSettings | null, planner: LlmSettings) => AgentCapability[];
  toolkitLoader?: {
    initialKits: AgentToolkitId[];
    loadKit: (kit: AgentToolkitId, reason: string) => {
      ok: boolean;
      alreadyLoaded?: boolean;
      error?: string;
      capability?: AgentCapability;
      guide?: string;
      environmentNote?: string;
    };
  };
  onModel: (model: NonNullable<ChatMessage['agentRun']>) => void;
  onText: (text: string) => void;
  onToolStep: (step: ToolStep) => void;
  onTranscript: (transcript: AgentMessage[]) => void;
  onContextSummary: (summary: StudioContextSummary) => void;
  onContextUsage: (usage: ContextUsage) => void;
}

export async function runAgentTurn(turn: AgentTurn): Promise<void> {
  const route = await getLlmSettings();
  if (!route) throw new Error('请在设置的「对话 API」中选择对话模型。');
  const modules = turn.capabilities(await getLlmSettings('compiler'), route);
  let activeEntries = modules.flatMap((capability) => capability.tools);
  let toolsDirty = false;
  const loadedKitSet = new Set<AgentToolkitId>(turn.toolkitLoader?.initialKits ?? []);
  if (turn.toolkitLoader) {
    const parameters = Type.Object({
      kit: Type.Union([Type.Literal('online'), Type.Literal('workflow'), Type.Literal('coding')]),
      reason: Type.String({ minLength: 1, maxLength: 80 }),
    }, { additionalProperties: false });
    const loadToolkitTool: AgentTool<typeof parameters> = {
      name: 'load_toolkit',
      label: '加载扩展工具包',
      description: '按需为当前会话加载扩展工具包（会话内只增不减，下一轮生效）：online（联网搜索/网页正文/Civitai & HF LoRA 检索下载）、workflow（ComfyUI 节点签名/工作流 JSON/诊断与报错/校验保存）、coding（本机文件读写搜索与 PowerShell 终端）。',
      parameters,
      execute: async (_id, args) => {
        const res = turn.toolkitLoader!.loadKit(args.kit, args.reason);
        if (!res.ok) throw new Error(res.error || '无法加载该工具包。');
        if (res.capability && !loadedKitSet.has(args.kit)) {
          loadedKitSet.add(args.kit);
          for (const entry of res.capability.tools) {
            if (toolsByName.has(entry.tool.name)) continue;
            activeEntries.push(entry);
            toolsByName.set(entry.tool.name, entry);
          }
          toolsDirty = true;
        }
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              kit: args.kit,
              alreadyLoaded: Boolean(res.alreadyLoaded),
              tools: (res.capability?.tools ?? []).map((entry) => entry.tool.name),
              guide: res.guide || res.capability?.instructions || undefined,
              environmentNote: res.environmentNote || undefined,
              hint: '工具已挂载，请在下一步直接调用，勿在同一轮并行猜测未加载工具。',
            }),
          }],
          details: undefined,
        };
      },
    };
    const loadToolkitEntry: AgentCapability['tools'][number] = {
      tool: loadToolkitTool as AgentTool,
      scope: '按需挂载当前会话的扩展工具包（不会自动执行任何写操作或联网请求）。',
      requiresApproval: false,
      previewOnly: true,
    };
    activeEntries = [
      ...(modules[0]?.tools ?? []),
      loadToolkitEntry,
      ...modules.slice(1).flatMap((module) => module.tools),
    ];
  }
  const toolsByName = new Map(activeEntries.map((entry) => [entry.tool.name, entry]));
  let denied = false;
  let researchCalls = 0;
  let blockedDesigns = 0;
  let blockedDisabled = 0;
  const sessionMessages = turn.messages.filter((message) => message.sessionId === turn.sessionId);
  const { history, contextSummary, taskUpdate } = conversationHistory(sessionMessages, route.config.model);
  // Keep variable project data and live workflow state after the replayable conversation.
  const turnContext = [
    ...turn.memoryInstructions,
    ...modules.map((capability) => capability.turnContext),
    turn.attachmentSummary && `本轮参考图：${turn.attachmentSummary}`,
    turn.documentContext,
    taskUpdate,
  ].filter(Boolean).join('\n');
  turn.onModel({
    serviceId: route.id, providerName: route.name, modelId: route.config.model,
    references: turn.attachmentSummary,
  });

  return runStudioAgent({
    route,
    sessionId: turn.sessionId,
    reasoning: turn.reasoning[route.id],
    prompt: turn.prompt,
    workbench: turnContext && `[本轮工作台状态]\n${turnContext}`,
    images: turn.images,
    signal: turn.signal,
    userMessageId: turn.userMessageId,
    instructions: [
      '你是 Ekaki 创作助手。请使用用户的语言简洁回答。纯聊天和讨论构图时直接回答。',
      ...modules.map((capability) => capability.instructions),
      turn.userSystemPrompt,
    ].filter(Boolean).join('\n'),
    tools: activeEntries.map(({ tool }) => tool),
    syncDynamicTools: turn.toolkitLoader
      ? () => {
        if (!toolsDirty) return undefined;
        toolsDirty = false;
        return {
          tools: activeEntries.map((entry) => entry.tool),
          labels: new Map(activeEntries.map((entry) => [entry.tool.name, entry.tool.label])),
        };
      }
      : undefined,
    requiredTool: modules.find((capability) => capability.requiredTool)?.requiredTool,
    beforeToolCall: async ({ toolCall, args, assistantMessage }, signal) => {
      const entry = toolsByName.get(toolCall.name);
      const disabledReason = typeof entry?.disabledReason === 'function' ? entry.disabledReason(args) : entry?.disabledReason;
      const isPreviewOnly = typeof entry?.previewOnly === 'function' ? entry.previewOnly(args) : Boolean(entry?.previewOnly);
      const needsApproval = typeof entry?.requiresApproval === 'function' ? entry.requiresApproval(args) : Boolean(entry?.requiresApproval);
      if (disabledReason)
        return { block: true, reason: disabledReason, terminate: ++blockedDisabled > 1 };
      if (['search_web', 'search_images', 'read_webpage'].includes(toolCall.name) && ++researchCalls > 4)
        return { block: true, reason: '本轮检索已达上限。', terminate: true };
      if (['draw', 'revise_image_prompt', 'creation_plan', 'generate_image', 'generate_custom_workflow', 'propose_recipe_variants'].includes(toolCall.name)
        && (turn.needsSources?.() || assistantMessage.content.some((part) => part.type === 'toolCall' && ['search_web', 'search_images', 'read_webpage', 'search_loras', 'search_remote_loras'].includes(part.name))))
        return { block: true, reason: '请先查到本轮可用的公开资料，阅读结果后再设计配方。', terminate: ++blockedDesigns > 1 };
      if (isPreviewOnly && !denied && !signal?.aborted) return;
      if (entry && !denied && await approveAgentAction(turn.permissionMode, {
        label: entry.tool.label,
        scope: entry.scope,
        session: turn.sessionTitle,
        requiresApproval: needsApproval,
        alwaysAsk: entry.alwaysAsk,
        parameters: entry.approvalParameters ? entry.approvalParameters(args) : args,
        codingPreview: entry.codingApproval?.(args),
        generation: entry.generationApproval?.(args),
      }, signal)) return;
      denied = true;
      return { block: true, reason: agentApprovalDenied, terminate: true };
    },
    history,
    contextSummary,
    onText: turn.onText,
    onToolStep: turn.onToolStep,
    onTranscript: turn.onTranscript,
    onContextSummary: turn.onContextSummary,
    onContextUsage: turn.onContextUsage,
  });
}
