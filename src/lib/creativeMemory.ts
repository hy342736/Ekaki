import { aestheticInstructions } from '@/lib/aestheticMemory';
import { formatPinnedProjectInstructions } from '@/lib/projectContext';
import type { StudioState } from '@/stores/types';
import type { ChatMessage, ReferenceAttachment, ShotItem } from '@/types/studio';

export type ContextSource = 'history' | 'project' | 'summary' | 'preferences' | 'workflow' | 'system'
  | 'images' | 'outputs' | 'loras' | 'projectImages' | 'avoid' | `card:${string}`;

export const NEW_CREATION_EXCLUDED: ContextSource[] = ['history', 'summary', 'projectImages', 'loras'];
export const KEEP_SETTINGS_EXCLUDED: ContextSource[] = ['history', 'summary', 'projectImages', 'workflow'];
export const BLANK_SLATE_EXCLUDED: ContextSource[] = [
  'history', 'summary', 'projectImages', 'workflow', 'project', 'preferences', 'system', 'avoid', 'loras',
];

export function sessionHasPriorActivity(
  sessionId: string,
  messages: ChatMessage[],
  shots: ShotItem[],
): boolean {
  return (
    messages.some((message) => message.sessionId === sessionId && !message.id.startsWith('msg_carry_')) ||
    shots.some((shot) => shot.sessionId === sessionId)
  );
}

export function sessionHasDistillableContent(
  sessionId: string,
  messages: ChatMessage[],
  shots: ShotItem[],
): boolean {
  return (
    messages.some((message) => message.sessionId === sessionId && message.role === 'user') ||
    shots.some((shot) => shot.sessionId === sessionId && shot.status !== 'generating')
  );
}

export function imageSource(item: ReferenceAttachment) {
  return item.shotId && !item.revision ? 'projectImages' : 'images';
}

// topology.rs places the (potentially multiline) prompt previews before the final capabilities line.
export function withoutWorkflowPrompts(digest: string) {
  return digest.replace(/\n- 提示词：[\s\S]*?(?=\n- 能力：|$)/, '');
}

export function memorySections(
  state: Pick<StudioState, 'userPreferences' | 'visualProfile' | 'projects' | 'sessions' | 'avoidRules' | 'activeWorkflowTopology' | 'shots'> & { tasteMemories?: StudioState['tasteMemories'] },
  projectId: string | null,
  sessionId?: string,
  options?: { includeAesthetic?: boolean },
) {
  const includeAesthetic = options?.includeAesthetic ?? true;
  const { system_prompt, preferred_style, liked_elements } = state.userPreferences;
  const project = state.projects.find((item) => item.id === projectId);
  const session = sessionId ? state.sessions.find((item) => item.id === sessionId) : undefined;
  const carryOver = session?.carryOver;
  const effectivePinned = carryOver ?? project?.pinnedContext;
  const projectMemory = project?.memory;
  const summary = carryOver?.autoSummary?.trim();
  const pinnedSections = formatPinnedProjectInstructions(effectivePinned);
  const liveTopologyDigest =
    state.activeWorkflowTopology?.markdownDigest ??
    carryOver?.workflowTopologyDigest ??
    project?.pinnedContext?.workflowTopologyDigest;
  const globalAvoids = state.avoidRules.filter((rule) => rule.project_id === null).map((rule) => rule.text);
  const projectAvoids = state.avoidRules.filter((rule) => rule.project_id === projectId && projectId !== null).map((rule) => rule.text);
  return {
    project: [projectMemory && `[项目设定]\n${projectMemory}`, ...pinnedSections].filter(Boolean).join('\n'),
    summary: summary ? `[跨会话沉淀摘要]\n${summary}` : '',
    preferences: [
      preferred_style.trim() && `[常用画风]\n${preferred_style.trim()}`,
      liked_elements.trim() && `[长期喜好]\n${liked_elements.trim()}`,
      ...(includeAesthetic ? aestheticInstructions(state.shots, state.visualProfile, state.tasteMemories) : []),
    ].filter(Boolean).join('\n'),
    system: system_prompt.trim() && `[用户系统提示词]\n${system_prompt.trim()}`,
    avoid: [
      globalAvoids.length > 0 && `[全局雷区]\n${globalAvoids.join('\n')}`,
      projectAvoids.length > 0 && `[项目雷区]\n${projectAvoids.join('\n')}`,
    ].filter(Boolean).join('\n'),
    workflow: liveTopologyDigest ? `[当前工作流白盒透视]\n${withoutWorkflowPrompts(liveTopologyDigest)}` : '',
  };
}

export function creativeMemoryInstructions(
  state: StudioState,
  projectId: string | null,
  excluded: ContextSource[] = [],
  sessionId?: string,
  options?: { includeAesthetic?: boolean },
): string[] {
  const sections = Object.entries(memorySections(state, projectId, sessionId, options))
    .flatMap(([key, content]) => content && !excluded.some((source) => source === key) ? [content] : []);
  return sections.length ? [
    '本轮明确要求优先于项目设定，项目设定优先于长期偏好。仅在相关任务中使用以下创作记忆。',
    ...sections,
  ] : [];
}
