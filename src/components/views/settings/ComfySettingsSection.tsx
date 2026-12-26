import { useState } from 'react';
import { CheckCircle2, CircleDashed, FolderOpen, FolderSearch, Play, RefreshCw, Server, Stethoscope } from 'lucide-react';
import { ComfyOutputRootSettings } from '@/components/views/settings/ComfyOutputRootSettings';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { resolveComfyInstallPath } from '@/lib/modelHubApi';
import { isTauriRuntime, pickWorkspaceFolder } from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';

function detectComfyKindTag(path: string): string {
  const lower = path.toLowerCase();
  if (lower.includes('绘世')) return '绘世整合包';
  if (lower.endsWith('comfyui.exe')) return '桌面版';
  if (lower.endsWith('run_cpu.bat')) return 'CPU 便携版';
  return '官方便携版';
}

export function ComfySettingsSection({ outputEndpoint }: { outputEndpoint: string | null }) {
  const comfyEndpoint = useStudioStore((s) => s.comfyEndpoint);
  const setComfyEndpoint = useStudioStore((s) => s.setComfyEndpoint);
  const comfyInstallPath = useStudioStore((s) => s.comfyInstallPath);
  const setComfyInstallPath = useStudioStore((s) => s.setComfyInstallPath);
  const detectedComfyPaths = useStudioStore((s) => s.detectedComfyPaths);
  const comfyConnected = useStudioStore((s) => s.comfyConnected);
  const comfyLaunching = useStudioStore((s) => s.comfyLaunching);
  const comfyEnv = useStudioStore((s) => s.comfyEnv);
  const envInspecting = useStudioStore((s) => s.envInspecting);
  const selectedCheckpoint = useStudioStore((s) => s.selectedCheckpoint);
  const selectedModelKind = useStudioStore((s) => s.selectedModelKind);
  const selectedClip = useStudioStore((s) => s.selectedClip);
  const selectedVae = useStudioStore((s) => s.selectedVae);
  const setSelectedModel = useStudioStore((s) => s.setSelectedModel);
  const setSelectedClip = useStudioStore((s) => s.setSelectedClip);
  const setSelectedVae = useStudioStore((s) => s.setSelectedVae);
  const refreshComfyEnvironment = useStudioStore(
    (s) => s.refreshComfyEnvironment,
  );
  const freeComfyMemory = useStudioStore((s) => s.freeComfyMemory);
  const scanComfyPaths = useStudioStore((s) => s.scanComfyPaths);
  const launchLocalComfy = useStudioStore((s) => s.launchLocalComfy);
  const setComfyInstallerOpen = useStudioStore((s) => s.setComfyInstallerOpen);
  const openModelHub = useStudioStore((s) => s.openModelHub);
  const showToast = useStudioStore((s) => s.showToast);
  const [pathWarning, setPathWarning] = useState('');

  async function applyPickedPath(rawPath: string) {
    try {
      const resolved = await resolveComfyInstallPath(rawPath);
      if (resolved.resolvedPath) {
        setComfyInstallPath(resolved.resolvedPath);
        setPathWarning(resolved.warning ?? '');
        if (resolved.resolvedPath !== rawPath && resolved.kindLabel) {
          showToast(`已自动识别${resolved.kindLabel}启动路径`, 'keep');
        }
      } else {
        setPathWarning(resolved.warning ?? '未能识别该目录中的 ComfyUI 启动入口');
        if (resolved.warning) showToast(resolved.warning, 'warn');
      }
    } catch {
      setComfyInstallPath(rawPath);
      setPathWarning('');
    }
  }

  const stats = comfyEnv
    ? [
        { label: 'Checkpoints', value: comfyEnv.checkpoints.length },
        { label: 'UNET', value: comfyEnv.diffusion_models.length },
        { label: 'Encoder', value: comfyEnv.text_encoders.length },
        { label: 'VAE', value: comfyEnv.vaes.length },
        { label: 'LoRA', value: comfyEnv.loras.length },
      ]
    : [];

  return (
    <section
      id="settings-comfy"
      className="flex flex-col gap-4 pb-2"
    >
      {/* Panel 1: Connection & Process Management */}
      <div className="flex flex-col gap-4 rounded-card border border-border-subtle/60 bg-surface p-5 shadow-none">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="grid size-8 shrink-0 place-items-center rounded-control bg-primary-soft/80 text-primary-text"
            >
              <Server className="size-4" />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">
                  本地 ComfyUI 连接与托管
                </h2>
                <Badge variant={comfyConnected ? 'keep' : 'outline'}>
                  {comfyConnected ? '在线运行中' : '未连接'}
                </Badge>
              </div>
              <p className="mt-0.5 text-[12px] text-ink-muted">
                设置本机 ComfyUI 服务地址与启动脚本，由工作台直接扫描或托管唤醒。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="soft" size="md" onClick={() => setComfyInstallerOpen(true)}>
              <span>一键安装便携版</span>
            </Button>
            <Button variant="secondary" size="md" onClick={() => openModelHub({ tab: 'kits' })}>
              <span>模型中心</span>
            </Button>
            <Button variant="secondary" size="md" onClick={() => void scanComfyPaths()}>
              <FolderSearch className="size-3.5" aria-hidden="true" />
              <span>自动扫描本机安装</span>
            </Button>
            <Button
              variant="primary"
              size="md"
              disabled={comfyLaunching || comfyConnected}
              onClick={() => void launchLocalComfy()}
            >
              <Play className="size-3.5" aria-hidden="true" />
              <span>
                {comfyConnected
                  ? '已连接运行中'
                  : comfyLaunching
                    ? '启动中…'
                    : '启动本地 ComfyUI'}
              </span>
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-ink-secondary">
            <span>ComfyUI HTTP/WS 地址</span>
            <Input
              type="text"
              value={comfyEndpoint}
              onChange={(e) => setComfyEndpoint(e.target.value)}
              className="bg-canvas font-mono focus:bg-surface"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-ink-secondary">
            <span>ComfyUI 位置（支持自动扫描、浏览或拖入路径）</span>
            <div
              className="flex items-center gap-2"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const droppedFile = e.dataTransfer.files[0] as (File & { path?: string }) | undefined;
                const candidate = droppedFile?.path || e.dataTransfer.getData('text/plain').trim();
                if (candidate && isTauriRuntime()) void applyPickedPath(candidate);
              }}
            >
              <Input
                type="text"
                value={comfyInstallPath}
                onChange={(e) => {
                  setComfyInstallPath(e.target.value);
                  setPathWarning('');
                }}
                placeholder="留空自动扫描，或选择/拖入 ComfyUI 目录"
                className="flex-1 bg-canvas font-mono focus:bg-surface"
              />
              {isTauriRuntime() && (
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  className="shrink-0"
                  onClick={() => {
                    void pickWorkspaceFolder().then((folder) => {
                      if (folder) void applyPickedPath(folder);
                    });
                  }}
                >
                  <FolderOpen className="size-3.5" aria-hidden="true" />
                  <span>浏览目录</span>
                </Button>
              )}
            </div>
            {pathWarning && (
              <span role="alert" className="text-[11.5px] font-normal text-warn-text">
                {pathWarning}
              </span>
            )}
          </label>
        </div>

        {detectedComfyPaths.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 rounded-control border border-border-subtle bg-canvas px-3 py-2">
            <span className="font-mono text-[11px] font-semibold text-ink-muted">已发现：</span>
            {detectedComfyPaths.map((path) => (
              <button
                key={path}
                type="button"
                onClick={() => {
                  setComfyInstallPath(path);
                  setPathWarning('');
                }}
                className={cn(
                  'inline-flex flex-wrap items-center gap-1.5 rounded-chip border px-2 py-0.5 font-mono text-[11px] transition-colors',
                  comfyInstallPath === path
                    ? 'border-primary bg-primary-soft font-semibold text-primary-text'
                    : 'border-border-subtle bg-surface text-ink-secondary hover:border-primary/60',
                )}
              >
                <span className="rounded-chip bg-surface-subtle px-1 py-px font-sans text-[10px] font-medium text-ink-secondary">
                  {detectComfyKindTag(path)}
                </span>
                <span>{path}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* Panel 2: Local Output Root */}
      <ComfyOutputRootSettings
        key={outputEndpoint ?? comfyEndpoint}
        endpoint={outputEndpoint ?? comfyEndpoint}
        connected={outputEndpoint === null && comfyConnected}
        historical={outputEndpoint !== null && outputEndpoint !== comfyEndpoint}
      />

      {/* Panel 3: Local Environment Inspection & Default Checkpoint */}
      <div className="flex flex-col gap-4 rounded-card border border-border-subtle/60 bg-surface p-5 shadow-none">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="grid size-8 shrink-0 place-items-center rounded-control bg-primary-soft/80 text-primary-text"
            >
              <Stethoscope className="size-4" />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">
                本地环境体检（模型与关键节点）
              </h2>
              <p className="mt-0.5 text-[12px] text-ink-muted">
                {comfyConnected
                  ? comfyEnv
                    ? '已获取当前 ComfyUI 节点与模型清单，可在下方锁定默认底模。'
                    : '已连接，等待体检结果…'
                  : '连接本地 ComfyUI 后自动执行节点与模型检查'}
              </p>
            </div>
          </div>

          {comfyConnected ? (
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={envInspecting}
                onClick={() => void refreshComfyEnvironment()}
              >
                <RefreshCw
                  className={cn('size-3.5', envInspecting && 'animate-spin')}
                  aria-hidden="true"
                />
                <span>{envInspecting ? '体检中…' : '刷新体检'}</span>
              </Button>
              <button
                type="button"
                onClick={() => void freeComfyMemory()}
                className="h-7 rounded-control border border-warn/50 bg-warn-soft px-2.5 text-[11.5px] font-semibold text-warn-text transition-colors hover:bg-warn hover:text-ink-on-dark"
              >
                释放显存 (/free)
              </button>
            </div>
          ) : null}
        </div>

        {!comfyConnected ? (
          <div className="rounded-card border border-dashed border-border-subtle bg-app/45 px-4 py-4 text-[12px] leading-relaxed text-ink-secondary">
            连接 ComfyUI 后，此处将实时展示本地 Checkpoints / UNET / LoRA 数量、FaceDetailer 与 ControlNet 安装状态及默认底模选择。
          </div>
        ) : comfyEnv ? (
          <div className="flex flex-col gap-3.5">
            <div className="grid grid-cols-2 divide-y divide-border-subtle rounded-control border border-border-subtle bg-canvas sm:grid-cols-5 sm:divide-x sm:divide-y-0">
              {stats.map((stat) => (
                <div key={stat.label} className="flex flex-col gap-0.5 px-3.5 py-2.5">
                  <span className="font-mono text-[10.5px] text-ink-muted">{stat.label}</span>
                  <span className="font-mono text-[17px] font-bold text-ink tabular-nums">
                    {stat.value}
                  </span>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-chip px-2 py-0.5 font-semibold',
                  comfyEnv.has_ipadapter
                    ? 'bg-keep-soft text-keep-text'
                    : 'bg-surface-subtle text-ink-muted',
                )}
              >
                {comfyEnv.has_ipadapter ? (
                  <CheckCircle2 className="size-3" aria-hidden="true" />
                ) : (
                  <CircleDashed className="size-3" aria-hidden="true" />
                )}
                IPAdapter（预留）
              </span>
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-chip px-2 py-0.5 font-semibold',
                  comfyEnv.has_facedetailer
                    ? 'bg-keep-soft text-keep-text'
                    : 'bg-surface-subtle text-ink-muted',
                )}
              >
                {comfyEnv.has_facedetailer ? (
                  <CheckCircle2 className="size-3" aria-hidden="true" />
                ) : (
                  <CircleDashed className="size-3" aria-hidden="true" />
                )}
                FaceDetailer：{comfyEnv.has_facedetailer ? '已安装' : '未安装'}
              </span>
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-chip px-2 py-0.5 font-semibold',
                  comfyEnv.has_controlnet
                    ? 'bg-keep-soft text-keep-text'
                    : 'bg-surface-subtle text-ink-muted',
                )}
              >
                {comfyEnv.has_controlnet ? (
                  <CheckCircle2 className="size-3" aria-hidden="true" />
                ) : (
                  <CircleDashed className="size-3" aria-hidden="true" />
                )}
                ControlNet：{comfyEnv.has_controlnet ? '已安装' : '未安装'}
              </span>
            </div>

            {comfyEnv.checkpoints.length > 0 ||
            comfyEnv.diffusion_models.length > 0 ? (
              <div className="flex flex-col gap-2.5 border-t border-border-subtle pt-3">
                <label className="flex flex-col gap-1.5 text-[12px] font-medium text-ink-secondary">
                  <span>默认生成底模（支持一体 Checkpoint 与分体 UNET）</span>
                  <select
                    value={
                      selectedCheckpoint
                        ? `${selectedModelKind}::${selectedCheckpoint}`
                        : ''
                    }
                    onChange={(e) => {
                      const [kind, ...rest] = e.target.value.split('::');
                      const modelName = rest.join('::');
                      setSelectedModel(
                        modelName,
                        kind === 'unet' ? 'unet' : 'checkpoint',
                      );
                    }}
                    className="h-9 rounded-control border border-border-strong bg-canvas px-2.5 font-mono text-[12px] text-ink focus:border-primary focus:bg-surface focus:outline-none"
                  >
                    <option value="">自动选择</option>
                    {comfyEnv.checkpoints.length > 0 ? (
                      <optgroup label="一体底模（models/checkpoints）">
                        {comfyEnv.checkpoints.map((ckpt) => (
                          <option
                            key={`ckpt:${ckpt}`}
                            value={`checkpoint::${ckpt}`}
                          >
                            {ckpt}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                    {comfyEnv.diffusion_models.length > 0 ? (
                      <optgroup label="分体底模（models/diffusion_models · UNET）">
                        {comfyEnv.diffusion_models.map((unet) => (
                          <option key={`unet:${unet}`} value={`unet::${unet}`}>
                            {unet}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                  </select>
                </label>

                {selectedCheckpoint && selectedModelKind === 'unet' ? (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <label className="flex flex-col gap-1.5 text-[12px] font-medium text-ink-secondary">
                      <span>Text Encoder（CLIPLoader）</span>
                      <select
                        value={selectedClip}
                        onChange={(e) => setSelectedClip(e.target.value)}
                        className="h-9 rounded-control border border-border-strong bg-canvas px-2.5 font-mono text-[12px] text-ink focus:border-primary focus:bg-surface focus:outline-none"
                      >
                        <option value="">自动匹配</option>
                        {comfyEnv.text_encoders.map((clip) => (
                          <option key={clip} value={clip}>
                            {clip}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-1.5 text-[12px] font-medium text-ink-secondary">
                      <span>VAE（VAELoader）</span>
                      <select
                        value={selectedVae}
                        onChange={(e) => setSelectedVae(e.target.value)}
                        className="h-9 rounded-control border border-border-strong bg-canvas px-2.5 font-mono text-[12px] text-ink focus:border-primary focus:bg-surface focus:outline-none"
                      >
                        <option value="">自动匹配</option>
                        {comfyEnv.vaes.map((vae) => (
                          <option key={vae} value={vae}>
                            {vae}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="font-mono text-[11.5px] text-warn-text">
                当前 ComfyUI 未列出本地底模，请检查连接的实例。
              </p>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
