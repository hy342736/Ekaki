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
  tools: { tool: AgentTool; scope: string; requiresApproval: boolean; previewOnly?: boolean; generationApproval?: (args: unknown) => AgentAction['generation'] }[];
}

interface AgentTurn {
  sessionId: string;
  sessionTitle: string;
  userMessageId: string;
  permissionMode: AgentPermissionMode;
  prompt: string;
  images?: ImageContent[];
  attachmentSummary?: string;
  signal?: AbortSignal;
  userSystemPrompt?: string;
  memoryInstructions: string[];
  messages: ChatMessage[];
  reasoning: Partial<Record<string, PlannerReasoning>>;
  capabilities: (compiler: LlmSettings | null) => AgentCapability[];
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
  const modules = turn.capabilities(await getLlmSettings('compiler'));
  const tools = modules.flatMap((capability) => capability.tools)
    .sort((a, b) => a.tool.name.localeCompare(b.tool.name));
  const toolsByName = new Map(tools.map((entry) => [entry.tool.name, entry]));
  let denied = false;
  const sessionMessages = turn.messages.filter((message) => message.sessionId === turn.sessionId);
  const { history, contextSummary, taskUpdate } = conversationHistory(sessionMessages, route.config.model);
  // Keep variable project data and live workflow state after the replayable conversation.
  const turnContext = [
    ...turn.memoryInstructions,
    ...modules.map((capability) => capability.turnContext),
    turn.attachmentSummary && `本轮参考图：${turn.attachmentSummary}`,
    taskUpdate,
  ].filter(Boolean).join('\n');
  const prompt = turnContext ? `${turn.prompt}\n\n[本轮工作台状态]\n${turnContext}` : turn.prompt;
  turn.onModel({
    serviceId: route.id, providerName: route.name, modelId: route.config.model,
    references: turn.attachmentSummary,
  });

  return runStudioAgent({
    route,
    sessionId: turn.sessionId,
    reasoning: turn.reasoning[route.id],
    prompt,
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
    beforeToolCall: async ({ toolCall, args }, signal) => {
      const entry = toolsByName.get(toolCall.name);
      if (entry?.previewOnly && !denied && !signal?.aborted) return;
      if (entry && !denied && await approveAgentAction(turn.permissionMode, {
        label: entry.tool.label,
        scope: entry.scope,
        session: turn.sessionTitle,
        requiresApproval: entry.requiresApproval,
        parameters: args,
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
