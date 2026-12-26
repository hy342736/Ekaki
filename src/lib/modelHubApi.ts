import { invokeDesktop as invoke, subscribeDesktopEvents } from '@/lib/desktop-ipc';
import type { LoraCategory } from '@/types/studio';

export type DownloadSource = 'civitai' | 'huggingface' | 'modelscope' | 'github' | 'direct';

export type DownloadStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DownloadTask {
  id: string;
  title: string;
  source: DownloadSource;
  url: string;
  dest_dir: string;
  file_name: string;
  part_path: string;
  saved_path: string | null;
  target_folder: string;
  expected_sha256: string | null;
  total_bytes: number | null;
  downloaded_bytes: number;
  speed_bps: number | null;
  percent: number | null;
  status: DownloadStatus;
  error: string | null;
  created_at: string;
  updated_at: string;
  validate_safetensors?: boolean;
  profile_saved?: boolean;
}

export interface DiskSpaceInfo {
  path: string;
  available_bytes: number | null;
  total_bytes: number | null;
  sufficient_for_comfy: boolean;
  warnings: string[];
}

export type ModelFolderKind =
  | 'checkpoint'
  | 'diffusion_model'
  | 'vae'
  | 'text_encoder'
  | 'upscaler'
  | 'controlnet'
  | 'lora'
  | 'embedding';

export const MODEL_FOLDER_LABELS: Record<ModelFolderKind, string> = {
  checkpoint: '底模 (checkpoints)',
  diffusion_model: '分体底模 (diffusion_models)',
  vae: 'VAE (vae)',
  text_encoder: '文本编码器 (text_encoders)',
  upscaler: '放大模型 (upscale_models)',
  controlnet: 'ControlNet (controlnet)',
  lora: 'LoRA (loras)',
  embedding: 'Embedding (embeddings)',
};

export interface HfRepoSummary {
  id: string;
  author: string;
  downloads: number;
  likes: number;
  pipelineTag: string | null;
  tags: string[];
  gated: boolean;
  lastModified: string | null;
}

export interface HfRepoFile {
  path: string;
  fileName: string;
  sizeBytes: number | null;
  sha256: string | null;
  inferredKind: ModelFolderKind;
  targetFolder: string;
  downloadUrl: string;
}

export interface ParsedModelUrl {
  source: DownloadSource;
  title: string;
  fileName: string;
  downloadUrl: string;
  repoId: string | null;
  inferredKind: ModelFolderKind;
  targetFolder: string;
  sizeBytes: number | null;
  sha256: string | null;
  needsRepoBrowse: boolean;
}

export interface StarterKitFile {
  id: string;
  label: string;
  repoId: string;
  repoPath: string;
  fileName: string;
  kind: ModelFolderKind;
  targetFolder: string;
  approxSizeMb: number;
  downloadUrl: string;
  installed: boolean;
  note: string | null;
}

export interface StarterKit {
  id: string;
  name: string;
  summary: string;
  minVramGb: number;
  recommended: boolean;
  profileId: string;
  totalApproxGb: number;
  allInstalled: boolean;
  files: StarterKitFile[];
}

export interface KnownModelMatch {
  fileName: string;
  repoId: string;
  repoPath: string;
  kind: ModelFolderKind;
  targetFolder: string;
  downloadUrl: string;
  note: string;
}

export interface EnqueueModelFileRequest {
  endpoint: string;
  installPath: string;
  source: DownloadSource;
  title: string;
  url: string;
  fileName: string;
  kind: ModelFolderKind;
  totalBytes?: number | null;
  expectedSha256?: string | null;
  baseModel?: string;
  loraCategory?: LoraCategory;
  civitaiMeta?: {
    modelId: number;
    versionId: number;
    modelName?: string;
    versionName?: string;
    description?: string;
    versionDescription?: string;
    triggerWords?: string[];
    tags?: string[];
  };
}

export interface ComfyPortableAsset {
  name: string;
  url: string;
  sizeBytes: number | null;
  label: string;
  recommended: boolean;
}

export interface ComfyExtractorInfo {
  available: boolean;
  kind: string;
  path: string | null;
  message: string;
}

export interface ComfyInstallPreflight {
  gpuAvailable: boolean;
  gpuName: string | null;
  vramTotalMb: number | null;
  recommendedTier: string;
  extractor: ComfyExtractorInfo;
  disk: DiskSpaceInfo;
  releaseTag: string | null;
  releaseError: string | null;
  assets: ComfyPortableAsset[];
  defaultTargetDir: string;
}

export interface InstallComfyRequest {
  targetDir: string;
  assetUrl: string;
  assetName: string;
  assetSize?: number | null;
  releaseTag?: string | null;
  installManager?: boolean;
  mirrorPrefix?: string | null;
}

export interface ComfyInstallProgressEvent {
  stage: 'queued' | 'downloading' | 'extracting' | 'installing_manager' | 'completed' | 'failed';
  message: string;
  percent: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  speedBps?: number | null;
  queuePosition?: number | null;
  installPath: string | null;
  error: string | null;
}

export interface ResolvedComfyPath {
  resolvedPath: string | null;
  kindLabel: string | null;
  unextractedArchive: string | null;
  warning: string | null;
}

export function resolveComfyInstallPath(path: string): Promise<ResolvedComfyPath> {
  return invoke('resolve_comfy_install_path', { path });
}

export interface ComfyInstallResult {
  installPath: string;
  launcherPath: string;
  managerInstalled: boolean;
  releaseTag: string | null;
}

export function listDownloads(): Promise<DownloadTask[]> {
  return invoke('list_downloads');
}

export function pauseDownload(id: string): Promise<DownloadTask> {
  return invoke('pause_download', { id });
}

export function resumeDownload(id: string): Promise<DownloadTask> {
  return invoke('resume_download', { id });
}

export function cancelDownload(id: string, deletePart = false): Promise<DownloadTask> {
  return invoke('cancel_download', { id, deletePart });
}

export function removeDownload(id: string, deletePart = false): Promise<void> {
  return invoke('remove_download', { id, deletePart });
}

export function clearFinishedDownloads(): Promise<number> {
  return invoke('clear_finished_downloads');
}

export function checkDiskSpace(path: string): Promise<DiskSpaceInfo> {
  return invoke('check_disk_space', { path });
}

export function getHfTokenStatus(): Promise<boolean> {
  return invoke('get_hf_token_status');
}

export function saveHfToken(token: string | null): Promise<boolean> {
  return invoke('save_hf_token', { token });
}

export function searchHfModels(query: string, limit = 16): Promise<HfRepoSummary[]> {
  return invoke('search_hf_models', { query, limit });
}

export function listHfRepoFiles(repoId: string, revision = 'main'): Promise<HfRepoFile[]> {
  return invoke('list_hf_repo_files', { repoId, revision });
}

export function parseModelUrl(url: string): Promise<ParsedModelUrl> {
  return invoke('parse_model_url', { url });
}

export function getStarterKits(installPath: string, vramTotalMb: number | null): Promise<StarterKit[]> {
  return invoke('get_starter_kits', { installPath, vramTotalMb });
}

export function resolveKnownMissingModel(fileName: string): Promise<KnownModelMatch | null> {
  return invoke('resolve_known_missing_model', { fileName });
}

export function enqueueModelDownload(request: EnqueueModelFileRequest): Promise<DownloadTask> {
  return invoke('enqueue_model_download', { request });
}

export function inspectComfyInstallEnvironment(targetDir?: string): Promise<ComfyInstallPreflight> {
  return invoke('inspect_comfy_install_environment', { targetDir: targetDir ?? null });
}

export function installComfyPortable(request: InstallComfyRequest): Promise<ComfyInstallResult> {
  return invoke('install_comfy_portable', { request });
}

export function cancelComfyInstall(): Promise<boolean> {
  return invoke('cancel_comfy_install');
}

export function subscribeDownloadProgress(handler: (task: DownloadTask) => void): () => void {
  return subscribeDesktopEvents((event, payload) => {
    if (event === 'download:progress') handler(payload as DownloadTask);
  });
}

export function subscribeComfyInstallProgress(
  handler: (ev: ComfyInstallProgressEvent) => void,
): () => void {
  return subscribeDesktopEvents((event, payload) => {
    if (event === 'comfy_install:progress') handler(payload as ComfyInstallProgressEvent);
  });
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}
