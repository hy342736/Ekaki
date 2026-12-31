import type { AgentMessage } from '@earendil-works/pi-agent-core';

export type NavSection =
  | 'workspace'
  | 'cards'
  | 'profiles'
  | 'loras'
  | 'trainer'
  | 'auto-tasks'
  | 'settings';

export type SessionTab = 'chat' | 'gallery' | 'trace';

export type AgentToolkitId = 'online' | 'workflow' | 'coding';

export interface Composition {
  second?: {
    model?: string;
    loras?: LoraSelection[];
    steps?: number;
    cfg?: number;
    sampler?: string;
    scheduler?: string;
    denoise: number;
  };
  upscale?: { scale: number; model?: string };
  upscaleLast: boolean;
}

export interface WorkflowTemplate {
  targetSize?: [number, number];
  composition?: Composition;
}

export type PipelineMode = 'single_pass' | 'two_stage_hires';

export interface WorkflowModelSlot {
  nodeId: string;
  kind: string;
  filename: string;
}

export interface WorkflowLoraSlot {
  nodeId: string;
  filename: string;
  modelWeight: number;
  clipWeight?: number;
}

export interface WorkflowStageDigest {
  stageIndex: number;
  nodeId: string;
  classType: string;
  title: string;
  baseModel?: string;
  sampler?: string;
  scheduler?: string;
  steps?: number;
  cfg?: number;
  denoise?: number;
  seed?: string;
  width?: number;
  height?: number;
  isRefinementOrHires: boolean;
}

export interface WorkflowPromptSlot {
  nodeId: string;
  title: string;
  role: 'positive' | 'negative' | 'text';
  preview: string;
}

export interface WorkflowNode {
  id: string;
  classType: string;
  inputs: [field: string, sourceId: string][];
  mode: number;
}

export interface WorkflowTopology {
  nodes: WorkflowNode[];
  subgraphs?: Record<string, string[]>;
  canvasWarning?: string;
  saved?: { outputId: string; bindings: import('@/lib/customWorkflows').WorkflowBindings };
  format: 'api' | 'ui' | 'png_api' | 'png_ui';
  title: string;
  nodeCount: number;
  baseModels: WorkflowModelSlot[];
  encodersAndVaes: Array<{ kind: string; filename: string }>;
  loras: WorkflowLoraSlot[];
  stages: WorkflowStageDigest[];
  capabilities: string[];
  promptSlots: WorkflowPromptSlot[];
  markdownDigest: string;
}

export interface RecipeProposalVariant {
  compiled?: Pick<RecipeData, 'profileLabel' | 'dialect' | 'injectedAvoidTerms'>;
  injectedTriggers?: string[];
  resolvedWorkflowId?: string;
  batchCount?: number;
  id: string;
  title: string;
  rationale: string;
  positive: string;
  character?: string;
  style?: string;
  negative?: string;
  loras: LoraSelection[];
  width: number;
  height: number;
  steps: number;
  cfg: number;
  composition?: Composition;
  pipelineMode: PipelineMode;
  finalSize?: boolean;
  hiresScale?: number;
  hiresDenoise?: number;
  supportsNegative?: boolean;
  modelId?: string;
  workflowId?: string;
  sourceRevision?: string;
  canChangePipeline?: boolean;
  canEditLoras?: boolean;
  editableFields?: import('@/lib/customWorkflows').WorkflowBindings;
}

export interface SessionCarryOverContext {
  sourceSessionId: string;
  sourceSessionTitle: string;
  distilledAt: string;
  workflowId?: string;
  workflowLabel?: string;
  workflowTopologyDigest?: string;
  checkpoint?: string;
  modelKind?: 'checkpoint' | 'unet';
  loras?: LoraSelection[];
  autoLoras?: boolean;
  composition?: Composition | null;
  pipelineMode?: PipelineMode;
  autoSummary?: string;
  referenceShotIds?: string[];
}

export interface ProjectPinnedContext {
  workflowId?: string;
  workflowLabel?: string;
  workflowTopologyDigest?: string;
  checkpoint?: string;
  modelKind?: 'checkpoint' | 'unet';
  loras?: LoraSelection[];
  composition?: Composition | null;
  pipelineMode?: PipelineMode;
  autoLoras?: boolean;
  loraPresets?: { name: string; modelId: string; loras: LoraSelection[] }[];
  dimensions?: { width: string; height: string };
  autoSummary?: string;
  referenceShotIds?: string[];
}

export type ShotStatus = 'neutral' | 'kept' | 'dropped' | 'generating';

export type OutputViewMode = 'asymmetric' | 'grid';

export type OutputFilter = 'all' | 'five_star' | 'kept' | 'generating';

export interface ReferenceAttachment {
  id: string;
  name: string;
  previewUrl: string;
  role: 'input' | 'composition' | 'character' | 'style';
  shotId?: string;
  revision?: boolean;
  persistedRefPath?: string;
  dataBase64?: string;
  mimeType?: string;
}

export interface ToolStep {
  id: string;
  name: string;
  label: string;
  status: 'running' | 'done' | 'error';
  durationMs?: number;
  summary?: string;
  detail?: string;
  result?: { taskId: string; artifactId: string };
}

export interface ProjectFolder {
  id: string;
  name: string;
  expanded: boolean;
  archived?: boolean;
  folderPath?: string;
  memory?: string;
  pinnedContext?: ProjectPinnedContext;
}

export interface StudioSession {
  id: string;
  projectId: string;
  title: string;
  updatedLabel: string;
  updatedAt?: number;
  dailyDrawDate?: string;
  distilledAt?: string;
  carryOver?: SessionCarryOverContext;
  loraMix?: {
    selectedLoras: LoraSelection[];
    autoLoras: boolean;
    removedLoras?: string[];
  };
  loadedToolkits?: AgentToolkitId[];
}

export interface CardLora {
  filename: string;
  default_weight: number;
  sha256?: string;
  autov2?: string;
  civitai_url?: string;
  base_family?: string;
}

export interface PortableCard {
  schema_version: '1.0';
  type: 'character' | 'style';
  id: string;
  name: string;
  trigger_word: string;
  appearance_tags: string[];
  negative_avoid: string[];
  loras: CardLora[];
  reference_images: string[];
  recommended_profile?: string;
  recommended_sampler?: string;
  recommended_cfg?: number;
}

export interface CharacterCard {
  id: string;
  kind: 'character' | 'style';
  name: string;
  triggerWord: string;
  avatarUrl: string;
  loraName: string;
  loraReady: boolean;
  defaultWeight: number;
  appearanceTags: string[];
  negativeAvoid: string[];
  recommendedProfile: string;
  portable?: PortableCard;
}

export interface IpAdapterReference {
  image: string;
  preset: string;
  weight: number;
}

export const LORA_CATEGORIES = ['character', 'style', 'lighting', 'other'] as const;
export type LoraCategory = typeof LORA_CATEGORIES[number];

export interface LoraSelection {
  triggers?: string[];
  reason?: string;
  locked?: boolean;
  filename: string;
  category: LoraCategory;
  weight: number;
  enabled: boolean;
  clipWeight?: number;
}

export interface RecipeData {
  id: string;
  profileLabel: string;
  dialect: 'tag_based' | 'natural_language';
  checkpoint?: string;
  modelKind?: 'checkpoint' | 'unet';
  clipName?: string;
  vaeName?: string;
  sampler: string;
  scheduler?: string;
  steps: number;
  cfg: number;
  width: number;
  height: number;
  loraName: string;
  loraWeight: number;
  loras?: LoraSelection[];
  ipAdapter?: IpAdapterReference;
  workflowName?: string;
  replacedFromCheckpoint?: string;
  checkpointReplacementReason?: 'missing' | 'requested';
  seed: number | string;
  positive: string;
  character?: string;
  style?: string;
  negative: string;
  supportsNegative?: boolean;
  injectedAvoidTerms?: string[];
  injectedTriggers?: string[];
  workflowJson?: string;
  composition?: Composition;
  template?: WorkflowTemplate;
  pipelineMode?: PipelineMode;
  finalSize?: boolean;
  hiresScale?: number;
  hiresDenoise?: number;
  canEditLoras?: boolean;
  refinement?: {
    mode: 'inpaint' | 'upscale';
    denoise: number;
    maskPath?: string;
  };
  customWorkflow?: {
    outputId: string;
    bindings: import('@/lib/customWorkflows').WorkflowBindings;
    changedFields: import('@/lib/customWorkflows').WorkflowField[];
  };
}

export interface RecipePreset {
  id: string;
  projectId: string;
  name: string;
  recipe: RecipeData;
}

export const AESTHETIC_AXES = ['画风', '构图', '光影', '色彩', '质感'] as const;
export const SHOT_LIKES = ['角色', ...AESTHETIC_AXES] as const;
export const SHOT_ISSUES = [...AESTHETIC_AXES, '局部瑕疵'] as const;
export type ShotLike = typeof SHOT_LIKES[number];

export interface ShotItem {
  rating?: 1 | 2 | 3 | 4 | 5;
  ratingSeq?: number;
  createdAt?: string;
  note?: string;
  likedAs?: ShotLike[];
  issues?: (typeof SHOT_ISSUES[number])[];
  concept?: import('@/types/taste').ShotConcept;
  slotSource?: Partial<Record<import('@/types/taste').FeatureKey, import('@/types/taste').SlotSourceKind>>;
  injectedRuleIds?: string[];
  heldOutRuleIds?: string[];
  loraMutation?: import('@/types/taste').LoraMutationMeta;
  id: string;
  sessionId: string;
  messageId?: string;
  proposalId?: string;
  sourceShotId?: string;
  promptId?: string;
  cancelRequested?: boolean;
  comfyEndpoint?: string;
  round: number;
  title: string;
  imageUrl: string;
  output?: { filename: string; subfolder: string; source?: 'image-api' };
  modelShort: string;
  seed?: number | string;
  width: number;
  height: number;
  durationSec: number;
  status: ShotStatus;
  recipeId?: string;
  recipe?: RecipeData;
  imageRequest?: ImageRequest;
  samplingStep?: number;
  totalSteps?: number;
}

export interface ImageRequest {
  serviceId: string;
  serviceName: string;
  model: string;
  prompt: string;
}

export interface DocumentAttachment {
  id: string;
  name: string;
  sizeBytes: number;
  lineCount: number;
  localPath?: string;
  content: string;
  truncated?: boolean;
  previewTitle?: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  webSources?: { title: string; url: string }[];
  agentRun?: {
    serviceId: string;
    providerName: string;
    modelId: string;
    references?: string;
    cardIds?: string[];
    contextUsage?: ContextUsage;
    transcript?: AgentMessage[];
    contextSummary?: StudioContextSummary;
  };
  toolSteps?: ToolStep[];
  shotIds?: string[];
  attachments?: ReferenceAttachment[];
  documents?: DocumentAttachment[];
  /** Visual context of this reply, available only while the workspace is open. */
  contextImages?: ReferenceAttachment[];
  meta?: {
    model?: string;
    dialect?: string;
    durationSec?: number;
    steps?: number;
  };
  isError?: boolean;
  proposals?: RecipeProposalVariant[];
  retryDraft?: {
    images?: Pick<ReferenceAttachment, 'id' | 'role'>[];
    documents?: DocumentAttachment[];
    intent?: 'plan' | 'generate';
    prompt: string;
    direct?: boolean;
    generationOverrides?: import('@/lib/generationOverrides').GenerationOverrides;
  };
  recipe?: RecipeData;
  recipeExpanded?: boolean;
  planRunId?: string;
  timestamp: string;
}

export interface ContextUsage {
  estimatedTokens: number;
  inputBudget: number;
  threshold: number;
}

export interface StudioContextSummary {
  beforeMessageId: string;
  text: string;
  timestamp: number;
}

interface NamedDialectProfile {
  id: string;
  name: string;
  syntax: 'tag_based' | 'natural_language';
  file: string;
  sampler: string;
  steps: number;
  cfg: number;
  summary: string;
}

export type DialectProfileSummary = NamedDialectProfile | {
  id: 'auto';
  name: string;
  syntax: 'auto';
  summary: string;
};

export interface TasteMemoryEntry {
  id: string;
  recordedAt: string;
  ratingSeq?: number;
  baseFamily?: import('@/types/taste').CheckpointFamily;
  axesMode?: 'unselected_global' | 'explicit_subset';
  note?: string;
  deleteReason?: 'triage_delete' | 'cleanup' | 'discard';
  intended?: Partial<Record<import('@/types/taste').FeatureKey, string>>;
  renderedTags?: Partial<Record<import('@/types/taste').FeatureKey, string>>;
  thumbPath?: string;
  slotSource?: Partial<Record<import('@/types/taste').FeatureKey, import('@/types/taste').SlotSourceKind>>;
  injectedRuleIds?: string[];
  heldOutRuleIds?: string[];
  status: Exclude<ShotStatus, 'generating'>;
  rating?: 1 | 2 | 3 | 4 | 5;
  likedAs?: ShotLike[];
  issues?: (typeof SHOT_ISSUES[number])[];
  width: number;
  height: number;
  comfyEndpoint?: string;
  checkpoint?: string;
  modelKind?: 'checkpoint' | 'unet';
  stylePrompt?: string;
  positiveSnippet?: string;
  injectedTriggers?: string[];
  loras?: Array<Pick<LoraSelection, 'filename' | 'weight' | 'clipWeight' | 'category' | 'enabled'>>;
  secondPass?: boolean;
  source?: 'comfy' | 'image-api';
}
