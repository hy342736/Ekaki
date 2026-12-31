import type { ContextSource } from '@/lib/creativeMemory';
import type { AutoCreationCount, AutoCreationCreateOptions, AutoCreationPlanItem, AutoCreationRun, AutoCreationSettingsSnapshot } from '@/types/autoCreation';
import type { StateCreator } from 'zustand';
import type { DownloadTask } from '@/lib/modelHubApi';
import type { AgentPermissionMode } from '@/lib/agentPermissions';
import type { GenerationDraft, GenerationOverrides } from '@/lib/generationOverrides';
import type { PlannerReasoning } from '@/lib/llmReasoning';
import type {
  AvoidRule,
  CivitaiResourceKind,
  ComfyCompletedEvent,
  ComfyEnvironment,
  ComfyErrorEvent,
  ComfyPreviewEvent,
  ComfyProgressEvent,
  NetworkSettings,
  SetupState,
  UserPreferences,
} from '@/lib/tauri-ipc';
import type {
  AgentToolkitId,
  CharacterCard,
  ChatMessage,
  DocumentAttachment,
  ImageRequest,
  LoraSelection,
  NavSection,
  OutputFilter,
  OutputViewMode,
  PipelineMode,
  PortableCard,
  ProjectFolder,
  ProjectPinnedContext,
  RecipeData,
  RecipePreset,
  RecipeProposalVariant,
  ReferenceAttachment,
  TasteMemoryEntry,
  SessionTab,
  ShotItem,
  ShotLike,
  StudioSession,
  WorkflowTopology,
} from '@/types/studio';

export interface ToastNotice {
  id: number;
  text: string;
  tone: 'info' | 'keep' | 'warn';
  action?: {
    label: string;
    onClick: () => void;
  };
}

export type QueuedGeneration = { promptId: string; shotId: string };
export interface InpaintSuggestion {
  region: 'remove' | 'hand' | 'hand-detail' | 'face' | 'eyes' | 'other';
  detail: string;
  denoise?: number;
}
export type GenerationResult = QueuedGeneration | { error: string };

export type SettingsAnchor =
  | 'comfy'
  | 'network'
  | 'llm'
  | 'image-api'
  | 'memory'
  | 'about';

export type ModelHubTab = 'kits' | 'civitai' | 'hf' | 'url';

export interface ModelHubLaunchRequest {
  tab?: ModelHubTab;
  query?: string;
  kind?: CivitaiResourceKind;
}

export interface UiSlice {
  leftSidebarCollapsed: boolean;
  navSection: NavSection;
  sessionTab: SessionTab;
  galleryRunId?: string;
  comfyDrawerOpen: boolean;
  toast: ToastNotice | null;
  overlayCount: number;
  setupOverlayOpen: boolean;
  comfyInstallerOpen: boolean;
  modelHubLaunch: ModelHubLaunchRequest | null;
  settingsAnchor: SettingsAnchor | null;
  settingsOutputEndpoint: string | null;
  activeDownloads: DownloadTask[];

  toggleLeftSidebar: () => void;
  setNavSection: (section: NavSection) => void;
  setSessionTab: (tab: SessionTab, galleryRunId?: string) => void;
  toggleComfyDrawer: () => void;
  setComfyDrawerOpen: (open: boolean) => void;
  showToast: (
    text: string,
    tone?: ToastNotice['tone'],
    action?: ToastNotice['action'],
  ) => void;
  dismissToast: () => void;
  pushOverlay: () => void;
  popOverlay: () => void;
  setSetupOverlayOpen: (open: boolean) => void;
  setComfyInstallerOpen: (open: boolean) => void;
  openModelHub: (req?: ModelHubLaunchRequest) => void;
  consumeModelHubLaunch: () => void;
  setSettingsAnchor: (anchor: SettingsAnchor | null) => void;
  openSettingsAt: (anchor: SettingsAnchor, outputEndpoint?: string) => void;
  setActiveDownloads: (tasks: DownloadTask[]) => void;
  upsertDownloadTask: (task: DownloadTask) => void;
}

export interface HardwareSlice {
  comfyEndpoint: string;
  comfyInstallPath: string;
  detectedComfyPaths: string[];
  comfyConnected: boolean;
  comfyManagedByEkaki: boolean;
  comfyLaunching: boolean;
  comfyVersion: string | null;
  comfyEnv: ComfyEnvironment | null;
  envInspecting: boolean;
  gpuName: string | null;
  vramUsedGb: number | null;
  vramTotalGb: number | null;

  setComfyEndpoint: (url: string) => void;
  setComfyInstallPath: (path: string) => void;
  initLocalComfyDiscovery: () => Promise<void>;
  pollHardwareAndComfy: () => Promise<void>;
  refreshComfyEnvironment: () => Promise<ComfyEnvironment | null>;
  scanComfyPaths: () => Promise<string[]>;
  launchLocalComfy: () => Promise<void>;
  freeComfyMemory: () => Promise<void>;
}

export interface SettingsSlice {
  selectedCheckpoint: string;
  selectedComfyWorkflow: string;
  selectedLoras: LoraSelection[];
  autoLoras: boolean;
  setLoraMix: (loras: LoraSelection[], auto: boolean, removed?: string[]) => void;
  updateProjectSettings: (patch: Pick<ProjectPinnedContext, 'loras' | 'autoLoras' | 'dimensions' | 'loraPresets' | 'composition' | 'pipelineMode' | 'checkpoint' | 'modelKind'>) => void;
  selectedModelKind: 'checkpoint' | 'unet';
  selectedClip: string;
  selectedVae: string;
  llmReasoning: Partial<Record<string, PlannerReasoning>>;
  agentPermissionMode: AgentPermissionMode;
  composition?: ProjectPinnedContext['composition'];
  setComposition: (plan: ProjectPinnedContext['composition']) => void;
  pipelineMode: PipelineMode | undefined;
  activeProfileId: string;
  characters: CharacterCard[];
  activeCharacterId: string | null;

  networkSettings: NetworkSettings;
  userPreferences: UserPreferences;
  visualProfile?: string;
  visualProfileUpdatedAt?: string;
  visualProfileRatedCount?: number;
  ratingSeqCounter: number;
  aestheticGenome?: import('@/types/taste').AestheticGenome;
  aestheticGenomeHistory: import('@/types/taste').AestheticGenome[];
  tasteMemories: TasteMemoryEntry[];
  avoidRules: AvoidRule[];
  setupState: SetupState;

  setAestheticGenome: (genome: import('@/types/taste').AestheticGenome, reason?: string) => void;
  applyGenomeDiffOps: (ops: import('@/types/taste').GenomeDiffOp[], baseFamily: import('@/types/taste').CheckpointFamily) => void;
  updateGenomeRuleStatus: (ruleId: string, status: import('@/types/taste').GenomeRuleStatus) => void;
  rollbackAestheticGenome: (genomeVersion: number) => void;
  deleteGenomeRule: (ruleId: string) => void;

  setSelectedCheckpoint: (checkpoint: string) => void;
  setSelectedComfyWorkflow: (workflow: string, template?: RecipeData['template']) => void;
  setSelectedModel: (model: string, kind: 'checkpoint' | 'unet') => void;
  setSelectedClip: (clip: string) => void;
  setSelectedVae: (vae: string) => void;
  setLlmReasoning: (serviceId: string, level: PlannerReasoning) => void;
  setAgentPermissionMode: (mode: AgentPermissionMode) => void;
  setPipelineMode: (mode: PipelineMode | undefined) => void;
  setActiveProfileId: (id: string) => void;
  setActiveCharacter: (id: string | null) => void;
  deleteCard: (id: string) => Promise<void>;
  saveCardFromShot: (shotId: string, card: PortableCard) => Promise<CharacterCard | null>;
  setNetworkSettings: (settings: NetworkSettings) => void;
  setUserPreferences: (preferences: UserPreferences) => void;
  setAvoidRules: (rules: AvoidRule[]) => void;
  clearTasteMemories: () => void;
  setSetupStateLocal: (state: SetupState) => void;
}

export interface GallerySlice {
  shots: ShotItem[];
  heroShotId: string | null;
  lightboxShotId: string | null;
  outputView: OutputViewMode;
  outputFilter: OutputFilter;
  inpaintShotId: string | null;
  inpaintSuggestion?: InpaintSuggestion;
  shotRetryNonces: Record<string, number>;

  generateFromRecipe: (
    recipe: RecipeData,
    title?: string,
    messageId?: string,
    sourceShotId?: string,
    singleImage?: boolean,
    refinement?: import('@/lib/tauri-ipc').RefinementOperation,
    signal?: AbortSignal,
    proposalId?: string,
  ) => Promise<GenerationResult>;
  interruptGeneration: (shotId: string) => Promise<void>;
  recoverQueuedComfyJobs: () => Promise<void>;
  handleComfyProgress: (ev: ComfyProgressEvent) => void;
  handleComfyPreview: (ev: ComfyPreviewEvent) => void;
  handleComfyCompleted: (ev: ComfyCompletedEvent) => void;
  handleComfyError: (ev: ComfyErrorEvent) => void;
  promoteToHero: (id: string) => void;
  openLightbox: (id: string) => void;
  closeLightbox: () => void;
  setOutputView: (view: OutputViewMode) => void;
  setOutputFilter: (filter: OutputFilter) => void;
  rateShot: (id: string, rating: ShotItem['rating']) => void;
  setShotNote: (id: string, note: string) => void;
  toggleShotFeedback: (id: string, option: ShotLike | '局部瑕疵') => void;
  toggleKeepShot: (id: string) => void;
  toggleDropShot: (id: string) => void;
  rerollShot: (id: string) => void;
  openInpaint: (id: string, suggestion?: InpaintSuggestion) => void;
  closeInpaint: () => void;
  submitInpaint: (shotId: string, prompt: string, maskPng: string, denoise?: number, workflow?: string | Omit<RecipeData, 'id'>, options?: import('@/lib/tauri-ipc').InpaintOptions) => Promise<GenerationResult>;
  upscaleShot: (shotId: string, denoise?: number) => Promise<GenerationResult>;
  removeShots: (ids: string[], options?: { deleteLocalFiles?: boolean; reason?: 'triage_delete' | 'cleanup' }) => Promise<void>;
  retryShotImage: (shotId: string) => void;
  bumpEndpointShotsReload: (endpoint: string) => void;
}

export interface ChatSlice {
  projects: ProjectFolder[];
  sessions: StudioSession[];
  activeSessionId: string;
  recipePresets: RecipePreset[];
  draftAttachments: ReferenceAttachment[];
  draftDocuments: DocumentAttachment[];
  addDraftDocument: (file: File, options?: { replace?: boolean }) => Promise<DocumentAttachment | null>;
  removeDraftDocument: (id: string) => void;
  clearDraftDocuments: () => void;
  excludedContext: ContextSource[];
  inheritedCardIds: string[];
  setExcludedContext: (sources: ContextSource[], inheritedCardIds?: string[]) => void;
  sendMode: 'agent' | 'comfy';
  setSendMode: (mode: ChatSlice['sendMode']) => void;
  composerDraft: string;
  removedLoras: string[];
  freshMix?: Pick<SettingsSlice, 'selectedLoras' | 'autoLoras'>;
  composerOverridesDraft: GenerationDraft;
  inactiveComposerDrafts: Map<string, Pick<ChatSlice, 'composerDraft' | 'freshMix' | 'removedLoras' | 'composerOverridesDraft' | 'draftAttachments' | 'draftDocuments' | 'excludedContext' | 'inheritedCardIds'>>;
  sentAttachmentsByMessage: Map<string, ReferenceAttachment[]>;
  agentControllers: Map<string, AbortController>;
  messages: ChatMessage[];
  activeWorkflowTopology: WorkflowTopology | null;
  topologyLoading: boolean;

  createProject: (name: string, folderPath?: string) => void;
  renameProject: (projectId: string, name: string) => void;
  setProjectMemory: (projectId: string, memory: string) => void;
  setProjectArchived: (projectId: string, archived: boolean) => void;
  deleteProject: (projectId: string) => boolean;
  toggleProjectExpanded: (projectId: string) => void;
  createNewSession: (projectId?: string, dailyDrawDate?: string) => void;
  createCarryOverSession: (sourceSessionId?: string) => void;
  selectSession: (sessionId: string) => void;
  renameSession: (sessionId: string, title: string) => void;
  moveSession: (sessionId: string, projectId: string) => void;
  deleteSession: (sessionId: string) => void;
  markSessionToolkitLoaded: (sessionId: string, kit: AgentToolkitId) => boolean;

  refreshActiveWorkflowTopology: (silent?: boolean) => Promise<WorkflowTopology | null>;
  inspectWorkflowFromFile: (name: string, json: string) => Promise<WorkflowTopology | null>;

  continueFromShot: (shot: ShotItem) => void;
  addDraftAttachment: (file: File, role?: ReferenceAttachment['role']) => Promise<void>;
  removeDraftAttachment: (id: string) => void;
  setDraftAttachmentRole: (id: string, role: ReferenceAttachment['role']) => void;
  setComposerDraft: (draft: string) => void;
  appendComposerDraft: (snippet: string) => void;
  setComposerOverridesDraft: (draft: GenerationDraft) => void;
  restoreMessageToComposer: (messageId: string) => void;
  retryFailedMessage: (messageId: string) => void;
  abortAgentTurn: () => void;

  updateRecipeField: <K extends keyof RecipeData>(
    messageId: string,
    key: K,
    value: RecipeData[K],
  ) => void;
  rerunFromRecipe: (messageId: string) => void;
  runProposalVariant: (messageId: string, variant: RecipeProposalVariant, signal?: AbortSignal) => Promise<GenerationResult>;
  runAllProposalVariants: (messageId: string, variants: RecipeProposalVariant[]) => Promise<void>;
  saveRecipePreset: (messageId: string, name: string) => void;
  addRecipePreset: (projectId: string, recipe: RecipeData, name: string) => void;
  loadRecipePreset: (id: string) => void;
  removeRecipePreset: (id: string) => void;
  syncWorkflowToRecipe: (file?: File) => Promise<void>;
  sendChatPrompt: (
    text: string,
    options?: SendChatOptions,
  ) => Promise<GenerationResult | void> | void | false;
  sendImagePrompt: (request: ImageRequest, sessionId?: string) => void;
  generateFirstImage: () => Promise<GenerationResult>;
  drawDailyImage: () => void;
}

export interface AutoCreationSlice {
  autoCreationOpen: boolean;
  setAutoCreationOpen: (open: boolean) => void;
  autoCreationRuns: AutoCreationRun[];
  deleteAutoCreationRun: (runId: string) => void;
  createAutoCreation: (request: string, count: AutoCreationCount, options?: AutoCreationCreateOptions) => Promise<void>;
  updateAutoCreationRun: (runId: string, patch: { request?: string; settings?: Partial<AutoCreationSettingsSnapshot> }) => void;
  pauseAutoCreation: (runId: string) => void;
  resumeAutoCreation: (runId: string) => Promise<void>;
  stopAutoCreation: (runId: string) => Promise<void>;
  updateAutoCreationPlan: (runId: string, items: AutoCreationPlanItem[]) => void;
  confirmAutoCreationPlan: (runId: string, expectedRevision?: number) => boolean;
  draftChatCreationPlan: (params: {
    sessionId: string;
    projectId: string;
    assistantMessageId: string;
    brief: string;
    checklistFile?: import('@/types/studio').DocumentAttachment;
    count?: number;
  }) => Promise<{ ok: true; runId: string; revision: number; items: AutoCreationPlanItem[] } | { ok: false; error: string }>;
  reviseChatCreationPlan: (params: {
    sessionId: string;
    runId?: string;
    baseRevision?: number;
    sharedConstraints?: string;
    patch?: Array<
      | { op: 'update'; key: string; set: { title?: string; promptDraft?: string; fixedConstraints?: string; variableNotes?: string; dependsOnId?: string | null } }
      | { op: 'insert'; after?: string | null; title: string; promptDraft: string; fixedConstraints?: string; variableNotes?: string }
      | { op: 'remove'; key: string }
      | { op: 'move'; key: string; after?: string | null }
    >;
  }) => { ok: true; runId: string; revision: number; changedKeys: string[]; items: AutoCreationPlanItem[] } | { ok: false; error: string };
  retryAutoCreationPlanItem: (runId: string, itemId: string) => void;
  skipAutoCreationPlanItem: (runId: string, itemId: string) => void;
  restoreAutoCreationRuns: (runs: AutoCreationRun[]) => void;
}

export interface SendChatOptions {
  retryAttachments?: ReferenceAttachment[];
  retryDocuments?: DocumentAttachment[];
  retryContextImages?: ReferenceAttachment[];
  intent?: 'plan' | 'generate';
  firstImage?: true;
  direct?: boolean;
  dailyDate?: string;
  generationOverrides?: GenerationOverrides;
}

export type StudioState = UiSlice &
  HardwareSlice &
  SettingsSlice &
  GallerySlice &
  ChatSlice &
  AutoCreationSlice;

export type StudioSliceCreator<T> = StateCreator<StudioState, [], [], T>;
