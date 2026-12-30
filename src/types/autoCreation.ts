import type { ContextSource } from '@/lib/creativeMemory';
import type { CharacterCard, Composition, DocumentAttachment, LoraSelection, PipelineMode, ReferenceAttachment } from '@/types/studio';
import type { ShotConcept, SlotSourceKind, FeatureKey } from '@/types/taste';

export interface MicroBatchSeed {
  slotIndex: number;
  allocatedSlots: Partial<Record<FeatureKey, string>>;
  slotSource: Partial<Record<FeatureKey, SlotSourceKind>>;
  scene: string;
  action: string;
  props: string[];
  mood: string;
  hook: string;
  diffFrom: string;
}

export interface SeriesBibleAct {
  index: number;
  name: string;
  beat: string;
  location: string;
  cameraAngle: string;
  shotSize: string;
  timeOfDay: string;
  mood?: string;
}

export interface SeriesBible {
  title: string;
  worldSetting: string;
  characterAnchor: string;
  outfitAnchor: string;
  palette: string;
  lightingFamily: string;
  medium: string;
  motif?: string;
  worldGuardrails?: string[];
  locations: string[];
  acts: SeriesBibleAct[];
  lockedLoras?: Array<{ filename: string; weight: number }>;
}

export interface AutoCreationLedgerEntry {
  shotId: string;
  index: number;
  concept: ShotConcept;
}

export type AutoCreationCount = number | 'continuous' | 'checklist';
export type AutoCreationMode = 'explore' | 'series' | 'checklist';
export type AutoCreationStatus = 'planning' | 'awaiting_confirmation' | 'running' | 'paused' | 'stopping' | 'stopped' | 'completed' | 'failed' | 'superseded';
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
  referenceBrief?: string;
  crossSessionAvoids?: string[];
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
  checklistFile?: DocumentAttachment;
  attachments?: ReferenceAttachment[];
}

export interface AutoCreationPlanItem {
  id: string;
  title: string;
  promptDraft: string;
  dependsOnId?: string;
  fixedConstraints: string;
  variableNotes: string;
  status: AutoCreationPlanItemStatus;
  userEdited?: boolean;
  shotId?: string;
  error?: string;
}

export interface AutoCreationRun {
  id: string;
  projectId: string;
  sessionId: string;
  messageId: string;
  messageIds?: string[];
  userMessageIds?: string[];
  adjustmentCount?: number;
  origin?: 'composer' | 'chat';
  revision?: number;
  request: string;
  checklistFile?: DocumentAttachment;
  mode?: AutoCreationMode;
  count: AutoCreationCount;
  settings?: AutoCreationSettingsSnapshot;
  status: AutoCreationStatus;
  createdAt: string;
  completedCount: number;
  shotIds: string[];
  conceptLedger?: AutoCreationLedgerEntry[];
  seriesBible?: SeriesBible;
  microBatchSeeds?: MicroBatchSeed[];
  activeBatchIndex?: number;
  currentShotId?: string;
  currentPlanItemId?: string;
  error?: string;
  plan?: AutoCreationPlanItem[];
  planConfirmed?: boolean;
  pausedByRestart?: boolean;
}
