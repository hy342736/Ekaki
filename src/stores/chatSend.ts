import { previousImages } from '@/lib/conversationHistory';
import { formatChatDocumentContext } from '@/lib/documentAttachments';
import { skill } from '@/skills';
import { asksForStyleReverse, asksForWebResearch, asksForWebSearch, asksForWorkflowAdvice, asksNotToGenerate } from '@/skills/intent';
import { publicQuery, publicWebSearch, webSearchCapability } from '@/lib/webSearch';
import { createRemoteLoraTools } from '@/lib/remoteLoraTools';
import type { AgentCapability } from '@/lib/agentPlatform';
import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import { researchTaste } from '@/lib/aestheticMemory';
import { getWebSearchMode, webSearchDecision } from '@/lib/webSearchMode';
import { compositionLabel } from '@/lib/generationOverrides';
import { updateSessionDraft } from '@/stores/draftImages';
import { buildMediaUrl } from '@/lib/desktop-ipc';
import type { ImageContent } from '@earendil-works/pi-ai';
import { agentApprovalDenied, approveAgentAction } from '@/lib/agentPermissions';
import { creativeMemoryInstructions, imageSource, sessionHasPriorActivity } from '@/lib/creativeMemory';
import { resolveMentions } from '@/lib/mentions';
import { cacheEncodedAttachment, encodeImageUrl, encodeShotReference, getCachedEncodedAttachment } from '@/lib/imageEncoding';
import { addAvoidRule } from '@/lib/s1Api';
import {
  generateImageApi,
  isTauriRuntime,
  saveSessionRef,
  type LlmSettings,
} from '@/lib/tauri-ipc';
import { handleSlashCommand } from '@/stores/comfyCommands';
import {
  formatTimestamp,
  patchMessageToolStep,
} from '@/stores/comfyWorkflowResolver';
import type { GenerationResult, SendChatOptions, StudioState } from '@/stores/types';
import type { AgentToolkitId, ChatMessage, ImageRequest, ReferenceAttachment, ShotItem, ToolStep } from '@/types/studio';

type SetFn = (
  partial: Partial<StudioState> | ((s: StudioState) => Partial<StudioState>),
) => void;

const ROLE_DESC = {
  input: '仅供理解本轮问题，不作为生图参考',
  composition: '构图与姿势参考',
  character: '角色外貌与服装参考',
  style: '画风与光影质感参考',
};

function promoteSession(
  sessions: StudioState['sessions'],
  sessionId: string,
  nextTitle: (current: string) => string,
) {
  const index = sessions.findIndex((session) => session.id === sessionId);
  if (index === -1) return sessions;
  const current = sessions[index];
  const updated = {
    ...current,
    title: nextTitle(current.title),
    updatedLabel: '刚刚',
    updatedAt: Date.now(),
  };
  return [updated, ...sessions.slice(0, index), ...sessions.slice(index + 1)];
}

export function runSendImagePrompt(
  request: ImageRequest,
  sessionId: string,
  set: SetFn,
) {
  const prompt = request.prompt.trim();
  if (!prompt) return;
  const id = crypto.randomUUID();
  const messageId = `msg_a_${id}`;
  const timestamp = formatTimestamp();
  const pending: ChatMessage = {
    id: messageId,
    sessionId,
    timestamp,
    role: 'assistant',
    content: `正在通过 ${request.serviceName} 生成图片。`,
    toolSteps: [
      {
        id: 'step_image_api',
        name: 'generate_image_api',
        label: request.serviceName,
        status: 'running',
      },
    ],
  };
  const start = performance.now();
  set((s) => ({
    sessions: promoteSession(s.sessions, sessionId, (title) =>
      title === '新创作会话' ? prompt.slice(0, 18) : title,
    ),
    messages: [
      ...s.messages,
      { id: `msg_u_${id}`, sessionId, timestamp, role: 'user', content: prompt },
      pending,
    ],
  }));
  void generateImageApi({
    service_id: request.serviceId,
    model: request.model,
    prompt,
    proxy: null,
  }).then(
    ({ filename, width, height }) => {
      const durationSec = (performance.now() - start) / 1000;
      set((s) => {
        if (!s.sessions.some((session) => session.id === sessionId)) return s;
        const shot: ShotItem = {
          id,
          sessionId,
          messageId,
          width,
          height,
          durationSec,
          round: s.shots.length + 1,
          title: prompt.slice(0, 24),
          imageUrl: buildMediaUrl('image-output', filename),
          output: { filename, subfolder: '', source: 'image-api' },
          modelShort: request.model,
          status: 'neutral',
          imageRequest: { ...request, prompt },
        };
        return {
          shots: [shot, ...s.shots],
          heroShotId: s.activeSessionId === sessionId ? shot.id : s.heroShotId,
          messages: patchMessageToolStep(s.messages, messageId, 'step_image_api', {
            status: 'done',
            durationMs: Math.round(durationSec * 1000),
          }).map((message) =>
            message.id === messageId
              ? {
                  ...message,
                  content: `已通过 ${request.serviceName} 生成图片。`,
                  shotIds: [id],
                }
              : message,
          ),
        };
      });
    },
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      set((s) => ({
        messages: patchMessageToolStep(s.messages, messageId, 'step_image_api', {
          status: 'error',
          detail,
        }).map((message) =>
          message.id === messageId
            ? { ...message, content: detail, isError: true }
            : message,
        ),
      }));
    },
  );
}

export function runSendChatPrompt(
  text: string,
  options: SendChatOptions | undefined,
  get: () => StudioState,
  set: SetFn,
): Promise<GenerationResult | void> | void | false {
  const trimmed = text.trim();
  const snapshot = get();
  const dailyDate = options?.dailyDate;
  const state = snapshot.freshMix && !dailyDate ? { ...snapshot, ...snapshot.freshMix } : snapshot;
  const generationCommand = !options?.direct && /^\/gen(?:\s|$)/i.test(trimmed);
  const searchCommand = !options?.direct && /^\/search(?:\s|$)/i.test(trimmed);
  const documentsSnapshot = options?.direct || searchCommand || options?.firstImage
    ? []
    : options?.retryDocuments ?? state.draftDocuments;
  const hasDocs = documentsSnapshot.length > 0;
  if (!trimmed && !hasDocs) return;
  const displayText = trimmed || (documentsSnapshot.length === 1
    ? `请阅读附件「${documentsSnapshot[0].name}」`
    : `请阅读这 ${documentsSnapshot.length} 个附件文件`);
  if (!options?.direct && !dailyDate && getWebSearchMode() === 'off' && (searchCommand || asksForWebSearch(trimmed))) {
    state.showToast('联网已关闭，可在输入框的地球菜单中开启。', 'info');
    return false;
  }
  if (searchCommand && !/^\/search\s+.{1,240}$/isu.test(trimmed)) {
    state.showToast('请在 /search 后填写 1 到 240 个字符的搜索词。', 'warn');
    return false;
  }
  const workflowAdvice = !options?.direct && !options?.intent && !trimmed.startsWith('/') && asksForWorkflowAdvice(trimmed);
  const reverseStyle = !options?.direct && !dailyDate && !searchCommand && !workflowAdvice && asksForStyleReverse(trimmed);
  const styleAnalysisOnly = reverseStyle && !options?.intent && !trimmed.startsWith('/') &&
    /只(?:要|需)?(?:分析|讲解|解释|描述)|(?:不要|不用|无需|不需要|别)(?:给我|给|生成)?方案/.test(trimmed);
  const planOnly = !options?.direct && !workflowAdvice && !styleAnalysisOnly && (/^\/plan(?:\s|$)/i.test(trimmed) ||
    /(?:先给|只给)(?:我)?(?:几个|几|两|三|四|多)?(?:个|版)?(?:选项|方案)|(?:不要|别)(?:直接)?(?:生图|出图|跑图).{0,15}(?:给我|看看|看一下|设计).{0,6}方案/.test(trimmed));
  const intent = searchCommand ? undefined : planOnly ? 'plan' : asksNotToGenerate(trimmed) ? undefined : options?.intent ?? (generationCommand ? 'generate' : undefined);
  const direct = options?.direct === true || dailyDate !== undefined;
  const command = direct ? '' : trimmed;
  const sessionId = state.activeSessionId;
  const session = state.sessions.find((sess) => sess.id === sessionId);
  const activeProjectId = session?.projectId ?? null;
  const sessionTitle = session?.title ?? '当前会话';
  if (!options?.direct && !options?.intent && !options?.generationOverrides &&
      !options?.retryAttachments && !options?.retryDocuments && !options?.firstImage &&
      state.draftAttachments.length === 0 && !hasDocs && !trimmed.startsWith('/')) {
    const pendingRuns = state.autoCreationRuns.filter((run) =>
      run.sessionId === sessionId &&
      run.status === 'awaiting_confirmation' &&
      !run.planConfirmed &&
      (run.plan?.length ?? 0) > 0,
    );
    if (pendingRuns.length === 1) {
      const target = pendingRuns[0];
      const lastMsg = state.messages.filter((item) => item.sessionId === sessionId).at(-1);
      const directlyAfterPlan = Boolean(lastMsg && (
        lastMsg.id === target.messageId ||
        lastMsg.planRunId === target.id ||
        lastMsg.toolSteps?.some((step) => step.name === 'creation_plan')
      ));
      const confirmPattern = directlyAfterPlan
        ? /^(?:确认|确认计划|确认生成|开始生成|开始|开跑|就这样|好的?|可以|没问题|ok|go)[!！。.~～]*$/i
        : /^(?:确认计划|确认生成|确认开始生成|开始执行清单)[!！。.~～]*$/i;
      if (confirmPattern.test(trimmed)) {
        const tsNow = formatTimestamp();
        const hadRunMessage = state.messages.some((message) => message.id === target.messageId);
        set((s) => ({
          navSection: 'workspace',
          sessions: promoteSession(s.sessions, sessionId, (title) => title),
          messages: [
            ...s.messages,
            { id: `msg_u_${Date.now()}`, sessionId, role: 'user', content: trimmed, timestamp: tsNow },
          ],
        }));
        const ok = get().confirmAutoCreationPlan(target.id, target.revision ?? 1);
        if (!ok || hadRunMessage) {
          set((s) => ({
            messages: [
              ...s.messages,
              {
                id: `msg_a_${crypto.randomUUID()}`,
                sessionId,
                role: 'assistant',
                content: ok
                  ? `已确认素材清单（共 ${target.plan!.length} 张），开始按顺序生成，进度见上方计划卡。`
                  : '清单校验未通过，请根据提示修改上方计划卡后再确认。',
                timestamp: tsNow,
              },
            ],
          }));
        }
        return;
      }
    }
  }
  const avoided = /^\/avoid\s+(.+)$/i.exec(command)?.[1]?.trim();
  if (avoided) {
    void (async () => {
      if (!await approveAgentAction(state.agentPermissionMode, {
        label: '执行 /avoid',
        scope: '把这条生图避让规则保存到工作区。',
        session: sessionTitle,
        requiresApproval: false,
        parameters: { 避让规则: avoided },
      })) return get().showToast(agentApprovalDenied, 'info');
      try {
        const rule = await addAvoidRule({
          project_id: null,
          text: avoided,
          source: 'chat',
          shot_id: null,
        });
        set((s) => ({
          avoidRules: [
            rule,
            ...s.avoidRules.filter((item) => item.id !== rule.id),
          ],
        }));
        get().showToast(`已记住要避开 ${rule.text}`, 'keep');
      } catch (err) {
        get().showToast(err instanceof Error ? err.message : String(err), 'warn');
      }
    })();
    return;
  }
  const ts = formatTimestamp();
  const attachmentsSnapshot = direct || searchCommand || options?.firstImage ? []
    : options?.retryAttachments ?? state.draftAttachments.filter((item) => !state.excludedContext.includes(imageSource(item)));

  if (attachmentsSnapshot.some((item) => !item.shotId && !item.dataBase64)) {
    state.showToast('请等参考图处理完成再发送。', 'info');
    return false;
  }

  const mentions = options?.direct
    ? resolveMentions(trimmed, state.characters)
    : resolveMentions(trimmed, state.characters, state.inheritedCardIds, state.excludedContext);
  const coverCards = searchCommand ? [] : mentions.cards.filter((card) => card.avatarUrl);
  const userAttachments: ReferenceAttachment[] = [
    ...attachmentsSnapshot.map(({ dataBase64, ...preview }) => preview),
    ...coverCards.map((card) => ({
      id: `card:${card.id}`,
      name: card.name,
      previewUrl: card.avatarUrl,
      role: card.kind === 'style' ? 'style' as const : 'character' as const,
    })),
  ];

  const inheritedImages = direct || searchCommand || options?.firstImage || state.excludedContext.includes('history')
    || (options?.retryAttachments ?? state.draftAttachments).length || mentions.references.length
    ? []
    : (options?.retryContextImages ?? previousImages(state.messages, sessionId)).filter((item) =>
      !state.excludedContext.includes(imageSource(item)) && !state.excludedContext.some((key) => key === item.id));
  const contextImages = inheritedImages.length ? inheritedImages : userAttachments;
  if (reverseStyle && !contextImages.some((image) => image.role === 'style')) {
    state.showToast('请添加参考图，并将要反推的图片设为「参考画风」。', 'info');
    return false;
  }

  const hadPriorActivityBeforeTurn = sessionHasPriorActivity(sessionId, snapshot.messages, snapshot.shots);
  const isBlankSlate = state.excludedContext.includes('project');

  const userMsg: ChatMessage = {
    id: `msg_u_${Date.now()}`,
    sessionId,
    role: 'user',
    content: displayText,
    attachments: userAttachments.length ? userAttachments : undefined,
    documents: hasDocs ? documentsSnapshot : undefined,
    timestamp: ts,
  };

  const retryDraft = dailyDate || options?.firstImage
    ? undefined
    : {
        prompt: displayText,
        images: attachmentsSnapshot.map(({ id, role }) => ({ id, role })),
        ...(hasDocs ? { documents: documentsSnapshot } : {}),
        intent,
        direct: options?.direct,
        generationOverrides: options?.generationOverrides,
      };

  // Only creative turns consume reference images and document attachments from the composer.
  const commitTurn = (assistantMsg: ChatMessage, consumeAttachments = false) => {
    set((s) => ({
      ...(options?.firstImage ? {} : { navSection: 'workspace' }),
      sessions: promoteSession(s.sessions, sessionId, (title) =>
        title === '新创作会话' || title === '续接创作会话'
          ? displayText.replace(/^\/(?:gen|plan|search)\s+/i, '').slice(0, 18) ||
            displayText.slice(0, 18)
          : title,
      ),
      ...(consumeAttachments && (attachmentsSnapshot.length || hasDocs) && {
        ...(attachmentsSnapshot.length && {
          sentAttachmentsByMessage: new Map(s.sentAttachmentsByMessage).set(assistantMsg.id, attachmentsSnapshot),
        }),
        ...updateSessionDraft(s, sessionId, (draft) => ({
          ...(attachmentsSnapshot.length && {
            draftAttachments: draft.draftAttachments.filter((item) => !attachmentsSnapshot.some((sent) => sent.id === item.id)),
          }),
          ...(hasDocs && {
            draftDocuments: draft.draftDocuments.filter((item) => !documentsSnapshot.some((sent) => sent.id === item.id)),
          }),
        })),
      }),
      messages: [...s.messages, userMsg, assistantMsg],
    }));
  };

  if (handleSlashCommand(command, sessionId, ts, state, get, set, commitTurn)) {
    return;
  }

  const promptBody = options?.direct
    ? trimmed
    : trimmed.replace(/^\/(?:gen|plan|search)\s+/i, '').trim();

  if (!isTauriRuntime()) {
    commitTurn({
      id: `msg_a_${Date.now() + 1}`,
      sessionId,
      role: 'assistant',
      isError: true,
      retryDraft,
      content: `已收到创作指令，但当前运行在**浏览器预览模式**，无法直接向本机 ComfyUI（\`${state.comfyEndpoint}\`）提交推理任务。\n- 请通过 \`npm run tauri dev\` 运行桌面端；连接本机 ComfyUI 后，此处会同步展示实时潜空间预览卡片与可调参数白盒编译卡。`,
      toolSteps: [
        {
          id: 'step_runtime',
          name: 'runtime_check',
          label: '校验本地 ComfyUI 运行时环境',
          status: 'error',
          summary: '当前为浏览器预览，未接入本地桌面端 IPC',
        },
      ],
      timestamp: ts,
    }, true);
    return;
  }

  if (!direct && state.agentControllers.has(sessionId)) {
    get().showToast('请等待当前 Agent 回复完成，或点击停止按钮中断', 'info');
    return false;
  }

  const msgId = `msg_a_${crypto.randomUUID()}`;
  const agentStep: ToolStep = {
    id: 'step_agent',
    name: 'pi_agent',
    label: 'Ekaki',
    status: 'running',
  };
  const compileStep: ToolStep = {
    id: 'step_compile',
    name: 'compile_dialect',
    label: '检查工作流与编译底模方言',
    status: 'running',
  };
  const dailyStep: ToolStep = {
    id: 'step_daily', name: 'daily_draw', label: '按偏好构思每日一抽', status: 'running',
  };
  const updateMessage = (update: (message: ChatMessage) => ChatMessage) =>
    set((s) => ({
      messages: s.messages.map((message) =>
        message.id === msgId ? update(message) : message,
      ),
    }));

  commitTurn({
    id: msgId,
    sessionId,
    role: 'assistant',
    contextImages: contextImages.some((item) => item.role !== 'input')
      ? contextImages.filter((item) => item.role !== 'input') : undefined,
    content: dailyDate ? '正在根据你的创作偏好选题。' : direct ? '正在编译底模方言并准备配方。' : '正在处理创作指令。',
    toolSteps: [dailyDate ? dailyStep : direct ? compileStep : agentStep],
    timestamp: ts,
  }, true);

  const generationOverrides = options?.generationOverrides;
  const comfyTurn = { intent, workflowAdvice, reverseStyle, styleAnalysisOnly, state, get, set, sessionId, activeProjectId, promptBody, mentions, msgId, direct, dailyDate, compileStep, updateMessage, documents: documentsSnapshot };
  return (async () => {
    const controller = !direct ? new AbortController() : null;
    if (controller) {
      set((s) => ({ agentControllers: new Map(s.agentControllers).set(sessionId, controller) }));
    }
    try {
      if (direct) {
        if (dailyDate && !await approveAgentAction(state.agentPermissionMode, {
          label: '每日一抽',
          scope: `使用已配置的对话模型，参考创作记忆和保留图提示词，再提交到 ComfyUI（${state.comfyEndpoint}）。`,
          session: sessionTitle,
          requiresApproval: true,
          parameters: { 日期: dailyDate },
        })) throw new Error(agentApprovalDenied);
        const { createComfyCapability } = await import('@/stores/comfyCapability');
        const comfy = createComfyCapability({ ...comfyTurn, generationOverrides });
        if (!dailyDate) {
          const result = await comfy.generateDirect();
          if (!options?.retryAttachments) {
            const activeSnapshot = get();
            const commitFreshMix = Boolean(
              state.freshMix &&
              !isBlankSlate &&
              !hadPriorActivityBeforeTurn &&
              activeSnapshot.activeSessionId === sessionId &&
              activeSnapshot.freshMix === state.freshMix,
            );
            set((s) => ({
              ...(commitFreshMix ? {
                selectedLoras: state.freshMix!.selectedLoras,
                autoLoras: state.freshMix!.autoLoras,
              } : {}),
              ...updateSessionDraft(s, sessionId, (draft) =>
                draft.removedLoras === state.removedLoras ? {
                  removedLoras: [],
                  ...(state.freshMix && draft.freshMix === state.freshMix && { freshMix: undefined, excludedContext: [], inheritedCardIds: [] }),
                } : {}),
            }));
            if (commitFreshMix) {
              get().updateProjectSettings({
                loras: state.freshMix!.selectedLoras,
                autoLoras: state.freshMix!.autoLoras,
              });
            }
          }
          return result;
        }
        const queued = await comfy.generateDaily(dailyDate);
        set((s) => ({ messages: patchMessageToolStep(s.messages, msgId, dailyStep.id, { status: 'done' }) }));
        return queued;
      }

      if (searchCommand) {
        const query = promptBody;
        const step = { id: 'step_search', name: 'search_web', label: '联网搜索' };
        updateMessage((message) => ({ ...message, content: '正在搜索创作资料…', toolSteps: [{ ...step, status: 'running' }] }));
        if (!await approveAgentAction(state.agentPermissionMode, {
          label: step.label, scope: '仅将搜索词发给 Exa。', session: sessionTitle, requiresApproval: true, parameters: { query },
        }, controller?.signal)) throw new Error(agentApprovalDenied);
        const results = await publicWebSearch(publicQuery(query, state.characters));
        controller?.signal.throwIfAborted();
        updateMessage((message) => ({
          ...message, webSources: results.map(({ title, url }) => ({ title, url })),
          content: results.map(({ title, snippet }, i) => `[${i + 1}] ${title}\n${snippet}`).join('\n\n') || '没有找到相关资料，请尝试其他关键词。',
          toolSteps: [{ ...step, status: 'done' }],
        }));
        return;
      }

      const persistedRefMap = new Map<string, string>();
      let imageContents: ImageContent[] = await Promise.all(contextImages.map(async (item) => {
        const uploaded = attachmentsSnapshot.find((att) => att.id === item.id);
        const cacheable = !item.shotId && !item.id.startsWith('card:');
        let encodedResult: { dataBase64: string; mimeType: string } | undefined;
        if (uploaded?.dataBase64 && uploaded.mimeType) {
          encodedResult = { dataBase64: uploaded.dataBase64, mimeType: uploaded.mimeType };
          if (cacheable) cacheEncodedAttachment(item.id, encodedResult);
        } else if (cacheable) {
          encodedResult = getCachedEncodedAttachment(item.id);
        }
        if (!encodedResult) {
          try {
            if (item.shotId) {
              const shot = state.shots.find((entry) => entry.id === item.shotId);
              if (!shot) throw new Error('成图已不在图库');
              encodedResult = await encodeShotReference(shot);
            } else {
              encodedResult = await encodeImageUrl(item.previewUrl);
              if (cacheable) cacheEncodedAttachment(item.id, encodedResult);
            }
          } catch (error) {
            throw new Error(`无法读取参考图「${item.name}」：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (cacheable && !item.persistedRefPath && isTauriRuntime() && encodedResult.dataBase64) {
          try {
            const binary = atob(encodedResult.dataBase64);
            const bytes = new Array<number>(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            const ext = encodedResult.mimeType === 'image/png'
              ? 'png'
              : encodedResult.mimeType === 'image/webp'
                ? 'webp'
                : 'jpg';
            const saved = await saveSessionRef(sessionId, item.id, bytes, ext);
            if (typeof saved === 'string' && saved) persistedRefMap.set(item.id, saved);
          } catch {
            // Keep turn alive when running against minimal mock fixtures.
          }
        }
        return { type: 'image', data: encodedResult.dataBase64, mimeType: encodedResult.mimeType };
      }));
      if (inheritedImages.length > 0 && imageContents.length >= 2) {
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
        const attachRefPath = (att: ReferenceAttachment): ReferenceAttachment => {
          const saved = persistedRefMap.get(att.id);
          return saved ? { ...att, persistedRefPath: saved } : att;
        };
        set((s) => ({
          messages: s.messages.map((message) => {
            if (message.id === userMsg.id && message.attachments) {
              return { ...message, attachments: message.attachments.map(attachRefPath) };
            }
            if (message.id === msgId && message.contextImages) {
              return { ...message, contextImages: message.contextImages.map(attachRefPath) };
            }
            return message;
          }),
        }));
      }
      const attachmentSummary = contextImages.map((item, index) => {
        const source = inheritedImages.length ? '沿用上轮' : '';
        const label = item.id.startsWith('card:') ? (item.role === 'style' ? '画风卡封面' : '角色卡封面') : '';
        const refTag = !item.shotId && !item.id.startsWith('card:') ? ` · ref:${item.id}` : '';
        return `${source}${label}图 ${index + 1}（${item.revision && !inheritedImages.length ? '续改原图 · ' : ''}${item.name} · ${ROLE_DESC[item.role]}${refTag}）`;
      }).join('、') || undefined;

      const [
        { runAgentTurn },
        { createComfyCapability },
        { createComfyWorkflowCapability },
        { createCodingAgentCapability },
        { isCustomWorkflow, prepareCustomWorkflow },
      ] = await Promise.all([
        import('@/lib/agentPlatform'),
        import('@/stores/comfyCapability'),
        import('@/lib/comfyWorkflowTools'),
        import('@/lib/codingAgentTools'),
        import('@/lib/customWorkflows'),
      ]);
      // Keep earlier recipes and LoRA run evidence out of tool results when history is off.
      const contextState = {
        ...state,
        draftAttachments: inheritedImages.length ? inheritedImages.map(({ revision, ...image }) => image) : attachmentsSnapshot,
        ...(state.excludedContext.includes('history') && { messages: [], shots: [] }),
      };
      let lockedCustomSize: { width: number; height: number } | null | undefined;
      if (isCustomWorkflow(state.selectedComfyWorkflow) && !workflowAdvice && !styleAnalysisOnly) {
        try {
          const custom = await prepareCustomWorkflow(state.selectedComfyWorkflow, {}, { endpoint: state.comfyEndpoint });
          const bindings = custom.customWorkflow?.bindings;
          if (!(bindings?.width && bindings?.height)) {
            lockedCustomSize = custom.width && custom.height ? { width: custom.width, height: custom.height } : null;
          }
        } catch {
          // Defer unimportable/offline workflow errors to tool execution so existing chat flows stay intact.
        }
      }
      const creative = createComfyCapability({ ...comfyTurn, state: contextState, generationOverrides, lockedCustomSize });
      // Keep the same tool prefix across ordinary chat and design turns. Only load research guidance when relevant.
      const search = webSearchDecision(promptBody, !workflowAdvice && !styleAnalysisOnly);
      const wantsRemoteLoraSearch = /lora|civitai|c\s*站|hugging\s*face/i.test(promptBody) && /(?:找|搜|检索|推荐|下载|查|寻|获取|装|search|find|download)/i.test(promptBody) && !/(?:本地|本机|已有|已安装|兼容)/i.test(promptBody);
      const initialKits: AgentToolkitId[] = [...(get().sessions.find((item) => item.id === sessionId)?.loadedToolkits ?? [])];
      if (!styleAnalysisOnly) {
        if (getWebSearchMode() !== 'off' && (search === 'required' || wantsRemoteLoraSearch) && !initialKits.includes('online')) {
          initialKits.push('online');
          get().markSessionToolkitLoaded(sessionId, 'online');
        }
        if (!state.excludedContext.includes('workflow') && (workflowAdvice || /(?:搭建|新建|创建|修复|诊断|校验|报错|缺失节点|工作流\s*json)/i.test(promptBody)) && !initialKits.includes('workflow')) {
          initialKits.push('workflow');
          get().markSessionToolkitLoaded(sessionId, 'workflow');
        }
      }
      const hasSatisfiedSearch = (message?: ChatMessage) =>
        Boolean(message?.webSources?.length) ||
        (wantsRemoteLoraSearch && Boolean(message?.toolSteps?.some((step) => step.name === 'search_loras' && step.status === 'done')));
      let currentPlanner: LlmSettings | undefined;
      const offlineOnly = /(?:仅本地|只用本地|离线|(?:别|不要|不用|禁止|无需|关闭|禁用)(?:再|去|用)?(?:联网|上网|外网))/.test(promptBody.replace(/\s+/g, ''));
      const buildToolkitCapability = (kit: AgentToolkitId, planner: LlmSettings): { capability: AgentCapability; guide: string } => {
        if (kit === 'workflow') {
          const raw = createComfyWorkflowCapability({ getState: get, endpoint: state.comfyEndpoint, readOnlyOnly: workflowAdvice });
          return {
            guide: raw.instructions,
            capability: {
              ...raw,
              instructions: '',
              turnContext: [raw.turnContext, raw.instructions].filter(Boolean).join('\n') || undefined,
            },
          };
        }
        if (kit === 'coding') {
          const raw = createCodingAgentCapability({
            getState: get,
            sessionId,
            activeProjectId,
            comfyEndpoint: state.comfyEndpoint,
            comfyInstallPath: state.comfyInstallPath,
          });
          return {
            guide: raw.instructions,
            capability: {
              ...raw,
              instructions: '',
              turnContext: [raw.turnContext, raw.instructions].filter(Boolean).join('\n') || undefined,
            },
          };
        }
        const research = webSearchCapability(planner, search === 'required' ? 'required' : 'optional', (webSources) =>
          updateMessage((message) => ({ ...message, webSources })), state.characters, generationOverrides);
        const remoteLoraTools = createRemoteLoraTools({
          getState: get,
          activeBaseModelHint: () => state.selectedCheckpoint || state.activeProfileId,
        });
        const webDisabledReason = getWebSearchMode() === 'off'
          ? '联网已关闭，请在地球图标菜单中开启联网。'
          : search === 'none'
            ? '本轮已停用网页搜索。'
            : offlineOnly
              ? '本轮要求仅使用本地资源，不要联网搜索。'
              : undefined;
        const loraDisabledReason = getWebSearchMode() === 'off'
          ? '联网已关闭，请在地球图标菜单中开启联网。'
          : offlineOnly
            ? '本轮要求仅使用本地资源，不要联网搜索或下载远程 LoRA。'
            : undefined;
        const guide = [
          research.instructions,
          '需要查找或下载远程 LoRA 时，先按底模与英文关键词调用 search_loras，确认候选后调用 download_lora；勿编造链接或 candidateId。',
        ].join('\n');
        const turnParts = [
          guide,
          (search === 'required' || creative.designing || asksForWebResearch(promptBody)) && [
            search === 'required' && '本轮用户明确要求联网检索，请先单独调用检索工具，读到结果再设计或提交。',
            skill('research'),
            !state.excludedContext.includes('preferences') && researchTaste(state.shots, state.messages),
          ].filter(Boolean).join('\n'),
        ].filter(Boolean).join('\n');
        const capability: AgentCapability = {
          tools: [
            ...research.tools.map((entry) => ({ ...entry, disabledReason: webDisabledReason })),
            {
              tool: remoteLoraTools.searchTool,
              requiresApproval: false,
              disabledReason: loraDisabledReason,
              scope: '仅发送公开关键词与底模名到 Civitai / Hugging Face 搜索公开 LoRA，不发送本地路径或私人设定。',
            },
            {
              tool: remoteLoraTools.downloadTool,
              requiresApproval: true,
              disabledReason: loraDisabledReason,
              approvalParameters: remoteLoraTools.formatDownloadApproval,
              scope: '下载所选 LoRA 到本机 ComfyUI 的 models/loras 对应分类目录，并自动写入触发词与 LoRA 档案。',
            },
          ],
          instructions: '',
          turnContext: turnParts || undefined,
        };
        return { capability, guide };
      };
      await runAgentTurn({
        needsSources: search === 'required' ? () => !hasSatisfiedSearch(get().messages.find((message) => message.id === msgId)) : undefined,
        sessionId,
        sessionTitle,
        userMessageId: userMsg.id,
        permissionMode: state.agentPermissionMode,
        prompt: displayText,
        images: imageContents.length ? imageContents : undefined,
        attachmentSummary,
        documentContext: formatChatDocumentContext(documentsSnapshot) || undefined,
        signal: controller?.signal,
        userSystemPrompt: state.excludedContext.includes('system') ? undefined : state.userPreferences.system_prompt.trim(),
        memoryInstructions: creativeMemoryInstructions(state, activeProjectId, [...state.excludedContext, 'system'], sessionId),
        messages: contextState.messages,
        reasoning: state.llmReasoning,
        capabilities: (compiler, planner) => {
          currentPlanner = planner;
          const comfy = creative.agentTools(compiler);
          if (styleAnalysisOnly) return [comfy];
          return [comfy, ...initialKits.map((kit) => buildToolkitCapability(kit, planner).capability)];
        },
        ...(!styleAnalysisOnly ? {
          toolkitLoader: {
            initialKits,
            loadKit: (kit: AgentToolkitId) => {
              if (kit === 'online' && getWebSearchMode() === 'off') {
                return { ok: false, error: '联网已关闭，请在输入框的地球菜单中开启联网后重试。' };
              }
              if (kit === 'online' && (offlineOnly || (search === 'none' && !wantsRemoteLoraSearch))) {
                return { ok: false, error: '本轮已指定不联网。' };
              }
              if (kit === 'workflow' && state.excludedContext.includes('workflow')) {
                return { ok: false, error: '本轮已关闭工作流访问权限。' };
              }
              const newlyAdded = get().markSessionToolkitLoaded(sessionId, kit);
              const isRemoteComfy = !isLoopbackEndpoint(state.comfyEndpoint);
              if (!currentPlanner) return { ok: false, error: '对话模型尚未就绪。' };
              const built = buildToolkitCapability(kit, currentPlanner);
              return {
                ok: true,
                alreadyLoaded: !newlyAdded,
                capability: built.capability,
                guide: built.guide,
                environmentNote: kit === 'coding' && isRemoteComfy
                  ? '当前 ComfyUI 为远端地址；本机文件与 run_command 只会操作你本地 Windows 电脑，无法直接修改云主机。'
                  : undefined,
              };
            },
          },
        } : {}),
        onModel: (agentRun) => updateMessage((message) => ({
          ...message,
          agentRun: { ...agentRun, cardIds: mentions.references.map((item) => item.id) },
          content: '正在等待 Ekaki 回复。',
          toolSteps: [{ ...agentStep, summary: agentRun.modelId }],
        })),
        onText: (content) => updateMessage((message) => ({ ...message, content })),
        onToolStep: (step) => updateMessage((message) => ({
          ...message,
          toolSteps: step.status === 'running'
            ? [...(message.toolSteps ?? []), step]
            : message.toolSteps?.map((item) => item.id === step.id ? step : item),
        })),
        onTranscript: (transcript) => updateMessage((message) => ({
          ...message,
          agentRun: message.agentRun && { ...message.agentRun, transcript },
        })),
        onContextSummary: (contextSummary) => updateMessage((message) => ({
          ...message,
          agentRun: message.agentRun && { ...message.agentRun, contextSummary },
        })),
        onContextUsage: (contextUsage) => updateMessage((message) => ({
          ...message,
          agentRun: message.agentRun && { ...message.agentRun, contextUsage },
        })),
      });
      const response = get().messages.find((message) => message.id === msgId);
      if (search === 'required' && !hasSatisfiedSearch(response)) {
        if (response?.webSources) throw new Error('未找到相关公开资料，请换一组关键词再试。');
        const failure = response?.toolSteps?.find((step) => ['search_web', 'search_images', 'search_loras'].includes(step.name) && step.status === 'error');
        throw new Error(failure?.detail || '本轮模型未调用联网搜索。可用 /search 加关键词直接查询。');
      }
      const proposal = response?.proposals;
      if (intent && !proposal?.length) {
        const failure = response?.toolSteps?.slice().reverse().find((step) => step.status === 'error')?.detail;
        throw new Error(failure || '这次没有生成有效配方。参考图和本轮设置已保留，可以重试。');
      }
      const variant = proposal?.length === 1 ? proposal[0] : undefined;
      if (intent === 'generate' && variant) {
        const count = variant.batchCount ?? 1;
        if (!await approveAgentAction(state.agentPermissionMode, {
          label: `提交生图 · ${variant.title}`,
          scope: `${variant.finalSize ? `${variant.width} × ${variant.height}` : '工作流尺寸'} · ${variant.composition ? compositionLabel(variant.composition) : variant.pipelineMode === 'two_stage_hires' ? '二采' : '单采'} · ${count} 张 · ${state.comfyEndpoint}`,
          session: sessionTitle,
          requiresApproval: true,
          parameters: { 工作流: variant.resolvedWorkflowId, 搭配: variant.rationale,
            LoRA: variant.loras.filter((item) => item.enabled).map((item) => `${item.filename} × ${item.weight}`),
            提示词: variant.positive, 负面词: variant.negative, 步数: variant.steps, CFG: variant.cfg },
        }, controller?.signal)) throw new Error(agentApprovalDenied);
        const current = get();
        if (current.activeSessionId !== sessionId || current.comfyEndpoint !== state.comfyEndpoint)
          throw new Error('已切换会话或 ComfyUI 地址，请回到原方案手动生图。');
        updateMessage((message) => ({
          ...message, toolSteps: [...(message.toolSteps ?? []), {
            id: 'step_queue', name: 'queue_txt2img', label: `本机生图 · ${count} 张`, status: 'running',
          }],
        }));
        const result = await current.runProposalVariant(msgId, variant, controller?.signal);
        if ('error' in result) {
          set((s) => ({ messages: patchMessageToolStep(s.messages, msgId, 'step_queue', { status: 'error', detail: result.error }) }));
          throw new Error(result.error);
        }
        updateMessage((message) => ({
          ...message, content: `已提交 ${count} 张 · ${variant.title}`,
          toolSteps: message.toolSteps?.map((step) => step.id === 'step_queue'
            ? { ...step, result: { taskId: result.promptId, artifactId: result.shotId } } : step),
        }));
      }
      const activeSnapshot = get();
      const canCommitMix =
        !options?.retryAttachments &&
        !isBlankSlate &&
        activeSnapshot.activeSessionId === sessionId &&
        (activeSnapshot.freshMix ?? activeSnapshot).selectedLoras === state.selectedLoras &&
        (activeSnapshot.freshMix ?? activeSnapshot).autoLoras === state.autoLoras &&
        activeSnapshot.removedLoras === state.removedLoras;
      if (canCommitMix && (!state.freshMix || !hadPriorActivityBeforeTurn)) {
        if (variant && variant.canEditLoras !== false && state.autoLoras) {
          const committed = variant.loras.map(({ triggers, reason, ...selection }) => selection);
          set((s) => ({
            selectedLoras: committed,
            autoLoras: true,
            sessions: s.sessions.map((session) =>
              session.id === sessionId
                ? { ...session, loraMix: { selectedLoras: committed, autoLoras: true, removedLoras: s.removedLoras } }
                : session,
            ),
          }));
        } else if (state.freshMix && !hadPriorActivityBeforeTurn) {
          const nextLoras = state.freshMix.selectedLoras;
          const nextAuto = state.freshMix.autoLoras;
          set((s) => ({
            selectedLoras: nextLoras,
            autoLoras: nextAuto,
            sessions: s.sessions.map((session) =>
              session.id === sessionId
                ? { ...session, loraMix: { selectedLoras: nextLoras, autoLoras: nextAuto, removedLoras: s.removedLoras } }
                : session,
            ),
          }));
        }
      }
      set((s) => {
        const sentAttachmentsByMessage = new Map(s.sentAttachmentsByMessage);
        sentAttachmentsByMessage.delete(msgId);
        return {
          messages: patchMessageToolStep(s.messages, msgId, agentStep.id, {
            status: 'done',
          }),
          sentAttachmentsByMessage,
          ...(!options?.retryAttachments && updateSessionDraft(s, sessionId, (draft) => ({
            ...((proposal || response?.shotIds?.length) && draft.removedLoras === state.removedLoras && { removedLoras: [] }),
            ...(draft.excludedContext === state.excludedContext && { excludedContext: [], inheritedCardIds: [], freshMix: undefined }),
          }))),
        };
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      updateMessage((message) => ({
        ...message,
        content: detail,
        isError: true,
        retryDraft,
        toolSteps: message.toolSteps?.map((step) =>
          step.status === 'running' && step.id !== 'step_queue'
            ? { ...step, status: 'error', detail }
            : step,
        ),
      }));
      return { error: detail };
    } finally {
      if (controller) {
        set((s) => {
          const agentControllers = new Map(s.agentControllers);
          agentControllers.delete(sessionId);
          return { agentControllers };
        });
      }
    }
  })();
}
