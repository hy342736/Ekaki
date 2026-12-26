import { useEffect, useState } from 'react';
import { BookOpen, Cpu } from 'lucide-react';
import {
  MarineAmbientPixels,
  MarineCornerHalftone,
} from '@/components/comfy/MarinePixelBackdrop';
import { CustomWorkflowLibrary, type WorkflowFileProps } from '@/components/views/profiles/CustomWorkflowLibrary';
import { BUILTIN_PROFILES } from '@/data/modelProfiles';
import { compileModelRecipe, isTauriRuntime } from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';

interface InstalledModel {
  key: string;
  name: string;
  kind: 'checkpoint' | 'unet';
  profileId: string;
  profileName: string;
  builtin: boolean;
  failed: boolean;
  params: { sampler: string; steps: number; cfg: number } | null;
}

export function DialectProfilesView(props: WorkflowFileProps) {
  const activeProfileId = useStudioStore((s) => s.activeProfileId);
  const setActiveProfileId = useStudioStore((s) => s.setActiveProfileId);
  const comfyEnv = useStudioStore((s) => s.comfyEnv);
  const comfyInstallPath = useStudioStore((s) => s.comfyInstallPath);
  const comfyConnected = useStudioStore((s) => s.comfyConnected);

  const [installed, setInstalled] = useState<InstalledModel[]>([]);
  const [detecting, setDetecting] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime() || !comfyEnv) {
      setInstalled([]);
      setDetecting(false);
      return;
    }

    const models = [
      ...comfyEnv.checkpoints.map((name) => ({ name, kind: 'checkpoint' as const })),
      ...comfyEnv.diffusion_models.map((name) => ({ name, kind: 'unet' as const })),
    ];
    if (models.length === 0) {
      setInstalled([]);
      setDetecting(false);
      return;
    }

    let cancelled = false;
    setDetecting(true);
    void Promise.all(
      models.map(async ({ name, kind }): Promise<InstalledModel> => {
        const key = `${kind}::${name}`;
        try {
          const recipe = await compileModelRecipe({
            model: name,
            model_kind: kind,
            install_path: comfyInstallPath,
            profile_override: null,
            positive: '',
            negative: '',
          });
          const builtin = !recipe.detected_profile_id.startsWith('_');
          return {
            key,
            name,
            kind,
            profileId: recipe.detected_profile_id,
            profileName: recipe.profile.display_name,
            builtin,
            failed: false,
            // 无内置方言的底模只沿用通用方言，不展示未经确认的采样参数。
            params: builtin
              ? {
                  sampler: recipe.profile.recommended_params.sampler,
                  steps: recipe.profile.recommended_params.steps,
                  cfg: recipe.profile.recommended_params.cfg,
                }
              : null,
          };
        } catch {
          return { key, name, kind, profileId: '', profileName: '', builtin: false, failed: true, params: null };
        }
      }),
    ).then((result) => {
      if (cancelled) return;
      setInstalled(result);
      setDetecting(false);
    });

    return () => {
      cancelled = true;
    };
  }, [comfyEnv, comfyInstallPath]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-app">
      <MarineAmbientPixels variant="constellation" />
      <MarineCornerHalftone />

      <div className="relative z-10 flex min-h-0 flex-1 flex-col overflow-y-auto px-8 py-6">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
          <div className="border-b border-border-subtle/80 pb-4">
            <h1 className="font-serif text-[22px] font-bold tracking-tight text-ink">
              底模方言与工作流
            </h1>
            <p className="mt-1 text-[13px] text-ink-secondary">
              统一划分为「标签类语言（_base_tags）」与「自然语言描述（_base_natural）」两套基础语法，并支持导入、核对与管理本机 ComfyUI API 工作流。
            </p>
          </div>

          <CustomWorkflowLibrary {...props} />

          <section aria-labelledby="dialect-profiles-heading" className="flex flex-col gap-3.5">
            <div>
              <h2 id="dialect-profiles-heading" className="text-[15px] font-bold text-ink">
                底模方言档案（profiles/）
              </h2>
              <p className="mt-0.5 text-[12.5px] text-ink-secondary">
                档案把提示词归为「标签类」或「自然语言」两套语法，仅轻量覆写质量词并推荐各底模默认采样参数，点击可切换当前默认方言预设。
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
              {BUILTIN_PROFILES.map((prof) => {
                const active = prof.id === activeProfileId;
                return (
                  <button
                    key={prof.id}
                    type="button"
                    onClick={() => setActiveProfileId(prof.id)}
                    className={cn(
                      'flex flex-col gap-2.5 rounded-card border bg-surface p-4 text-left shadow-subtle transition-all',
                      active
                        ? 'border-primary/70 ring-1 ring-primary/20 shadow-card'
                        : 'border-border-subtle/85 hover:border-primary/45 hover:shadow-card',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2 text-[15px] font-bold text-ink">
                        <BookOpen className="size-4 text-primary" aria-hidden="true" />
                        <span>{prof.name}</span>
                      </span>
                      {prof.syntax !== 'auto' ? (
                        <span
                          className={cn(
                            'rounded-chip px-2 py-0.5 font-mono text-[10.5px] font-bold',
                            prof.syntax === 'tag_based'
                              ? 'bg-primary-soft text-primary-text'
                              : 'bg-iris-soft text-iris-text',
                          )}
                        >
                          {prof.syntax === 'tag_based' ? '标签类语法' : '自然语言'}
                        </span>
                      ) : null}
                    </div>
                    <p className="text-[12.5px] text-ink-secondary">{prof.summary}</p>
                    {prof.syntax !== 'auto' ? (
                      <div className="flex items-center justify-between border-t border-border-subtle pt-2 font-mono text-[11px] text-ink-muted tabular-nums">
                        <span>{prof.file}</span>
                        <span>
                          {prof.sampler} · {prof.steps}步 · CFG {prof.cfg}
                        </span>
                      </div>
                    ) : (
                      <div className="mt-auto border-t border-border-subtle pt-2 font-mono text-[11px] text-ink-muted">
                        自动识别底模并应用推荐采样参数
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </section>

          <section aria-labelledby="installed-models-heading" className="flex flex-col gap-3.5">
            <div>
              <h2 id="installed-models-heading" className="text-[15px] font-bold text-ink">
                本机已安装底模
              </h2>
              <p className="mt-0.5 text-[12.5px] text-ink-secondary">
                按本机 ComfyUI 清单列出已识别的底模。没有内置方言的底模沿用通用方言，不预设采样参数。
              </p>
            </div>

            {!comfyConnected || !comfyEnv ? (
              <p className="rounded-card border border-border-subtle bg-surface/92 px-3.5 py-3 text-[12.5px] text-ink-secondary">
                连接本地 ComfyUI 后显示已安装底模与识别到的方言。
              </p>
            ) : detecting && installed.length === 0 ? (
              <p className="rounded-card border border-border-subtle bg-surface/92 px-3.5 py-3 text-[12.5px] text-ink-secondary" role="status">
                正在识别已安装底模…
              </p>
            ) : installed.length === 0 ? (
              <p className="rounded-card border border-border-subtle bg-surface/92 px-3.5 py-3 text-[12.5px] text-ink-secondary">
                本机 ComfyUI 未扫描到底模文件。
              </p>
            ) : (
              <ul className="flex flex-col divide-y divide-border-subtle/80 rounded-card border border-border-subtle/85 bg-surface shadow-subtle">
                {installed.map((model) => (
                  <li key={model.key} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3.5 py-2.5">
                    <span className="flex min-w-0 items-center gap-2">
                      <Cpu className="size-4 shrink-0 text-primary" aria-hidden="true" />
                      <span className="truncate font-mono text-[12px] text-ink" title={model.name}>
                        {model.name}
                      </span>
                      <span className="shrink-0 rounded-chip bg-surface-subtle px-1.5 py-0.5 font-mono text-[10.5px] text-ink-secondary">
                        {model.kind === 'checkpoint' ? 'Checkpoint' : 'UNet'}
                      </span>
                    </span>

                    {model.failed ? (
                      <span className="font-mono text-[11px] text-ink-muted">
                        未能读取模型文件头 · 沿用通用方言
                      </span>
                    ) : model.builtin ? (
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-ink-muted tabular-nums">
                        <span className="text-primary-text">{model.profileName}</span>
                        {model.params && (
                          <span>
                            {model.params.sampler} · {model.params.steps}步 · CFG {model.params.cfg}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-ink-muted">
                        <span className="rounded-chip bg-warn-soft px-1.5 py-0.5 text-warn-text">
                          无内置方言
                        </span>
                        <span>沿用{model.profileName}</span>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
