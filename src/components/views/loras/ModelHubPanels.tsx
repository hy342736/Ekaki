import { useEffect, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Link2,
  Loader2,
  Lock,
  Search,
  Sparkles,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  enqueueModelDownload,
  formatBytes,
  getStarterKits,
  listHfRepoFiles,
  MODEL_FOLDER_LABELS,
  parseModelUrl,
  searchHfModels,
  type HfRepoFile,
  type HfRepoSummary,
  type ModelFolderKind,
  type ParsedModelUrl,
  type StarterKit,
} from '@/lib/modelHubApi';
import { isTauriRuntime } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';

const inputCls =
  'h-9 min-w-0 rounded-control border border-border-subtle/90 bg-surface px-3 text-[13px] text-ink shadow-subtle transition-colors focus:border-primary focus:ring-2 focus:ring-primary/12 focus:outline-none';

const FOLDER_OPTIONS = Object.entries(MODEL_FOLDER_LABELS) as [ModelFolderKind, string][];

export function StarterKitsTab({ onQueued }: { onQueued: () => void }) {
  const endpoint = useStudioStore((s) => s.comfyEndpoint);
  const installPath = useStudioStore((s) => s.comfyInstallPath);
  const vramTotalGb = useStudioStore((s) => s.vramTotalGb);
  const hfMirror = useStudioStore((s) => Boolean(s.networkSettings.hf_mirror_enabled));
  const showToast = useStudioStore((s) => s.showToast);
  const setComfyInstallerOpen = useStudioStore((s) => s.setComfyInstallerOpen);
  const desktop = isTauriRuntime();

  const [kits, setKits] = useState<StarterKit[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    setLoading(true);
    setError('');
    const vramMb = vramTotalGb != null ? Math.round(vramTotalGb * 1024) : null;
    void getStarterKits(installPath, vramMb).then(
      (list) => { if (active) setKits(list); },
      (failure) => { if (active) setError(String(failure)); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [desktop, installPath, vramTotalGb, hfMirror]);

  async function queueFile(file: StarterKit['files'][number]) {
    setBusyKey(file.id);
    try {
      await enqueueModelDownload({
        endpoint,
        installPath,
        source: 'huggingface',
        title: file.label,
        url: file.downloadUrl,
        fileName: file.fileName,
        kind: file.kind,
        totalBytes: file.approxSizeMb * 1024 * 1024,
      });
      onQueued();
      showToast(`已加入下载队列：${file.fileName}`, 'keep');
    } catch (failure) {
      showToast(`加入下载队列失败：${String(failure)}`, 'warn');
    } finally {
      setBusyKey(null);
    }
  }

  async function queueKit(kit: StarterKit) {
    const missing = kit.files.filter((f) => !f.installed);
    if (!missing.length) {
      showToast('该套装所有模型均已就绪', 'keep');
      return;
    }
    setBusyKey(kit.id);
    let ok = 0;
    try {
      for (const file of missing) {
        await enqueueModelDownload({
          endpoint,
          installPath,
          source: 'huggingface',
          title: file.label,
          url: file.downloadUrl,
          fileName: file.fileName,
          kind: file.kind,
          totalBytes: file.approxSizeMb * 1024 * 1024,
        });
        ok++;
      }
      onQueued();
      showToast(`已将 ${ok} 个模型加入下载队列，将自动归位到 ComfyUI 目录`, 'keep');
    } catch (failure) {
      showToast(`加入队列失败（已添加 ${ok} 个）：${String(failure)}`, 'warn');
    } finally {
      setBusyKey(null);
    }
  }

  if (!desktop) {
    return <p role="status" className="text-[13px] text-ink-secondary">在 Ekaki 桌面端查看并一键安装新手底模套装。</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-ink-secondary">
        <p>
          按当前显卡显存推荐经实测跑通的公开模型组合，自动归位到
          <span className="mx-1 font-mono text-ink">models/diffusion_models · checkpoints · text_encoders · vae · upscale_models</span>。
          {!installPath.trim() && (
            <button
              type="button"
              onClick={() => setComfyInstallerOpen(true)}
              className="ml-1.5 font-semibold text-primary-text underline underline-offset-2"
            >
              还没有 ComfyUI？点击一键安装
            </button>
          )}
        </p>
      </div>

      {error && <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-[12px] text-danger-text">{error}</p>}

      {loading && !kits.length ? (
        <div className="flex items-center gap-2 py-6 text-[13px] text-ink-muted">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" /> 正在检测本机已有模型…
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {kits.map((kit) => {
            const missingCount = kit.files.filter((f) => !f.installed).length;
            return (
              <article
                key={kit.id}
                className="flex flex-col gap-3 rounded-card border border-border-subtle/65 bg-surface p-4 shadow-none transition-colors hover:border-border-strong/80"
              >
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">{kit.name}</h2>
                    {kit.recommended && (
                      <Badge variant="keep">
                        <Sparkles className="size-3" aria-hidden="true" /> 推荐
                      </Badge>
                    )}
                  </div>
                  <p className="text-[12px] leading-relaxed text-ink-secondary">{kit.summary}</p>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-ink-muted tabular-nums">
                    <span>显存 ≥ {kit.minVramGb} GB</span>
                    <span>总计约 {kit.totalApproxGb} GB</span>
                    <span>{kit.allInstalled ? '全部已就绪' : `缺 ${missingCount} 个文件`}</span>
                  </div>
                </div>

                <ul className="flex-1 divide-y divide-border-subtle border-y border-border-subtle text-[12px]">
                  {kit.files.map((file) => (
                    <li key={file.id} className="flex items-start justify-between gap-2 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-ink">{file.label}</span>
                          {file.installed && (
                            <span className="inline-flex items-center gap-0.5 text-[11px] text-keep-text">
                              <CheckCircle2 className="size-3" aria-hidden="true" /> 已就绪
                            </span>
                          )}
                        </div>
                        <div className="truncate font-mono text-[10.5px] text-ink-muted" title={file.fileName}>
                          models/{file.targetFolder}/{file.fileName}
                        </div>
                        <div className="font-mono text-[10.5px] text-ink-muted tabular-nums">
                          约 {formatBytes(file.approxSizeMb * 1024 * 1024)}
                        </div>
                      </div>
                      {!file.installed && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busyKey !== null}
                          onClick={() => void queueFile(file)}
                        >
                          <Download className="size-3.5" aria-hidden="true" />
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>

                <Button
                  type="button"
                  variant={kit.allInstalled ? 'secondary' : 'primary'}
                  size="md"
                  disabled={kit.allInstalled || busyKey !== null}
                  onClick={() => void queueKit(kit)}
                >
                  {busyKey === kit.id ? (
                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : kit.allInstalled ? (
                    <CheckCircle2 className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Download className="size-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {kit.allInstalled ? '全部模型已就绪' : `一键安装缺少的 ${missingCount} 个文件`}
                  </span>
                </Button>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function HuggingFaceTab({
  initialQuery = '',
  onQueued,
}: {
  initialQuery?: string;
  onQueued: () => void;
}) {
  const endpoint = useStudioStore((s) => s.comfyEndpoint);
  const installPath = useStudioStore((s) => s.comfyInstallPath);
  const showToast = useStudioStore((s) => s.showToast);
  const desktop = isTauriRuntime();

  const [query, setQuery] = useState(initialQuery);
  const [repos, setRepos] = useState<HfRepoSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expandedRepo, setExpandedRepo] = useState<string | null>(null);
  const [repoFiles, setRepoFiles] = useState<Record<string, HfRepoFile[]>>({});
  const [filesLoading, setFilesLoading] = useState<string | null>(null);
  const [kindOverrides, setKindOverrides] = useState<Record<string, ModelFolderKind>>({});
  const [busyFile, setBusyFile] = useState<string | null>(null);

  useEffect(() => {
    if (initialQuery) setQuery(initialQuery);
  }, [initialQuery]);

  async function search(event?: FormEvent) {
    event?.preventDefault();
    if (!desktop || !query.trim() || loading) return;
    setLoading(true);
    setError('');
    try {
      const list = await searchHfModels(query.trim(), 18);
      setRepos(list);
      if (!list.length) setError('未找到匹配的 Hugging Face 仓库，请尝试英文模型名或作者/仓库名。');
    } catch (failure) {
      setError(String(failure));
    } finally {
      setLoading(false);
    }
  }

  async function toggleRepo(repoId: string) {
    if (expandedRepo === repoId) {
      setExpandedRepo(null);
      return;
    }
    setExpandedRepo(repoId);
    if (repoFiles[repoId]) return;
    setFilesLoading(repoId);
    try {
      const files = await listHfRepoFiles(repoId);
      setRepoFiles((prev) => ({ ...prev, [repoId]: files }));
    } catch (failure) {
      showToast(`读取仓库文件失败：${String(failure)}`, 'warn');
    } finally {
      setFilesLoading(null);
    }
  }

  async function enqueue(repoId: string, file: HfRepoFile) {
    const kind = kindOverrides[file.downloadUrl] ?? file.inferredKind;
    setBusyFile(file.downloadUrl);
    try {
      await enqueueModelDownload({
        endpoint,
        installPath,
        source: 'huggingface',
        title: `${repoId} · ${file.fileName}`,
        url: file.downloadUrl,
        fileName: file.fileName,
        kind,
        totalBytes: file.sizeBytes,
        expectedSha256: file.sha256,
      });
      onQueued();
      showToast(`已加入下载队列 → models/${MODEL_FOLDER_LABELS[kind].match(/\(([^)]+)\)/)?.[1] ?? file.targetFolder}`, 'keep');
    } catch (failure) {
      showToast(`加入下载队列失败：${String(failure)}`, 'warn');
    } finally {
      setBusyFile(null);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <form onSubmit={(e) => void search(e)} className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          aria-label="搜索 Hugging Face 模型"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索底模、VAE、编码器、放大模型（如 Anima / qwen_image_vae / UltraSharp）"
          className={`${inputCls} min-w-52 flex-1`}
        />
        <Button type="submit" variant="primary" size="md" disabled={!desktop || loading || !query.trim()}>
          <Search className="size-3.5" aria-hidden="true" />
          <span>{loading ? '搜索中…' : '搜索仓库'}</span>
        </Button>
      </form>

      {!desktop && <p role="status" className="text-[13px] text-ink-secondary">在 Ekaki 桌面端搜索 Hugging Face 模型。</p>}
      {error && <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-[12px] text-danger-text">{error}</p>}

      {repos.length > 0 && (
        <ul className="divide-y divide-border-subtle/55 rounded-card border border-border-subtle/65 bg-surface shadow-none">
          {repos.map((repo) => {
            const expanded = expandedRepo === repo.id;
            const files = repoFiles[repo.id];
            return (
              <li key={repo.id} className="p-3">
                <button
                  type="button"
                  onClick={() => void toggleRepo(repo.id)}
                  className="flex w-full items-center justify-between gap-2 text-left"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {expanded ? (
                      <ChevronDown className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
                    )}
                    <span className="truncate font-mono text-[13px] font-semibold text-ink">{repo.id}</span>
                    {repo.gated && (
                      <Badge variant="warn">
                        <Lock className="size-3" aria-hidden="true" /> 需 Token
                      </Badge>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
                    下载 {repo.downloads.toLocaleString()} · ♥ {repo.likes.toLocaleString()}
                  </span>
                </button>

                {expanded && (
                  <div className="mt-2.5 border-t border-border-subtle pt-2.5">
                    {filesLoading === repo.id ? (
                      <div className="flex items-center gap-2 text-[12px] text-ink-muted">
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> 正在读取仓库权重文件…
                      </div>
                    ) : !files?.length ? (
                      <p className="text-[12px] text-ink-muted">该仓库未发现 .safetensors / .pth / .gguf 权重文件。</p>
                    ) : (
                      <ul className="divide-y divide-border-subtle text-[12px]">
                        {files.map((file) => {
                          const kind = kindOverrides[file.downloadUrl] ?? file.inferredKind;
                          return (
                            <li key={file.path} className="flex flex-wrap items-center justify-between gap-2 py-2">
                              <div className="min-w-0 flex-1">
                                <div className="break-all font-mono font-medium text-ink">{file.path}</div>
                                <div className="font-mono text-[11px] text-ink-muted tabular-nums">
                                  {formatBytes(file.sizeBytes)}
                                </div>
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <select
                                  aria-label={`选择 ${file.fileName} 存放目录`}
                                  value={kind}
                                  onChange={(e) =>
                                    setKindOverrides((prev) => ({
                                      ...prev,
                                      [file.downloadUrl]: e.target.value as ModelFolderKind,
                                    }))
                                  }
                                  className="h-8 rounded-control border border-border-strong bg-surface px-2 text-[11.5px] text-ink"
                                >
                                  {FOLDER_OPTIONS.map(([val, label]) => (
                                    <option key={val} value={val}>{label}</option>
                                  ))}
                                </select>
                                <Button
                                  type="button"
                                  variant="soft"
                                  size="sm"
                                  disabled={busyFile !== null}
                                  onClick={() => void enqueue(repo.id, file)}
                                >
                                  <Download className="size-3.5" aria-hidden="true" />
                                  <span>加入队列</span>
                                </Button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function DirectUrlTab({ onQueued }: { onQueued: () => void }) {
  const endpoint = useStudioStore((s) => s.comfyEndpoint);
  const installPath = useStudioStore((s) => s.comfyInstallPath);
  const showToast = useStudioStore((s) => s.showToast);
  const desktop = isTauriRuntime();

  const [urlInput, setUrlInput] = useState('');
  const [parsed, setParsed] = useState<ParsedModelUrl | null>(null);
  const [kind, setKind] = useState<ModelFolderKind>('checkpoint');
  const [fileName, setFileName] = useState('');
  const [repoFiles, setRepoFiles] = useState<HfRepoFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleParse(event: FormEvent) {
    event.preventDefault();
    if (!desktop || !urlInput.trim()) return;
    setBusy(true);
    setError('');
    setParsed(null);
    setRepoFiles([]);
    try {
      const info = await parseModelUrl(urlInput.trim());
      setParsed(info);
      setKind(info.inferredKind);
      setFileName(info.fileName);
      if (info.needsRepoBrowse && info.repoId) {
        const files = await listHfRepoFiles(info.repoId);
        setRepoFiles(files);
        if (!files.length) setError('该仓库中未发现可下载的权重文件。');
      }
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function enqueueParsed() {
    if (!parsed || !parsed.downloadUrl) return;
    setBusy(true);
    try {
      await enqueueModelDownload({
        endpoint,
        installPath,
        source: parsed.source,
        title: parsed.title,
        url: parsed.downloadUrl,
        fileName: fileName.trim() || parsed.fileName,
        kind,
        totalBytes: parsed.sizeBytes,
        expectedSha256: parsed.sha256,
      });
      onQueued();
      showToast('已加入下载队列并自动按目录归位', 'keep');
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function enqueueRepoFile(file: HfRepoFile) {
    setBusy(true);
    try {
      await enqueueModelDownload({
        endpoint,
        installPath,
        source: 'huggingface',
        title: file.fileName,
        url: file.downloadUrl,
        fileName: file.fileName,
        kind: file.inferredKind,
        totalBytes: file.sizeBytes,
        expectedSha256: file.sha256,
      });
      onQueued();
      showToast(`已加入下载队列：${file.fileName}`, 'keep');
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-[12px] text-ink-secondary">
        粘贴 Hugging Face 文件/仓库链接、Civitai 直接下载链接或 ModelScope 权重直链，Ekaki 会自动识别类型并放入对应 ComfyUI 目录。
      </p>

      <form onSubmit={(e) => void handleParse(e)} className="flex flex-wrap items-center gap-2">
        <input
          type="url"
          aria-label="模型下载链接"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder="https://huggingface.co/.../resolve/main/model.safetensors"
          className={`${inputCls} min-w-60 flex-1 font-mono`}
        />
        <Button type="submit" variant="primary" size="md" disabled={!desktop || busy || !urlInput.trim()}>
          <Link2 className="size-3.5" aria-hidden="true" />
          <span>{busy ? '解析中…' : '解析链接'}</span>
        </Button>
      </form>

      {error && <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-[12px] text-danger-text">{error}</p>}

      {parsed && !parsed.needsRepoBrowse && (
        <div className="flex flex-col gap-3 rounded-card border border-border-subtle/65 bg-surface p-4 text-[12.5px] shadow-none">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-ink">{parsed.title}</span>
            <a
              href={parsed.downloadUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[11.5px] text-primary-text hover:underline"
            >
              查看链接 <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11.5px] text-ink-secondary">保存文件名</span>
              <input
                value={fileName}
                onChange={(e) => setFileName(e.target.value)}
                className={`${inputCls} font-mono`}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11.5px] text-ink-secondary">归位目录</span>
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as ModelFolderKind)}
                className={inputCls}
              >
                {FOLDER_OPTIONS.map(([val, label]) => (
                  <option key={val} value={val}>{label}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex justify-end">
            <Button type="button" variant="primary" size="md" disabled={busy} onClick={() => void enqueueParsed()}>
              <Download className="size-3.5" aria-hidden="true" />
              <span>加入下载队列并自动归位</span>
            </Button>
          </div>
        </div>
      )}

      {parsed?.needsRepoBrowse && repoFiles.length > 0 && (
        <ul className="divide-y divide-border-subtle/55 rounded-card border border-border-subtle/65 bg-surface text-[12px] shadow-none">
          {repoFiles.map((file) => (
            <li key={file.path} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="break-all font-mono font-medium text-ink">{file.path}</div>
                <div className="font-mono text-[11px] text-ink-muted tabular-nums">
                  {formatBytes(file.sizeBytes)} · models/{file.targetFolder}
                </div>
              </div>
              <Button type="button" variant="soft" size="sm" disabled={busy} onClick={() => void enqueueRepoFile(file)}>
                <Download className="size-3.5" aria-hidden="true" />
                <span>加入队列</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
