import { buildShotImageUrl, isLoopbackEndpoint, normalizeEndpointKey } from '@/lib/comfyOutput';
import { prepareCustomWorkflow, recipeAllowsLoraEditing } from '@/lib/customWorkflows';
import { encodeImageUrl } from '@/lib/imageEncoding';
import { deleteAvoidRule } from '@/lib/s1Api';
import { applyRecipeAvoids, loadProjectAvoids } from '@/lib/recipeAvoids';
import { extractVocabTags, inferCheckpointFamily } from '@/lib/tasteVocab';
import {
  compileModelRecipe,
  deleteShotFiles,
  interruptComfy,
  isTauriRuntime,
  queueRefinement,
  queueTxt2Img,
  recoverComfyJobs,
  saveTasteThumb,
  type DeleteShotFileTarget,
} from '@/lib/tauri-ipc';
import {
  formatTimestamp,
  randomSeed,
  shortCheckpointName,
} from '@/stores/comfyWorkflowResolver';
import type { GallerySlice, StudioSliceCreator, StudioState } from '@/stores/types';
import type { RecipeData, ShotItem, TasteMemoryEntry } from '@/types/studio';

const MAX_TASTE_MEMORIES = 1500;

function archiveTasteEntries(
  removable: ShotItem[],
  existing: TasteMemoryEntry[],
  options?: { reason?: 'triage_delete' | 'cleanup'; sessionHasActivity?: Set<string>; thumbPaths?: Map<string, string> },
): { entries: TasteMemoryEntry[]; added: number } {
  const newEntries: TasteMemoryEntry[] = [];
  const nowMs = Date.now();
  for (const shot of removable) {
    if (shot.status === 'generating' || shot.recipe?.refinement) continue;
    const hasSignal = shot.rating !== undefined || shot.status === 'kept' || Boolean(shot.likedAs?.length) || Boolean(shot.issues?.length) || Boolean(shot.note?.trim());
    const createdMs = shot.createdAt ? Date.parse(shot.createdAt) : NaN;
    const isFresh = Number.isFinite(createdMs) && nowMs - createdMs <= 24 * 60 * 60 * 1000;
    const sameBatchActive = options?.sessionHasActivity?.has(shot.sessionId) ?? false;
    const isTriageDelete = !hasSignal && options?.reason !== 'cleanup' && (options?.reason === 'triage_delete' || isFresh || sameBatchActive);
    if (!hasSignal && !isTriageDelete) continue;

    const positiveText = shot.recipe?.positive ?? shot.imageRequest?.prompt ?? '';
    const inferredTags = extractVocabTags(positiveText, shot.recipe?.injectedTriggers);
    const axesMode: TasteMemoryEntry['axesMode'] = shot.rating && shot.rating >= 4
      ? (shot.likedAs?.length ? 'explicit_subset' : 'unselected_global')
      : shot.rating && shot.rating <= 2
        ? (shot.issues?.length ? 'explicit_subset' : 'unselected_global')
        : undefined;

    newEntries.push({
      id: shot.id,
      recordedAt: new Date().toISOString(),
      ratingSeq: shot.ratingSeq,
      baseFamily: inferCheckpointFamily(shot.recipe?.checkpoint),
      axesMode,
      note: shot.note?.trim() || undefined,
      deleteReason: isTriageDelete ? 'triage_delete' : (options?.reason === 'cleanup' ? 'cleanup' : shot.status === 'dropped' ? 'discard' : undefined),
      intended: Object.keys(inferredTags).length ? inferredTags : undefined,
      thumbPath: options?.thumbPaths?.get(shot.id),
      slotSource: shot.slotSource,
      injectedRuleIds: shot.injectedRuleIds,
      heldOutRuleIds: shot.heldOutRuleIds,
      status: shot.status,
      rating: shot.rating,
      likedAs: shot.likedAs?.length ? shot.likedAs : undefined,
      issues: shot.issues?.length ? shot.issues : undefined,
      width: shot.width,
      height: shot.height,
      comfyEndpoint: shot.comfyEndpoint,
      checkpoint: shot.recipe?.checkpoint || undefined,
      modelKind: shot.recipe?.modelKind,
      stylePrompt: shot.recipe?.style?.slice(0, 300) || undefined,
      positiveSnippet: shot.recipe?.positive?.slice(0, 400) || shot.imageRequest?.prompt?.slice(0, 400) || undefined,
      injectedTriggers: shot.recipe?.injectedTriggers?.length ? shot.recipe.injectedTriggers : undefined,
      loras: shot.recipe?.loras?.length
        ? shot.recipe.loras.map(({ filename, weight, clipWeight, category, enabled }) => ({
            filename, weight, clipWeight, category, enabled,
          }))
        : undefined,
      secondPass: Boolean(shot.recipe?.composition?.second?.model || shot.recipe?.composition?.second?.loras) || undefined,
      source: shot.output?.source === 'image-api' ? 'image-api' : 'comfy',
    });
  }
  if (!newEntries.length) return { entries: existing, added: 0 };
  const addedIds = new Set(newEntries.map((entry) => entry.id));
  const merged = [...newEntries, ...existing.filter((entry) => !addedIds.has(entry.id))].slice(0, MAX_TASTE_MEMORIES);
  return { entries: merged, added: newEntries.length };
}

function base64ToBytes(base64: string): number[] {
  const binary = atob(base64);
  const bytes = new Array<number>(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function captureTasteThumb(shot: ShotItem): Promise<string | undefined> {
  if (!isTauriRuntime() || !shot.imageUrl || shot.status === 'generating' || shot.recipe?.refinement) return undefined;
  if (shot.rating === undefined && shot.status !== 'kept') return undefined;
  try {
    const encoded = await encodeImageUrl(shot.imageUrl, 384, false, false, false);
    const ext = encoded.mimeType === 'image/png' ? 'png' : 'jpg';
    const saved = await saveTasteThumb(shot.id, base64ToBytes(encoded.dataBase64), ext);
    return typeof saved === 'string' && saved ? saved : undefined;
  } catch {
    return undefined;
  }
}

let checkingComfyJobs = false;
const savingRejections = new Set<string>();

export function canRefineShot(shot: ShotItem): boolean {
  const model = shot.recipe?.checkpoint?.toLowerCase() ?? '';
  return shot.status !== 'generating' && Boolean(
    shot.output && !shot.output.source && shot.comfyEndpoint &&
    isLoopbackEndpoint(shot.comfyEndpoint) && shot.recipe?.workflowJson &&
    !shot.recipe.customWorkflow && (model.includes('anima') ||
      (model.includes('krea2') && model.includes('turbo'))),
  );
}

export function canInpaintShot(shot: ShotItem): shot is ShotItem & { comfyEndpoint: string } {
  return shot.status !== 'generating' && !!shot.output && !shot.output.source && !!shot.comfyEndpoint && isLoopbackEndpoint(shot.comfyEndpoint);
}

async function toggleShotStatus(
  id: string,
  action: 'kept' | 'dropped',
  state: StudioState,
  set: Parameters<StudioSliceCreator<GallerySlice>>[0],
) {
  const shot = state.shots.find((item) => item.id === id);
  if (!shot || shot.status === 'generating' || savingRejections.has(id)) return;
  const status = shot.status === action ? 'neutral' : action;

  // Earlier versions created an avoid rule when a shot was discarded.
  const linked = status !== 'dropped' && state.avoidRules.find((rule) => rule.source === 'rejected_shot' && rule.shot_id === id);
  if (linked) {
    savingRejections.add(id);
    try {
      await deleteAvoidRule(linked.id);
    } catch (error) {
      state.showToast('无法移除这张图的旧雷区，状态未更改：' + String(error), 'warn');
      return;
    } finally {
      savingRejections.delete(id);
    }
  }
  set((s) => ({
    shots: s.shots.map((item) => item.id === id ? {
      ...item, status,
      likedAs: status === 'kept' || (item.rating ?? 0) >= 4 ? item.likedAs : undefined,
    } : item),
    ...(linked && { avoidRules: s.avoidRules.filter((rule) => rule.id !== linked.id) }),
  }));
}

export const createGallerySlice: StudioSliceCreator<GallerySlice> = (set, get) => ({
  shots: [],
  heroShotId: null,
  lightboxShotId: null,
  outputView: 'asymmetric',
  outputFilter: 'all',
  inpaintShotId: null,
  shotRetryNonces: {},

  generateFromRecipe: async (recipe, title, messageId, sourceShotId, singleImage, refinement, signal, proposalId) => {
    if (!isTauriRuntime()) {
      const error = '提交本地 ComfyUI 生图需在 Tauri 桌面端运行';
      get().showToast(error, 'warn');
      return { error };
    }
    if (!get().comfyConnected) {
      const error = '本地 ComfyUI 尚未连接，请先执行 /comfy start 启动服务';
      get().showToast(error, 'warn');
      return { error };
    }

    const state = get();
    const sourceShot = refinement ? state.shots.find((shot) => shot.id === sourceShotId) : undefined;
    const refinementSource = sourceShot?.output && sourceShot.comfyEndpoint && recipe.workflowJson &&
      (refinement?.mode === 'inpaint' ? canInpaintShot(sourceShot) : canRefineShot(sourceShot)) ? {
        endpoint: sourceShot.comfyEndpoint,
        workflow_json: recipe.workflowJson,
        workflow_binding: recipe.customWorkflow,
        source_filename: sourceShot.output.filename,
        source_subfolder: sourceShot.output.subfolder,
      } : undefined;
    if (refinement && (!refinementSource ||
        normalizeEndpointKey(refinementSource.endpoint) !== normalizeEndpointKey(state.comfyEndpoint))) {
      const error = '请连接原图所在的本机 ComfyUI，并为此图选择可用的精修工作流。';
      get().showToast(error, 'warn');
      return { error };
    }
    const fallbackKind: 'checkpoint' | 'unet' = state.selectedCheckpoint.trim()
      ? state.selectedModelKind
      : state.comfyEnv?.checkpoints.length
        ? 'checkpoint'
        : state.comfyEnv?.diffusion_models.length
          ? 'unet'
          : 'checkpoint';

    const modelKind = recipe.modelKind ?? fallbackKind;
    const checkpoint = recipe.customWorkflow
      ? recipe.checkpoint ?? ''
      : recipe.checkpoint?.trim() ||
      state.selectedCheckpoint.trim() ||
      (modelKind === 'unet'
        ? state.comfyEnv?.diffusion_models[0]
        : state.comfyEnv?.checkpoints[0]) ||
      state.comfyEnv?.checkpoints[0] ||
      state.comfyEnv?.diffusion_models[0] ||
      '';

    if (!checkpoint && !recipe.customWorkflow) {
      const error =
        '未检测到本地底模（checkpoints 或 diffusion_models），请确认后刷新体检';
      get().showToast(error, 'warn');
      return { error };
    }

    const clipName =
      modelKind === 'unet'
        ? recipe.clipName?.trim() ||
          state.selectedClip.trim() ||
          state.comfyEnv?.text_encoders[0] ||
          ''
        : undefined;
    const vaeName =
      modelKind === 'unet'
        ? recipe.vaeName?.trim() ||
          state.selectedVae.trim() ||
          state.comfyEnv?.vaes[0] ||
          ''
        : undefined;

    if (!recipe.workflowJson && modelKind === 'unet' && (!clipName || !vaeName)) {
      const error =
        '分体式 UNET 底模需要在 models/text_encoders 与 models/vae 中配套编码器与 VAE';
      get().showToast(error, 'warn');
      return { error };
    }

    const origin = state.messages.find((message) => message.id === messageId);
    const sessionId = sourceShot?.sessionId ?? origin?.sessionId ?? state.activeSessionId;
    const activeSession = state.sessions.find(
      (session) => session.id === sessionId,
    );
    const projectSlug = activeSession?.projectId ?? 'default';
    const shotId = `shot_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    let queuedRecipe: RecipeData;
    try {
      const supportsNegative = recipe.supportsNegative ?? (await compileModelRecipe({
        model: checkpoint, model_kind: modelKind, install_path: state.comfyInstallPath,
        profile_override: null, positive: '', negative: '',
      })).profile.supports_negative;
      queuedRecipe = { ...recipe, supportsNegative };
      // A proposal already includes the reviewed project rules, including any edits.
      const reviewed = singleImage && origin?.proposals && recipe.injectedAvoidTerms;
      if (supportsNegative && !sourceShotId && !recipe.customWorkflow && !reviewed) {
        const rules = await loadProjectAvoids(activeSession?.projectId ?? null);
        queuedRecipe = applyRecipeAvoids(queuedRecipe, rules.map((rule) => rule.text));
      }
    } catch (error) {
      const detail = `准备配方失败：${String(error)}`;
      get().showToast(detail, 'warn');
      return { error: detail };
    }
    const resolvedRecipe: RecipeData = recipe.customWorkflow ? queuedRecipe : {
      ...queuedRecipe,
      checkpoint,
      modelKind,
      clipName,
      vaeName,
      scheduler: recipe.scheduler ?? 'normal',
    };

    const actualPipelineMode = resolvedRecipe.customWorkflow
      ? undefined
      : (resolvedRecipe.pipelineMode ?? state.pipelineMode);

    signal?.throwIfAborted();
    const newShot: ShotItem = {
      id: shotId,
      sessionId,
      messageId,
      proposalId,
      sourceShotId,
      createdAt: new Date().toISOString(),
      round: state.shots.length + 1,
      title: title?.trim() || recipe.positive.slice(0, 24) || 'ComfyUI 生成',
      imageUrl: '',
      comfyEndpoint: state.comfyEndpoint,
      modelShort: shortCheckpointName(checkpoint) || recipe.workflowName || 'ComfyUI',
      seed: !recipe.customWorkflow || recipe.customWorkflow.bindings.seed ? resolvedRecipe.seed : undefined,
      width: resolvedRecipe.width,
      height: resolvedRecipe.height,
      durationSec: 0,
      status: 'generating',
      recipeId: resolvedRecipe.id,
      recipe: resolvedRecipe,
      samplingStep: 0,
      totalSteps: resolvedRecipe.steps,
    };

    set((s) => ({
      shots: [newShot, ...s.shots],
      heroShotId: s.activeSessionId === sessionId ? shotId : s.heroShotId,
      messages: messageId
        ? s.messages.map((m) =>
            m.id === messageId
              ? { ...m, shotIds: [...(m.shotIds ?? []), shotId] }
              : m,
          )
        : s.messages,
    }));

    try {
      const refined = refinement && refinementSource
        ? await queueRefinement({ ...refinementSource, ...refinement, shot_id: shotId, project_slug: projectSlug })
        : undefined;
      const queued = refined ?? await queueTxt2Img({
        endpoint: state.comfyEndpoint,
        shot_id: shotId,
        project_slug: projectSlug,
        checkpoint,
        model_kind: modelKind,
        clip_name: modelKind === 'unet' ? clipName ?? null : null,
        clip_type: modelKind === 'unet' ? 'stable_diffusion' : null,
        vae_name: modelKind === 'unet' ? vaeName ?? null : null,
        positive: resolvedRecipe.positive,
        character_prompt: resolvedRecipe.character ?? undefined,
        style_prompt: resolvedRecipe.style ?? undefined,
        negative: resolvedRecipe.negative,
        width: resolvedRecipe.width,
        height: resolvedRecipe.height,
        steps: resolvedRecipe.steps,
        cfg: resolvedRecipe.cfg,
        sampler: resolvedRecipe.sampler,
        scheduler: resolvedRecipe.scheduler ?? 'normal',
        seed: resolvedRecipe.seed,
        lora_name:
          resolvedRecipe.loraName &&
          resolvedRecipe.loraName !== '无' &&
          (resolvedRecipe.workflowJson || resolvedRecipe.loraWeight > 0)
            ? resolvedRecipe.loraName
            : null,
        lora_weight:
          resolvedRecipe.workflowJson || resolvedRecipe.loraWeight > 0
            ? resolvedRecipe.loraWeight
            : null,
        loras: resolvedRecipe.loras && recipeAllowsLoraEditing(resolvedRecipe)
          ? resolvedRecipe.loras.filter((item) => resolvedRecipe.customWorkflow || item.filename !== resolvedRecipe.loraName)
          : undefined,
        install_path: resolvedRecipe.composition?.second?.loras || (!resolvedRecipe.customWorkflow && resolvedRecipe.loras) ? state.comfyInstallPath : undefined,
        ipadapter: resolvedRecipe.ipAdapter,
        workflow_json: resolvedRecipe.workflowJson,
        custom_workflow: resolvedRecipe.customWorkflow,
        single_image: singleImage,
        composition: resolvedRecipe.composition,
        pipeline_mode: actualPipelineMode,
        final_size: resolvedRecipe.finalSize,
        hires_scale: resolvedRecipe.hiresScale,
        hires_denoise: resolvedRecipe.hiresDenoise,
      });

      const outWidth = refined
        ? refined.refinement.width
        : (queued.output_width ?? resolvedRecipe.width);
      const outHeight = refined
        ? refined.refinement.height
        : (queued.output_height ?? resolvedRecipe.height);

      const actualRecipe = {
        ...resolvedRecipe,
        workflowJson: queued.workflow_json,
        customWorkflow: queued.custom_workflow,
        ...(actualPipelineMode ? { pipelineMode: actualPipelineMode } : {}),
        ...(refined ? {
          width: refined.refinement.width,
          height: refined.refinement.height,
          refinement: {
            mode: refined.refinement.mode,
            denoise: refined.refinement.denoise,
            maskPath: refined.refinement.mask_path,
          },
        } : {}),
      };
      const cancelRequested = get().shots.find((item) => item.id === shotId)?.cancelRequested;
      set((s) => ({
        shots: s.shots.map((item) =>
          item.id === shotId ? {
            ...item,
            cancelRequested: false,
            promptId: queued.prompt_id,
            recipe: actualRecipe,
            width: outWidth,
            height: outHeight,
          } : item,
        ),
        messages: s.messages.map((message) =>
          !refined && message.id === messageId && (message.recipe === recipe || (message.proposals?.length === 1 && !message.recipe))
            ? { ...message, recipe: actualRecipe }
            : message,
        ),
      }));
      if (cancelRequested) void get().interruptGeneration(shotId);
      return { promptId: queued.prompt_id, shotId };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set((s) => {
        const remaining = s.shots.filter((item) => item.id !== shotId);
        let nextMessages = s.messages;
        if (messageId) {
          nextMessages = nextMessages.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  shotIds: (m.shotIds ?? []).filter((id) => id !== shotId),
                  toolSteps: m.toolSteps?.map((st) =>
                    st.name === 'queue_txt2img' && st.status === 'running'
                      ? { ...st, status: 'error' as const, summary: msg }
                      : st,
                  ),
                }
              : m,
          );
        } else {
          nextMessages = [
            ...nextMessages,
            {
              id: `msg_err_${Date.now()}`,
              sessionId,
              role: 'assistant',
              isError: true,
              content: `提交工作流失败：${msg}`,
              timestamp: formatTimestamp(),
            },
          ];
        }
        return {
          shots: remaining,
          heroShotId:
            s.heroShotId === shotId ? remaining[0]?.id ?? null : s.heroShotId,
          messages: nextMessages,
        };
      });
      get().showToast(msg, 'warn');
      return { error: msg };
    }
  },

  interruptGeneration: async (shotId) => {
    const shot = get().shots.find((item) => item.id === shotId);
    if (shot?.status !== 'generating' || !shot.comfyEndpoint || shot.cancelRequested) return;
    const mark = (cancelRequested: boolean) => set((s) => ({
      shots: s.shots.map((item) => item.id === shotId ? { ...item, cancelRequested } : item),
    }));
    mark(true);
    // While submitting, wait for this shot's own ComfyUI prompt ID.
    if (!shot.promptId) return;
    try {
      await interruptComfy(shot.promptId, shot.comfyEndpoint, shot.id);
    } catch (err) {
      mark(false);
      get().showToast(err instanceof Error ? err.message : String(err), 'warn');
    }
  },

  recoverQueuedComfyJobs: async () => {
    if (checkingComfyJobs) return;
    const byEndpoint = new Map<string, { shot_id: string; prompt_id: string }[]>();
    for (const shot of get().shots) {
      if (shot.status !== 'generating' || !shot.promptId || !shot.comfyEndpoint)
        continue;
      const jobs = byEndpoint.get(shot.comfyEndpoint) ?? [];
      jobs.push({ shot_id: shot.id, prompt_id: shot.promptId });
      byEndpoint.set(shot.comfyEndpoint, jobs);
    }
    if (!byEndpoint.size) return;
    checkingComfyJobs = true;
    const responses = await Promise.allSettled(
      Array.from(byEndpoint, ([endpoint, jobs]) => recoverComfyJobs(endpoint, jobs)),
    );
    checkingComfyJobs = false;
    for (const response of responses) {
      if (response.status === 'rejected') continue;
      for (const update of response.value) {
        if (update.status === 'completed') get().handleComfyCompleted(update.event);
        else get().handleComfyError(update.event);
      }
    }
  },

  handleComfyProgress: (ev) => {
    set((s) => ({
      shots: s.shots.map((item) =>
        item.id === ev.shot_id
          ? {
              ...item,
              samplingStep: ev.value,
              totalSteps: ev.max > 0 ? ev.max : item.totalSteps,
            }
          : item,
      ),
    }));
  },

  handleComfyPreview: (ev) => {
    set((s) => ({
      shots: s.shots.map((item) =>
        item.id === ev.shot_id ? { ...item, imageUrl: ev.data_url } : item,
      ),
    }));
  },

  handleComfyCompleted: (ev) => {
    if (
      !get().shots.some(
        (shot) => shot.id === ev.shot_id && shot.status === 'generating',
      )
    )
      return;
    set((s) => {
      const completedShot = s.shots.find((item) => item.id === ev.shot_id);
      const nextShots = s.shots.map((item) => {
        if (item.id !== ev.shot_id) return item;
        const output =
          ev.folder_type === 'output'
            ? { filename: ev.filename, subfolder: ev.subfolder }
            : undefined;
        return {
          ...item,
          status: 'neutral' as const,
          cancelRequested: undefined,
          imageUrl: output
            ? buildShotImageUrl(output, item.comfyEndpoint ?? s.comfyEndpoint)
            : ev.image_url,
          promptId: ev.prompt_id,
          output,
          durationSec: ev.duration_sec,
          samplingStep: item.totalSteps,
        };
      });

      const stillGenerating = nextShots.some((shot) => shot.messageId === completedShot?.messageId && shot.status === 'generating');
      const nextMessages = completedShot?.messageId
        ? s.messages.map((m) =>
            m.id === completedShot.messageId
              ? {
                  ...m,
                  meta: {
                    ...m.meta,
                    steps: completedShot.recipe?.steps ?? m.meta?.steps,
                    durationSec: ev.duration_sec,
                  },
                  toolSteps: m.toolSteps?.map((st) =>
                    !stillGenerating && st.name === 'queue_txt2img' && st.status === 'running'
                      ? {
                          ...st,
                          status: 'done' as const,
                          durationMs: Math.round(ev.duration_sec * 1000),
                          result: st.result ?? { taskId: ev.prompt_id, artifactId: ev.shot_id },
                          summary: `输出 ${ev.filename}`,
                        }
                      : st,
                  ),
                }
              : m,
          )
        : s.messages;

      return { shots: nextShots, messages: nextMessages };
    });
    get().showToast(`成图完成（${ev.duration_sec.toFixed(1)}s）`, 'keep');
  },

  handleComfyError: (ev) => {
    if (
      !get().shots.some(
        (shot) => shot.id === ev.shot_id && shot.status === 'generating',
      )
    )
      return;
    const cancelled = ev.error.code === 'INTERRUPTED';
    const diagText = ev.error.raw
      ? `**${ev.error.title}**\n${ev.error.detail}\n- **建议处理**：${ev.error.suggestion}\n- **原始返回**：\`${ev.error.raw}\``
      : `**${ev.error.title}**\n${ev.error.detail}\n- **建议处理**：${ev.error.suggestion}`;

    set((s) => {
      const failedShot = s.shots.find((item) => item.id === ev.shot_id);
      const remaining = s.shots.filter((item) => item.id !== ev.shot_id);
      let nextMessages = s.messages;

      if (failedShot?.messageId) {
        const stillGenerating = remaining.some((shot) => shot.messageId === failedShot.messageId && shot.status === 'generating');
        nextMessages = nextMessages.map((m) =>
          m.id === failedShot.messageId
            ? {
                ...m,
                ...(cancelled && s.autoCreationRuns.some((run) => run.messageId === m.id && (run.status === 'running' || run.status === 'paused')) && { content: '已取消当前图片，自动创作已暂停。' }),
                shotIds: (m.shotIds ?? []).filter((id) => id !== ev.shot_id),
                toolSteps: m.toolSteps?.map((st) =>
                  !stillGenerating && st.name === 'queue_txt2img' && st.status === 'running'
                    ? {
                        ...st,
                        status: cancelled ? 'done' as const : 'error' as const,
                        result: undefined,
                        summary: cancelled ? '已取消生成' : ev.error.title,
                        detail: cancelled ? undefined : ev.error.detail,
                      }
                    : st.result?.artifactId === ev.shot_id ? { ...st, result: undefined } : st,
                ),
              }
            : m,
        );
      }

      if (failedShot && !cancelled) {
        nextMessages = [
          ...nextMessages,
          {
            id: `msg_diag_${ev.shot_id}`,
            sessionId: failedShot.sessionId,
            role: 'assistant',
            isError: true,
            content: diagText,
            timestamp: formatTimestamp(),
          },
        ];
      }

      return {
        shots: remaining,
        ...(cancelled && {
          autoCreationRuns: s.autoCreationRuns.map((run) => run.messageId === failedShot?.messageId && (run.status === 'running' || run.status === 'paused')
            ? { ...run, status: 'paused' as const, currentShotId: undefined, currentPlanItemId: undefined,
                plan: run.plan?.map((entry) => entry.id === run.currentPlanItemId ? { ...entry, status: 'pending' as const } : entry) }
            : run),
        }),
        heroShotId:
          s.heroShotId === ev.shot_id
            ? remaining.find((shot) => shot.sessionId === s.activeSessionId)?.id ??
              null
            : s.heroShotId,
        messages: nextMessages,
      };
    });

    get().showToast(cancelled ? '已取消生成' : ev.error.title, cancelled ? 'info' : 'warn');
  },

  promoteToHero: (id) => {
    if (!get().shots.some((s) => s.id === id)) return;
    set({ heroShotId: id });
  },
  openLightbox: (lightboxShotId) => set({ lightboxShotId }),
  closeLightbox: () => set({ lightboxShotId: null }),
  setOutputView: (outputView) => set({ outputView }),
  setOutputFilter: (outputFilter) => set({ outputFilter }),

  rateShot: (id, rating) => set((s) => {
    const nextSeq = rating !== undefined ? s.ratingSeqCounter + 1 : s.ratingSeqCounter;
    return {
      ratingSeqCounter: nextSeq,
      shots: s.shots.map((shot) => shot.id === id ? {
        ...shot,
        rating,
        ...(rating !== undefined ? { ratingSeq: nextSeq } : {}),
        issues: rating && rating <= 2 ? shot.issues : undefined,
        likedAs: (rating && rating >= 4) || (shot.status === 'kept' && (!rating || rating === 3)) ? shot.likedAs : undefined,
      } : shot),
    };
  }),

  setShotNote: (id, note) => set((s) => ({
    shots: s.shots.map((shot) => shot.id === id ? { ...shot, note: note.trim() || undefined } : shot),
  })),

  toggleShotFeedback: (id, option) => set((s) => ({
    shots: s.shots.map((shot) => {
      if (shot.id !== id) return shot;
      if (shot.rating && shot.rating <= 2 && option !== '角色') {
        const issues = shot.issues ?? [];
        return { ...shot, issues: issues.includes(option) ? issues.filter((value) => value !== option) : [...issues, option] };
      }
      if (option === '局部瑕疵') return shot;
      const likes = shot.likedAs ?? [];
      return { ...shot, likedAs: likes.includes(option) ? likes.filter((value) => value !== option) : [...likes, option] };
    }),
  })),

  toggleKeepShot: (id) => toggleShotStatus(id, 'kept', get(), set),
  toggleDropShot: (id) => toggleShotStatus(id, 'dropped', get(), set),

  rerollShot: (id) => {
    const state = get();
    const target = state.shots.find((s) => s.id === id);
    if (!target || target.status === 'generating') return;
    if (target.imageRequest) {
      get().sendImagePrompt(target.imageRequest, target.sessionId);
      return;
    }
    const baseRecipe =
      target.recipe ??
      (target.recipeId
        ? state.messages.find((m) => m.recipe?.id === target.recipeId)?.recipe
        : undefined);
    if (!baseRecipe) {
      get().showToast('当前成图缺少可重抽的配方元数据', 'warn');
      return;
    }
    if (baseRecipe.customWorkflow && !baseRecipe.customWorkflow.bindings.seed) {
      get().showToast('该工作流未开放 Seed，可从配方重跑。', 'info');
      return;
    }
    const nextRecipe: RecipeData = {
      ...baseRecipe,
      id: `rec_${Date.now()}`,
      seed: randomSeed(),
    };
    void get().generateFromRecipe(
      nextRecipe,
      `${target.title} · 重抽`,
      target.messageId,
      target.recipe?.refinement ? target.sourceShotId : undefined,
    );
  },

  openInpaint: (id, suggestion) => {
    const target = get().shots.find((s) => s.id === id);
    if (!target || !canInpaintShot(target)) {
      get().showToast('局部重绘需要本机 ComfyUI 中的原图。', 'info');
      return;
    }
    if (normalizeEndpointKey(target.comfyEndpoint) !== normalizeEndpointKey(get().comfyEndpoint)) {
      get().showToast('请连接原图所在的本机 ComfyUI，再尝试重绘。', 'warn');
      return;
    }
    set({ inpaintShotId: id, inpaintSuggestion: suggestion });
  },
  closeInpaint: () => set({ inpaintShotId: null, inpaintSuggestion: undefined }),
  submitInpaint: async (id, prompt, maskPng, denoise, workflow, options) => {
    const target = get().shots.find((shot) => shot.id === id);
    if (!target?.comfyEndpoint) return { error: '找不到原图所属的 ComfyUI。' };
    try {
      const recipe = typeof workflow === 'string'
        ? await prepareCustomWorkflow(workflow, {}, { endpoint: target.comfyEndpoint })
        : workflow ?? target.recipe;
      if (!recipe || (!workflow && !canRefineShot(target))) return { error: '请选择已保存或导入的局部重绘工作流。' };
      return await get().generateFromRecipe(
        {
          ...recipe, id: crypto.randomUUID(), positive: prompt.trim(), character: undefined,
          ...(options?.loras && { loras: options.loras, loraName: '', loraWeight: 0, canEditLoras: !recipe.customWorkflow }),
          ...(options?.adapter?.id === 'krea2_anypaint' && { sampler: 'euler', scheduler: 'simple' }),
          ...(options?.steps !== undefined && { steps: options.steps }),
          ...(options?.cfg !== undefined && { cfg: options.cfg }),
        },
        '局部重绘', target.messageId, id, true, { mode: 'inpaint', mask_png: maskPng, prompt, denoise, options },
      );
    } catch (error) {
      return { error: String(error) };
    }
  },

  upscaleShot: async (id, denoise) => {
    const target = get().shots.find((shot) => shot.id === id);
    if (!target?.recipe) return { error: '找不到原图配方。' };
    return get().generateFromRecipe(
      { ...target.recipe, id: crypto.randomUUID() },
      '二采放大', target.messageId, id, true, { mode: 'upscale', ...(denoise !== undefined ? { denoise } : {}) },
    );
  },

  removeShots: async (ids, options) => {
    if (!ids.length) return;
    const requested = new Set(ids);
    const snapshot = get().shots;
    const removable = snapshot.filter((shot) => requested.has(shot.id) && shot.status !== 'generating');
    if (!removable.length) return;
    const removed = new Set(removable.map((shot) => shot.id));
    const remainingShots = snapshot.filter((shot) => !removed.has(shot.id));

    const fileKey = (shot: ShotItem) =>
      shot.output && !shot.output.source
        ? `${normalizeEndpointKey(shot.comfyEndpoint ?? '')}|${shot.output.subfolder}|${shot.output.filename}`
        : null;
    const stillReferenced = new Set(remainingShots.map(fileKey).filter((key): key is string => Boolean(key)));
    const targetsByKey = new Map<string, DeleteShotFileTarget>();
    if (options?.deleteLocalFiles) {
      for (const shot of removable) {
        const key = fileKey(shot);
        if (!key || !shot.output || stillReferenced.has(key) || targetsByKey.has(key)) continue;
        targetsByKey.set(key, {
          endpoint: shot.comfyEndpoint ?? null,
          subfolder: shot.output.subfolder,
          filename: shot.output.filename,
        });
      }
    }

    const activeSessions = new Set(
      remainingShots
        .filter((shot) => shot.rating !== undefined || shot.status === 'kept')
        .map((shot) => shot.sessionId),
    );
    const thumbPaths = new Map<string, string>();
    if (isTauriRuntime() && removable.length <= 24) {
      await Promise.all(
        removable.map(async (shot) => {
          const path = await captureTasteThumb(shot);
          if (path) thumbPaths.set(shot.id, path);
        }),
      );
    }
    const archived = archiveTasteEntries(removable, get().tasteMemories, {
      reason: options?.reason,
      sessionHasActivity: activeSessions,
      thumbPaths,
    });
    set((s) => {
      const remaining = s.shots.filter((shot) => !removed.has(shot.id));
      const nextHero = s.heroShotId && removed.has(s.heroShotId)
        ? remaining.find((shot) => shot.sessionId === s.activeSessionId)?.id ?? null
        : s.heroShotId;
      return {
        shots: remaining,
        tasteMemories: archived.entries,
        draftAttachments: s.draftAttachments.filter((item) => !item.shotId || !removed.has(item.shotId)),
        heroShotId: nextHero,
        lightboxShotId: s.lightboxShotId && removed.has(s.lightboxShotId) ? null : s.lightboxShotId,
        messages: s.messages.map((message) =>
          message.shotIds?.some((shotId) => removed.has(shotId))
            ? { ...message, shotIds: message.shotIds.filter((shotId) => !removed.has(shotId)) }
            : message,
        ),
        autoCreationRuns: s.autoCreationRuns.map((run) =>
          run.shotIds.some((shotId) => removed.has(shotId))
            ? { ...run, shotIds: run.shotIds.filter((shotId) => !removed.has(shotId)) }
            : run,
        ),
      };
    });

    const archiveNote = archived.added > 0 ? `，已归档 ${archived.added} 条长期审美记忆` : '';
    if (!options?.deleteLocalFiles) {
      get().showToast(`已从图库移出 ${removed.size} 张成图（本地原文件未删除${archiveNote}）`, 'info');
      return;
    }
    if (!isTauriRuntime()) {
      get().showToast(`已从图库移出 ${removed.size} 张成图（当前环境无法删除本地原图${archiveNote}）`, 'info');
      return;
    }
    const targets = [...targetsByKey.values()];
    if (!targets.length) {
      get().showToast(`已从图库移出 ${removed.size} 张成图（无需要删除的独立本机原图${archiveNote}）`, 'info');
      return;
    }
    try {
      const result = await deleteShotFiles(targets);
      const notes: string[] = [];
      if (result.skipped_remote_or_unknown > 0) {
        notes.push(`${result.skipped_remote_or_unknown} 张云端或未定位目录的原图仅移出图库记录`);
      }
      if (result.missing > 0) notes.push(`${result.missing} 张原图已不存在`);
      if (result.failed > 0) notes.push(`${result.failed} 张原图删除失败`);
      if (notes.length === 0) {
        get().showToast(`已清理 ${removed.size} 张成图，并删除 ${result.deleted} 个本机原图文件${archiveNote}`, 'keep');
      } else {
        get().showToast(
          `已清理 ${removed.size} 张成图（删除 ${result.deleted} 个本机原图，${notes.join('，')}${archiveNote}）`,
          result.failed > 0 ? 'warn' : 'info',
        );
      }
    } catch (error) {
      get().showToast(`已移出 ${removed.size} 张图库记录，但删除本机原图失败：${String(error)}${archiveNote}`, 'warn');
    }
  },

  retryShotImage: (shotId) => {
    set((s) => ({
      shotRetryNonces: {
        ...s.shotRetryNonces,
        [shotId]: (s.shotRetryNonces[shotId] ?? 0) + 1,
      },
    }));
  },

  bumpEndpointShotsReload: (endpoint) => {
    const targetKey = normalizeEndpointKey(endpoint);
    if (!targetKey) return;
    set((s) => {
      const next = { ...s.shotRetryNonces };
      let changed = false;
      for (const shot of s.shots) {
        if (shot.status === 'generating' || !shot.output || shot.output.source === 'image-api') {
          continue;
        }
        const shotKey = shot.comfyEndpoint
          ? normalizeEndpointKey(shot.comfyEndpoint)
          : targetKey;
        if (shotKey === targetKey) {
          next[shot.id] = (next[shot.id] ?? 0) + 1;
          changed = true;
        }
      }
      return changed ? { shotRetryNonces: next } : {};
    });
  },
});
