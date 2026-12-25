import { invokeDesktop as invoke } from '@/lib/desktop-ipc';
import type { LoraSelection, PipelineMode, RecipeData } from '@/types/studio';

export type WorkflowField = 'positive' | 'character' | 'style' | 'negative' | 'seed' | 'steps' | 'cfg' | 'width' | 'height';
export const workflowFieldLabels: Record<WorkflowField, string> = {
  positive: '正向提示词', negative: '负向提示词', seed: 'Seed', steps: '步数', cfg: 'CFG',
  character: '角色外貌提示词', style: '画风与光影提示词',
  width: '一采潜空间宽度', height: '一采潜空间高度',
};

export interface WorkflowCandidate {
  nodeId: string;
  input: string;
  classType: string;
  title: string;
  current: string;
}

export interface WorkflowOutput {
  nodeId: string;
  title: string;
  fields: Record<WorkflowField, WorkflowCandidate[]>;
  extras: WorkflowCandidate[];
}

export interface ParameterEdit {
  nodeId: string;
  input: string;
  value: string;
}

export function applyWorkflowParameters(workflowJson: string, outputId: string, edits: ParameterEdit[]): Promise<Pick<PatchPreview, 'workflowJson' | 'outputs'>> {
  return invoke('apply_workflow_parameters', { workflowJson, outputId, edits });
}

export interface WorkflowPatch {
  scale?: number;
  denoise?: number;
  sharpen?: number;
}

export interface PatchPreview {
  workflowJson: string;
  outputs: WorkflowOutput[];
  changes: string[];
}

export function previewWorkflowPatch(workflowJson: string, outputId: string, patch: WorkflowPatch): Promise<PatchPreview> {
  return invoke('preview_workflow_patch', { workflowJson, outputId, patch });
}

export function queueWorkflowTrial(workflowJson: string, outputId: string, endpoint: string, shotId: string): Promise<string> {
  return invoke('queue_workflow_trial', { workflowJson, outputId, endpoint, shotId });
}

export type WorkflowBindings = Partial<Record<WorkflowField, Pick<WorkflowCandidate, 'nodeId' | 'input' | 'classType'>>>;
export type WorkflowChanges = Partial<{ positive: string; character: string; style: string; negative: string; seed: string; steps: number; cfg: number; width: number; height: number }>;

export interface SavedWorkflow {
  template?: RecipeData['template'];
  id: string;
  name: string;
  outputId: string;
  bindings: WorkflowBindings;
}

export function inspectCustomWorkflow(workflowJson: string): Promise<WorkflowOutput[]> {
  return invoke('inspect_custom_workflow', { workflowJson });
}

export interface BridgeWorkflow {
  workflowJson: string;
  sourceCanvasJson: string;
  outputs: WorkflowOutput[];
}

export interface ComfyWorkflowPayload {
  workflowJson: string;
  sourceCanvasJson?: string | null;
}

export function readComfyWorkflowJson(endpoint: string, workflowId: string): Promise<ComfyWorkflowPayload> {
  return invoke('read_comfy_workflow_json', { endpoint, workflowId });
}

export function receiveBridgeWorkflow(endpoint: string): Promise<BridgeWorkflow> {
  return invoke('receive_bridge_workflow', { endpoint });
}

export function saveCustomWorkflow(input: {
  template?: RecipeData['template'];
  id?: string;
  name: string;
  workflowJson: string;
  sourceCanvasJson?: string;
  outputId: string;
  bindings: WorkflowBindings;
}): Promise<SavedWorkflow> {
  return invoke('save_custom_workflow', { input });
}

export interface EditableCustomWorkflow {
  summary: SavedWorkflow;
  workflowJson: string;
  sourceCanvasJson: string | null;
  outputs: WorkflowOutput[];
}

export function listCustomWorkflows(): Promise<SavedWorkflow[]> {
  return invoke('list_custom_workflows');
}

export function prepareAutoInpaint(workflowJson: string, binding: RecipeData['customWorkflow'], preferBuiltin: boolean, replacement?: string): Promise<(Omit<RecipeData, 'id'> & { nativeInpaint?: boolean }) | null> {
  return invoke('prepare_auto_inpaint', { workflowJson, binding, preferBuiltin, replacement });
}

export function readCustomWorkflowForEdit(id: string): Promise<EditableCustomWorkflow> {
  return invoke('read_custom_workflow_for_edit', { id });
}

export function deleteCustomWorkflow(id: string): Promise<void> {
  return invoke('delete_custom_workflow', { id });
}

export function isCustomWorkflow(id: string | undefined): id is string {
  return !!id && (id.startsWith('custom:') || /\.json$/i.test(id));
}

export function recipeAllowsLoraEditing(recipe: RecipeData): boolean {
  if (!recipe.customWorkflow) return true;
  if (recipe.canEditLoras !== undefined) return recipe.canEditLoras;
  if (!recipe.workflowJson) return false;
  const nodes: unknown = JSON.parse(recipe.workflowJson);
  if (!nodes || typeof nodes !== 'object') return false;
  const entries: unknown[] = Object.values(nodes);
  const models = new Set<string>();
  let hasStack = false;
  for (const node of entries) {
    if (!node || typeof node !== 'object' || !('inputs' in node)) continue;
    const inputs = node.inputs;
    if (!inputs || typeof inputs !== 'object') continue;
    if ('unet_name' in inputs && typeof inputs.unet_name === 'string') models.add(inputs.unet_name);
    if ('ckpt_name' in inputs && typeof inputs.ckpt_name === 'string') models.add(inputs.ckpt_name);
    hasStack ||= 'class_type' in node && node.class_type === 'Power Lora Loader (rgthree)';
  }
  return hasStack && models.size <= 1;
}

type PreparedWorkflow = Omit<RecipeData, 'id'> & { sourceRevision?: string; canChangePipeline?: boolean; canEditLoras?: boolean };

export async function prepareCustomWorkflow(id: string, changes: WorkflowChanges, options?: {
  endpoint: string;
  sourceRevision?: string;
  pipelineMode?: PipelineMode;
  hiresScale?: number;
  hiresDenoise?: number;
  loras?: LoraSelection[];
}): Promise<PreparedWorkflow> {
  const recipe = await invoke<PreparedWorkflow>('prepare_custom_workflow', { id, changes, ...options });
  // The executable graph carries weights and enabled flags, but not library metadata.
  if (options?.loras) {
    const selected = new Map(options.loras.map((item) => [item.filename, item]));
    recipe.loras = recipe.loras?.map((item) => {
      const source = selected.get(item.filename);
      return source ? { ...item, category: source.category, triggers: source.triggers, reason: source.reason } : item;
    });
  }
  return recipe;
}
