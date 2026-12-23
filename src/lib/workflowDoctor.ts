import { invokeDesktop as invoke } from '@/lib/desktop-ipc';
import type { WorkflowTopology } from '@/types/studio';

export type ManagerApiVersion = 'classic' | 'v2';

export interface ManagerPackageCandidate {
  rawKey: string;
  packageId: string | null;
  title: string;
  sourceKind: 'registry' | 'url' | 'unknown';
}

export interface MissingNodeResolution {
  classType: string;
  status: 'installable' | 'manual_url' | 'ambiguous' | 'unknown';
  packageId: string | null;
  title: string | null;
  sourceKind: 'registry' | 'url' | 'unknown';
  candidates: ManagerPackageCandidate[];
  reason: string | null;
}

export interface ManagerInstallablePackage {
  packageId: string;
  title: string;
  sourceKind: 'registry';
  nodeTypes: string[];
}

export interface ManagerLookupReport {
  available: boolean;
  apiVersion: ManagerApiVersion | null;
  canInstall: boolean;
  installDisabledReason: string | null;
  error: string | null;
  installablePackages: ManagerInstallablePackage[];
  resolutions: MissingNodeResolution[];
}

export interface ManagerQueueStatus {
  available: boolean;
  apiVersion: ManagerApiVersion | null;
  totalCount: number;
  doneCount: number;
  inProgressCount: number;
  isProcessing: boolean;
  tasks: Record<string, { success: boolean; message: string }>;
  error: string | null;
}

export interface ManagerPackageInstallOutcome {
  packageId: string;
  taskId: string | null;
  title: string;
  queued: boolean;
  error: string | null;
}

export interface ManagerInstallResult {
  status: 'queued' | 'partial_failure' | 'failed';
  apiVersion: ManagerApiVersion;
  queueStarted: boolean;
  outcomes: ManagerPackageInstallOutcome[];
  message: string;
  restartRequired: boolean;
  nextSteps: string[];
}

export interface WorkflowHealthOutputOption {
  nodeId: string;
  title: string;
  classType: string;
  mode: number;
  canBind: boolean;
}

export interface WorkflowBranchSummary {
  totalNodes: number;
  activeUpstreamNodes: number;
  unrelatedBranchNodes: number;
  mutedNodes: number;
  bypassedNodes: number;
  virtualNodes: number;
  subgraphInstances: number;
}

export interface WorkflowUncertainty {
  code: string;
  message: string;
  nodeIds: string[];
}

export interface MissingNodeItem {
  classType: string;
  nodeIds: string[];
  titles: string[];
  inSubgraph: boolean;
  resolutionStatus: 'installable' | 'manual_url' | 'ambiguous' | 'unknown' | 'unverified';
  packageId: string | null;
  packageTitle: string | null;
  sourceKind: 'registry' | 'url' | 'unknown';
  candidates: ManagerPackageCandidate[];
  reason: string | null;
}

export type WorkflowModelType =
  | 'checkpoint'
  | 'unet'
  | 'clip'
  | 'vae'
  | 'lora'
  | 'controlnet'
  | 'upscale'
  | 'ipadapter'
  | 'other';

export const workflowModelTypeLabels: Record<WorkflowModelType, string> = {
  checkpoint: 'Checkpoint',
  unet: 'UNet',
  clip: 'CLIP',
  vae: 'VAE',
  lora: 'LoRA',
  controlnet: 'ControlNet',
  upscale: '放大模型',
  ipadapter: 'IPAdapter',
  other: '其他模型',
};

export interface WorkflowModelItem {
  id: string;
  nodeId: string;
  nodeTitle: string;
  classType: string;
  field: string;
  modelType: WorkflowModelType;
  filename: string;
  status: 'ok' | 'missing' | 'unverified';
  availableOptions: string[];
  replaceable: boolean;
  reason: string | null;
  inSubgraph: boolean;
}

export interface WorkflowHealthReport {
  guide: Pick<WorkflowTopology, 'nodes' | 'stages' | 'loras' | 'subgraphs'>;
  format: 'ui' | 'api';
  title: string;
  convertibleToApi: boolean;
  conversionError: string | null;
  comfyOnline: boolean;
  comfyError: string | null;
  selectedOutputId: string | null;
  outputs: WorkflowHealthOutputOption[];
  summary: WorkflowBranchSummary;
  registeredNodeTypes: string[];
  missingNodes: MissingNodeItem[];
  models: WorkflowModelItem[];
  uncertainties: WorkflowUncertainty[];
  manager: ManagerLookupReport | null;
}

export interface ModelReplacement {
  id: string;
  nodeId: string;
  field: string;
  replacement: string;
}

export interface ApplyModelReplacementsResult {
  workflowJson: string;
  appliedCount: number;
  warnings: string[];
}

export function inspectWorkflowHealth(
  workflowJson: string,
  endpoint: string,
  outputId?: string | null,
): Promise<WorkflowHealthReport> {
  return invoke<WorkflowHealthReport>('inspect_workflow_health', {
    workflowJson,
    endpoint,
    outputId: outputId ?? null,
  });
}

export function applyWorkflowModelReplacements(
  workflowJson: string,
  replacements: ModelReplacement[],
): Promise<ApplyModelReplacementsResult> {
  return invoke<ApplyModelReplacementsResult>('apply_workflow_model_replacements', {
    workflowJson,
    replacements,
  });
}

export function exportRepairedWorkflow(
  workflowJson: string,
  suggestedName?: string | null,
): Promise<string | null> {
  return invoke<string | null>('export_repaired_workflow', {
    workflowJson,
    suggestedName: suggestedName ?? null,
  });
}

export function installComfyManagerPackages(
  endpoint: string,
  nodeTypes: string[],
  packageIds: string[],
): Promise<ManagerInstallResult> {
  return invoke<ManagerInstallResult>('install_comfy_manager_packages', {
    endpoint,
    nodeTypes,
    packageIds,
  });
}

export function getComfyManagerQueueStatus(
  endpoint: string,
  taskIds: string[],
): Promise<ManagerQueueStatus> {
  return invoke<ManagerQueueStatus>('get_comfy_manager_queue_status', {
    endpoint, taskIds,
  });
}
