import type { ContextSource } from '@/lib/creativeMemory';
import type { CharacterCard, Composition, LoraSelection, PipelineMode } from '@/types/studio';

export type AutoCreationCount = number | 'continuous' | 'checklist';
export type AutoCreationMode = 'explore' | 'series' | 'checklist';
export type AutoCreationStatus = 'planning' | 'awaiting_confirmation' | 'running' | 'paused' | 'stopping' | 'stopped' | 'completed' | 'failed';
export type AutoCreationPlanItemStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface AutoCreationSettingsSnapshot {
  comfyEndpoint: string;
  workflowId: string;
  checkpoint: string;
  modelKind: 'checkpoint' | 'unet';
  profileId: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  pipelineMode: PipelineMode;
  composition?: Composition | null;
  autoLoras: boolean;
  selectedLoras: LoraSelection[];
  removedLoras: string[];
  excludedContext: ContextSource[];
  inheritedCardIds: string[];
  memoryInstructions?: string[];
  researchBrief?: string;
  recentRequests?: string[];
  cardSnapshot: Omit<CharacterCard, 'avatarUrl'>[];
}

export interface AutoCreationCreateOptions {
  workflowId?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  pipelineMode?: PipelineMode;
  composition?: Composition | null;
  requirePlan?: boolean;
  mode?: AutoCreationMode;
}

export interface AutoCreationPlanItem {
  id: string;
  title: string;
  promptDraft: string;
  dependsOnId?: string;
  fixedConstraints: string;
  variableNotes: string;
  status: AutoCreationPlanItemStatus;
  shotId?: string;
  error?: string;
}

export interface AutoCreationRun {
  id: string;
  projectId: string;
  sessionId: string;
  messageId: string;
  request: string;
  mode?: AutoCreationMode;
  count: AutoCreationCount;
  settings?: AutoCreationSettingsSnapshot;
  status: AutoCreationStatus;
  createdAt: string;
  completedCount: number;
  shotIds: string[];
  currentShotId?: string;
  currentPlanItemId?: string;
  error?: string;
  plan?: AutoCreationPlanItem[];
  planConfirmed?: boolean;
  pausedByRestart?: boolean;
}
