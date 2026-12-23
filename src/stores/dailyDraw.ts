import type { StudioState } from '@/stores/types';

export function localDrawDate() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function dailyDrawState({ projects, sessions, messages, shots }: Pick<StudioState, 'projects' | 'sessions' | 'messages' | 'shots'>, date: string) {
  const archived = new Set(projects.filter((project) => project.archived).map((project) => project.id));
  const sessionId = sessions.find((session) => session.dailyDrawDate === date && !archived.has(session.projectId))?.id;
  if (!sessionId) return { status: 'ready' as const };

  const steps = messages.flatMap((message) => message.sessionId === sessionId &&
    message.toolSteps?.some((step) => step.id === 'step_daily') ? message.toolSteps ?? [] : []);
  for (const step of steps) {
    const shotId = step.result?.artifactId;
    if (step.id === 'step_queue' && step.status === 'done' && shotId && shots.some((shot) => shot.id === shotId))
      return { sessionId, status: 'complete' as const, shotId };
  }
  if (steps.some((step) => step.status === 'running' && (step.id === 'step_daily' || step.id === 'step_queue')))
    return { sessionId, status: 'running' as const };
  return { sessionId, status: 'ready' as const };
}
