import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import type { ImageContent } from '@earendil-works/pi-ai';
import { agentApprovalDenied, approveAgentAction, type AgentAction, type AgentPermissionMode } from '@/lib/agentPermissions';
import type { PlannerReasoning } from '@/lib/llmReasoning';
import { conversationHistory } from '@/lib/conversationHistory';
import { runStudioAgent } from '@/lib/studioAgent';
import { getLlmSettings, type LlmSettings } from '@/lib/tauri-ipc';
import type { ChatMessage, ContextUsage, StudioContextSummary, ToolStep } from '@/types/studio';

export interface AgentCapability {
  instructions: string;
  turnContext?: string;
  requiredTool?: string;
  tools: {
    tool: AgentTool;
    scope: string;
    requiresApproval: boolean;
    alwaysAsk?: boolean;
    previewOnly?: boolean;
    disabledReason?: string;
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
  const tools = modules.flatMap((capability) => capability.tools)
    .sort((a, b) => a.tool.name.localeCompare(b.tool.name));
  const toolsByName = new Map(tools.map((entry) => [entry.tool.name, entry]));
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
    tools: tools.map(({ tool }) => tool),
    requiredTool: modules.find((capability) => capability.requiredTool)?.requiredTool,
    beforeToolCall: async ({ toolCall, args, assistantMessage }, signal) => {
      const entry = toolsByName.get(toolCall.name);
      if (entry?.disabledReason)
        return { block: true, reason: entry.disabledReason, terminate: ++blockedDisabled > 1 };
      if (['search_web', 'search_images', 'read_webpage'].includes(toolCall.name) && ++researchCalls > 4)
        return { block: true, reason: '本轮检索已达上限。', terminate: true };
      if (['generate_image', 'generate_custom_workflow', 'revise_image_prompt', 'propose_recipe_variants'].includes(toolCall.name)
        && (turn.needsSources?.() || assistantMessage.content.some((part) => part.type === 'toolCall' && ['search_web', 'search_images', 'read_webpage', 'search_remote_loras'].includes(part.name))))
        return { block: true, reason: '请先查到本轮可用的公开资料，阅读结果后再设计配方。', terminate: ++blockedDesigns > 1 };
      if (entry?.previewOnly && !denied && !signal?.aborted) return;
      if (entry && !denied && await approveAgentAction(turn.permissionMode, {
        label: entry.tool.label,
        scope: entry.scope,
        session: turn.sessionTitle,
        requiresApproval: entry.requiresApproval,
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
