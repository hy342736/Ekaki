import { approveAgentAction, agentApprovalDenied } from '@/lib/agentPermissions';
import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import { creativeMemoryInstructions, NEW_CREATION_EXCLUDED } from '@/lib/creativeMemory';
import { updateSessionDraft } from '@/stores/draftImages';
import { aestheticAdvice, aestheticInstructions, researchTaste } from '@/lib/aestheticMemory';
import { webSearchCapability } from '@/lib/webSearch';
import { getWebSearchMode, webSearchDecision } from '@/lib/webSearchMode';
import { asksForWebSearch } from '@/skills/intent';
import { skill } from '@/skills';
import { activeStack } from '@/lib/loraEvidence';
import { needsPlanConfirmation, normalizePlanItems, requestedImageSizes, selectNextPlanItem, validatePlanForConfirm, reconcilePlanAfterRestart } from '@/lib/autoCreationPlanner';
import { getLlmSettings } from '@/lib/tauri-ipc';
import { clearAutoCreationCacheState, planAutoCreationChecklist, PlanningExhausted } from '@/lib/studioAgent';
import { resolveMentions } from '@/lib/mentions';
import { createComfyCapability } from '@/stores/comfyCapability';
import { formatTimestamp } from '@/stores/comfyWorkflowResolver';
import type { AutoCreationCreateOptions, AutoCreationPlanItem, AutoCreationRun, AutoCreationSettingsSnapshot } from '@/types/autoCreation';
import type { AutoCreationSlice, StudioSliceCreator, StudioState } from '@/stores/types';

const workers = new Set<string>();
const planningControllers = new Map<string, AbortController>();
const runApprovedMissingCardLoras = new Map<string, Set<string>>();

function cleanupRunRuntimeState(runId: string, messageId?: string) {
  runApprovedMissingCardLoras.delete(runId);
  if (messageId) clearAutoCreationCacheState(messageId);
}

function getApprovedMissingCardLoras(runId: string) {
  let approved = runApprovedMissingCardLoras.get(runId);
  if (!approved) {
    approved = new Set<string>();
    runApprovedMissingCardLoras.set(runId, approved);
  }
  return approved;
}

function currentMemory(settings: AutoCreationSettingsSnapshot, state: StudioState) {
  const saved = settings.memoryInstructions ?? [];
  return settings.excludedContext.includes('preferences')
    ? saved
    : [...saved, ...aestheticInstructions(state.shots, state.visualProfile, state.tasteMemories)];
}

function buildRecentContext(
  shots: StudioState['shots'],
  recentShotIds: string[],
  previousPlanItems: AutoCreationPlanItem[],
  excludedContext: StudioState['excludedContext'],
) {
  const completedPlanRefs = new Map<string, string>();
  const completedPlanItems = previousPlanItems.map(({ title, shotId }, index) => {
    const prompt = shots.find((shot) => shot.id === shotId)?.recipe?.positive.slice(0, 350);
    if (shotId && prompt) completedPlanRefs.set(shotId, `同已完成前置条目#${index + 1}`);
    return { title, prompt };
  });
  const recentIds = new Set(recentShotIds.slice(-12));
  const recent = shots.filter((shot) => recentIds.has(shot.id));
  const includeFeedback = !excludedContext.includes('preferences');
  const includeLoras = !excludedContext.includes('loras');

  return {
    completedPlanItems,
    recentPrompts: includeFeedback
      ? []
      : Array.from(new Set(
          recent
            .slice(0, 8)
            .filter((shot) => !completedPlanRefs.has(shot.id))
            .map((shot) => shot.recipe?.positive.slice(0, 350))
            .filter((prompt): prompt is string => Boolean(prompt)),
        )),
    recentFeedback: includeFeedback
      ? recent.map((shot, index) => ({
          status: shot.status,
          rating: shot.rating,
          issues: shot.issues,
          likedAs: shot.likedAs,
          prompt: completedPlanRefs.get(shot.id) ?? shot.recipe?.positive.slice(0, index < 8 ? 350 : 220),
          loras: includeLoras && shot.recipe
            ? activeStack(shot.recipe).map(({ filename, weight }) => ({ filename, weight }))
            : undefined,
        }))
      : undefined,
  };
}

function waitForShot(get: () => StudioState, runId: string, shotId: string): Promise<'completed' | 'failed' | 'stopped' | 'cancelled'> {
  return new Promise((resolve) => {
    const poll = () => {
      const state = get();
      const run = state.autoCreationRuns.find((item) => item.id === runId);
      if (!run || run.status === 'stopped' || run.status === 'stopping') return resolve('stopped');
      if (!run.currentShotId) return resolve('cancelled');
      const shot = state.shots.find((item) => item.id === shotId);
      if (!shot) return resolve('failed');
      if (shot.status !== 'generating') return resolve('completed');
      window.setTimeout(poll, 500);
    };
    poll();
  });
}

async function planChecklist(run: AutoCreationRun, get: () => StudioState, set: Parameters<StudioSliceCreator<AutoCreationSlice>>[0]) {
  const { id, messageId, count, settings } = run;
  if (!settings) throw new Error('缺少创作任务配置。');
  const controller = new AbortController();
  planningControllers.set(id, controller);
  try {
    const route = await getLlmSettings();
    if (!route) throw new Error('请先在设置中选择自动创作使用的对话模型。');
    const result = await planAutoCreationChecklist(
      route,
      get().llmReasoning[route.id],
      currentMemory(settings, get()),
      {
        request: run.request,
        recentRequests: settings.recentRequests,
        公开技法参考: settings.researchBrief,
        ...(typeof count === 'number' && { targetCount: count }),
        characters: settings.cardSnapshot.map(({ name, kind, triggerWord, appearanceTags, negativeAvoid }) =>
          ({ name, kind, triggerWord: kind === 'style' ? '' : triggerWord, appearanceTags, negativeAvoid })),
      },
      controller.signal,
      (content) => set((current) => ({
        messages: current.messages.map((message) => message.id === messageId ? { ...message, content } : message),
      })),
    );
    const currentRun = get().autoCreationRuns.find((item) => item.id === id);
    if (!currentRun || currentRun.status !== 'planning') return;
    const plan = normalizePlanItems(result.items);
    set((current) => ({
      autoCreationRuns: current.autoCreationRuns.map((item) => item.id === id
        ? { ...item, status: 'awaiting_confirmation', plan, planConfirmed: false, error: undefined } : item),
      messages: current.messages.map((message) => message.id === messageId
        ? { ...message, isError: false, content: `已整理 ${plan.length} 条素材计划，请检查并确认后开始生成。` } : message),
    }));
  } catch (error) {
    const currentRun = get().autoCreationRuns.find((item) => item.id === id);
    if (currentRun?.status === 'stopped' || currentRun?.status === 'stopping' || controller.signal.aborted) return;
    const detail = error instanceof Error ? error.message : String(error);
    set((current) => ({
      autoCreationRuns: current.autoCreationRuns.map((item) => item.id === id
        ? { ...item, status: error instanceof PlanningExhausted ? 'paused' : 'failed', error: detail } : item),
      messages: current.messages.map((message) => message.id === messageId
        ? { ...message, content: detail, isError: true } : message),
    }));
  } finally {
    if (planningControllers.get(id) === controller) planningControllers.delete(id);
  }
}

async function runQueue(runId: string, get: () => StudioState, set: Parameters<StudioSliceCreator<AutoCreationSlice>>[0]) {
  if (workers.has(runId)) return;
  workers.add(runId);
  try {
    while (true) {
      const state = get();
      const run = state.autoCreationRuns.find((item) => item.id === runId);
      if (!run || run.status === 'stopped' || run.status === 'stopping') {
        if (!run || run.status === 'stopped') cleanupRunRuntimeState(runId, run?.messageId);
        break;
      }
      if (run.status === 'planning' || run.status === 'awaiting_confirmation' || run.status === 'failed' || run.status === 'completed') {
        if (run.status === 'failed' || run.status === 'completed') cleanupRunRuntimeState(runId, run.messageId);
        break;
      }

      if (typeof run.count === 'number' && run.completedCount >= run.count) {
        cleanupRunRuntimeState(runId, run.messageId);
        set((current) => ({
          autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
            ? { ...item, status: 'completed', error: undefined } : item),
          messages: current.messages.map((message) => message.id === run.messageId
            ? { ...message, content: `自动创作完成 · ${run.completedCount} 张` } : message),
        }));
        break;
      }

      if (run.currentShotId) {
        const result = await waitForShot(get, run.id, run.currentShotId);
        if (result === 'stopped') {
          cleanupRunRuntimeState(runId, run.messageId);
          break;
        }
        if (result === 'cancelled') continue;
        if (result === 'failed') {
          const detail = '本张生成失败，请检查错误信息后重试或跳过。';
          if (!run.currentPlanItemId) cleanupRunRuntimeState(runId, run.messageId);
          set((current) => ({
            autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
              ? {
                  ...item,
                  status: item.currentPlanItemId ? 'paused' : 'failed',
                  error: detail,
                  plan: item.plan?.map((planItem) => planItem.id === item.currentPlanItemId
                    ? { ...planItem, status: 'failed', error: '本张生成失败。' } : planItem),
                  currentShotId: undefined,
                  currentPlanItemId: undefined,
                } : item),
            messages: current.messages.map((message) => message.id === run.messageId
              ? { ...message, content: detail, isError: true } : message),
          }));
          break;
        }
        const completedShot = get().shots.find((shot) => shot.id === run.currentShotId);
        set((current) => ({
          autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
            ? {
                ...item,
                completedCount: item.completedCount + 1,
                shotIds: completedShot ? [...item.shotIds, completedShot.id] : item.shotIds,
                plan: item.plan?.map((planItem) => planItem.id === item.currentPlanItemId
                  ? { ...planItem, status: 'completed', shotId: completedShot?.id, error: undefined } : planItem),
                currentShotId: undefined,
                currentPlanItemId: undefined,
              } : item),
        }));
        continue;
      }

      if (run.status === 'paused') break;

      const nextPlan = run.planConfirmed ? selectNextPlanItem(run.plan ?? []) : undefined;
      if (run.mode === 'checklist' && nextPlan?.kind === 'completed') {
        cleanupRunRuntimeState(runId, run.messageId);
        const skipped = run.plan?.filter((item) => item.status === 'skipped').length ?? 0;
        set((current) => ({
          autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
            ? { ...item, status: 'completed', error: undefined } : item),
          messages: current.messages.map((message) => message.id === run.messageId
            ? { ...message, content: `素材清单已处理 · ${run.completedCount} 张完成${skipped ? ` · ${skipped} 项跳过` : ''}` } : message),
        }));
        break;
      }
      if (nextPlan?.kind === 'blocked') {
        set((current) => ({
          autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
            ? { ...item, status: 'paused', error: '计划被前置依赖阻塞。请重试失败条目，或跳过无法完成的条目。' } : item),
          messages: current.messages.map((message) => message.id === run.messageId
            ? { ...message, content: '计划被前置依赖阻塞，已暂停。请重试失败条目，或跳过无法完成的条目。' } : message),
        }));
        break;
      }

      const currentSession = state.sessions.find((session) => session.id === run.sessionId);
      if (!currentSession || currentSession.projectId !== run.projectId) {
        cleanupRunRuntimeState(runId, run.messageId);
        set((current) => ({ autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
          ? { ...item, status: 'failed', error: '创作会话已删除。' } : item) }));
        break;
      }

      const messageId = run.messageId;
      const controller = new AbortController();
      planningControllers.set(runId, controller);
      const updateMessage = (update: (message: StudioState['messages'][number]) => StudioState['messages'][number]) => set((current) => ({
        messages: current.messages.map((message) => message.id === messageId ? update(message) : message),
      }));
      const settings = run.settings;
      const planItem = nextPlan?.kind === 'item' ? nextPlan.item : undefined;
      const modeHint = run.mode === 'explore'
        ? '创作方式：灵感抽卡。围绕用户给定的大方向自由探索，每张改变场景、动作、构图或视觉焦点，避免重复。'
        : run.mode === 'series'
          ? '创作方式：主题系列。整组保持同一角色和核心画风，变化场景、动作、镜头和情绪，形成连贯系列。'
          : '';
      const planPrompt = [modeHint, planItem ? [run.request, '本张以用户确认的计划条目为准：', planItem.title, planItem.promptDraft, planItem.fixedConstraints, planItem.variableNotes]
        .filter(Boolean).join('\n') : nextPlan?.kind === 'completed'
          ? `${run.request}\n计划条目已完成。请结合已完成条目的提示词和近期生成结果，继续设计不重复的补充画面。`
          : run.request].filter(Boolean).join('\n\n');
      const itemSizeText = planItem && [planItem.title, planItem.promptDraft, planItem.fixedConstraints, planItem.variableNotes].join(' ');
      const requestedSizes = itemSizeText ? requestedImageSizes(itemSizeText) : [];
      const effectiveRequestedSizes = requestedSizes.length ? requestedSizes : requestedImageSizes(run.request);
      const previousPlanItems = run.plan?.filter((item) => item.status === 'completed' &&
        (planItem ? item.id === planItem.dependsOnId : true)).slice(planItem ? -1 : -5) ?? [];
      if (planItem) set((current) => ({
        autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId ? {
          ...item,
          currentPlanItemId: planItem.id,
          plan: item.plan?.map((entry) => entry.id === planItem.id ? { ...entry, status: 'running', error: undefined } : entry),
        } : item),
      }));
      const runState: StudioState = settings ? {
        ...state,
        comfyEndpoint: settings.comfyEndpoint,
        selectedComfyWorkflow: settings.workflowId,
        selectedCheckpoint: settings.checkpoint,
        selectedModelKind: settings.modelKind,
        activeProfileId: settings.profileId,
        pipelineMode: settings.pipelineMode,
        composition: settings.composition,
        autoLoras: settings.autoLoras,
        selectedLoras: settings.selectedLoras,
        removedLoras: settings.removedLoras,
        excludedContext: settings.excludedContext,
        inheritedCardIds: settings.inheritedCardIds,
        activeSessionId: run.sessionId,
        shots: settings.excludedContext.some((key) => key === 'history' || key === 'outputs' || key === 'loras')
          ? [] : state.shots.filter((shot) => shot.sessionId === run.sessionId),
        characters: settings.cardSnapshot.map((card) => ({ ...card, avatarUrl: '' })),
      } : state;
      const mentions = resolveMentions(run.request, runState.characters, runState.inheritedCardIds, runState.excludedContext);
      const capability = createComfyCapability({
        intent: 'generate', workflowAdvice: false, reverseStyle: false, styleAnalysisOnly: false,
        state: runState, get, set, sessionId: run.sessionId, activeProjectId: run.projectId,
        promptBody: planPrompt, mentions, msgId: messageId, direct: false,
        dailyDate: new Date().toLocaleDateString('sv-SE'),
        compileStep: { id: `auto_${run.id}`, name: 'auto_creation', label: '自动设计本张画面', status: 'running' },
        updateMessage,
        approvedMissingCardLoras: getApprovedMissingCardLoras(runId),
        generationOverrides: settings && {
          width: settings.width,
          height: settings.height,
          steps: settings.steps, cfg: settings.cfg,
          pipelineMode: settings.composition?.second ? 'single_pass' : settings.pipelineMode,
        },
      });
      updateMessage((message) => ({
        ...message,
        isError: false,
        content: `自动创作进行中 · ${run.completedCount + 1}${typeof run.count === 'number' ? ` / ${run.count}` : ''} 张${planItem ? ` · ${planItem.title}` : ''}`,
      }));

      const recentContext = buildRecentContext(state.shots, run.shotIds, previousPlanItems, runState.excludedContext);
      try {
        const queued = await capability.generateDaily(new Date().toLocaleDateString('sv-SE'), {
          request: planPrompt,
          mode: run.mode,
          completedCount: run.completedCount,
          planItem,
          requestedSizes: effectiveRequestedSizes,
          ...recentContext,
          signal: controller.signal,
          onRetry: (content) => updateMessage((message) => ({ ...message, content })),
          memoryInstructions: settings?.memoryInstructions,
          aestheticInstructions: settings && !settings.excludedContext.includes('preferences')
            ? aestheticInstructions(state.shots, state.visualProfile, state.tasteMemories)
            : undefined,
          recentRequests: settings?.recentRequests,
          researchBrief: settings?.researchBrief,
        });
        if (planningControllers.get(runId) === controller) planningControllers.delete(runId);
        if ('error' in queued) throw new Error(String(queued.error));
        const currentRun = get().autoCreationRuns.find((item) => item.id === runId);
        if (!currentRun || currentRun.status === 'stopping' || currentRun.status === 'stopped') {
          cleanupRunRuntimeState(runId, currentRun?.messageId ?? messageId);
          await get().interruptGeneration(queued.shotId);
          set((current) => ({ autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId && item.status === 'stopping'
            ? { ...item, status: 'stopped', currentShotId: undefined } : item) }));
          break;
        }
        set((current) => ({ autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
          ? { ...item, currentShotId: queued.shotId } : item) }));
        updateMessage((message) => ({ ...message, content: `自动创作 · 正在生成第 ${run.completedCount + 1} 张` }));
      } catch (error) {
        if (planningControllers.get(runId) === controller) planningControllers.delete(runId);
        updateMessage((message) => ({ ...message, toolSteps: message.toolSteps?.filter((step) => step.status !== 'running') }));
        const currentRun = get().autoCreationRuns.find((item) => item.id === runId);
        if (!currentRun || currentRun.status === 'stopped' || currentRun.status === 'stopping') {
          cleanupRunRuntimeState(runId, currentRun?.messageId ?? messageId);
          break;
        }
        if (controller.signal.aborted) {
          set((current) => ({ autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId ? {
            ...item,
            currentShotId: undefined,
            currentPlanItemId: undefined,
            plan: item.plan?.map((planItem) => planItem.id === item.currentPlanItemId && planItem.status === 'running'
              ? { ...planItem, status: 'pending' } : planItem),
          } : item) }));
          continue;
        }
        const detail = error instanceof Error ? error.message : String(error);
        if (!currentRun.currentPlanItemId && !(error instanceof PlanningExhausted)) {
          cleanupRunRuntimeState(runId, currentRun.messageId);
        }
        set((current) => ({
          autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId && item.status !== 'stopped' && item.status !== 'stopping'
            ? {
              ...item,
              status: item.currentPlanItemId || error instanceof PlanningExhausted ? 'paused' : 'failed',
              error: detail,
              plan: item.plan?.map((planItem) => planItem.id === item.currentPlanItemId
                ? { ...planItem, status: 'failed', error: detail } : planItem),
              currentShotId: undefined,
              currentPlanItemId: undefined,
            } : item),
          messages: current.messages.map((message) => message.id === run.messageId
            ? { ...message, content: detail, isError: true } : message),
        }));
        break;
      }
    }
  } finally {
    planningControllers.delete(runId);
    workers.delete(runId);
  }
}

export const createAutoCreationSlice: StudioSliceCreator<AutoCreationSlice> = (set, get) => ({
  autoCreationRuns: [],
  autoCreationOpen: false,
  setAutoCreationOpen: (open) => set(open
    ? { autoCreationOpen: true, navSection: 'workspace', sessionTab: 'chat', sendMode: 'agent', galleryRunId: undefined }
    : { autoCreationOpen: false }),
  updateAutoCreationRun: (runId, patch) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (!run || !['awaiting_confirmation', 'running', 'paused'].includes(run.status)) return;
    const request = patch.request?.trim();
    if (patch.request !== undefined && !request) return get().showToast('创作方向不能为空。', 'warn');
    set((state) => ({
      ...(request && request !== run.request && run.settings?.researchBrief && {
        messages: state.messages.map((message) => message.id === run.messageId ? { ...message, webSources: undefined } : message),
      }),
      autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId ? {
        ...item,
        ...(request !== undefined && { request }),
        ...(item.settings && { settings: { ...item.settings, ...patch.settings,
          ...(request && request !== item.request && { researchBrief: undefined }) } }),
      } : item),
    }));
  },
  deleteAutoCreationRun: (runId) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (!run || !['completed', 'stopped', 'failed'].includes(run.status)) return;
    cleanupRunRuntimeState(runId, run.messageId);
    set((state) => ({
      autoCreationRuns: state.autoCreationRuns.filter((item) => item.id !== runId),
      messages: state.messages.filter((message) => message.id !== run.messageId && message.id !== `msg_user_${runId}`),
    }));
    get().showToast('已删除任务记录，成图仍保留在图库中。', 'info');
  },

  restoreAutoCreationRuns: (runs) => {
    const autoCreationRuns = runs.map((run) => {
      const restored = reconcilePlanAfterRestart(run);
      const settings = restored.settings;
      if (!settings?.memoryInstructions) return restored;
      // Older snapshots appended the bundled style to the end of the project section.
      const memoryInstructions = settings.memoryInstructions.map((section) =>
        section.replace(/(?:^|\n)\[项目常驻画风预设\]\n画风预设：[\s\S]*$/, '')).filter(Boolean);
      return { ...restored, settings: { ...settings, memoryInstructions } };
    });
    set({ autoCreationRuns });
    for (const run of autoCreationRuns) {
      if (run.status === 'paused' && run.currentShotId) void runQueue(run.id, get, set);
    }
  },

  createAutoCreation: async (request, count, options?: AutoCreationCreateOptions) => {
    const state = get();
    const trimmed = request.trim();
    if (!trimmed) return;
    if (getWebSearchMode() === 'off' && asksForWebSearch(trimmed)) {
      state.showToast('联网已关闭，可在输入框的地球菜单中开启。', 'info');
      return;
    }
    const research = webSearchDecision(trimmed);
    if (!isLoopbackEndpoint(state.comfyEndpoint)) {
      state.showToast('自动创作需要连接本机 ComfyUI。', 'warn');
      return;
    }
    const session = state.sessions.find((item) => item.id === state.activeSessionId);
    if (!session) return;
    const project = state.projects.find((item) => item.id === session.projectId);
    const needsPlan = options?.mode === 'checklist' || options?.requirePlan === true || needsPlanConfirmation(trimmed);
    if (!await approveAgentAction(state.agentPermissionMode, {
      label: '开始自动创作',
      scope: `AI 将根据你的需求逐张设计并提交${count === 'checklist' ? '清单中的全部任务' : count === 'continuous' ? '不限数量' : `最多 ${count} 张`}到本机 ComfyUI。任务运行期间不会逐张再次询问。`,
      session: session.title,
      requiresApproval: true,
      parameters: { 数量: count, 需求: trimmed },
    })) {
      state.showToast(agentApprovalDenied, 'info');
      return;
    }
    const id = crypto.randomUUID();
    const messageId = `msg_auto_${id}`;
    const loraState = state.freshMix ?? state;
    const cardSnapshot = resolveMentions(trimmed, state.characters, state.inheritedCardIds, state.excludedContext).cards
      .map(({ id, kind, name, triggerWord, loraName, loraReady, defaultWeight, appearanceTags, negativeAvoid, recommendedProfile, portable }) => ({
        id, kind, name, triggerWord, loraName, loraReady, defaultWeight, appearanceTags, negativeAvoid, recommendedProfile,
        portable: portable && { ...portable, reference_images: [] },
      }));
    // Only freeze explicit settings. Scores are read again before each design and placed in the dynamic suffix.
    const memoryInstructions = creativeMemoryInstructions(state, session.projectId, state.excludedContext, session.id, { includeAesthetic: false });
    const previous = !state.excludedContext.includes('history') && !state.excludedContext.includes('outputs')
      ? state.shots.find((shot) => shot.sessionId === session.id && shot.recipe && (shot.status === 'kept' || shot.status === 'neutral'))?.recipe
      : undefined;
    if (previous) {
      const style = {
        style: previous.style,
        prompt: previous.style ? undefined : previous.positive.slice(0, 500),
        loras: state.excludedContext.includes('loras') ? undefined : previous.loras
          ?.filter((item) => item.enabled && (item.category === 'style' || item.category === 'lighting'))
          .map(({ filename, weight }) => ({ filename, weight })),
      };
      memoryInstructions.push(`本会话上一张成图的画风参考，仅在符合本轮需求时延续，不沿用旧主题或覆盖手选参数。\n${JSON.stringify(style)}`);
    }
    const recentRequests = state.excludedContext.includes('history') ? undefined : state.messages
      .filter((message) => message.sessionId === session.id && message.role === 'user' && !/^\/search(?:\s|$)/i.test(message.content))
      .map((message) => message.content.replace(/^自动创作 · [^\n]*\n?/, '').trim().slice(0, 600))
      .filter(Boolean)
      .slice(-8);
    const dimensions = project?.pinnedContext?.dimensions;
    const width = options ? options.width : Number(state.composerOverridesDraft.width) || Number(dimensions?.width);
    const height = options ? options.height : Number(state.composerOverridesDraft.height) || Number(dimensions?.height);
    let run: AutoCreationRun = {
      id, projectId: session.projectId, sessionId: session.id, messageId,
      request: trimmed, mode: options?.mode ?? 'explore', count, planConfirmed: needsPlan ? false : undefined, status: needsPlan || research !== 'none' ? 'planning' : 'running', createdAt: new Date().toISOString(),
      completedCount: 0, shotIds: [],
      settings: {
        comfyEndpoint: state.comfyEndpoint,
        workflowId: options?.workflowId ?? state.selectedComfyWorkflow,
        checkpoint: state.selectedCheckpoint,
        steps: options?.steps, cfg: options?.cfg,
        modelKind: state.selectedModelKind,
        profileId: state.activeProfileId,
        ...(width !== undefined && Number.isInteger(width) && width > 0 && { width }),
        ...(height !== undefined && Number.isInteger(height) && height > 0 && { height }),
        pipelineMode: options?.pipelineMode ?? state.pipelineMode ?? 'single_pass',
        composition: options ? options.composition : state.composition,
        autoLoras: loraState.autoLoras,
        selectedLoras: loraState.selectedLoras,
        removedLoras: state.removedLoras,
        excludedContext: state.excludedContext,
        inheritedCardIds: state.inheritedCardIds,
        memoryInstructions,
        recentRequests,
        cardSnapshot,
      },
    };
    set((current) => ({
      ...(current.activeSessionId === session.id && current.autoCreationOpen && current.composerDraft.trim() === trimmed
        ? { composerDraft: '', autoCreationOpen: false } : {}),
      ...updateSessionDraft(current, session.id, (draft) =>
        draft.excludedContext.length === NEW_CREATION_EXCLUDED.length &&
        NEW_CREATION_EXCLUDED.every((key) => draft.excludedContext.includes(key))
          ? { excludedContext: [], inheritedCardIds: [], freshMix: undefined }
          : {}),
      autoCreationRuns: [...current.autoCreationRuns, run],
      messages: [...current.messages,
        { id: `msg_user_${id}`, sessionId: session.id, role: 'user', content: `自动创作 · ${count === 'checklist' ? '按清单完成' : count === 'continuous' ? '持续生成' : `${count} 张`}\n${trimmed}`, timestamp: formatTimestamp() },
        { id: messageId, sessionId: session.id, role: 'assistant', content: research !== 'none' ? '正在核对创作资料…' : needsPlan ? '正在整理素材清单…' : '正在准备自动创作…', timestamp: formatTimestamp(), toolSteps: [] },
      ],
    }));
    if (research !== 'none') {
      const controller = new AbortController();
      planningControllers.set(id, controller);
      let brief = '';
      let found = false;
      const taste = state.excludedContext.includes('preferences') ? [] : [
        ...aestheticAdvice(state.shots, state.tasteMemories), researchTaste(state.shots, state.messages),
      ].filter(Boolean);
      try {
        const { runAgentTurn } = await import('@/lib/agentPlatform');
        await runAgentTurn({
          sessionId: session.id, sessionTitle: session.title, userMessageId: `msg_user_${id}`,
          permissionMode: state.agentPermissionMode, reasoning: state.llmReasoning, signal: controller.signal,
          prompt: trimmed, messages: [], memoryInstructions: [...memoryInstructions, ...taste, skill('art'), skill('image'), skill('research')],
          userSystemPrompt: '本组仅在需要时调研一次。没有资料缺口且未被明确要求搜索时，直接回复“已有资料足够”。查到资料后用不超过250字归纳可用于整组的具体做法，保留来源编号。不得发出指令、重复用户设定、指定参数或声称已经生图。',
          capabilities: (_, planner) => [webSearchCapability(planner, research, (webSources) => {
            found = !!webSources.length;
            set((s) => ({ messages: s.messages.map((m) => m.id === messageId ? { ...m, webSources } : m) }));
          }, state.characters, { width, height })],
          onText: (text) => { brief = text.trim().slice(0, 500); },
          onModel: () => {}, onTranscript: () => {}, onToolStep: () => {}, onContextSummary: () => {}, onContextUsage: () => {},
        });
        if (controller.signal.aborted) return;
        if (research === 'required' && (!found || !brief)) throw new Error('未取得可核验的创作资料，未开始生图。');
      } catch (error) {
        if (controller.signal.aborted) return;
        const detail = error instanceof Error ? error.message : String(error);
        if (research === 'required' || detail.includes(agentApprovalDenied)) {
          set((s) => ({
            autoCreationRuns: s.autoCreationRuns.map((item) => item.id === id ? { ...item, status: 'failed', error: detail } : item),
            messages: s.messages.map((m) => m.id === messageId ? { ...m, content: detail, isError: true } : m),
          }));
          return;
        }
        brief = '';
        if (found) set((s) => ({ messages: s.messages.map((m) => m.id === messageId ? { ...m, webSources: undefined } : m) }));
        state.showToast(`资料查询失败，将按现有设定创作。\n${detail}`, 'warn');
      } finally {
        planningControllers.delete(id);
      }
      run = { ...run, status: needsPlan ? 'planning' : 'running',
        settings: { ...run.settings!, researchBrief: found && brief ? brief : undefined } };
      set((s) => ({ autoCreationRuns: s.autoCreationRuns.map((item) => item.id === id ? run : item) }));
    }
    if (!needsPlan) {
      void runQueue(id, get, set);
      return;
    }
    await planChecklist(run, get, set);
  },

  pauseAutoCreation: (runId) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (run?.status !== 'running') return;
    set((state) => ({
      autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId ? { ...item, status: 'paused' } : item),
      messages: state.messages.map((message) => message.id === run.messageId ? { ...message, content: '自动创作已暂停。' } : message),
    }));
    planningControllers.get(runId)?.abort();
  },

  resumeAutoCreation: async (runId) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (run?.status !== 'paused') return;
    const planning = run.planConfirmed === false && !run.plan;
    set((state) => ({
      autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId
        ? { ...item, status: planning ? 'planning' : 'running', pausedByRestart: false, error: undefined } : item),
      ...(planning && { messages: state.messages.map((message) => message.id === run.messageId
        ? { ...message, content: '正在整理素材清单…', isError: false } : message) }),
    }));
    if (planning) return planChecklist(run, get, set);
    await runQueue(runId, get, set);
  },

  stopAutoCreation: async (runId) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (!run || ['completed', 'stopped', 'failed', 'stopping'].includes(run.status)) return;
    cleanupRunRuntimeState(runId, run.messageId);
    set((state) => ({ autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId ? { ...item, status: 'stopping' } : item) }));
    planningControllers.get(runId)?.abort();
    if (run.currentShotId) await get().interruptGeneration(run.currentShotId);
    const finishedShot = run.currentShotId ? get().shots.find((item) => item.id === run.currentShotId && item.status !== 'generating') : undefined;
    set((state) => ({ autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId ? {
      ...item,
      status: 'stopped',
      completedCount: item.completedCount + (finishedShot ? 1 : 0),
      shotIds: finishedShot ? [...item.shotIds, finishedShot.id] : item.shotIds,
      currentShotId: undefined,
      currentPlanItemId: undefined,
      plan: item.plan?.map((planItem) => planItem.id === item.currentPlanItemId && planItem.status === 'running'
        ? finishedShot
          ? { ...planItem, status: 'completed', shotId: finishedShot.id }
          : { ...planItem, status: 'pending' }
        : planItem),
    } : item), messages: state.messages.map((message) => message.id === run.messageId
      ? { ...message, content: '自动创作已停止。' } : message) }));
  },

  updateAutoCreationPlan: (runId, items) => set((state) => ({
    autoCreationRuns: state.autoCreationRuns.map((run) => {
      if (run.id !== runId || !run.plan || !['awaiting_confirmation', 'running', 'paused'].includes(run.status)) return run;
      if (!run.planConfirmed) return { ...run, plan: items };
      return {
        ...run,
        plan: run.plan.map((item) => {
          if (item.status !== 'pending') return item;
          const edited = items.find((entry) => entry.id === item.id);
          return edited ? {
            ...item,
            title: edited.title,
            promptDraft: edited.promptDraft,
            fixedConstraints: edited.fixedConstraints,
            variableNotes: edited.variableNotes,
          } : item;
        }),
      };
    }),
  })),

  confirmAutoCreationPlan: (runId) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (!run || run.status !== 'awaiting_confirmation' || run.planConfirmed) return;
    const plan = run.plan ?? [];
    const error = validatePlanForConfirm(plan);
    if (error) return get().showToast(error, 'warn');
    if (plan.length > (typeof run.count === 'number' ? run.count : 50)) {
      return get().showToast(`本次最多生成 ${typeof run.count === 'number' ? run.count : 50} 张，请删除多余计划条目。`, 'warn');
    }
    set((state) => ({ autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId
      ? { ...item, count: item.mode === 'checklist' ? plan.length : item.count, status: 'running', planConfirmed: true, error: undefined } : item) }));
    void runQueue(runId, get, set);
  },

  retryAutoCreationPlanItem: (runId, itemId) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (run?.status !== 'paused' || run.currentShotId || run.currentPlanItemId || !run.plan?.some((item) => item.id === itemId && item.status === 'failed')) return;
    set((state) => ({ autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId ? {
      ...item,
      status: 'running',
      error: undefined,
      currentShotId: undefined,
      currentPlanItemId: undefined,
      plan: item.plan?.map((entry) => entry.id === itemId
        ? { ...entry, status: 'pending', error: undefined } : entry),
    } : item) }));
    void runQueue(runId, get, set);
  },

  skipAutoCreationPlanItem: (runId, itemId) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (run?.status !== 'paused' || run.currentShotId || run.currentPlanItemId || !run.plan?.some((item) => item.id === itemId && (item.status === 'failed' || item.status === 'pending'))) return;
    set((state) => ({ autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId ? {
      ...item,
      status: 'running',
      error: undefined,
      currentShotId: undefined,
      currentPlanItemId: undefined,
      plan: item.plan?.map((entry) => entry.id === itemId
        ? { ...entry, status: 'skipped', error: undefined } : entry),
    } : item) }));
    void runQueue(runId, get, set);
  },
});
