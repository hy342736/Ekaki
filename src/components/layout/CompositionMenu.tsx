import * as Popover from '@radix-ui/react-popover';
import { useEffect, useState } from 'react';
import { ArrowDownUp, Layers2, X } from 'lucide-react';
import { LoraControls } from '@/components/comfy/LoraControls';
import { listLocalModels } from '@/lib/localModels';
import { listComfyLoras, type LoraEntry } from '@/lib/tauri-ipc';
import { compositionLabel } from '@/lib/generationOverrides';
import { useStudioStore } from '@/stores/studioStore';
import type { Composition } from '@/types/studio';

const field = 'mt-1 h-8 w-full min-w-0 rounded-control border border-border-subtle bg-canvas px-2 text-xs text-ink';
const toggle = 'flex items-center gap-2 text-[13px] font-medium text-ink';

export function CompositionMenu({ plan, quick, disabled }: { plan?: Composition; quick: boolean; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const setComposition = useStudioStore((s) => s.setComposition);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger disabled={disabled} aria-label="组合工作流" title={disabled ? '正在读取工作流或绑定不可用' : '组合二采与放大'}
        className="flex h-7 items-center gap-1 rounded-full px-2 transition-colors hover:bg-app hover:text-ink disabled:text-ink-muted/60 data-[active=true]:bg-primary-soft data-[active=true]:text-primary-text" data-active={!!plan}>
        <Layers2 className="size-3.5" />{plan ? compositionLabel(plan) : '组合'}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content side="top" align="end" sideOffset={10} collisionPadding={10} aria-label="组合工作流"
          className="z-50 max-h-[var(--radix-popover-content-available-height)] w-[min(22rem,calc(100vw-20px))] overflow-y-auto rounded-card border border-border-subtle bg-surface p-4 text-xs text-ink-secondary shadow-float">
          <CompositionForm initial={plan ?? (quick ? { second: { denoise: 0.36 }, upscale: { scale: 1.5 }, upscaleLast: false } : { upscaleLast: false })}
            apply={(next) => { setComposition(next); setOpen(false); }} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function CompositionForm({ initial, apply }: { initial: Composition; apply: (next: Composition | null) => void }) {
  const env = useStudioStore((s) => s.comfyEnv);
  const endpoint = useStudioStore((s) => s.comfyEndpoint);
  const path = useStudioStore((s) => s.comfyInstallPath);
  const [second, setSecond] = useState(!!initial.second);
  const [upscale, setUpscale] = useState(!!initial.upscale);
  const [pass, setPass] = useState(initial.second ?? { denoise: 0.36 });
  const [scale, setScale] = useState(initial.upscale ?? { scale: 1.5 });
  const [last, setLast] = useState(initial.upscaleLast);
  const [entries, setEntries] = useState<LoraEntry[]>([]);
  const [error, setError] = useState('');
  const models = env ? listLocalModels(env).filter(({ kind, name }) => kind === 'checkpoint' || /anima|krea2.*turbo/i.test(name)) : [];
  const loras = pass.loras ?? [];
  const draft = { second: second ? pass : undefined, upscale: upscale ? scale : undefined, upscaleLast: last };
  useEffect(() => {
    const { pushOverlay, popOverlay } = useStudioStore.getState();
    pushOverlay();
    return popOverlay;
  }, []);
  useEffect(() => {
    if (!second || !pass.model) return;
    let active = true;
    void listComfyLoras(endpoint, path, pass.model).then(
      (inventory) => { if (active) setEntries(Object.values(inventory.groups).flat()); },
      (reason) => { if (active) setError(String(reason)); },
    );
    return () => { active = false; };
  }, [second, pass.model, endpoint, path]);

  return (
    <form onSubmit={(event) => { event.preventDefault(); apply(second || upscale ? draft : null); }}>
      <div className="flex items-center justify-between gap-2 pb-3">
        <h3 className="font-serif text-base font-semibold text-ink">组合工作流</h3>
        <Popover.Close aria-label="关闭组合"><X className="size-4" /></Popover.Close>
      </div>
      <div className="flex min-h-8 items-center justify-between rounded-control bg-app px-2.5 font-medium text-primary-text">
        工作流{(second || upscale) && ' → ' + compositionLabel(draft)}
        {second && upscale && <button type="button" className="flex items-center gap-1" onClick={() => setLast(!last)}><ArrowDownUp className="size-3" />调换顺序</button>}
      </div>
      <div className="flex flex-col divide-y divide-border-subtle">
        <div className="space-y-2 py-3">
          <label className={toggle}><input type="checkbox" className="accent-primary" checked={second} onChange={(e) => setSecond(e.target.checked)} />二次采样</label>
          {second && <>
            <select aria-label="二采底模" className={field} value={pass.model ?? ''} onChange={(e) => {
              setEntries([]); setError('');
              setPass({ denoise: pass.denoise, model: e.target.value || undefined, loras: e.target.value ? [] : undefined });
            }}>
              <option value="">沿用一采底模与 LoRA</option>
              {pass.model && !models.some((m) => m.id === pass.model) && <option value={pass.model}>未找到 · {pass.model}</option>}
              {models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            {pass.model && <div>
              <select aria-label="添加二采 LoRA" className={field} value="" onChange={(event) => {
                const item = entries.find((entry) => entry.filename === event.target.value)!;
                setPass({ ...pass, loras: [...loras, { filename: item.filename, category: item.category, weight: 0.8, enabled: true }] });
              }}>
                <option value="" disabled>{entries.length ? '添加二采 LoRA' : '未列出兼容的 LoRA'}</option>
                {entries.filter((entry) => !loras.some((l) => l.filename === entry.filename)).map((entry) => <option key={entry.filename}>{entry.filename}</option>)}
              </select>
              {error && <p role="alert" className="text-warn-text">{error}</p>}
              {loras.map((item) => <div key={item.filename} className="grid grid-cols-[1fr_auto] gap-2">
                <LoraControls lora={item} onChange={(next) => setPass({ ...pass, loras: loras.map((l) => item === l ? next : l) })} />
                <button type="button" aria-label={'移除 ' + item.filename} onClick={() => setPass({ ...pass, loras: loras.filter((l) => l !== item) })}><X className="size-3" /></button>
              </div>)}
            </div>}
            <label className="flex items-center gap-2">重绘幅度
              <input aria-label="二采重绘幅度" className="min-w-0 flex-1 accent-primary" type="range" min="0.01" max="1" step="0.01" value={pass.denoise} onChange={(e) => setPass({ ...pass, denoise: e.target.valueAsNumber })} />
              <span className="font-mono tabular-nums">{pass.denoise.toFixed(2)}</span>
            </label>
            <details><summary className="cursor-pointer text-primary-text">采样参数</summary>
              <div className="mt-2 grid grid-cols-2 gap-2">
                {(['steps', 'cfg'] as const).map((key) => <label key={key}>{key === 'steps' ? '二采步数' : '二采 CFG'}
                  <input className={field + ' font-mono tabular-nums'} type="number"  min={key === 'steps' ? 1 : 0.5} max={key === 'steps' ? 80 : 20} step={key === 'steps' ? 1 : 0.1} placeholder="默认"
                    value={pass[key] ?? ''} onChange={(e) => setPass({ ...pass, [key]: e.target.value ? e.target.valueAsNumber : undefined })} />
                </label>)}
                {(['sampler', 'scheduler'] as const).map((key) => <label key={key} className="min-w-0">{key === 'sampler' ? '二采采样器' : '二采调度器'}
                  <select value={pass[key] ?? ''} className={field} onChange={(e) => setPass({ ...pass, [key]: e.target.value || undefined })}>
                    <option value="">默认</option>
                    {env?.[key === 'sampler' ? 'samplers' : 'schedulers']?.map((name) => <option key={name}>{name}</option>)}
                  </select>
                </label>)}
              </div>
            </details>
          </>}
        </div>
        <div className="space-y-2 py-3">
          <label className={toggle}><input type="checkbox" className="accent-primary" checked={upscale} onChange={(e) => setUpscale(e.target.checked)} />放大</label>
          {upscale && <div className="grid grid-cols-[1fr_5rem] gap-2">
            <select aria-label="放大模型" className={field} value={scale.model ?? ''} onChange={(e) => setScale({ ...scale, model: e.target.value || undefined })}>
              <option value="">Lanczos 插值</option>
              {scale.model && !env?.upscale_models?.includes(scale.model) && <option value={scale.model}>未找到 · {scale.model}</option>}
              {env?.upscale_models?.map((name) => <option key={name}>{name}</option>)}
            </select>
            <select aria-label="放大倍率" className={field + ' font-mono tabular-nums'} value={scale.scale} onChange={(e) => setScale({ ...scale, scale: Number(e.target.value) })}>
              {[1.25, 1.5, 1.75, 2].map((v) => <option key={v} value={v}>{v}×</option>)}
            </select>
          </div>}
        </div>
      </div>
      <div className="sticky -bottom-4 flex items-center justify-between border-t border-border-subtle bg-surface pt-3 pb-2">
        <button type="button" onClick={() => apply(null)}>仅用原工作流</button>
        <button type="submit" className="rounded-control bg-primary-text px-4 py-2 font-medium text-ink-on-dark">应用组合</button>
      </div>
    </form>
  );
}
