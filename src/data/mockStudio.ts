import type { ProjectFolder, StudioSession } from '@/types/studio';

export const INITIAL_PROJECTS: ProjectFolder[] = [
  { id: 'proj_default', name: '默认工作区', expanded: true },
];

export const INITIAL_SESSIONS: StudioSession[] = [
  {
    id: 'sess_01',
    projectId: 'proj_default',
    title: '新创作会话',
    updatedLabel: '刚刚',
  },
];
