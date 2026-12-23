import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { Eraser, LockKeyhole, Paintbrush, RotateCcw, Sparkles, Undo2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { listCustomWorkflows, prepareAutoInpaint } from '@/lib/customWorkflows';
import { LoraControls } from '@/components/comfy/LoraControls';
import { listLocalModels } from '@/lib/localModels';
import { installComfyManagerPackages } from '@/lib/workflowDoctor';
import { compileModelRecipe, getLlmSettings, inspectInpaintTools, installInpaintTools, listComfyWorkflows, pickWorkspaceFolder, type ComfyEnvironment, type InpaintAdapterId, type LlmSettings } from '@/lib/tauri-ipc';
import { adapterAssets, adapterLabels, adapterRecipe, inpaintFamily, inpaintLoras, isSdxlCheckpoint, markedRepairImages, recommendSampler, repairTargets, selectRepairLoras } from '@/lib/inpaint';
import { canRefineShot } from '@/stores/gallery';
import { useStudioStore } from '@/stores/studioStore';
import type { InpaintSuggestion } from '@/stores/types';
import type { LoraSelection, ShotItem } from '@/types/studio';

const MAX_UNDO_STEPS = 20;
const field = 'w-full min-w-0 truncate rounded-control border border-border-subtle bg-surface px-2 py-1.5 text-ink focus:border-primary';

export function LightweightMaskModal() {
  const inpaintShotId = useStudioStore((s) => s.inpaintShotId);
  const shots = useStudioStore((s) => s.shots);
  const shot = shots.find((s) => s.id === inpaintShotId);

  useEffect(() => {
    if (!inpaintShotId) return;
    useStudioStore.getState().pushOverlay();
    return () => {
      useStudioStore.getState().popOverlay();
    };
  }, [inpaintShotId]);

  return shot ? <InpaintCheck key={shot.id} shot={shot} /> : null;
}

type Prepared = Awaited<ReturnType<typeof prepareAutoInpaint>>;
type Source = { prepared?: Prepared; unavailable: string; env: ComfyEnvironment; sdxl: boolean };
type MissingTool = { family: InpaintAdapterId | 'lanpaint'; model: string; missing: string[] };

function InpaintCheck({ shot }: { shot: ShotItem }) {
  const close = useStudioStore((s) => s.closeInpaint);
  const installPath = useStudioStore((s) => s.comfyInstallPath);
  const endpoint = shot.comfyEndpoint!;
  const dialog = useRef<HTMLDialogElement>(null);
  const [source, setSource] = useState<Source>();
  const [check, setCheck] = useState(0);
  const [problem, setProblem] = useState<string | MissingTool>();
  const [installing, setInstalling] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [failure, setFailure] = useState('');

  useLayoutEffect(() => {
    if (source) return;
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, [source]);

  useEffect(() => {
    if (source) return;
    let active = true;
    const inspect = async () => {
      let prepared: Prepared | undefined;
      let unavailable = '';
      if (shot.recipe?.workflowJson) {
        try {
          prepared = await prepareAutoInpaint(shot.recipe.workflowJson, shot.recipe.customWorkflow, canRefineShot(shot));
          if (prepared?.loras?.length) prepared = { ...prepared, loras: inpaintLoras(prepared, shot.recipe) };
        } catch (error) {
          unavailable = String(error);
        }
      } else {
        unavailable = '找不到原图工作流。';
      }
      if (!active) return;
      const { env, missing } = await inspectInpaintTools(endpoint, !!prepared?.nativeInpaint);
      if (!active) return;
      const recipe = prepared ?? shot.recipe;
      const model = recipe?.checkpoint || shot.recipe?.checkpoint || shot.modelShort;
      const family = !prepared?.nativeInpaint && recipe?.modelKind !== 'checkpoint' && inpaintFamily(model);
      const coreMissing = missing.filter((node) => !node.startsWith('LanPaint_'));
      if (coreMissing.length) {
        setProblem(`${model} 缺少 ComfyUI 内置节点 ${coreMissing.join('、')}。请修复或更新 ComfyUI 后重新检测。`);
        return;
      }
      let sdxl = false;
      if (family && recipe) {
        const adapter = env.inpaint_adapters.find((entry) => entry.id === family);
        if (!adapter) throw new Error('未获取到配套重绘工具清单，请检查核心版本和连接。');
        const assets = adapterAssets(env, recipe, family);
        if (assets.missing.length) {
          setProblem(`${model} 缺少或不兼容的原图组件有${assets.missing.join('、')}。请先恢复原图配套文件。`);
          return;
        }
        if (adapter.missing.length || !adapter.asset) {
          const missing = adapter.missing.length ? adapter.missing : ['专用权重'];
          if (installed || adapter.missing.some((name) => name.includes('接口不兼容') || name === 'LoraLoaderModelOnly')) {
            setProblem(`${model} 的 ${adapterLabels[family]} 仍未就绪（${missing.join('、')}）。请重启 ComfyUI 后重新检测。若仍不可用，请检查节点版本和加载日志。`);
          } else {
            setProblem({ family, model, missing });
          }
          return;
        }
      } else if (recipe?.checkpoint) {
        const names = recipe.modelKind === 'unet' ? env.diffusion_models : env.checkpoints;
        if (!names.includes(recipe.checkpoint)) {
          setProblem(`当前 ComfyUI 未找到原图底模 ${recipe.checkpoint}，请恢复后重新检测。`);
          return;
        }
        if (prepared && !prepared.nativeInpaint && recipe.modelKind !== 'unet') {
          const { detected_profile_id } = await compileModelRecipe({
            model, model_kind: 'checkpoint', install_path: installPath, profile_override: null, positive: '', negative: '',
          });
          if (!active) return;
          sdxl = isSdxlCheckpoint(model, detected_profile_id);
        }
      }
      const missingLanPaint = sdxl && !env.has_lanpaint ? ['LanPaint_KSampler'] : missing;
      if (missingLanPaint.length) {
        setProblem(installed ? '请等待 ComfyUI-Manager 完成安装，重启 ComfyUI 后重新检测。' : { family: 'lanpaint', model, missing: missingLanPaint });
        return;
      }
      dialog.current!.close();
      useStudioStore.setState({ comfyEnv: env, lightboxShotId: null });
      setSource({ prepared, unavailable, env, sdxl });
    };
    void inspect().catch((error) => {
      if (active) setProblem('重绘工具检测失败。' + String(error));
    });
    return () => { active = false; };
  }, [shot, endpoint, check, installed, source, installPath]);

  if (source) return <MaskEditor shot={shot} source={source} />;
  const retry = () => {
    setProblem(undefined);
    setFailure('');
    setCheck((n) => n + 1);
  };
  const install = async ({ family, missing }: MissingTool) => {
    setInstalling(true);
    setFailure('');
    try {
      if (family === 'lanpaint') {
        const result = await installComfyManagerPackages(endpoint, missing, ['LanPaint']);
        if (!result.queueStarted) throw new Error(result.message);
      } else {
        const path = installPath || await pickWorkspaceFolder();
        if (!path) return;
        await installInpaintTools(endpoint, path, family);
      }
      setInstalled(true);
      retry();
    } catch (error) {
      setFailure('安装失败。' + String(error));
    } finally {
      setInstalling(false);
    }
  };
  const tool = typeof problem === 'object' ? problem : undefined;
  return (
    <dialog ref={dialog} aria-labelledby="repair-check-title" onCancel={(event) => { event.preventDefault(); if (!installing) close(); }}
      className="m-auto w-[min(450px,92vw)] rounded-card border border-border-subtle bg-surface p-5 text-ink shadow-float backdrop:bg-island-dark/50">
      <h2 id="repair-check-title" className="font-serif text-base font-bold">{tool ? '安装重绘工具' : '检查重绘工具'}</h2>
      {installing || !problem ? (
        <p role="status" className="mt-3 text-sm">{installing ? '正在安装重绘工具…' : '正在检查原图和 ComfyUI 节点…'}</p>
      ) : typeof problem === 'object' ? <>
        <p className="mt-3 break-words text-sm leading-relaxed">未安装 {problem.model} 对应的重绘工具 {adapterLabels[problem.family]}，是否安装？</p>
        <p className="mt-2 break-all text-xs text-ink-secondary">缺少 {problem.missing.join('、')}</p>
        <p className="mt-2 break-all text-xs leading-relaxed text-ink-secondary">
          {problem.family === 'lanpaint' ? '通过本机 ComfyUI-Manager 安装插件，沿用原底模，无需下载重绘权重。'
            : problem.missing.some((item) => item.endsWith('.safetensors'))
              ? `仅下载缺失项，重绘权重约 ${problem.family === 'anima_lllite' ? 63 : 218} MiB。`
              : '仅安装缺失的插件，沿用已有重绘权重。'}
          第三方节点会在 ComfyUI 重启时运行。
          {problem.family !== 'lanpaint' && <><br />{installPath ? 'ComfyUI · ' + installPath : '确认后请选择本机 ComfyUI 安装目录。'}</>}
        </p>
        {failure && <p role="alert" className="mt-3 break-words text-xs text-danger-text">{failure}</p>}
      </> : <p role="alert" className="mt-3 break-words text-sm">{problem}</p>}
      {!installing && <div className="mt-4 flex justify-end gap-2 text-sm">
        <button type="button" className="rounded-control px-4 py-2 text-ink-secondary hover:bg-surface-hover" onClick={close}>{tool ? '否' : '取消'}</button>
        {problem && <button type="button"
          className="rounded-control bg-primary px-4 py-2 font-medium text-ink-on-dark hover:bg-primary-hover disabled:opacity-50"
          onClick={() => tool ? void install(tool) : retry()}>{tool ? '是，安装' : '重新检测'}</button>}
      </div>}
    </dialog>
  );
}

function defaultInpaintDenoise(shot: ShotItem): number {
  const model = shot.recipe?.checkpoint?.toLowerCase() ?? '';
  return model.includes('krea2') && model.includes('turbo') ? 0.8 : 0.85;
}

function MaskEditor({ shot, source }: { shot: ShotItem; source: Source }) {
  const suggestion = useStudioStore((s) => s.inpaintSuggestion);
  const [region, setRegion] = useState<InpaintSuggestion['region']>(suggestion?.region ?? 'other');
  const preset = repairTargets.find((item) => item.id === region);
  const closeInpaint = useStudioStore((s) => s.closeInpaint);
  const submitInpaint = useStudioStore((s) => s.submitInpaint);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(1);
  const lastPoint = useRef<{ x: number; y: number } | null>(null);
  const undoStack = useRef<ImageData[]>([]);
  const [undoDepth, setUndoDepth] = useState(0);
  const [tool, setTool] = useState<'brush' | 'eraser'>('brush');
  const [brushSize, setBrushSize] = useState<number>(preset?.brush ?? 32);
  const [denoise, setDenoise] = useState<number>();
  const [workflowId, setWorkflowId] = useState('');
  const [workflows, setWorkflows] = useState<{ id: string; name: string }[]>([]);
  const [drafts, setDrafts] = useState<Partial<Record<InpaintSuggestion['region'], string>>>({});
  const [rewrite, setRewrite] = useState<AbortController>();
  const [planner, setPlanner] = useState<LlmSettings | null>();
  const [autoComplete, setAutoComplete] = useState(true);
  const assisted = !!planner && autoComplete;
  const detail = drafts[region] ?? (region === suggestion?.region ? suggestion.detail : assisted ? '' : preset?.detail ?? '');
  const [preview, setPreview] = useState<string>();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const hasPreview = preview !== undefined;
  const [basePrompt, setBasePrompt] = useState('');
  const prompt = assisted ? preview?.trim() : [basePrompt.trim(), detail.trim()].filter(Boolean).join(', ');
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [hasMask, setHasMask] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [prepared, setPrepared] = useState(source.prepared);
  const { env } = source;
  const [model, setModel] = useState('');
  const [method, setMethod] = useState('auto');
  const [cropSize, setCropSize] = useState(suggestion?.region === 'remove' ? 512 : 768);
  const [context, setContext] = useState<number>(preset?.context ?? 2);
  const [feather, setFeather] = useState<number>(preset?.feather ?? 4);
  const [loraMode, setLoraMode] = useState('inherit');
  const [loras, setLoras] = useState<LoraSelection[]>();
  const [steps, setSteps] = useState<number>();
  const [cfg, setCfg] = useState<number>();
  const models = listLocalModels(env).filter(({ kind, name }) => kind === 'checkpoint' || inpaintFamily(name));
  const [unavailable, setUnavailable] = useState(source.unavailable);
  const ready = prepared !== undefined || !!workflowId;
  const autoGraph = !workflowId && !prepared?.nativeInpaint;
  const recipe = prepared ?? shot.recipe;
  const recommended = region === suggestion?.region ? suggestion?.denoise : undefined;
  const checkpoint = recipe?.checkpoint || shot.recipe?.checkpoint || shot.modelShort;
  const family = recipe?.modelKind !== 'checkpoint' && inpaintFamily(checkpoint);
  const candidate = autoGraph && ready && family ? env.inpaint_adapters.find((item) => item.id === family) : undefined;
  const label = family && adapterLabels[family];
  const assets = candidate && recipe ? adapterAssets(env, recipe, candidate.id) : undefined;
  const missing = [...(candidate?.missing ?? []), ...(assets?.missing ?? [])];
  const adapter = candidate?.asset && !missing.length ? { id: candidate.id, asset: candidate.asset } : undefined;
  const activeAdapter = method === 'auto' || method === adapter?.id ? adapter : undefined;
  const anyPaint = activeAdapter?.id === 'krea2_anypaint';
  const strength = anyPaint ? 1 : denoise ?? recommended ?? preset?.strength ?? (!autoGraph ? undefined : prepared === null ? defaultInpaintDenoise(shot) : 0.65);
  const sampler = recommendSampler(checkpoint, env.has_lanpaint, strength ?? 0, model ? undefined : source.sdxl);
  const automatic = adapter ? label : sampler.lanpaint ? 'LanPaint' : '标准重绘';
  const lanpaint = method === 'lanpaint' || (method === 'auto' && !adapter && sampler.lanpaint);
  const staleMethod = autoGraph && (method === 'lanpaint' ? !env.has_lanpaint : method !== 'auto' && method !== 'standard' && !activeAdapter);
  const inherited = recipe ? inpaintLoras(recipe) : [];
  const stack = (loraMode === 'inherit' ? inherited : loras ?? inherited)
    .filter((item) => !(anyPaint && /krea2_anypaint_rank32/i.test(item.filename)));
  const selected = loraMode === 'auto' ? selectRepairLoras(stack, region) : stack;
  const override = loraMode === 'auto' && (loras !== undefined || selected.some((item, index) => item.enabled !== inherited[index].enabled));
  const options = autoGraph ? {
    lanpaint,
    adapter: activeAdapter,
    crop_size: anyPaint ? undefined : cropSize || undefined,
    context, steps: anyPaint ? 8 : steps, cfg: anyPaint ? 1 : cfg,
    loras: loraMode === 'none' ? [] : (activeAdapter && prepared) || anyPaint || override || loraMode === 'custom' ? selected : undefined,
  } : undefined;
  const resolvedMethod = staleMethod ? '请重新选择' : activeAdapter ? label : lanpaint ? 'LanPaint' : '标准重绘';


  useEffect(() => () => rewrite?.abort(), [rewrite]);
  useEffect(() => {
    void getLlmSettings().then(setPlanner, (reason) => {
      setPlanner(null);
      setError('无法读取对话模型，可直接使用原描述。' + String(reason));
    });
  }, []);

  useEffect(() => {
    setPreview(undefined);
  }, [assisted, detail, region, basePrompt, context, anyPaint, workflowId, model]);

  useLayoutEffect(() => {
    if (hasPreview) confirmRef.current?.scrollIntoView({ block: 'nearest' });
  }, [hasPreview]);

  const canAct = hasMask && planner !== undefined
    && !submitting && !rewrite && !staleMethod && ready;

  const rewritePrompt = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !planner || !detail.trim()) return;
    const controller = new AbortController();
    setRewrite(controller);
    setError('');
    try {
      const images = await markedRepairImages(shot, canvas, context, anyPaint);
      const { rewriteInpaintPrompt } = await import('@/lib/studioAgent');
      controller.signal.throwIfAborted();
      const text = await rewriteInpaintPrompt(planner, preset?.label ?? '局部修改',
        detail.trim(), images, controller.signal, anyPaint, basePrompt.trim());
      if (!controller.signal.aborted) setPreview(text);
    } catch (reason) {
      if (!controller.signal.aborted) setError('AI 补全失败，已保留原描述。可关闭补全后直接提交。' + String(reason));
    } finally {
      if (!controller.signal.aborted) setRewrite(undefined);
    }
  };

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (!model) {
      setPrepared(source.prepared);
      setUnavailable(source.unavailable);
      return;
    }
    let active = true;
    void prepareAutoInpaint('', undefined, false, model).then(
      (recipe) => { if (active) setPrepared(recipe); },
      (reason) => { if (active) setUnavailable(String(reason)); },
    );
    return () => { active = false; };
  }, [source, model]);

  useEffect(() => {
    if (!shot.comfyEndpoint) return;
    let active = true;
    void Promise.allSettled([listCustomWorkflows(), listComfyWorkflows(shot.comfyEndpoint)]).then(([library, comfy]) => {
      if (!active) return;
      const entries = [
        ...(library.status === 'fulfilled' ? library.value : []),
        ...(comfy.status === 'fulfilled' ? comfy.value.map((id) => ({ id, name: id })) : []),
      ];
      setWorkflows(entries);
      const failures = [
        library.status === 'rejected' && `工作流库读取失败：${String(library.reason)}`,
        comfy.status === 'rejected' && `ComfyUI 工作流读取失败：${String(comfy.reason)}`,
      ].filter(Boolean);
      if (failures.length) setError(failures.join(' · '));
    });
    return () => { active = false; };
  }, [shot.comfyEndpoint]);

  const recomputeHasMask = useCallback((canvas: HTMLCanvasElement) => {
    setPreview(undefined);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    setHasMask(Boolean(ctx?.getImageData(0, 0, canvas.width, canvas.height).data
      .some((alpha, index) => index % 4 === 3 && alpha > 0)));
  }, []);

  const pushUndoSnapshot = useCallback((canvas: HTMLCanvasElement) => {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const snap = ctx.getImageData(0, 0, canvas.width, canvas.height);
    undoStack.current = [...undoStack.current.slice(-(MAX_UNDO_STEPS - 1)), snap];
    setUndoDepth(undoStack.current.length);
  }, []);

  const handleUndo = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !undoStack.current.length || submitting || rewrite) return;
    const previous = undoStack.current.pop();
    setUndoDepth(undoStack.current.length);
    if (!previous) return;
    canvas.getContext('2d')?.putImageData(previous, 0, 0);
    recomputeHasMask(canvas);
  }, [recomputeHasMask, submitting, rewrite]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !event.shiftKey) {
        const target = event.target as HTMLElement | null;
        if (target?.closest('input, textarea')) return;
        event.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo]);

  const paint = (event: PointerEvent<HTMLCanvasElement>) => {
    const canvas = event.currentTarget;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    const scale = canvas.width / rect.width;
    const x = (event.clientX - rect.left) * scale;
    const y = (event.clientY - rect.top) * canvas.height / rect.height;
    const radius = brushSize * scale / 2;
    const from = lastPoint.current;
    ctx.save();
    ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over';
    ctx.fillStyle = ctx.strokeStyle = getComputedStyle(canvas).getPropertyValue('--color-primary').trim();
    ctx.beginPath();
    if (from) {
      ctx.lineWidth = radius * 2;
      ctx.lineCap = 'round';
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(x, y);
      ctx.stroke();
    } else {
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    lastPoint.current = { x, y };
  };

  const finishStroke = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!lastPoint.current) return;
    lastPoint.current = null;
    recomputeHasMask(event.currentTarget);
  };

  const clearMask = () => {
    setPreview(undefined);
    const canvas = canvasRef.current;
    if (canvas) {
      if (hasMask) pushUndoSnapshot(canvas);
      canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    }
    setHasMask(false);
  };

  const submit = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !canAct || !prompt) return;
    const mask = document.createElement('canvas');
    mask.width = canvas.width;
    mask.height = canvas.height;
    const ctx = mask.getContext('2d', { alpha: false });
    if (!ctx) {
      setError('无法导出蒙版。');
      return;
    }
    const pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height);
    if (!pixels) {
      setError('无法读取蒙版。');
      return;
    }
    for (let index = 0; index < pixels.data.length; index += 4) {
      const alpha = pixels.data[index + 3];
      pixels.data[index] = pixels.data[index + 1] = pixels.data[index + 2] = alpha;
      pixels.data[index + 3] = 255;
    }
    ctx.putImageData(pixels, 0, 0);
    if (autoGraph && feather > 0) {
      // Multiply by a blurred copy so every unpainted pixel stays black.
      ctx.globalCompositeOperation = 'multiply';
      ctx.filter = `blur(${feather}px)`;
      ctx.drawImage(mask, 0, 0);
      // Red drives sampling, green controls the final blend (including very small strokes).
      const blurred = ctx.getImageData(0, 0, mask.width, mask.height);
      for (let i = 0; i < pixels.data.length; i += 4) {
        pixels.data[i + 1] = blurred.data[i];
      }
      ctx.putImageData(pixels, 0, 0);
    }
    setSubmitting(true);
    setError('');
    try {
      const workflow = activeAdapter && prepared && assets?.unet && assets.clip && assets.vae
        ? adapterRecipe(prepared, assets.unet, assets.clip, assets.vae, activeAdapter.id) : workflowId || prepared || undefined;
      const result = await submitInpaint(shot.id, prompt, mask.toDataURL('image/png').split(',')[1], strength, workflow, options);
      if ('error' in result) {
        setError(result.error);
      } else {
        closeInpaint();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(event) => { event.preventDefault(); if (!submitting) closeInpaint(); }}
      aria-labelledby="inpaint-modal-title"
      className="fixed inset-0 m-auto h-full max-h-none w-full max-w-none items-center justify-center bg-transparent p-2 open:flex backdrop:bg-island-dark/72 sm:p-6"
      onClick={() => { if (!submitting) closeInpaint(); }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[95vh] w-full max-w-[840px] flex-col overflow-y-auto rounded-card border border-border-subtle bg-surface shadow-float"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border-subtle px-5 py-3">
          <div className="flex items-center gap-2.5">
            <h2
              id="inpaint-modal-title"
              className="font-serif text-[16px] font-bold text-ink"
            >
              局部重绘
            </h2>
            <span className={cn('text-xs', region === 'remove' ? 'text-warn-text' : 'text-ink-secondary')}>{preset?.hint ?? '涂抹要修改的区域'}</span>
          </div>
          <button type="button" aria-label="切换画布缩放" onClick={() => setZoom(zoom === 3 ? 1 : zoom + 1)}
            className="ml-auto mr-2 rounded-control px-2 py-1 font-mono text-xs text-ink-secondary hover:bg-surface-hover">
            {zoom}×
          </button>
          <button
            type="button"
            onClick={closeInpaint}
            disabled={submitting}
            aria-label="关闭重绘弹窗"
            className="grid size-7 place-items-center rounded-control text-ink-muted hover:bg-surface-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        {/* Canvas Stage */}
        <div className="@container flex max-h-[min(50vh,524px)] shrink-0 overflow-auto bg-app p-3">
          <div className="relative m-auto shrink-0 overflow-hidden rounded-control shadow-card"
            style={size ? { width: `min(${100 * zoom}cqw, ${46 * zoom * size.width / size.height}vh, ${500 * zoom * size.width / size.height}px)` } : undefined}>
            <img
              src={shot.imageUrl}
              alt={shot.title}
              draggable={false}
              onLoad={(event) => setSize({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              })}
              onError={() => setError('原图加载失败，请检查 ComfyUI 与输出目录。')}
              className="pointer-events-none block h-auto w-full select-none"
            />
            {size && (
              <canvas
                ref={canvasRef}
                aria-label="重绘蒙版画布"
                width={size.width}
                height={size.height}
                onPointerDown={(e) => {
                  if (!ready || submitting || rewrite || e.button !== 0) return;
                  pushUndoSnapshot(e.currentTarget);
                  e.currentTarget.setPointerCapture(e.pointerId);
                  paint(e);
                }}
                onPointerMove={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setCursor({ x: e.clientX - rect.left, y: e.clientY - rect.top });
                  if (lastPoint.current && e.currentTarget.hasPointerCapture(e.pointerId)) paint(e);
                }}
                onPointerLeave={() => setCursor(null)}
                onLostPointerCapture={finishStroke}
                className="absolute inset-0 size-full cursor-none touch-none opacity-55"
              />
            )}
            {cursor && !submitting && (
              <span
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-card',
                  tool === 'eraser' ? 'border-ink bg-surface/30' : region === 'remove' ? 'border-warn bg-warn/15' : 'border-primary bg-primary/15',
                )}
                style={{ left: cursor.x, top: cursor.y, width: brushSize, height: brushSize }}
              />
            )}
          </div>
        </div>

        {/* Bottom Brush Controls & Prompt */}
        {rewrite && <button type="button" className="py-2 text-xs text-primary-text" onClick={() => { rewrite.abort(); setRewrite(undefined); }}>正在补全 · 取消</button>}
        <fieldset disabled={submitting || !!rewrite} className="flex min-w-0 flex-col gap-3 border-t border-border-subtle px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1 rounded-control bg-surface-subtle p-0.5">
              <button
                type="button"
                onClick={() => setTool('brush')}
                className={cn(
                  'inline-flex h-7 items-center gap-1 rounded-chip px-2.5 text-[12.5px] font-medium transition-colors',
                  tool === 'brush'
                    ? 'bg-surface text-primary-text shadow-card'
                    : 'text-ink-muted hover:text-ink',
                )}
              >
                <Paintbrush className="size-3.5" aria-hidden="true" />
                <span>涂抹</span>
              </button>
              <button
                type="button"
                onClick={() => setTool('eraser')}
                className={cn(
                  'inline-flex h-7 items-center gap-1 rounded-chip px-2.5 text-[12.5px] font-medium transition-colors',
                  tool === 'eraser'
                    ? 'bg-surface text-ink shadow-card'
                    : 'text-ink-muted hover:text-ink',
                )}
              >
                <Eraser className="size-3.5" aria-hidden="true" />
                <span>擦除</span>
              </button>
            </div>

            <label className="flex items-center gap-2 font-mono text-[12px] text-ink-secondary tabular-nums">
              <span>画笔 {brushSize}px</span>
              <input
                type="range"
                min={10}
                max={72}
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
                className="w-20 accent-primary"
              />
            </label>

            {!anyPaint && <label className="flex items-center gap-2 font-mono text-[12px] text-ink-secondary tabular-nums">
              <span>重绘强度 {strength?.toFixed(2) ?? '随工作流'}</span>
              <input
                type="range"
                min={0.15}
                max={1}
                step={0.05}
                value={strength ?? defaultInpaintDenoise(shot)}
                onChange={(e) => setDenoise(Number(e.target.value))}
                className="w-24 accent-primary"
              />
            </label>}

            {denoise !== undefined && !anyPaint && <button type="button" onClick={() => setDenoise(undefined)} className="text-xs text-primary-text">恢复推荐</button>}
            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                disabled={undoDepth === 0}
                onClick={handleUndo}
                title="撤销上一笔 (Ctrl+Z)"
                className="inline-flex h-7 items-center gap-1 rounded-chip px-2 text-[12px] text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-40"
              >
                <Undo2 className="size-3.5" aria-hidden="true" />
                <span>撤销</span>
              </button>
              <button
                type="button"
                disabled={!hasMask}
                onClick={clearMask}
                className="inline-flex h-7 items-center gap-1 rounded-chip px-2 text-[12px] text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-40"
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
                <span>清空蒙版</span>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            {repairTargets.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={region === item.id}
                className="rounded-chip border border-border-subtle px-3 py-1.5 text-ink-secondary hover:bg-surface-hover aria-pressed:border-primary aria-pressed:bg-surface-subtle aria-pressed:text-primary-text"
                onClick={() => {
                  const next = region === item.id ? undefined : item;
                  setRegion(next?.id ?? 'other');
                  setBrushSize(next?.brush ?? 32);
                  setContext(next?.context ?? 2);
                  setFeather(next?.feather ?? 4);
                  setCropSize(next?.id === 'remove' ? 512 : 768);
                  setBasePrompt('');
                  setError('');
                  setTool('brush');
                }}
              >{item.label}</button>
            ))}
            <select
              aria-label="重绘工作流"
              value={workflowId}
              onChange={(event) => { setWorkflowId(event.target.value); setError(''); }}
              className="ml-auto min-w-0 max-w-full truncate rounded-control border border-border-subtle bg-surface px-2 py-1.5 text-ink-secondary sm:max-w-64"
            >
              <option value="" disabled={prepared === undefined}>
                {model ? '独立底模重绘' : prepared !== undefined ? '自动沿用原图配方' : unavailable ? '选择重绘工作流' : '正在检查原图配方…'}
              </option>
              {workflows.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </div>
          {!workflowId && unavailable && (
            <p role="alert" className="text-xs text-danger-text">{unavailable}请在精修设置中选择独立底模，或改选重绘工作流。</p>
          )}
          {!workflowId && (
            <details className="text-xs text-ink-secondary">
              <summary className="cursor-pointer truncate py-1 hover:text-primary-text">
                精修设置 · {model ? models.find((item) => item.id === model)?.name : '跟随原图'} · {autoGraph ? resolvedMethod : '原工作流'}{autoGraph && cropSize > 0 && !anyPaint ? ' · 局部 ' + cropSize + 'px' : ''}
              </summary>
              <div className="mt-2 grid min-w-0 gap-3 border-t border-border-subtle pt-3 sm:grid-cols-2">
                <label className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0">重绘底模</span>
                  <select className={field} value={model} onChange={(event) => {
                    setModel(event.target.value);
                    setMethod('auto');
                    setPrepared(undefined);
                    setUnavailable('');
                    setError('');
                    setSteps(undefined);
                    setCfg(undefined);
                    setLoraMode('inherit');
                    setLoras(undefined);
                  }}>
                    <option value="">跟随原图 · {shot.recipe?.checkpoint ?? shot.modelShort}</option>
                    {models.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                </label>
                {autoGraph && ready && <>
                  <label className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0">重绘方式</span>
                    <select className={field} value={method} onChange={(e) => setMethod(e.target.value)}>
                      <option value="auto">自动匹配 · {automatic}{!adapter && '（' + sampler.reason + '）'}</option>
                      <option value="standard">标准重绘</option>
                      <option value="lanpaint" disabled={!env.has_lanpaint}>LanPaint{!env.has_lanpaint && '（缺少插件）'}</option>
                      {candidate && <option value={candidate.id} disabled={!adapter}>{label}{!adapter && '（不可用）'}</option>}
                    </select>
                  </label>
                  {!anyPaint && <label className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0">局部分辨率</span>
                    <select className={field} value={cropSize} onChange={(e) => setCropSize(Number(e.target.value))}>
                      <option value={0}>原图尺寸，不裁剪</option>
                      {[512, 768, 1024].map((size) => <option key={size} value={size}>{size} px</option>)}
                    </select>
                  </label>}
                  <label className="flex items-center gap-2">
                    <span>边缘羽化 {feather}px</span>
                    <input className="min-w-0 flex-1 accent-primary" type="range" min={0} max={16} value={feather} onChange={(e) => setFeather(e.target.valueAsNumber)} />
                  </label>
                  {!anyPaint && cropSize > 0 && <label className="flex items-center gap-2">
                    <span>周围范围 {context}×</span>
                    <input className="min-w-0 flex-1 accent-primary" type="range" min={1} max={4} step={0.25} value={context} onChange={(e) => setContext(e.target.valueAsNumber)} />
                  </label>}
                  {!anyPaint && <div className="flex gap-3">
                    <label className="flex flex-1 items-center gap-2"><span className="shrink-0">步数</span>
                      <input className={field} type="number" min={1} max={100} placeholder={String(recipe?.steps ?? '')} value={steps ?? ''} onChange={(e) => setSteps(e.target.value ? e.target.valueAsNumber : undefined)} />
                    </label>
                    <label className="flex flex-1 items-center gap-2">CFG
                      <input className={field} type="number" min={0} max={30} step={0.1} placeholder={String(recipe?.cfg ?? '')} value={cfg ?? ''} onChange={(e) => setCfg(e.target.value ? e.target.valueAsNumber : undefined)} />
                    </label>
                  </div>}
                  {anyPaint && <p className="text-xs text-ink-secondary sm:col-span-2">
                    AnyPaint 使用整图参考和专用 LoRA，固定 8 步、CFG 1、强度 1。提示词可补充修改后的完整画面描述。
                  </p>}
                  <label className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0">重绘 LoRA</span>
                    <select aria-label="重绘 LoRA" className={field} value={loraMode} onChange={(e) => setLoraMode(e.target.value)}>
                      <option value="inherit">{model ? '新底模默认（不加载）' : '继承原图'}</option>
                      <option value="auto">按修复目标筛选</option>
                      <option value="custom">独立配置</option>
                      <option value="none">不使用</option>
                    </select>
                  </label>
                  {(loraMode === 'custom' || loraMode === 'auto') && <div className="min-w-0 sm:col-span-2">
                    <select aria-label="添加重绘 LoRA" value="" className={field} onChange={(e) =>
                      setLoras([...stack, { filename: e.target.value, weight: 0.8, enabled: true, locked: true, category: 'other' }])}>
                      <option value="" disabled>{env.loras.length ? '添加 LoRA' : '当前未检测到 LoRA'}</option>
                      {env.loras.filter((name) => !(anyPaint && /krea2_anypaint_rank32/i.test(name)) && !stack.some((item) => item.filename === name)).map((name) =>
                        <option key={name} value={name}>{name}</option>)}
                    </select>
                    {selected.map((item, index) => {
                      const update = (next: LoraSelection) => setLoras(stack.map((entry, i) => i === index ? next : entry));
                      return <div key={index} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
                        <LoraControls lora={item} onChange={(next) => update({ ...next, locked: true })} />
                        {loraMode === 'auto' && <button type="button" aria-pressed={!!item.locked}
                          aria-label={`${item.locked ? '解锁' : '固定'} ${item.filename}`}
                          className="rounded-control p-2 hover:bg-surface-hover aria-pressed:text-primary-text"
                          title={item.locked ? '已固定开关和权重，点击恢复筛选' : '跟随修复目标，点击固定当前开关和权重'}
                          onClick={() => update(item.locked
                            ? { ...item, enabled: inherited[index]?.enabled ?? true, locked: false }
                            : { ...item, locked: true })}>
                          {item.locked ? <LockKeyhole className="size-4" /> : <Sparkles className="size-4" />}
                        </button>}
                      </div>;
                    })}
                  </div>}
                </>}
              </div>
            </details>
          )}
          {staleMethod ? <p role="alert" className="text-xs text-danger-text">所选方式已不可用，请重新选择重绘方式。</p>
            : method === 'auto' && !!missing.length && <p className="break-words text-xs text-ink-secondary">
              {label} 未就绪，缺少或不兼容的组件为 {missing.join('、')}。本次独立底模使用{automatic}。
            </p>}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-secondary">
            <label htmlFor="repair-intent" className="font-medium text-ink">{assisted ? '想怎么改？' : '重绘提示词'}</label>
            {planner && <>
              <label className="ml-auto inline-flex items-center gap-1.5">
                <input type="checkbox" className="accent-primary" aria-label="AI 补全" checked={autoComplete}
                  onChange={(event) => { setAutoComplete(event.target.checked); setError(''); }} />
                AI 补全
              </label>
              {assisted && <span className="truncate">{planner.display_name || planner.config.model} · {anyPaint ? '整图与选区' : '选区'}</span>}
            </>}
          </div>
          <div className="flex flex-wrap items-end gap-2.5">
            <textarea
              id="repair-intent"
              rows={2}
              value={detail}
              onChange={(e) => setDrafts({ ...drafts, [region]: e.target.value })}
              aria-label="局部重绘修改描述"
              placeholder={assisted ? '用自己的话说想改什么、保留什么，比如「去掉多余的手指，保留夹住头发的动作」' : '填写直接用于重绘的提示词'}
              className="min-h-14 min-w-0 flex-[1_1_15rem] resize-y rounded-control border border-border-strong bg-surface-subtle px-3 py-2 text-[13px] leading-relaxed text-ink focus:border-primary focus:bg-surface focus:outline-none"
            />
            {assisted && <button type="button" disabled={!canAct || !detail.trim()} onClick={() => void rewritePrompt()}
              title="将修改要求和带标记的图片发给对话模型，补全后可编辑"
              className={cn('ml-auto inline-flex h-9 items-center gap-1 rounded-control px-3 text-[13px] font-medium disabled:opacity-50',
                hasPreview ? 'text-primary-text hover:bg-surface-hover' : 'bg-primary text-ink-on-dark hover:bg-primary-hover')}>
              <Sparkles className="size-3.5" />{hasPreview ? '重新补全' : '补全提示词'}
            </button>}
          </div>
          {assisted && hasPreview && <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="repair-preview" className="font-medium text-ink">重绘提示词</label>
              <button type="button" className="text-ink-secondary hover:text-ink" onClick={() => setPreview(undefined)}>放弃补全</button>
            </div>
            <textarea id="repair-preview" rows={3} value={preview} onChange={(e) => setPreview(e.target.value)}
              className="w-full resize-y rounded-control border border-border-strong bg-surface px-3 py-2 text-[13px] leading-relaxed text-ink focus:border-primary focus:outline-none" />
          </div>}
          <div className="flex flex-wrap items-start gap-3 text-xs text-ink-secondary">
          <details className="min-w-0 flex-1">
            <summary className="cursor-pointer">原图提示词{basePrompt.trim() ? ' · 已加入' : ' · 未加入'}</summary>
            <textarea
              rows={3}
              value={basePrompt}
              onChange={(e) => setBasePrompt(e.target.value)}
              aria-label="原图提示词"
              className="mt-2 w-full rounded-control border border-border-subtle p-2 font-mono text-ink"
            />
            {basePrompt !== (shot.recipe?.positive ?? '') && (
              <button type="button" onClick={() => setBasePrompt(shot.recipe?.positive ?? '')} className="text-primary-text">加入原图提示词</button>
            )}
            {basePrompt && <button type="button" onClick={() => setBasePrompt('')} className="ml-2 text-primary-text">移除原词</button>}
          </details>
          {(!assisted || hasPreview) && <button
            ref={confirmRef} type="button" disabled={!canAct || !prompt} onClick={() => void submit()}
            className="ml-auto h-9 shrink-0 rounded-control bg-primary px-4 text-[13px] font-semibold text-ink-on-dark transition-colors hover:bg-primary-hover disabled:opacity-50"
          >
            {submitting ? '正在提交…' : assisted ? '确认并提交重绘' : '提交重绘'}
          </button>}
          </div>
          {error && <p role="alert" className="text-[12px] text-danger-text">{error}</p>}
        </fieldset>
      </div>
    </dialog>
  );
}
