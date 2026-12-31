import type { ImageContent } from '@earendil-works/pi-ai';
import { approveAgentAction, agentApprovalDenied } from '@/lib/agentPermissions';
import {
  allocateExploreSlots,
  buildCrossSessionExploreLedger,
  buildSeriesBibleFallback,
  shouldEarlyAbortBatch,
  validateAdjacentActs,
} from '@/lib/autoCreationEngine';
import { compileGenomeForMode, syncStatsIntoGenome } from '@/lib/aestheticGenome';
import { computeSlotPreferencePriors } from '@/lib/aestheticMemory';
import { featureValueLabel, inferCheckpointFamily, stripCardPrefixes } from '@/lib/tasteVocab';
import { extractAutoCreationReferenceBrief, planSeriesBible } from '@/lib/studioAgent';
import type { AutoCreationLedgerEntry, MicroBatchSeed, SeriesBible } from '@/types/autoCreation';
import type { ReferenceAttachment } from '@/types/studio';
import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import { formatFileSize } from '@/lib/documentAttachments';
import { creativeMemoryInstructions, NEW_CREATION_EXCLUDED } from '@/lib/creativeMemory';
import { encodeImageUrl, encodeSessionRef, encodeShotReference, getCachedEncodedAttachment } from '@/lib/imageEncoding';
import { updateSessionDraft } from '@/stores/draftImages';
import { aestheticAdvice, aestheticInstructions, researchTaste } from '@/lib/aestheticMemory';
import { webSearchCapability } from '@/lib/webSearch';
import { getWebSearchMode, webSearchDecision } from '@/lib/webSearchMode';
import { asksForWebSearch } from '@/skills/intent';
import { skill } from '@/skills';
import { activeStack } from '@/lib/loraEvidence';
import { needsPlanConfirmation, nextStablePlanItemId, normalizePlanItems, requestedImageSizes, selectNextPlanItem, validatePlanForConfirm, reconcilePlanAfterRestart } from '@/lib/autoCreationPlanner';
import { getLlmSettings, isTauriRuntime, saveSessionRef } from '@/lib/tauri-ipc';
import { clearAutoCreationCacheState, planAutoCreationChecklist, PlanningExhausted } from '@/lib/studioAgent';
import { resolveMentions } from '@/lib/mentions';
import { createComfyCapability } from '@/stores/comfyCapability';
import { formatTimestamp } from '@/stores/comfyWorkflowResolver';
import type { AutoCreationCreateOptions, AutoCreationPlanItem, AutoCreationRun, AutoCreationSettingsSnapshot } from '@/types/autoCreation';
import type { AutoCreationSlice, StudioSliceCreator, StudioState } from '@/stores/types';

const workers = new Set<string>();
const planningControllers = new Map<string, AbortController>();
const runApprovedMissingCardLoras = new Map<string, Set<string>>();

const AUTO_RETRY_DELAYS_SEC = [1, 2, 4, 8, 10] as const;
const NON_RETRYABLE_AUTO_RUN_ERROR =
  /会话已删除|未选择|未配置|端点已更改|兼容性未确认|未开放|用户拒绝|已停止|禁止远端|\b(?:401|403|404)\b|invalid\s+api\s+key|unauthorized|authentication|permission\s+denied/i;

function shortAutoRetryReason(detail: string): string {
  const clean = detail.replace(/\s+/g, ' ').trim();
  if (/decoding response body|unexpected eof|incomplete message|broken pipe/i.test(clean)) return '响应传输中断';
  if (/timeout|timed out|超时/i.test(clean)) return '请求超时';
  if (/429|rate limit|too many requests|限流/i.test(clean)) return '触发限流(429)';
  if (/502|503|504|bad gateway|service unavailable/i.test(clean)) return '上游服务暂时不可用';
  if (/network|fetch|connection|reset|econn|eof|读取 ComfyUI/i.test(clean)) return 'ComfyUI 连接中断';
  return clean.slice(0, 60) || '临时故障';
}

async function sleepRetryBackoff(
  runId: string,
  seconds: number,
  signal: AbortSignal,
  get: () => StudioState,
  onTick: (left: number) => void,
): Promise<boolean> {
  for (let left = seconds; left > 0; left--) {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (signal.aborted || !run || run.status !== 'running') return false;
    onTick(left);
    const ok = await new Promise<boolean>((resolve) => {
      const onAbort = () => {
        window.clearTimeout(timer);
        resolve(false);
      };
      const timer = window.setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      }, 1000);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    if (!ok) return false;
  }
  const run = get().autoCreationRuns.find((item) => item.id === runId);
  return !signal.aborted && run?.status === 'running';
}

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
  cardSnapshot: ReadonlyArray<{ kind?: string; triggerWord?: string; appearanceTags?: string[] }> = [],
) {
  const cleanPrompt = (shot?: StudioState['shots'][number], maxLen = 350) => {
    const raw = shot?.recipe?.positive ?? '';
    if (!raw) return undefined;
    const stripped = stripCardPrefixes(raw, cardSnapshot, shot?.recipe?.injectedTriggers);
    return (stripped || raw).slice(0, maxLen);
  };
  const completedPlanRefs = new Map<string, string>();
  const completedPlanItems = previousPlanItems.map(({ title, shotId }, index) => {
    const shot = shots.find((item) => item.id === shotId);
    const prompt = cleanPrompt(shot, 450);
    if (shotId && prompt) completedPlanRefs.set(shotId, `同已完成前置条目#${index + 1}`);
    return { title, prompt, concept: shot?.concept };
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
            .map((shot) => cleanPrompt(shot, 350))
            .filter((prompt): prompt is string => Boolean(prompt)),
        )),
    recentFeedback: includeFeedback
      ? recent.map((shot, index) => ({
          status: shot.status,
          rating: shot.rating,
          issues: shot.issues,
          likedAs: shot.likedAs,
          note: shot.note,
          concept: shot.concept,
          prompt: completedPlanRefs.get(shot.id) ?? cleanPrompt(shot, index < 8 ? 350 : 220),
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
        ...(run.checklistFile ? {
          checklistFile: {
            name: run.checklistFile.name,
            localPath: run.checklistFile.localPath,
            lineCount: run.checklistFile.lineCount,
            content: run.checklistFile.content,
          },
        } : {}),
        recentRequests: settings.recentRequests,
        ...(settings.referenceBrief ? { 参考图提炼简报: settings.referenceBrief } : {}),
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
  let consecutiveFailures = 0;
  try {
    while (true) {
      const state = get();
      const run = state.autoCreationRuns.find((item) => item.id === runId);
      if (!run || run.status === 'stopped' || run.status === 'stopping') {
        if (!run || run.status === 'stopped') cleanupRunRuntimeState(runId, run?.messageId);
        break;
      }
      if (run.status === 'planning' || run.status === 'awaiting_confirmation' || run.status === 'failed' || run.status === 'completed' || run.status === 'superseded') {
        if (run.status === 'failed' || run.status === 'completed' || run.status === 'superseded') cleanupRunRuntimeState(runId, run.messageId);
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
          if (run.currentPlanItemId) {
            const detail = '本张生成失败，请检查错误信息后重试或跳过。';
            set((current) => ({
              autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
                ? {
                    ...item,
                    status: 'paused',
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
          consecutiveFailures += 1;
          if (consecutiveFailures <= AUTO_RETRY_DELAYS_SEC.length) {
            const delay = AUTO_RETRY_DELAYS_SEC[consecutiveFailures - 1];
            const attempt = consecutiveFailures;
            set((current) => ({
              autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
                ? { ...item, currentShotId: undefined } : item),
            }));
            const backoff = new AbortController();
            planningControllers.set(runId, backoff);
            const proceed = await sleepRetryBackoff(runId, delay, backoff.signal, get, (left) => {
              set((current) => ({
                messages: current.messages.map((message) => message.id === run.messageId
                  ? { ...message, isError: false, content: `本张生成失败 · 自动重试 ${attempt}/5 · ${left} 秒后重试` }
                  : message),
              }));
            });
            if (planningControllers.get(runId) === backoff) planningControllers.delete(runId);
            if (!proceed) break;
            await get().pollHardwareAndComfy().catch(() => {});
            continue;
          }
          const detail = '本张生成连续失败，自动重试 5 次后仍未恢复，任务已暂停（可点击「继续」恢复）。';
          set((current) => ({
            autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
              ? {
                  ...item,
                  status: 'paused',
                  error: detail,
                  currentShotId: undefined,
                } : item),
            messages: current.messages.map((message) => message.id === run.messageId
              ? { ...message, content: detail, isError: true } : message),
          }));
          break;
        }
        consecutiveFailures = 0;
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
      if ((run.mode === 'checklist' || run.count === 'checklist') && nextPlan?.kind === 'completed') {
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
        ? '创作方式：灵感抽卡（自由导演）。从宽广的机位、景别、空间层次、光影与氛围中按用户需求自主选搭，参考槽位仅作防偏科与去重启发；追求自然有美感的构图与克制的 LoRA 搭配，主动避开近期已抽构图与套路化站姿。'
        : run.mode === 'series'
          ? '创作方式：主题系列。严格锚定系列总设中的角色外观、核心服设、色调与主画风 LoRA，按本幕分镜推进镜头与情节。'
          : '';
      const groupRequest = [modeHint, run.request, (!planItem && run.checklistFile ? run.checklistFile.content.slice(0, 6000) : '')]
        .filter(Boolean)
        .join('\n\n');
      const deltaFromParent = planItem?.dependsOnId
        ? `严格沿用前置条目 ${planItem.dependsOnId} 的 fixedConstraints（${planItem.fixedConstraints || '保持主体与画风一致'}），仅按本条要求变化：${planItem.variableNotes || planItem.promptDraft}`
        : undefined;
      const itemSizeText = planItem && [planItem.title, planItem.promptDraft, planItem.fixedConstraints, planItem.variableNotes].join(' ');
      const itemRequestedSizes = itemSizeText ? requestedImageSizes(itemSizeText) : [];
      const fallbackSizes = requestedImageSizes(run.request);
      const groupRequestedSizes = fallbackSizes.length
        ? fallbackSizes
        : requestedImageSizes(run.checklistFile?.content ?? '');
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
      const mentions = resolveMentions(
        [run.request, run.checklistFile?.content].filter(Boolean).join('\n'),
        runState.characters,
        runState.inheritedCardIds,
        runState.excludedContext,
      );
      const capability = createComfyCapability({
        intent: 'generate', workflowAdvice: false, reverseStyle: false, styleAnalysisOnly: false,
        state: runState, get, set, sessionId: run.sessionId, activeProjectId: run.projectId,
        promptBody: groupRequest, mentions, msgId: messageId, direct: false,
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

      const recentContext = buildRecentContext(
        state.shots,
        run.shotIds,
        previousPlanItems,
        runState.excludedContext,
        settings?.cardSnapshot ?? [],
      );
      const cpFamily = inferCheckpointFamily(settings?.checkpoint);
      const conceptLedger: AutoCreationLedgerEntry[] = run.conceptLedger ?? [];
      let seriesBible: SeriesBible | undefined = run.seriesBible;
      let microBatchSeeds: MicroBatchSeed[] | undefined = run.microBatchSeeds;

      if (run.mode === 'series' && !seriesBible) {
        const locked = (settings?.selectedLoras ?? []).filter((l) => l.locked && l.enabled).map(({ filename, weight }) => ({ filename, weight }));
        const targetCount = typeof run.count === 'number' ? run.count : 8;
        try {
          const route = await getLlmSettings();
          const generated = route
            ? await planSeriesBible(route, get().llmReasoning[route.id], settings?.memoryInstructions ?? [], {
                request: run.request,
                ...(run.checklistFile ? {
                  checklistFile: {
                    name: run.checklistFile.name,
                    content: run.checklistFile.content.slice(0, 12000),
                  },
                } : {}),
                recentRequests: settings?.recentRequests,
                ...(settings?.referenceBrief ? { referenceBrief: settings.referenceBrief } : {}),
                targetCount,
                cards: (settings?.cardSnapshot ?? []).map((c) => ({ name: c.name, kind: c.kind, triggerWord: c.triggerWord, appearanceTags: c.appearanceTags })),
              }, controller.signal)
            : null;
          seriesBible = generated
            ? { ...generated, acts: validateAdjacentActs(generated.acts), lockedLoras: locked }
            : buildSeriesBibleFallback(run.request, settings?.cardSnapshot ?? [], locked, targetCount);
        } catch {
          if (controller.signal.aborted) continue;
          seriesBible = buildSeriesBibleFallback(run.request, settings?.cardSnapshot ?? [], locked, targetCount);
        }
        set((current) => ({
          autoCreationRuns: current.autoCreationRuns.map((item) =>
            item.id === runId ? { ...item, seriesBible } : item,
          ),
        }));
      }

      const currentAct = run.mode === 'series' && seriesBible?.acts.length
        ? seriesBible.acts[run.completedCount % seriesBible.acts.length]
        : undefined;

      let allocatedSlot: ReturnType<typeof allocateExploreSlots>[number] | undefined;
      let pendingBatchSlots: ReturnType<typeof allocateExploreSlots> | undefined;
      let currentSeed: MicroBatchSeed | undefined;
      const recentCrossSession = run.mode === 'explore'
        ? buildCrossSessionExploreLedger(state.shots, run.sessionId, 24)
        : undefined;
      if (run.mode === 'explore') {
        if (shouldEarlyAbortBatch(run, state.shots)) {
          microBatchSeeds = [];
          set((current) => ({
            autoCreationRuns: current.autoCreationRuns.map((item) =>
              item.id === runId ? { ...item, microBatchSeeds: [] } : item,
            ),
          }));
        }
        const remainingCount = typeof run.count === 'number' ? Math.max(1, run.count - run.completedCount) : 5;
        const priors = !runState.excludedContext.includes('preferences')
          ? computeSlotPreferencePriors(state.shots, state.tasteMemories, cpFamily)
          : {};
        if (microBatchSeeds && microBatchSeeds.length > 0) {
          currentSeed = microBatchSeeds[0];
          allocatedSlot = {
            slotIndex: currentSeed.slotIndex,
            slots: currentSeed.allocatedSlots,
            labels: {},
            slotSource: currentSeed.slotSource,
          };
        } else {
          const batchSize = Math.min(5, remainingCount);
          const allocated = allocateExploreSlots(conceptLedger, batchSize, { mode: 'explore', priors, recentCrossSession });
          allocatedSlot = allocated[0];
          if (remainingCount >= 3) pendingBatchSlots = allocated;
        }
      }

      try {
        const queued = await capability.generateDaily(new Date().toLocaleDateString('sv-SE'), {
          request: groupRequest,
          mode: run.mode,
          completedCount: run.completedCount,
          planItem,
          requestedSizes: groupRequestedSizes,
          itemRequestedSizes: itemRequestedSizes.length ? itemRequestedSizes : undefined,
          conceptLedger,
          crossSessionLedger: recentCrossSession,
          crossSessionAvoids: settings?.crossSessionAvoids,
          referenceBrief: settings?.referenceBrief,
          allocatedSlot,
          pendingBatchSlots,
          currentSeed,
          seriesBible,
          currentAct,
          deltaFromParent,
          cardSnapshot: settings?.cardSnapshot ?? [],
          ...recentContext,
          signal: controller.signal,
          onRetry: (content) => updateMessage((message) => ({ ...message, content })),
          memoryInstructions: settings?.memoryInstructions,
          aestheticInstructions: settings && !settings.excludedContext.includes('preferences')
            ? aestheticInstructions(state.shots, state.visualProfile, state.tasteMemories, {
                checkpointFamily: cpFamily,
                mode: run.mode === 'series' ? 'series' : run.mode === 'checklist' ? 'checklist' : 'explore',
                excludeComposition: run.mode === 'explore',
              })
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
        const effectiveUsedSeed = queued.usedSeed ?? currentSeed;
        const effectiveUsedSlot = queued.usedSlot ?? allocatedSlot;
        const nextLedgerEntry: AutoCreationLedgerEntry | undefined = queued.concept
          ? { shotId: queued.shotId, index: conceptLedger.length + 1, concept: queued.concept }
          : (effectiveUsedSeed || currentAct)
            ? {
                shotId: queued.shotId,
                index: conceptLedger.length + 1,
                concept: {
                  title: currentAct?.name || effectiveUsedSeed?.hook || `第 ${conceptLedger.length + 1} 张`,
                  scene: currentAct?.location || effectiveUsedSeed?.scene || '',
                  cameraAngle: currentAct?.cameraAngle || effectiveUsedSlot?.slots.camera_angle,
                  shotSize: currentAct?.shotSize || effectiveUsedSlot?.slots.shot_size,
                  layout: effectiveUsedSlot?.slots.layout,
                  actionProp: currentAct?.beat || effectiveUsedSeed?.action || '',
                  timeOfDay: currentAct?.timeOfDay || effectiveUsedSlot?.slots.time_of_day,
                },
              }
            : undefined;
        const remainingSeeds = queued.newBatchSeeds
          ? queued.newBatchSeeds.slice(1)
          : microBatchSeeds && effectiveUsedSeed
            ? microBatchSeeds.slice(1)
            : microBatchSeeds;
        set((current) => ({
          shots: current.shots.map((shot) =>
            shot.id === queued.shotId
              ? {
                  ...shot,
                  ...(nextLedgerEntry ? { concept: nextLedgerEntry.concept } : {}),
                  ...(queued.slotSource ? { slotSource: queued.slotSource } : {}),
                  ...(queued.injectedRuleIds?.length ? { injectedRuleIds: queued.injectedRuleIds } : {}),
                  ...(queued.heldOutRuleIds?.length ? { heldOutRuleIds: queued.heldOutRuleIds } : {}),
                }
              : shot,
          ),
          autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId
            ? {
                ...item,
                currentShotId: queued.shotId,
                microBatchSeeds: remainingSeeds,
                ...(nextLedgerEntry ? { conceptLedger: [...(item.conceptLedger ?? []), nextLedgerEntry] } : {}),
              }
            : item),
        }));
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
        const retryable = !(error instanceof PlanningExhausted) && !NON_RETRYABLE_AUTO_RUN_ERROR.test(detail);
        if (retryable) {
          consecutiveFailures += 1;
          if (consecutiveFailures <= AUTO_RETRY_DELAYS_SEC.length) {
            const delay = AUTO_RETRY_DELAYS_SEC[consecutiveFailures - 1];
            const attempt = consecutiveFailures;
            const brief = shortAutoRetryReason(detail);
            set((current) => ({
              autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId ? {
                ...item,
                currentShotId: undefined,
                currentPlanItemId: undefined,
                plan: item.plan?.map((planItem) => planItem.id === item.currentPlanItemId && planItem.status === 'running'
                  ? { ...planItem, status: 'pending' } : planItem),
              } : item),
            }));
            const backoff = new AbortController();
            planningControllers.set(runId, backoff);
            const proceed = await sleepRetryBackoff(runId, delay, backoff.signal, get, (left) => {
              set((current) => ({
                messages: current.messages.map((message) => message.id === run.messageId
                  ? { ...message, isError: false, content: `自动创作中断（${brief}）· 自动重试 ${attempt}/5 · ${left} 秒后重试` }
                  : message),
              }));
            });
            if (planningControllers.get(runId) === backoff) planningControllers.delete(runId);
            if (!proceed) break;
            await get().pollHardwareAndComfy().catch(() => {});
            continue;
          }
          const exhaustedDetail = `自动创作连续失败，自动重试 5 次后仍未恢复，已暂停（可点击「继续」恢复）。原因：${detail}`;
          set((current) => ({
            autoCreationRuns: current.autoCreationRuns.map((item) => item.id === runId && item.status !== 'stopped' && item.status !== 'stopping'
              ? {
                ...item,
                status: 'paused',
                error: exhaustedDetail,
                plan: item.plan?.map((planItem) => planItem.id === item.currentPlanItemId
                  ? { ...planItem, status: 'failed', error: detail } : planItem),
                currentShotId: undefined,
                currentPlanItemId: undefined,
              } : item),
            messages: current.messages.map((message) => message.id === run.messageId
              ? { ...message, content: exhaustedDetail, isError: true } : message),
          }));
          break;
        }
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
    const nextRequest = patch.request !== undefined ? patch.request.trim() : run.request;
    if (patch.request !== undefined && !nextRequest) return get().showToast('创作方向不能为空。', 'warn');

    const prevSettings = run.settings;
    const mergedSettings = prevSettings ? {
      ...prevSettings,
      ...patch.settings,
      ...(nextRequest !== run.request && { researchBrief: undefined }),
    } : undefined;

    const requestChanged = nextRequest !== run.request;
    const workflowChanged = (mergedSettings?.workflowId ?? '') !== (prevSettings?.workflowId ?? '');
    const sizeChanged = mergedSettings?.width !== prevSettings?.width || mergedSettings?.height !== prevSettings?.height;
    const pipelineChanged = mergedSettings?.pipelineMode !== prevSettings?.pipelineMode;
    if (!requestChanged && !workflowChanged && !sizeChanged && !pipelineChanged) {
      get().showToast('未修改任何设置。', 'info');
      return;
    }

    const paramSummary = [
      workflowChanged ? `工作流：${mergedSettings?.workflowId ? mergedSettings.workflowId.split(/[\\/]/).pop()?.replace(/\.json$/i, '') : '自动匹配'}` : '',
      sizeChanged ? `尺寸：${mergedSettings?.width && mergedSettings?.height ? `${mergedSettings.width}×${mergedSettings.height}` : '工作流尺寸'}` : '',
      pipelineChanged ? `采样：${mergedSettings?.pipelineMode === 'two_stage_hires' ? '二采' : '单采'}` : '',
    ].filter(Boolean).join(' · ');
    const countLabel = run.count === 'checklist' ? '按清单完成' : run.count === 'continuous' ? '持续生成' : `${run.count} 张`;

    const hasProgress = run.completedCount > 0 || Boolean(run.currentShotId);
    if (!hasProgress) {
      const targetUserId = run.userMessageIds?.at(-1) ?? `msg_user_${run.id}`;
      set((state) => ({
        messages: state.messages.map((message) => {
          if (message.id === targetUserId) {
            return {
              ...message,
              content: [`自动创作 · ${countLabel}`, nextRequest, paramSummary].filter(Boolean).join('\n'),
            };
          }
          if (message.id === run.messageId && requestChanged && run.settings?.researchBrief) {
            return { ...message, webSources: undefined };
          }
          return message;
        }),
        autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId ? {
          ...item,
          request: nextRequest,
          microBatchSeeds: undefined,
          ...(mergedSettings && { settings: mergedSettings }),
        } : item),
      }));
      get().showToast('已更新创作任务，将从第 1 张起按新要求生成', 'keep');
      return;
    }

    const finishedBeforeNext = run.completedCount + (run.currentShotId ? 1 : 0);
    const effectiveFromShot = finishedBeforeNext + 1;
    const adj = (run.adjustmentCount ?? 0) + 1;
    const oldMessageId = run.messageId;
    const nextUserMsgId = `msg_user_${runId}_adj_${adj}`;
    const nextAssistantMsgId = `msg_auto_${runId}_adj_${adj}`;
    clearAutoCreationCacheState(oldMessageId);
    const ts = formatTimestamp();
    set((state) => ({
      messages: [
        ...state.messages.map((message) =>
          message.id === oldMessageId
            ? {
                ...message,
                content: `已完成前 ${finishedBeforeNext} 张 · 后续已按新要求继续`,
                ...(requestChanged && run.settings?.researchBrief ? { webSources: undefined } : {}),
              }
            : message,
        ),
        {
          id: nextUserMsgId,
          sessionId: run.sessionId,
          role: 'user',
          content: [`调整后续创作 · 第 ${effectiveFromShot} 张起生效（${countLabel}）`, nextRequest, paramSummary].filter(Boolean).join('\n'),
          timestamp: ts,
        },
        {
          id: nextAssistantMsgId,
          sessionId: run.sessionId,
          role: 'assistant',
          content: run.status === 'paused'
            ? `已更新后续要求，继续后将从第 ${effectiveFromShot} 张起生效。`
            : `已收到调整，${run.currentShotId ? `当前第 ${run.completedCount + 1} 张完成后，` : ''}将从第 ${effectiveFromShot} 张起按新要求继续。`,
          timestamp: ts,
          toolSteps: [],
        },
      ],
      autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId ? {
        ...item,
        request: nextRequest,
        messageId: nextAssistantMsgId,
        messageIds: [...new Set([...(item.messageIds ?? [oldMessageId]), oldMessageId, nextAssistantMsgId])],
        userMessageIds: [...new Set([...(item.userMessageIds ?? [`msg_user_${item.id}`]), nextUserMsgId])],
        adjustmentCount: adj,
        microBatchSeeds: undefined,
        ...(mergedSettings && { settings: mergedSettings }),
      } : item),
    }));
    get().showToast(
      `已应用到后续创作 · ${run.currentShotId ? `当前第 ${run.completedCount + 1} 张不变，` : ''}将从第 ${effectiveFromShot} 张起生效`,
      'keep',
    );
  },
  deleteAutoCreationRun: (runId) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (!run || !['completed', 'stopped', 'failed', 'superseded'].includes(run.status)) return;
    cleanupRunRuntimeState(runId, run.messageId);
    const removedMsgIds = run.origin === 'chat'
      ? new Set<string>()
      : new Set([
          run.messageId,
          `msg_user_${runId}`,
          ...(run.messageIds ?? []),
          ...(run.userMessageIds ?? []),
        ].filter((id) => id.startsWith('msg_auto_') || id.startsWith('msg_user_')));
    set((state) => ({
      autoCreationRuns: state.autoCreationRuns.filter((item) => item.id !== runId),
      messages: state.messages
        .filter((message) => !removedMsgIds.has(message.id))
        .map((message) => message.planRunId === runId ? { ...message, planRunId: undefined } : message),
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
    const checklistFile = options?.checklistFile;
    const attachments = options?.attachments ?? [];
    const trimmed = request.trim();
    if (!trimmed && !checklistFile && attachments.length === 0) return;
    const displayRequest = trimmed || checklistFile?.previewTitle || checklistFile?.name || (attachments.length ? '参考图自动创作' : '');
    const mentionSource = [trimmed, checklistFile?.content].filter(Boolean).join('\n');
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
    const needsPlan = options?.mode === 'checklist' || Boolean(checklistFile) || options?.requirePlan === true || needsPlanConfirmation(trimmed);
    if (!await approveAgentAction(state.agentPermissionMode, {
      label: '开始自动创作',
      scope: `AI 将根据你的需求逐张设计并提交${count === 'checklist' ? '清单中的全部任务' : count === 'continuous' ? '不限数量' : `最多 ${count} 张`}到本机 ComfyUI。任务运行期间不会逐张再次询问。`,
      session: session.title,
      requiresApproval: true,
      parameters: checklistFile || attachments.length
        ? {
            数量: count,
            ...(checklistFile ? { 清单文件: `${checklistFile.name}（${checklistFile.lineCount} 行 · ${formatFileSize(checklistFile.sizeBytes)}）` } : {}),
            ...(checklistFile?.localPath ? { 本机路径: checklistFile.localPath } : {}),
            ...(attachments.length ? { 参考图: `${attachments.length} 张（开跑前仅分析一次并冻结简报）` } : {}),
            ...(trimmed ? { 补充要求: trimmed } : {}),
            ...(!trimmed && !checklistFile ? { 需求: displayRequest } : {}),
          }
        : { 数量: count, 需求: trimmed },
    })) {
      state.showToast(agentApprovalDenied, 'info');
      return;
    }
    const id = crypto.randomUUID();
    const messageId = `msg_auto_${id}`;
    const loraState = state.freshMix ?? state;
    const cardSnapshot = resolveMentions(mentionSource, state.characters, state.inheritedCardIds, state.excludedContext).cards
      .map(({ id, kind, name, triggerWord, loraName, loraReady, defaultWeight, appearanceTags, negativeAvoid, recommendedProfile, portable }) => ({
        id, kind, name, triggerWord, loraName, loraReady, defaultWeight, appearanceTags, negativeAvoid, recommendedProfile,
        portable: portable && { ...portable, reference_images: [] },
      }));
    // Only freeze explicit settings. Scores are read again before each design and placed in the dynamic suffix.
    const memoryInstructions = creativeMemoryInstructions(state, session.projectId, state.excludedContext, session.id, { includeAesthetic: false });
    const previous = !state.excludedContext.includes('history') && !state.excludedContext.includes('outputs')
      ? state.shots.find((shot) => shot.sessionId === session.id && shot.recipe && (shot.status === 'kept' || shot.status === 'neutral'))?.recipe
      : undefined;
    const runMode = options?.mode ?? 'explore';
    if (!state.excludedContext.includes('preferences')) {
      const syncedGenome = syncStatsIntoGenome(
        state.aestheticGenome,
        state.shots,
        state.tasteMemories,
        inferCheckpointFamily(state.selectedCheckpoint),
      );
      const frozenGenomePrefix = compileGenomeForMode(
        syncedGenome,
        runMode === 'series' ? 'series' : runMode === 'checklist' ? 'checklist' : 'explore',
        { holdoutRate: 0, includeLoraSummary: true },
      ).frozenPrefixText;
      if (frozenGenomePrefix) memoryInstructions.push(frozenGenomePrefix);
    }
    if (previous && runMode !== 'explore') {
      const strippedPrev = previous.style ? undefined : stripCardPrefixes(previous.positive, cardSnapshot, previous.injectedTriggers).slice(0, 500);
      const style = {
        style: previous.style,
        prompt: strippedPrev,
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
    const crossSessionAvoids = runMode === 'explore'
      ? buildCrossSessionExploreLedger(state.shots, session.id, 24)
          .slice(-12)
          .map((entry) => [
            entry.concept.cameraAngle ? featureValueLabel('camera_angle', entry.concept.cameraAngle) : '',
            entry.concept.shotSize ? featureValueLabel('shot_size', entry.concept.shotSize) : '',
            entry.concept.layout ? featureValueLabel('layout', entry.concept.layout) : '',
            entry.concept.timeOfDay ? featureValueLabel('time_of_day', entry.concept.timeOfDay) : '',
            entry.concept.scene ? entry.concept.scene.slice(0, 24) : '',
          ].filter(Boolean).join('/'))
          .filter(Boolean)
      : [];
    const strippedAttachments: ReferenceAttachment[] = attachments.map(({ dataBase64: _b64, ...rest }) => rest);
    const dimensions = project?.pinnedContext?.dimensions;
    const width = options ? options.width : Number(state.composerOverridesDraft.width) || Number(dimensions?.width);
    const height = options ? options.height : Number(state.composerOverridesDraft.height) || Number(dimensions?.height);
    let run: AutoCreationRun = {
      id, projectId: session.projectId, sessionId: state.activeSessionId, messageId,
      messageIds: [messageId],
      userMessageIds: [`msg_user_${id}`],
      request: displayRequest,
      ...(checklistFile ? { checklistFile } : {}),
      mode: runMode, count, planConfirmed: needsPlan ? false : undefined,
      status: attachments.length > 0 || needsPlan || research !== 'none' ? 'planning' : 'running',
      createdAt: new Date().toISOString(),
      completedCount: 0, shotIds: [], conceptLedger: [],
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
        ...(crossSessionAvoids.length ? { crossSessionAvoids } : {}),
        cardSnapshot,
      },
    };
    const countLabel = count === 'checklist' ? '按清单完成' : count === 'continuous' ? '持续生成' : `${count} 张`;
    set((current) => ({
      ...(current.activeSessionId === session.id && current.autoCreationOpen && (current.composerDraft.trim() === trimmed || checklistFile || attachments.length > 0)
        ? { composerDraft: '', draftDocuments: [], draftAttachments: [], autoCreationOpen: false } : {}),
      ...updateSessionDraft(current, session.id, (draft) =>
        draft.excludedContext.length === NEW_CREATION_EXCLUDED.length &&
        NEW_CREATION_EXCLUDED.every((key) => draft.excludedContext.includes(key))
          ? { excludedContext: [], inheritedCardIds: [], freshMix: undefined }
          : {}),
      autoCreationRuns: [...current.autoCreationRuns, run],
      messages: [...current.messages,
        {
          id: `msg_user_${id}`,
          sessionId: session.id,
          role: 'user',
          content: trimmed ? `自动创作 · ${countLabel}\n${trimmed}` : `自动创作 · ${countLabel}`,
          ...(checklistFile ? { documents: [checklistFile] } : {}),
          ...(strippedAttachments.length ? { attachments: strippedAttachments } : {}),
          timestamp: formatTimestamp(),
        },
        {
          id: messageId,
          sessionId: session.id,
          role: 'assistant',
          content: attachments.length > 0
            ? '正在分析参考图视觉特征…'
            : research !== 'none'
              ? '正在核对创作资料…'
              : needsPlan
                ? '正在整理素材清单…'
                : '正在准备自动创作…',
          timestamp: formatTimestamp(),
          toolSteps: [],
        },
      ],
    }));
    if (attachments.length > 0) {
      const controller = new AbortController();
      planningControllers.set(id, controller);
      try {
        const route = await getLlmSettings();
        if (!route) throw new Error('请先在设置中选择支持看图的对话模型。');
        const persistedRefMap = new Map<string, string>();
        let imageContents: ImageContent[] = await Promise.all(attachments.map(async (item) => {
          const cached = getCachedEncodedAttachment(item.id);
          let encoded = item.dataBase64 && item.mimeType
            ? { dataBase64: item.dataBase64, mimeType: item.mimeType }
            : cached;
          if (!encoded) {
            if (item.persistedRefPath && isTauriRuntime()) {
              encoded = await encodeSessionRef(item.persistedRefPath);
            } else if (item.shotId) {
              const shot = get().shots.find((entry) => entry.id === item.shotId);
              if (!shot) throw new Error(`参考图「${item.name}」已不在图库。`);
              encoded = await encodeShotReference(shot);
            } else {
              encoded = await encodeImageUrl(item.previewUrl);
            }
          }
          if (!item.persistedRefPath && isTauriRuntime() && encoded.dataBase64) {
            try {
              const binary = atob(encoded.dataBase64);
              const bytes = new Array<number>(binary.length);
              for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
              const ext = encoded.mimeType === 'image/png'
                ? 'png'
                : encoded.mimeType === 'image/webp'
                  ? 'webp'
                  : 'jpg';
              const saved = await saveSessionRef(session.id, item.id, bytes, ext);
              if (typeof saved === 'string' && saved) persistedRefMap.set(item.id, saved);
            } catch {
              // Keep running against minimal mock fixtures.
            }
          }
          return { type: 'image' as const, data: encoded.dataBase64, mimeType: encoded.mimeType };
        }));
        if (imageContents.length >= 2) {
          const totalBase64 = imageContents.reduce((sum, img) => sum + img.data.length, 0);
          if (totalBase64 > 450_000) {
            imageContents = await Promise.all(imageContents.map(async (img) => {
              try {
                const shrunk = await encodeImageUrl(`data:${img.mimeType};base64,${img.data}`, 768, false, false, false, 0.78);
                return { type: 'image' as const, data: shrunk.dataBase64, mimeType: shrunk.mimeType };
              } catch {
                return img;
              }
            }));
          }
        }
        if (persistedRefMap.size > 0) {
          const userMsgId = `msg_user_${id}`;
          set((s) => ({
            messages: s.messages.map((message) =>
              message.id === userMsgId && message.attachments
                ? { ...message, attachments: message.attachments.map((att) => persistedRefMap.has(att.id) ? { ...att, persistedRefPath: persistedRefMap.get(att.id) } : att) }
                : message,
            ),
          }));
        }
        const referenceBrief = await extractAutoCreationReferenceBrief(
          route,
          state.llmReasoning[route.id],
          imageContents,
          attachments.map((item, idx) => ({ index: idx + 1, name: item.name, role: item.role })),
          displayRequest,
          runMode,
          controller.signal,
          (content) => set((s) => ({
            messages: s.messages.map((m) => m.id === messageId ? { ...m, content } : m),
          })),
        );
        if (controller.signal.aborted) return;
        run = {
          ...run,
          status: needsPlan || research !== 'none' ? 'planning' : 'running',
          settings: { ...run.settings!, referenceBrief },
        };
        set((s) => ({
          autoCreationRuns: s.autoCreationRuns.map((item) => item.id === id ? run : item),
          messages: s.messages.map((m) => m.id === messageId
            ? { ...m, content: research !== 'none' ? '正在核对创作资料…' : needsPlan ? '正在整理素材清单…' : '已完成参考图分析，开始准备自动创作…' }
            : m),
        }));
      } catch (error) {
        if (controller.signal.aborted) return;
        const detail = error instanceof Error ? error.message : String(error);
        set((s) => ({
          autoCreationRuns: s.autoCreationRuns.map((item) => item.id === id ? { ...item, status: 'failed', error: detail } : item),
          messages: s.messages.map((m) => m.id === messageId ? { ...m, content: detail, isError: true } : m),
        }));
        return;
      } finally {
        if (planningControllers.get(id) === controller) planningControllers.delete(id);
      }
    }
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
    if (!run || ['completed', 'stopped', 'failed', 'stopping', 'superseded'].includes(run.status)) return;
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
      const prevById = new Map(run.plan.map((item) => [item.id, item]));
      const markUserEdited = (prev: AutoCreationPlanItem | undefined, next: AutoCreationPlanItem) => {
        if (!prev) return { ...next, userEdited: true };
        const changed =
          prev.title !== next.title ||
          prev.promptDraft !== next.promptDraft ||
          prev.fixedConstraints !== next.fixedConstraints ||
          prev.variableNotes !== next.variableNotes ||
          prev.dependsOnId !== next.dependsOnId;
        return changed ? { ...next, userEdited: true } : next;
      };
      const nextRevision = (run.revision ?? 1) + 1;
      if (!run.planConfirmed) {
        return {
          ...run,
          revision: nextRevision,
          plan: items.map((item) => markUserEdited(prevById.get(item.id), item)),
        };
      }
      return {
        ...run,
        revision: nextRevision,
        plan: run.plan.map((item) => {
          if (item.status !== 'pending') return item;
          const edited = items.find((entry) => entry.id === item.id);
          return edited
            ? markUserEdited(item, {
                ...item,
                title: edited.title,
                promptDraft: edited.promptDraft,
                fixedConstraints: edited.fixedConstraints,
                variableNotes: edited.variableNotes,
              })
            : item;
        }),
      };
    }),
  })),

  confirmAutoCreationPlan: (runId, expectedRevision) => {
    const run = get().autoCreationRuns.find((item) => item.id === runId);
    if (!run || run.status !== 'awaiting_confirmation' || run.planConfirmed) return false;
    if (expectedRevision !== undefined && (run.revision ?? 1) !== expectedRevision) {
      get().showToast('清单已更新，请核对最新内容后再确认。', 'warn');
      return false;
    }
    const plan = run.plan ?? [];
    const error = validatePlanForConfirm(plan);
    if (error) {
      get().showToast(error, 'warn');
      return false;
    }
    const limit = typeof run.count === 'number' ? run.count : 50;
    if (plan.length > limit) {
      get().showToast(`本次最多生成 ${limit} 张，请删除多余计划条目。`, 'warn');
      return false;
    }
    const isChecklist = run.mode === 'checklist' || run.count === 'checklist';
    set((state) => {
      const hasRunMessage = state.messages.some((message) => message.id === run.messageId);
      return {
        autoCreationRuns: state.autoCreationRuns.map((item) => item.id === runId
          ? {
              ...item,
              ...(isChecklist ? { mode: 'checklist' as const, count: plan.length } : {}),
              status: 'running',
              planConfirmed: true,
              error: undefined,
              ...(!hasRunMessage ? { messageIds: [...new Set([...(item.messageIds ?? []), item.messageId])] } : {}),
            }
          : item),
        ...(!hasRunMessage ? {
          messages: [
            ...state.messages,
            {
              id: run.messageId,
              sessionId: run.sessionId,
              role: 'assistant' as const,
              content: `已确认素材清单（共 ${plan.length} 张），开始按顺序生成…`,
              timestamp: formatTimestamp(),
              toolSteps: [],
            },
          ],
        } : {}),
      };
    });
    void runQueue(runId, get, set);
    return true;
  },

  draftChatCreationPlan: async ({ sessionId, projectId, assistantMessageId, brief, checklistFile, count }) => {
    const state = get();
    if (!isLoopbackEndpoint(state.comfyEndpoint)) {
      return { ok: false, error: '批量素材清单需要连接本机 ComfyUI。' };
    }
    const route = await getLlmSettings();
    if (!route) return { ok: false, error: '请先在设置中选择对话模型。' };
    const displayRequest = brief.trim() || checklistFile?.previewTitle || checklistFile?.name || '素材清单';
    const loraState = state.freshMix ?? state;
    const mentionSource = [displayRequest, checklistFile?.content].filter(Boolean).join('\n');
    const cardSnapshot = resolveMentions(mentionSource, state.characters, state.inheritedCardIds, state.excludedContext).cards
      .map(({ id, kind, name, triggerWord, loraName, loraReady, defaultWeight, appearanceTags, negativeAvoid, recommendedProfile, portable }) => ({
        id, kind, name, triggerWord, loraName, loraReady, defaultWeight, appearanceTags, negativeAvoid, recommendedProfile,
        portable: portable && { ...portable, reference_images: [] },
      }));
    const memoryInstructions = creativeMemoryInstructions(state, projectId, state.excludedContext, sessionId, { includeAesthetic: false });
    const recentRequests = state.excludedContext.includes('history') ? undefined : state.messages
      .filter((message) => message.sessionId === sessionId && message.role === 'user' && !/^\/search(?:\s|$)/i.test(message.content))
      .map((message) => message.content.replace(/^自动创作 · [^\n]*\n?/, '').trim().slice(0, 600))
      .filter(Boolean)
      .slice(-8);
    const project = state.projects.find((item) => item.id === projectId);
    const dimensions = project?.pinnedContext?.dimensions;
    const width = Number(state.composerOverridesDraft.width) || Number(dimensions?.width);
    const height = Number(state.composerOverridesDraft.height) || Number(dimensions?.height);
    const id = crypto.randomUUID();
    const internalMessageId = `msg_auto_${id}`;
    const controller = new AbortController();
    planningControllers.set(id, controller);
    try {
      const result = await planAutoCreationChecklist(
        route,
        state.llmReasoning[route.id],
        memoryInstructions,
        {
          request: displayRequest,
          ...(checklistFile ? {
            checklistFile: {
              name: checklistFile.name,
              localPath: checklistFile.localPath,
              lineCount: checklistFile.lineCount,
              content: checklistFile.content,
            },
          } : {}),
          recentRequests,
          ...(typeof count === 'number' && { targetCount: count }),
          characters: cardSnapshot.map(({ name, kind, triggerWord, appearanceTags, negativeAvoid }) =>
            ({ name, kind, triggerWord: kind === 'style' ? '' : triggerWord, appearanceTags, negativeAvoid })),
        },
        controller.signal,
        () => {},
      );
      const plan = normalizePlanItems(result.items);
      const run: AutoCreationRun = {
        id,
        projectId,
        sessionId,
        messageId: internalMessageId,
        origin: 'chat',
        revision: 1,
        request: displayRequest,
        ...(checklistFile ? { checklistFile } : {}),
        mode: 'checklist',
        count: typeof count === 'number' ? count : 'checklist',
        planConfirmed: false,
        status: 'awaiting_confirmation',
        createdAt: new Date().toISOString(),
        completedCount: 0,
        shotIds: [],
        conceptLedger: [],
        plan,
        settings: {
          comfyEndpoint: state.comfyEndpoint,
          workflowId: state.selectedComfyWorkflow,
          checkpoint: state.selectedCheckpoint,
          modelKind: state.selectedModelKind,
          profileId: state.activeProfileId,
          ...(Number.isInteger(width) && width > 0 && { width }),
          ...(Number.isInteger(height) && height > 0 && { height }),
          pipelineMode: state.pipelineMode ?? 'single_pass',
          composition: state.composition,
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
        autoCreationRuns: [
          ...current.autoCreationRuns.map((item) =>
            item.sessionId === sessionId && item.origin === 'chat' && item.status === 'awaiting_confirmation' && !item.planConfirmed
              ? { ...item, status: 'superseded' as const }
              : item,
          ),
          run,
        ],
        messages: current.messages.map((message) =>
          message.id === assistantMessageId ? { ...message, planRunId: id } : message,
        ),
      }));
      return { ok: true, runId: id, revision: 1, items: plan };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (planningControllers.get(id) === controller) planningControllers.delete(id);
    }
  },

  reviseChatCreationPlan: ({ sessionId, runId, baseRevision, sharedConstraints, patch }) => {
    const state = get();
    const candidates = state.autoCreationRuns.filter(
      (item) => item.sessionId === sessionId && (item.status === 'awaiting_confirmation' || (item.status === 'paused' && item.plan?.some((p) => p.status === 'pending'))),
    );
    const target = runId ? candidates.find((item) => item.id === runId) : candidates.at(-1);
    if (!target || !target.plan) {
      return { ok: false, error: '当前会话没有可修改的素材清单计划。' };
    }
    const currentRevision = target.revision ?? 1;
    if (baseRevision !== undefined && baseRevision !== currentRevision) {
      return { ok: false, error: `计划版本已更新至 v${currentRevision}，请先查看最新状态再提交修改。` };
    }
    const working = target.plan.map((item) => ({ ...item }));
    const changedKeys = new Set<string>();
    const lockedByUser: string[] = [];

    for (const op of patch ?? []) {
      if (op.op === 'insert') {
        if (target.planConfirmed) return { ok: false, error: '已确认的任务不支持插入新条目。' };
        const id = nextStablePlanItemId(working);
        const item: AutoCreationPlanItem = {
          id,
          title: op.title.trim(),
          promptDraft: op.promptDraft.trim(),
          fixedConstraints: (op.fixedConstraints ?? '').trim(),
          variableNotes: (op.variableNotes ?? '').trim(),
          status: 'pending',
        };
        const afterIdx = op.after ? working.findIndex((entry) => entry.id === op.after) : -1;
        working.splice(op.after && afterIdx >= 0 ? afterIdx + 1 : working.length, 0, item);
        changedKeys.add(id);
        continue;
      }
      const idx = working.findIndex((entry) => entry.id === op.key);
      if (idx === -1) return { ok: false, error: `找不到条目 ${op.key}。` };
      const existing = working[idx];
      if (target.planConfirmed && existing.status !== 'pending') {
        return { ok: false, error: `条目 ${op.key} 已开始或已完成，不能修改。` };
      }
      if (existing.userEdited) {
        lockedByUser.push(`${op.key}（${existing.title || '未命名'}）`);
        continue;
      }
      if (op.op === 'update') {
        working[idx] = {
          ...existing,
          ...(op.set.title !== undefined ? { title: op.set.title.trim() } : {}),
          ...(op.set.promptDraft !== undefined ? { promptDraft: op.set.promptDraft.trim() } : {}),
          ...(op.set.fixedConstraints !== undefined ? { fixedConstraints: op.set.fixedConstraints.trim() } : {}),
          ...(op.set.variableNotes !== undefined ? { variableNotes: op.set.variableNotes.trim() } : {}),
          ...(op.set.dependsOnId !== undefined ? { dependsOnId: op.set.dependsOnId || undefined } : {}),
        };
        changedKeys.add(op.key);
      } else if (op.op === 'remove') {
        if (target.planConfirmed) return { ok: false, error: '已确认的任务不支持删除条目。' };
        working.splice(idx, 1);
        for (let i = 0; i < working.length; i++) {
          if (working[i].dependsOnId === op.key) working[i] = { ...working[i], dependsOnId: undefined };
        }
        changedKeys.add(op.key);
      } else if (op.op === 'move') {
        if (target.planConfirmed) return { ok: false, error: '已确认的任务不支持调整顺序。' };
        const [moved] = working.splice(idx, 1);
        const afterIdx = op.after ? working.findIndex((entry) => entry.id === op.after) : -1;
        working.splice(op.after === null ? 0 : afterIdx >= 0 ? afterIdx + 1 : working.length, 0, moved);
        changedKeys.add(op.key);
      }
    }

    if (sharedConstraints !== undefined) {
      for (let i = 0; i < working.length; i++) {
        const entry = working[i];
        if (target.planConfirmed && entry.status !== 'pending') continue;
        if (entry.userEdited) {
          if (!lockedByUser.some((label) => label.startsWith(`${entry.id}（`))) {
            lockedByUser.push(`${entry.id}（${entry.title || '未命名'}）`);
          }
          continue;
        }
        working[i] = { ...entry, fixedConstraints: sharedConstraints.trim() };
        changedKeys.add(entry.id);
      }
    }

    if (lockedByUser.length > 0) {
      return {
        ok: false,
        error: `以下条目由用户手改过，不可由 AI 自动覆盖：${lockedByUser.join('、')}。请在计划卡中手动调整。`,
      };
    }
    if (working.length > 50) return { ok: false, error: '清单最多支持 50 条。' };
    const invalid = validatePlanForConfirm(working);
    if (invalid) return { ok: false, error: invalid };
    const nextRevision = currentRevision + 1;
    set((current) => ({
      autoCreationRuns: current.autoCreationRuns.map((item) =>
        item.id === target.id ? { ...item, plan: working, revision: nextRevision } : item,
      ),
    }));
    return {
      ok: true,
      runId: target.id,
      revision: nextRevision,
      changedKeys: [...changedKeys],
      items: working,
    };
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
