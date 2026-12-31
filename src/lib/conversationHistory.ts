import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ChatMessage } from '@/types/studio';

export function historyText(message: AgentMessage) {
  if (typeof message.content === 'string') return message.content;
  return message.content.flatMap((part) => {
    if (part.type === 'text') return [part.text];
    if (part.type === 'toolCall') return [`${part.name} ${JSON.stringify(part.arguments)}`];
    return [];
  }).join('\n');
}

export function previousImages(messages: ChatMessage[], sessionId: string) {
  const reply = [...messages].reverse().find((message) =>
    message.sessionId === sessionId && message.role === 'assistant' && !incomplete(message) && message.agentRun,
  );
  return reply?.contextImages ?? [];
}

export function conversationHistory(sessionMessages: ChatMessage[], model: string) {
  const newestFirst = [...sessionMessages].reverse();
  const contextSummary = newestFirst.find((message) => message.agentRun?.contextSummary)?.agentRun?.contextSummary;
  const start = contextSummary
    ? sessionMessages.findIndex((message) => message.id === contextSummary.beforeMessageId)
    : -1;
  const history: { id: string; messages: AgentMessage[] }[] = [];
  for (let i = Math.max(0, start); i < sessionMessages.length; i++) {
    const message = sessionMessages[i];
    if (message.role === 'user') {
      const reply = sessionMessages[i + 1];
      if (!message.content.trim() || (reply?.role === 'assistant' && incomplete(reply))) continue;
      const references = reply?.agentRun?.references;
      const messages: AgentMessage[] = [{ role: 'user', content: message.content, timestamp: 0 }];
      if (references) messages.push({ role: 'user', content: `[当时的参考图] ${references}`, timestamp: 0 });
      if (message.documents?.length) {
        const docSummary = message.documents
          .map((doc) => `${doc.name}（${doc.lineCount} 行${doc.localPath ? ` · 路径：${doc.localPath}` : ''}）`)
          .join('；');
        messages.push({ role: 'user', content: `[当时附带的文件] ${docSummary}`, timestamp: 0 });
      }
      history.push({ id: message.id, messages });
      continue;
    }
    if (incomplete(message) || message.id.startsWith('msg_carry_')) continue;

    // A transcript can include steering from the workbench. Only replay the user's original message above.
    const transcript = message.agentRun?.transcript?.filter((entry) => entry.role !== 'user').map<AgentMessage>((entry) => {
      if (entry.role === 'toolResult' && ['search_web', 'read_webpage', 'search_images'].includes(entry.toolName)) {
        return { ...entry, content: [{ type: 'text', text: '网页摘录已省略，见当时的答复。' }] };
      }
      if (entry.role === 'toolResult' && ['read_local_file', 'search_local_files', 'list_local_dir', 'run_local_command', 'read_local', 'search_local', 'run_command'].includes(entry.toolName)) {
        return { ...entry, content: [{ type: 'text', text: '历史本机文件/命令输出已省略，按需重新读取或执行。' }] };
      }
      // Inventory and gallery results contain ratings that may have changed or been disabled.
      if (entry.role === 'toolResult' && !entry.isError) {
        const text = entry.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
        const isLoraInventory = entry.toolName === 'list_compatible_loras' ||
          (entry.toolName === 'list_resources' &&
            ['"kept_runs"', '"rated_mixes"', '"preferred_style_mixes"'].some((key) => text.includes(key)));
        if (isLoraInventory) {
          return { ...entry, content: [{ type: 'text', text: '历史 LoRA 清单已省略，按需重新查询当前清单与评分。' }] };
        }
      }
      if (entry.role === 'toolResult' && !entry.isError &&
        ['list_session_images', 'find_images'].includes(entry.toolName)) {
        return { ...entry, content: entry.content.map((part) => {
          if (part.type !== 'text') return part;
          try {
            const parsed = JSON.parse(part.text);
            if (!Array.isArray(parsed)) return part;
            return { ...part, text: JSON.stringify(parsed, ['artifactId', 'title', 'round']) };
          } catch {
            return part;
          }
        }) };
      }
      // Older inspections included the template's prompts. Keep the tool call/result pair intact.
      if (entry.role === 'toolResult' && !entry.isError &&
        ['inspect_custom_workflow', 'inspect_local_workflow', 'explain_workflow_topology', 'inspect_workflow', 'read_workflow_json'].includes(entry.toolName)) {
        return { ...entry, content: [{ type: 'text', text: '上次工作流检查结果已省略，按需重新读取。' }] };
      }
      return entry;
    });
    if (transcript?.length) {
      history.push({ id: message.id, messages: transcript });
      continue;
    }
    const artifacts = message.shotIds ?? [];
    const content = message.webSources && !message.agentRun
      ? `已返回 ${message.webSources.length} 条网页来源，原始摘录已省略。`
      : message.content;
    const text = [content, artifacts.length && `本轮图片引用：${artifacts.join('、')}`]
      .filter(Boolean).join('\n');
    if (!text.trim()) continue;
    history.push({ id: message.id, messages: [toAssistantMessage(text, message.agentRun?.modelId ?? model)] });
  }

  const latestTask = newestFirst.find((message) =>
    message.toolSteps?.some((step) => step.id === 'step_queue'),
  )?.toolSteps?.find((step) => step.id === 'step_queue');
  const taskUpdate = latestTask?.status === 'done' && latestTask.result
    ? `最近的生图任务已完成。任务 ID ${latestTask.result.taskId}，图片引用 ${latestTask.result.artifactId}。`
    : latestTask?.status === 'error' ? `最近的生图任务失败：${latestTask.detail ?? latestTask.summary ?? '未返回错误详情'}` : '';
  return { history, taskUpdate, contextSummary: start >= 0 ? contextSummary : undefined };
}

function incomplete(message: ChatMessage) {
  return message.isError || message.toolSteps?.some((step) => step.id === 'step_agent' && step.status === 'running');
}

function toAssistantMessage(text: string, model: string): AgentMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'openai-compatible',
    model,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 0,
  };
}
