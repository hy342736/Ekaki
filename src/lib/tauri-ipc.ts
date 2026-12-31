import {
  getDesktopComfyDrawerSnapshot,
  getDesktopPlatform,
  hideDesktopComfyDrawer,
  invokeDesktop as invoke,
  isDesktopRuntime,
  pickDesktopWorkspaceFolder,
  streamDesktopLlm,
  subscribeDesktopEvents,
  syncDesktopComfyDrawer,
} from '@/lib/desktop-ipc';
import type { CardLora, IpAdapterReference, LoraCategory, LoraSelection, PipelineMode, PortableCard, RecipeData, WorkflowTopology } from '@/types/studio';

export { getDesktopPlatform, isDesktopRuntime };

export function searchWeb(query: string) {
  return webRequest<{ title: string; url: string; snippet: string }[]>('search_web', { query });
}

export function readWebpage(url: string) {
  return webRequest<string>('read_webpage', { url });
}

type Orientation = 'landscape' | 'portrait' | 'square';

export function searchImages(query: string, source: 'openverse' | 'pixai' = 'openverse', orientation?: Orientation) {
  return webRequest<{ title: string; url: string; creator: string; license?: string; prompt?: string; orientation?: Orientation; thumbnail?: string }[]>(
    source === 'pixai' ? 'search_prompt_examples' : 'search_images', orientation ? { query, orientation } : { query });
}

async function webRequest<T>(command: string, args: Record<string, string>): Promise<T> {
  try {
    return await invoke(command, args);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(detail.replace(/^Error invoking remote method 'ekaki:invoke': Error: /, ''));
  }
}

export interface CardAsset {
  card: PortableCard;
  cover_base64: string;
}

export function listCardPngs(): Promise<CardAsset[]> {
  return invoke('list_card_pngs');
}

export function pickWorkspaceFolder(): Promise<string | null> {
  return pickDesktopWorkspaceFolder();
}

export function saveCardFromImage(card: PortableCard, png: Uint8Array): Promise<CardAsset> {
  return invoke('save_card_from_image', { card, pngBytes: Array.from(png) });
}

export function deleteCardPng(id: string): Promise<void> {
  return invoke('delete_card_png', { id });
}

export interface SaveCardFromShotRequest {
  endpoint: string | null;
  subfolder: string;
  filename: string;
  card: PortableCard;
}

export function saveCardFromShot(request: SaveCardFromShotRequest): Promise<CardAsset> {
  return invoke('save_card_from_shot', { request });
}

export function resolveCardLora(installPath: string, available: string[], bindings: CardLora[]): Promise<{ filename: string; weight: number } | null> {
  return invoke('resolve_card_lora', { installPath, available, bindings });
}

export interface GpuStats {
  available: boolean;
  name: string | null;
  vram_used_mb: number | null;
  vram_total_mb: number | null;
  source: string;
}

export interface ComfyHealth {
  connected: boolean;
  endpoint: string;
  managed_by_ekaki: boolean;
  comfy_version: string | null;
  error: string | null;
  gpu_name?: string | null;
  vram_total_mb?: number | null;
  vram_used_mb?: number | null;
  remote_os?: string | null;
}

export interface DrawerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ComfyEnvironment {
  checkpoints: string[];
  diffusion_models: string[];
  text_encoders: string[];
  vaes: string[];
  upscale_models: string[];
  loras: string[];
  samplers: string[];
  schedulers: string[];
  has_ipadapter: boolean;
  has_facedetailer: boolean;
  has_lanpaint: boolean;
  has_controlnet: boolean;
  inpaint_adapters: { id: 'anima_lllite' | 'krea2_anypaint'; asset: string | null; missing: string[] }[];
}

export interface LoraProfile {
  aliases?: string;
  effect: string;
  trigger_words: string;
  model_notes: string;
  recommended_weights: Record<string, number>;
  source: 'civitai' | 'self_trained' | 'cloud_drive' | 'other' | null;
  source_name?: string;
  source_detail: string;
  reference_shot_id: string | null;
  reference_image_id?: string | null;
}

export function lookupLoraCivitai(installPath: string, filename: string, research = false, includeSample = false): Promise<{
  base_model: string; effect: string; trigger_words: string; prompt_examples: string[]; url: string;
  title: string; model_effect: string; sample: { data: string; mime_type: string } | null; samples?: { data: string; mime_type: string }[]; notes: string[];
}> {
  return invoke('lookup_lora_civitai', { installPath, filename, research, includeSample });
}

export type CivitaiResourceKind = 'LORA' | 'Checkpoint' | 'VAE' | 'Upscaler' | 'Controlnet' | 'TextualInversion';
export type CivitaiResourceSort = 'relevant' | 'most_downloaded' | 'highest_rated' | 'newest';
export interface CivitaiResourceFile {
  id: number;
  name: string;
  size_kb: number | null;
  format: string | null;
  precision: string | null;
  primary: boolean;
}

export interface CivitaiResourceVersion {
  id: number;
  name: string;
  base_model: string;
  description: string;
  published_at: string | null;
  trigger_words: string[];
  prompt_examples: string[];
  preview_urls: string[];
  files: CivitaiResourceFile[];
}

export interface CivitaiResource {
  id: number;
  name: string;
  creator: string | null;
  description: string;
  downloads: number | null;
  likes: number | null;
  tags: string[];
  versions: [CivitaiResourceVersion, ...CivitaiResourceVersion[]];
}

export interface CivitaiResourcePage {
  items: CivitaiResource[];
  next_cursor: string | null;
}

export function searchCivitaiResources(query: string, kind: CivitaiResourceKind, baseModel: string, sort: CivitaiResourceSort, cursor: string | null, limit: number): Promise<CivitaiResourcePage> {
  return invoke('search_civitai_resources', { query, kind, baseModel, sort, cursor, limit });
}

export function readCivitaiPreview(imageUrl: string, detail = false): Promise<{ data: string; mime_type: string }> {
  return invoke('read_civitai_preview', { imageUrl, detail });
}

export function openCivitaiResource(modelId: number, versionId: number, fileId?: number): Promise<void> {
  return invoke('open_civitai_resource', { modelId, versionId, fileId });
}

export interface DownloadCivitaiRequest {
  endpoint: string;
  install_path: string;
  kind: CivitaiResourceKind;
  model_id: number;
  version_id: number;
  file_id: number;
  file_name: string;
  base_model: string;
  model_name: string;
  version_name: string;
  description: string;
  version_description: string;
  trigger_words: string[];
  tags: string[];
  category?: LoraCategory;
}

export interface CivitaiDownloadProgressEvent {
  file_id: number;
  file_name: string;
  downloaded_bytes: number;
  total_bytes: number | null;
  percent: number | null;
}

export interface DownloadedCivitaiResource {
  saved_path: string;
  relative_filename: string;
  target_dir: string;
  category: LoraCategory | null;
  profile_saved: boolean;
  profile: LoraProfile | null;
}

export function getCivitaiTokenStatus(): Promise<boolean> {
  return invoke('get_civitai_token_status');
}

export function saveCivitaiToken(token: string | null): Promise<boolean> {
  return invoke('save_civitai_token', { token });
}

export function downloadCivitaiResource(request: DownloadCivitaiRequest): Promise<DownloadedCivitaiResource> {
  return invoke('download_civitai_resource', { request });
}

export function cancelCivitaiDownload(): Promise<boolean> {
  return invoke('cancel_civitai_download');
}

export function subscribeCivitaiDownloadProgress(
  handler: (ev: CivitaiDownloadProgressEvent) => void,
): () => void {
  return subscribeDesktopEvents((event, payload) => {
    if (event === 'civitai:download-progress') {
      handler(payload as CivitaiDownloadProgressEvent);
    }
  });
}

export function storeLoraReference(pngBytes: number[]): Promise<string> {
  return invoke('store_lora_reference', { pngBytes });
}

export function readLoraReference(id: string): Promise<ArrayBuffer> {
  return invoke('read_lora_reference', { id });
}

export interface LoraEntry {
  filename: string;
  category: LoraCategory;
  needs_category_confirmation: boolean;
  reason?: string;
  detected_effect: string;
  detected_trigger_words: string;
  declared_base_model: string;
  profile: LoraProfile;
}

export interface LoraInventory {
  model_id: string;
  groups: Record<LoraCategory, LoraEntry[]>;
  pending: LoraEntry[];
  other_models: LoraEntry[];
}

export function listComfyLoras(endpoint: string, installPath: string, modelId: string): Promise<LoraInventory> {
  return invoke('list_comfy_loras', { endpoint, installPath, modelId });
}

export function saveLoraProfile(endpoint: string, filename: string, profile: LoraProfile): Promise<void> {
  return invoke('save_lora_profile', { endpoint, filename, profile });
}

export interface Txt2ImgRequest {
  single_image?: boolean;
  endpoint: string;
  shot_id: string;
  project_slug: string;
  checkpoint: string;
  model_kind?: 'checkpoint' | 'unet';
  clip_name?: string | null;
  clip_type?: string | null;
  vae_name?: string | null;
  positive: string;
  character_prompt?: string;
  style_prompt?: string;
  negative: string;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  sampler: string;
  scheduler: string;
  seed: number | string;
  lora_name: string | null;
  lora_weight: number | null;
  loras?: LoraSelection[];
  install_path?: string;
  ipadapter?: IpAdapterReference;
  workflow_json?: string;
  custom_workflow?: RecipeData['customWorkflow'];
  composition?: RecipeData['composition'];
  pipeline_mode?: PipelineMode;
  final_size?: boolean;
  hires_scale?: number;
  hires_denoise?: number;
}

export type ImportedRecipe = Pick<Txt2ImgRequest,
  'checkpoint' | 'positive' | 'negative' | 'width' | 'height' | 'sampler' |
  'scheduler' | 'steps' | 'cfg' | 'lora_name' | 'lora_weight'
> & {
  model_kind: 'checkpoint' | 'unet';
  seed: string;
  supports_negative: boolean;
  workflow_json: string;
  loras?: LoraSelection[];
  assets: { text_encoders: string[]; vaes: string[]; additional_loras: string[] };
};

export function importComfyWorkflow(workflowJson: string): Promise<ImportedRecipe> {
  return invoke('import_comfy_workflow', { workflowJson });
}

export function syncLatestComfyWorkflow(endpoint: string): Promise<ImportedRecipe> {
  return invoke('sync_latest_comfy_workflow', { endpoint });
}

export function readLatestComfyWorkflowCandidate(endpoint: string): Promise<ImportedRecipe | null> {
  return invoke('sync_latest_comfy_workflow', { endpoint, skipIncompatible: true });
}

export function listComfyWorkflows(endpoint: string): Promise<string[]> {
  return invoke('list_comfy_workflows', { endpoint });
}

export function readComfyWorkflow(endpoint: string, workflowId: string): Promise<ImportedRecipe> {
  return invoke('read_comfy_workflow', { endpoint, workflowId });
}

export function readComfyWorkflowCandidate(endpoint: string, workflowId: string): Promise<ImportedRecipe | null> {
  return invoke('read_comfy_workflow', { endpoint, workflowId, skipIncompatible: true });
}

export interface ModelRecipeRequest {
  model: string;
  model_kind: 'checkpoint' | 'unet';
  install_path: string;
  profile_override: string | null;
  positive: string;
  negative: string;
}

export interface CompiledModelRecipe {
  detected_profile_id: string;
  profile: {
    id: string;
    display_name: string;
    prompt_style: 'tag_based' | 'natural_language';
    compiler_rules: string;
    supports_negative: boolean;
    recommended_params: {
      sampler: string;
      scheduler: string;
      steps: number;
      cfg: number;
      resolutions: [number, number][];
    };
  };
  prompt: { positive: string; negative: string };
}

export function compileModelRecipe(request: ModelRecipeRequest): Promise<CompiledModelRecipe> {
  return invoke('compile_model_recipe', { request });
}

export interface LlmModelOptions {
  context_window?: number;
  max_output_tokens?: number;
  compaction_threshold?: number;
  reasoning_levels?: Partial<Record<'off' | 'low' | 'medium' | 'high', string>>;
}

export interface LlmConfig extends LlmModelOptions {
  base_url: string;
  model: string;
  api: LlmApi;
}

export type LlmApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai';
export type LlmRole = 'planner' | 'compiler';

export interface LlmSettings {
  id: string;
  provider_id: string;
  name: string;
  display_name: string | null;
  config: LlmConfig;
  has_api_key: boolean;
}

export interface LlmProviderModelInput extends LlmModelOptions {
  id: string | null;
  model: string;
  display_name: string;
}

type LlmServiceList = { active_id: string | null; services: LlmSettings[] };

export function getLlmSettings(role: LlmRole = 'planner'): Promise<LlmSettings | null> {
  return invoke('get_llm_settings', { role });
}

export function listLlmServices(role: LlmRole): Promise<LlmServiceList> {
  return invoke('list_llm_services', { role });
}

export function saveLlmProvider(providerId: string | null, name: string, baseUrl: string, api: LlmApi, models: LlmProviderModelInput[], apiKey: string | null, role: LlmRole): Promise<LlmServiceList & { saved_provider_id: string }> {
  return invoke('save_llm_provider', { providerId, name, baseUrl, api, models, apiKey, role });
}

export function deleteLlmProvider(providerId: string, role: LlmRole): Promise<LlmServiceList> {
  return invoke('delete_llm_provider', { providerId, role });
}

export function fetchLlmModels(providerId: string | null, baseUrl: string, api: LlmApi, apiKey: string | null): Promise<string[]> {
  return invoke('fetch_llm_models', { providerId, baseUrl, api, apiKey });
}

export function selectLlmService(role: LlmRole, id: string | null): Promise<void> {
  return invoke('select_llm_service', { role, id });
}

export interface ImageServiceSettings {
  id: string;
  name: string;
  base_url: string;
  model: string;
  api: ImageApi | null;
  has_api_key: boolean;
}

export type ImageApi = 'openai-images';

export function listImageServices(): Promise<ImageServiceSettings[]> {
  return invoke('list_image_services');
}

export function saveImageService(id: string | null, name: string, baseUrl: string, model: string, apiKey: string | null, api: ImageApi | null): Promise<ImageServiceSettings> {
  return invoke('save_image_service', { id, name, baseUrl, model, apiKey, api });
}

export function generateImageApi(request: { service_id: string; model: string; prompt: string; proxy: string | null }): Promise<{
  filename: string;
  width: number;
  height: number;
}> {
  return invoke('generate_image_api', { request });
}

export function createLlmFetch(proxy: string | null, role: LlmRole, serviceId?: string): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const body: unknown = JSON.parse(await request.text());
    request.signal.throwIfAborted();

    const payload = {
      url: request.url,
      proxy,
      body,
      role,
      service_id: serviceId,
      session_id: request.headers.get('session-id'),
      relay_session_id: request.headers.get('x-session-id'),
      session_affinity: request.headers.get('x-session-affinity'),
      thread_id: request.headers.get('thread-id'),
      client_request_id: request.headers.get('x-client-request-id'),
      turn_state: request.headers.get('x-codex-turn-state'),
    };
    for (let attempt = 0; ; attempt++) {
      request.signal.throwIfAborted();
      const response = await streamDesktopLlm(payload, request.signal);
      if (attempt || ![502, 503, 504].includes(response.status)) return response;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  };
}

export interface QueueResult {
  prompt_id: string;
  client_id: string;
  shot_id: string;
  workflow_json: string;
  custom_workflow?: RecipeData['customWorkflow'];
  output_width?: number;
  output_height?: number;
}

export type InspectTopologyRequest =
  | { source: 'live_latest'; endpoint: string }
  | { source: 'workflow_id'; endpoint: string; workflow_id: string }
  | { source: 'raw_json'; json: string; title?: string }
  | { source: 'png_bytes'; png_bytes: number[]; title?: string };

export interface WorkflowNodeInfo {
  module: string;
  description: string;
  inputs: string[];
  outputs: string[];
}

export function workflowNodeInfo(endpoint: string, classType: string): Promise<WorkflowNodeInfo | null> {
  return invoke('workflow_node_info', { endpoint, classType });
}

export function inspectWorkflowTopology(request: InspectTopologyRequest): Promise<WorkflowTopology> {
  return invoke('inspect_workflow_topology', { request });
}

export interface InpaintOptions {
  lanpaint: boolean;
  adapter?: { id: 'anima_lllite' | 'krea2_anypaint'; asset: string };
  crop_size?: number;
  context: number;
  loras?: import('@/types/studio').LoraSelection[];
  steps?: number;
  cfg?: number;
}

export type RefinementOperation =
  | { mode: 'inpaint'; mask_png: string; prompt: string; denoise?: number; options?: InpaintOptions }
  | { mode: 'upscale'; denoise?: number };

export interface QueuedRefinement extends QueueResult {
  refinement: {
    mode: 'inpaint' | 'upscale';
    denoise: number;
    width: number;
    height: number;
    mask_path?: string;
  };
}

export function queueRefinement(request: RefinementOperation & {
  endpoint: string;
  shot_id: string;
  project_slug: string;
  workflow_json: string;
  workflow_binding?: RecipeData['customWorkflow'];
  source_filename: string;
  source_subfolder: string;
}): Promise<QueuedRefinement> {
  return invoke('queue_refinement', { request });
}

export interface FriendlyComfyError {
  code: string;
  title: string;
  detail: string;
  suggestion: string;
  raw: string;
}

export interface ComfyProgressEvent {
  shot_id: string;
  prompt_id: string;
  value: number;
  max: number;
  node: string | null;
}

export interface ComfyPreviewEvent {
  shot_id: string;
  prompt_id: string;
  data_url: string;
}

export interface ComfyCompletedEvent {
  shot_id: string;
  prompt_id: string;
  image_url: string;
  filename: string;
  subfolder: string;
  folder_type: string;
  duration_sec: number;
}

export interface ComfyErrorEvent {
  shot_id: string;
  prompt_id: string | null;
  error: FriendlyComfyError;
}

export interface ComfyEventHandlers {
  onProgress: (ev: ComfyProgressEvent) => void;
  onPreview: (ev: ComfyPreviewEvent) => void;
  onCompleted: (ev: ComfyCompletedEvent) => void;
  onError: (ev: ComfyErrorEvent) => void;
}

export const isTauriRuntime = isDesktopRuntime;

export async function getGpuStats(): Promise<GpuStats> {
  if (!isTauriRuntime()) {
    return {
      available: false,
      name: null,
      vram_used_mb: null,
      vram_total_mb: null,
      source: 'browser',
    };
  }
  return invoke<GpuStats>('get_gpu_stats');
}

export async function checkComfyHealth(endpoint: string): Promise<ComfyHealth> {
  if (!isTauriRuntime()) {
    return {
      connected: false,
      endpoint,
      managed_by_ekaki: false,
      comfy_version: null,
      error: 'browser-preview',
    };
  }
  return invoke<ComfyHealth>('check_comfy_health', { endpoint });
}

export async function scanLocalComfyPaths(): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  return invoke<string[]>('scan_local_comfy_paths');
}

export async function launchComfy(
  launchPath: string | null,
  endpoint: string,
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('当前运行在浏览器预览模式，请通过 Ekaki 桌面端启动本地 ComfyUI');
  }
  return invoke<string>('launch_comfy', { launchPath, endpoint });
}

export async function syncComfyWebview(
  url: string,
  rect: DrawerRect,
  visible: boolean,
): Promise<void> {
  if (!isDesktopRuntime()) return;
  return syncDesktopComfyDrawer(url, rect, visible);
}

export async function hideComfyWebview(): Promise<void> {
  if (!isDesktopRuntime()) return;
  return hideDesktopComfyDrawer();
}

export function getComfyDrawerSnapshot(): Promise<string | null> {
  return getDesktopComfyDrawerSnapshot();
}

export async function inspectComfyEnvironment(
  endpoint: string,
): Promise<ComfyEnvironment> {
  if (!isTauriRuntime()) {
    return {
      checkpoints: [],
      diffusion_models: [],
      text_encoders: [],
      vaes: [],
      upscale_models: [],
      loras: [],
      samplers: [],
      schedulers: [],
      has_ipadapter: false,
      has_facedetailer: false,
      has_lanpaint: false,
      has_controlnet: false,
      inpaint_adapters: [],
    };
  }
  return invoke<ComfyEnvironment>('inspect_comfy_environment', { endpoint });
}

export type InpaintAdapterId = ComfyEnvironment['inpaint_adapters'][number]['id'];

export function inspectInpaintTools(endpoint: string, native: boolean) {
  return invoke<{ env: ComfyEnvironment; missing: string[] }>('inspect_inpaint_tools', { endpoint, native });
}

export function installInpaintTools(endpoint: string, installPath: string, adapter: InpaintAdapterId) {
  return invoke<void>('install_inpaint_tools', { endpoint, installPath, adapter });
}

export async function queueTxt2Img(
  request: Txt2ImgRequest,
): Promise<QueueResult> {
  if (!isTauriRuntime()) {
    throw new Error('当前运行在浏览器预览模式，请在 Ekaki 桌面端提交本地 ComfyUI 生成任务');
  }
  return invoke<QueueResult>('queue_txt2img', { request });
}

export async function interruptComfy(promptId: string, endpoint: string, shotId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('interrupt_comfy', { promptId, endpoint, shotId });
}

export type ComfyJobUpdate =
  | { status: 'completed'; event: ComfyCompletedEvent }
  | { status: 'failed'; event: ComfyErrorEvent };

export function recoverComfyJobs(endpoint: string, jobs: { shot_id: string; prompt_id: string }[]): Promise<ComfyJobUpdate[]> {
  return invoke('recover_comfy_jobs', { endpoint, jobs });
}

export async function freeComfyVram(endpoint: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('free_comfy_vram', { endpoint });
}

// ─────────────────────────────────────────────────────────────────────────────
// Network, setup & memory IPC contracts
// ─────────────────────────────────────────────────────────────────────────────

export interface NetworkSettings { proxy_enabled: boolean; proxy_url: string | null; hf_mirror_enabled?: boolean }
export type NetworkTarget = 'llm' | 'civitai' | 'huggingface';
export interface NetworkTestResult { target: NetworkTarget; ok: boolean; latency_ms: number | null; message: string }

export function getNetworkSettings(): Promise<NetworkSettings> {
  return invoke('get_network_settings');
}
export function saveNetworkSettings(settings: NetworkSettings): Promise<NetworkSettings> {
  return invoke('save_network_settings', { settings });
}
export function testNetwork(target: NetworkTarget): Promise<NetworkTestResult> {
  return invoke('test_network', { target });
}

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skipped';
export type CheckGroup = 'hardware' | 'network' | 'comfy' | 'llm' | 'first_image';
export type SetupFixAction =
  | 'open_settings_comfy' | 'open_settings_network' | 'open_settings_llm' | 'launch_comfy' | 'retry';
export interface SetupCheckItem {
  id: string;
  group: CheckGroup;
  title: string;
  status: CheckStatus;
  detail: string;
  fix_hint: string | null;
  fix_action: SetupFixAction | null;
}
export interface SetupState { completed: boolean; skipped: boolean }
export interface ToolCallingTestResult { ok: boolean; supports_tools: boolean; latency_ms: number | null; message: string }

export function runSetupChecks(endpoint: string): Promise<SetupCheckItem[]> {
  return invoke('run_setup_checks', { endpoint });
}
export function testLlmToolCalling(role: LlmRole): Promise<ToolCallingTestResult> {
  return invoke('test_llm_tool_calling', { role });
}
export function getSetupState(): Promise<SetupState> {
  return invoke('get_setup_state');
}
export function setSetupState(state: SetupState): Promise<void> {
  return invoke('set_setup_state', { state });
}

export type AvoidSource = 'rejected_shot' | 'chat' | 'manual';
export interface AvoidRule {
  id: string;
  project_id: string | null;
  text: string;
  source: AvoidSource;
  shot_id: string | null;
  created_at: string;
}
export type NewAvoidRule = Omit<AvoidRule, 'id' | 'created_at'>;
export interface UserPreferences {
  system_prompt: string;
  liked_elements: string;
  preferred_style: string;
  default_width: number;
  default_height: number;
  batch_size: number;
  favorite_profile: string | null;
  default_backend: string;
}
export interface ExportResult { path: string; bytes: number }

export function listAvoidRules(projectId: string | null): Promise<AvoidRule[]> {
  return invoke('list_avoid_rules', { projectId });
}
export function addAvoidRule(rule: NewAvoidRule): Promise<AvoidRule> {
  return invoke('add_avoid_rule', { rule });
}
export function deleteAvoidRule(id: string): Promise<void> {
  return invoke('delete_avoid_rule', { id });
}
export function getPreferences(): Promise<UserPreferences> {
  return invoke('get_preferences');
}
export function savePreferences(preferences: UserPreferences): Promise<UserPreferences> {
  return invoke('save_preferences', { preferences });
}
export function exportLibraryJson(targetPath: string | null): Promise<ExportResult> {
  return invoke('export_library_json', { targetPath });
}
export function getLogDir(): Promise<string> {
  return invoke('get_log_dir');
}

// ─────────────────────────────────────────────────────────────────────────────
// Local ComfyUI output root & recovery IPC wrappers
// ─────────────────────────────────────────────────────────────────────────────

export type ComfyOutputRootSource = 'manual' | 'detected' | 'unknown';

export interface ComfyOutputRoot {
  path: string | null;
  source: ComfyOutputRootSource;
}

export type ComfyOutputProblem = 'missing' | 'unavailable' | 'unknown_root';

export function getComfyOutputRoot(endpoint: string): Promise<ComfyOutputRoot> {
  return invoke('get_comfy_output_root', { endpoint });
}

export function setComfyOutputRoot(
  endpoint: string,
  path: string | null,
): Promise<ComfyOutputRoot> {
  return invoke('set_comfy_output_root', { endpoint, path });
}

export function diagnoseComfyOutput(params: {
  endpoint: string | null;
  subfolder: string;
  filename: string;
}): Promise<ComfyOutputProblem> {
  return invoke('diagnose_comfy_output', params);
}

export interface ExportShotRequest {
  endpoint: string | null;
  subfolder: string;
  filename: string;
  mode: 'image_only' | 'with_workflow';
  workflow_json?: string | null;
  suggested_name?: string | null;
}

export interface ExportShotResult {
  image_path: string;
  workflow_path: string | null;
}

export function exportShotImage(request: ExportShotRequest): Promise<ExportShotResult> {
  return invoke('export_shot_image', { request });
}

export function readShotReference(params: {
  endpoint?: string;
  subfolder: string;
  filename: string;
}): Promise<ArrayBuffer> {
  return invoke('read_shot_reference', params);
}

export function revealShotFile(params: {
  endpoint: string | null;
  subfolder: string;
  filename: string;
}): Promise<string> {
  return invoke('reveal_shot_file', params);
}

export interface DeleteShotFileTarget {
  endpoint: string | null;
  subfolder: string;
  filename: string;
}

export interface DeleteShotFilesResult {
  deleted: number;
  missing: number;
  skipped_remote_or_unknown: number;
  failed: number;
}

export function deleteShotFiles(
  targets: DeleteShotFileTarget[],
): Promise<DeleteShotFilesResult> {
  return invoke('delete_shot_files', { targets });
}

export function saveTasteThumb(
  id: string,
  bytes: number[],
  ext: 'webp' | 'jpg' | 'png' = 'jpg',
): Promise<string> {
  return invoke('save_taste_thumb', { id, bytes, ext });
}

export function readTasteThumb(filename: string): Promise<ArrayBuffer> {
  return invoke('read_taste_thumb', { filename });
}

export function clearTasteThumbs(filenames: string[] = []): Promise<number> {
  return invoke('clear_taste_thumbs', { filenames });
}

// ─────────────────────────────────────────────────────────────────────────────
// Session reference persistence, workflow builder & coding agent IPC wrappers
// ─────────────────────────────────────────────────────────────────────────────

export function saveSessionRef(
  sessionId: string,
  refId: string,
  bytes: number[],
  ext: 'webp' | 'jpg' | 'png' = 'jpg',
): Promise<string> {
  return invoke('save_session_ref', { sessionId, refId, bytes, ext });
}

export function readSessionRef(relPath: string): Promise<ArrayBuffer> {
  return invoke('read_session_ref', { relPath });
}

export function deleteSessionRefs(sessionId: string): Promise<number> {
  return invoke('delete_session_refs', { sessionId });
}

export function queryComfyNodes(params: {
  endpoint: string;
  query?: string;
  classTypes?: string[];
  limit?: number;
}): Promise<{ total_registered: number | null; matched: number; nodes: unknown[] }> {
  return invoke('query_comfy_nodes', {
    endpoint: params.endpoint,
    query: params.query ?? null,
    classTypes: params.classTypes ?? null,
    limit: params.limit ?? null,
  });
}

export function inspectComfyHistory(params: {
  endpoint: string;
  promptId?: string;
  limit?: number;
}): Promise<{ items: unknown[] }> {
  return invoke('inspect_comfy_history', {
    endpoint: params.endpoint,
    promptId: params.promptId ?? null,
    limit: params.limit ?? null,
  });
}

export interface ValidateAndSaveWorkflowResult {
  valid: boolean;
  saved: { id: string; name: string; outputId: string; bindings: Record<string, unknown> } | null;
  comfy_online: boolean;
  errors: string[];
  warnings: string[];
  missing_nodes: string[];
  detected_output_id: string | null;
  detected_bindings: Record<string, unknown>;
}

export function validateAndSaveWorkflow(params: {
  endpoint: string;
  id?: string;
  name: string;
  workflowJson: string;
  outputId?: string;
  bindings?: Record<string, unknown>;
  validateOnly?: boolean;
}): Promise<ValidateAndSaveWorkflowResult> {
  return invoke('validate_and_save_workflow', {
    endpoint: params.endpoint,
    id: params.id ?? null,
    name: params.name,
    workflowJson: params.workflowJson,
    outputId: params.outputId ?? null,
    bindings: params.bindings ?? null,
    validateOnly: params.validateOnly ?? null,
  });
}

export function codingListDir(params: {
  path: string;
  maxDepth?: number;
  maxEntries?: number;
}): Promise<{ root: string; entries: Array<{ relPath: string; kind: 'dir' | 'file'; sizeBytes: number }>; truncated: boolean }> {
  return invoke('coding_list_dir', {
    path: params.path,
    maxDepth: params.maxDepth ?? null,
    maxEntries: params.maxEntries ?? null,
  });
}

export function codingReadFile(params: {
  path: string;
  startLine?: number;
  endLine?: number;
  maxBytes?: number;
}): Promise<{ path: string; totalLines: number; startLine: number; endLine: number; truncated: boolean; content: string }> {
  return invoke('coding_read_file', {
    path: params.path,
    startLine: params.startLine ?? null,
    endLine: params.endLine ?? null,
    maxBytes: params.maxBytes ?? null,
  });
}

export function codingSearchFiles(params: {
  root: string;
  pattern: string;
  caseSensitive?: boolean;
  glob?: string;
  maxResults?: number;
}): Promise<{ root: string; pattern: string; matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }> {
  return invoke('coding_search_files', {
    root: params.root,
    pattern: params.pattern,
    caseSensitive: params.caseSensitive ?? null,
    glob: params.glob ?? null,
    maxResults: params.maxResults ?? null,
  });
}

export function codingWriteFile(params: {
  path: string;
  content: string;
  createDirs?: boolean;
}): Promise<{ path: string; bytesWritten: number; created: boolean }> {
  return invoke('coding_write_file', {
    path: params.path,
    content: params.content,
    createDirs: params.createDirs ?? null,
  });
}

export function codingEditFile(params: {
  path: string;
  edits: Array<{ target: string; replacement: string }>;
  replaceAll?: boolean;
}): Promise<{ path: string; replacements: number; diffPreview: string }> {
  return invoke('coding_edit_file', {
    path: params.path,
    edits: params.edits,
    replaceAll: params.replaceAll ?? null,
  });
}

export function codingRunCommand(params: {
  command: string;
  cwd?: string;
  timeoutSec?: number;
  runId?: string;
}): Promise<{ exitCode: number | null; timedOut: boolean; cancelled: boolean; durationMs: number; stdout: string; stderr: string; cwd: string }> {
  return invoke('coding_run_command', {
    command: params.command,
    cwd: params.cwd ?? null,
    timeoutSec: params.timeoutSec ?? null,
    runId: params.runId ?? null,
  });
}

export function codingKillCommand(runId: string): Promise<boolean> {
  return invoke('coding_kill_command', { runId });
}

export function subscribeComfyEvents(
  handlers: ComfyEventHandlers,
): () => void {
  return subscribeDesktopEvents((event, payload) => {
    switch (event) {
      case 'comfy:progress':
        handlers.onProgress(payload as ComfyProgressEvent);
        break;
      case 'comfy:preview':
        handlers.onPreview(payload as ComfyPreviewEvent);
        break;
      case 'comfy:completed':
        handlers.onCompleted(payload as ComfyCompletedEvent);
        break;
      case 'comfy:error':
        handlers.onError(payload as ComfyErrorEvent);
        break;
    }
  });
}
