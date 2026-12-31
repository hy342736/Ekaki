import { updateSessionDraft } from '@/stores/draftImages';
import { INITIAL_PROJECTS, INITIAL_SESSIONS } from '@/data/mockStudio';
import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import { isCustomWorkflow, prepareCustomWorkflow, type WorkflowChanges } from '@/lib/customWorkflows';
import { compositionLabel, type GenerationDraft, type GenerationOverrides } from '@/lib/generationOverrides';
import {
  imageSource,
  NEW_CREATION_EXCLUDED,
  sessionHasDistillableContent,
  sessionHasPriorActivity,
  type ContextSource,
} from '@/lib/creativeMemory';
import { MAX_DRAFT_DOCUMENTS, readDocumentAttachment } from '@/lib/documentAttachments';
import { cacheEncodedAttachment, encodeReferenceImage, evictEncodedAttachment } from '@/lib/imageEncoding';
import { distillSessionToCarryOver, sessionCarryOverAttachments } from '@/lib/projectContext';
import {
  compileModelRecipe,
  deleteSessionRefs,
  importComfyWorkflow,
  inspectWorkflowTopology,
  isTauriRuntime,
  syncLatestComfyWorkflow,
} from '@/lib/tauri-ipc';
import { runSendChatPrompt, runSendImagePrompt } from '@/stores/chatSend';
import { dailyDrawState, localDrawDate } from '@/stores/dailyDraw';
import {
  createWorkflowContext,
  formatTimestamp,
  randomSeed,
} from '@/stores/comfyWorkflowResolver';
import type { ChatSlice, GenerationResult, SettingsSlice, StudioSliceCreator, StudioState } from '@/stores/types';
import type {
  ChatMessage,
  ProjectPinnedContext,
  RecipeData,
  RecipeProposalVariant,
  ReferenceAttachment,
  ShotItem,
  StudioSession,
} from '@/types/studio';

function overridesToDraft(overrides?: GenerationOverrides): GenerationDraft {
  if (!overrides) return {};
  return {
    ...(overrides.positive ? { positive: overrides.positive } : {}),
    ...(overrides.negative ? { negative: overrides.negative } : {}),
    ...(overrides.steps !== undefined ? { steps: String(overrides.steps) } : {}),
    ...(overrides.cfg !== undefined ? { cfg: String(overrides.cfg) } : {}),
    ...(overrides.width !== undefined ? { width: String(overrides.width) } : {}),
    ...(overrides.height !== undefined ? { height: String(overrides.height) } : {}),
    ...(overrides.batchCount !== undefined ? { batchCount: String(overrides.batchCount) } : {}),
    ...(overrides.pipelineMode ? { pipelineMode: overrides.pipelineMode } : {}),
  };
}

export function resolveSessionLoraMix(session?: StudioSession) {
  if (session?.loraMix) {
    return {
      selectedLoras: session.loraMix.selectedLoras,
      autoLoras: session.loraMix.autoLoras,
      removedLoras: session.loraMix.removedLoras ?? [],
    };
  }
  if (session?.carryOver?.loras) {
    return {
      selectedLoras: session.carryOver.loras.map((item) => ({ ...item })),
      autoLoras: session.carryOver.autoLoras ?? true,
      removedLoras: [],
    };
  }
  return { selectedLoras: [], autoLoras: true, removedLoras: [] };
}

function buildPinnedPatch(
  state: StudioState,
  projectId: string | undefined,
  pinned?: ProjectPinnedContext,
): Partial<StudioState> {
  if (projectId === activeProjectIdForSession(state)) return {};
  return {
    composition: pinned?.composition,
    pipelineMode: pinned?.pipelineMode,
    selectedComfyWorkflow: pinned?.workflowId ?? '',
    selectedCheckpoint: pinned?.checkpoint ?? '',
    selectedModelKind: pinned?.modelKind ?? 'checkpoint',
    selectedClip: '',
    selectedVae: '',
    activeWorkflowTopology: null,
  };
}

function activeProjectIdForSession(state: StudioState, sessionId = state.activeSessionId): string | undefined {
  return state.sessions.find((session) => session.id === sessionId)?.projectId ?? state.projects[0]?.id;
}

export interface SessionDraftDefaults {
  draftAttachments: ReferenceAttachment[];
  draftDocuments?: import('@/types/studio').DocumentAttachment[];
  excludedContext: ContextSource[];
  freshMix?: Pick<SettingsSlice, 'selectedLoras' | 'autoLoras'>;
}

export function defaultSessionDraft(
  session: StudioSession | undefined,
  messages: ChatMessage[],
  shots: ShotItem[],
): SessionDraftDefaults {
  if (session?.dailyDrawDate) {
    return { draftAttachments: [], excludedContext: [], freshMix: undefined };
  }
  if (session?.carryOver) {
    const isFirstTurn = !messages.some(
      (message) => message.sessionId === session.id && message.agentRun && !message.isError,
    );
    return {
      draftAttachments: isFirstTurn ? sessionCarryOverAttachments(shots, session.carryOver) : [],
      excludedContext: [],
      freshMix: undefined,
    };
  }
  if (session && sessionHasPriorActivity(session.id, messages, shots)) {
    return { draftAttachments: [], excludedContext: [], freshMix: undefined };
  }
  return {
    draftAttachments: [],
    draftDocuments: [],
    excludedContext: [...NEW_CREATION_EXCLUDED],
    freshMix: { selectedLoras: [], autoLoras: true },
  };
}

function switchComposerDraft(state: StudioState, sessionId: string, defaults: SessionDraftDefaults) {
  const inactiveComposerDrafts = new Map(state.inactiveComposerDrafts);
  // An empty list also records that the user removed inherited references.
  inactiveComposerDrafts.set(state.activeSessionId, {
    freshMix: state.freshMix,
    removedLoras: state.removedLoras,
    composerDraft: state.composerDraft,
    composerOverridesDraft: state.composerOverridesDraft,
    draftAttachments: state.draftAttachments,
    draftDocuments: state.draftDocuments,
    excludedContext: state.excludedContext,
    inheritedCardIds: state.inheritedCardIds,
  });
  const draft = inactiveComposerDrafts.get(sessionId);
  inactiveComposerDrafts.delete(sessionId);
  return {
    autoCreationOpen: false,
    freshMix: draft ? draft.freshMix : defaults.freshMix,
    removedLoras: draft?.removedLoras ?? [],
    composerDraft: draft?.composerDraft ?? '',
    composerOverridesDraft: draft?.composerOverridesDraft ?? {},
    draftAttachments: draft?.draftAttachments.filter((item) =>
      !item.shotId || state.shots.some((shot) => shot.id === item.shotId && (item.revision || shot.status === 'kept'))) ?? defaults.draftAttachments,
    draftDocuments: draft?.draftDocuments ?? [],
    excludedContext: draft?.excludedContext ?? defaults.excludedContext,
    inheritedCardIds: draft?.inheritedCardIds ?? [],
    inactiveComposerDrafts,
  };
}

const inFlightProposalKeys = new Set<string>();

export function isProposalVariantGenerated(
  shots: ShotItem[],
  messageId: string,
  variant: Pick<RecipeProposalVariant, 'id' | 'title'>,
): boolean {
  return shots.some(
    (shot) =>
      shot.messageId === messageId &&
      (shot.proposalId === variant.id || (!shot.proposalId && shot.title === variant.title)),
  );
}

function releaseSessionImages(state: ChatSlice, ids: Set<string>) {
  const stillReferenced = new Set<string>();
  for (const message of state.messages) {
    if (ids.has(message.sessionId)) continue;
    for (const item of message.attachments ?? []) stillReferenced.add(item.id);
    for (const item of message.contextImages ?? []) stillReferenced.add(item.id);
  }
  const release = (item: ReferenceAttachment) => {
    if (stillReferenced.has(item.id)) return;
    if (item.previewUrl.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl);
    evictEncodedAttachment(item.id);
  };
  for (const id of ids) {
    for (const item of state.inactiveComposerDrafts.get(id)?.draftAttachments ?? []) release(item);
  }
  for (const message of state.messages) {
    if (ids.has(message.sessionId)) {
      for (const item of message.attachments ?? []) release(item);
      for (const item of message.contextImages ?? []) release(item);
    }
  }
}

export const createChatSlice: StudioSliceCreator<ChatSlice> = (set, get) => ({
  projects: INITIAL_PROJECTS,
  sessions: INITIAL_SESSIONS,
  activeSessionId: INITIAL_SESSIONS[0].id,
  recipePresets: [],
  draftAttachments: [],
  draftDocuments: [],
  composerDraft: '',
  removedLoras: [],
  freshMix: { selectedLoras: [], autoLoras: true },
  composerOverridesDraft: {},
  inactiveComposerDrafts: new Map(),
  sentAttachmentsByMessage: new Map(),
  agentControllers: new Map(),
  excludedContext: [...NEW_CREATION_EXCLUDED],
  inheritedCardIds: [],
  setExcludedContext: (excludedContext, inheritedCardIds = get().inheritedCardIds) => set((s) => ({
    excludedContext, inheritedCardIds,
    freshMix: excludedContext.includes('loras') ? s.freshMix ?? { selectedLoras: [], autoLoras: true } : undefined,
  })),
  sendMode: 'agent',
  setSendMode: (sendMode) => set({ sendMode, autoCreationOpen: false }),
  messages: [],
  activeWorkflowTopology: null,
  topologyLoading: false,

  createProject: (name, folderPath) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const id = `proj_${crypto.randomUUID()}`;
    const sessId = `sess_${crypto.randomUUID()}`;
    set((s) => ({
      ...buildPinnedPatch(s, id),
      ...switchComposerDraft(s, sessId, {
        draftAttachments: [],
        excludedContext: [...NEW_CREATION_EXCLUDED],
        freshMix: { selectedLoras: [], autoLoras: true },
      }),
      selectedLoras: [],
      autoLoras: true,
      projects: [...s.projects, { id, name: trimmed, expanded: true, folderPath }],
      sessions: [
        {
          id: sessId,
          projectId: id,
          title: '新创作会话',
          updatedLabel: '刚刚',
          updatedAt: Date.now(),
          loraMix: { selectedLoras: [], autoLoras: true, removedLoras: [] },
        },
        ...s.sessions.map((session) =>
          session.id === s.activeSessionId
            ? { ...session, loraMix: { selectedLoras: (s.freshMix ?? s).selectedLoras, autoLoras: (s.freshMix ?? s).autoLoras, removedLoras: s.removedLoras } }
            : session,
        ),
      ],
      activeSessionId: sessId,
      navSection: 'workspace',
      sessionTab: 'chat',
      heroShotId: null,
    }));
    get().showToast(`已创建工作区「${trimmed}」`, 'keep');
  },

  renameProject: (projectId, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    set((s) => ({
      projects: s.projects.map((project) =>
        project.id === projectId ? { ...project, name: trimmed } : project,
      ),
    }));
  },

  setProjectMemory: (projectId, memory) =>
    set((s) => ({
      projects: s.projects.map((project) => project.id === projectId
        ? { ...project, memory: memory.trim() || undefined }
        : project),
    })),

  setProjectArchived: (projectId, archived) => {
    const state = get();
    if (projectId === INITIAL_PROJECTS[0].id) return;
    if (archived && activeProjectIdForSession(state) === projectId) {
      const fallback = state.sessions.find((session) => session.projectId === INITIAL_PROJECTS[0].id);
      if (fallback) state.selectSession(fallback.id);
      else state.createNewSession(INITIAL_PROJECTS[0].id);
    }
    set((s) => ({
      projects: s.projects.map((project) => project.id === projectId ? { ...project, archived } : project),
    }));
  },

  deleteProject: (projectId) => {
    if (projectId === INITIAL_PROJECTS[0].id) return false;
    const before = get();
    const removed = new Set(before.sessions.filter((session) => session.projectId === projectId).map((session) => session.id));
    const running = before.messages.some((message) => removed.has(message.sessionId) &&
      message.toolSteps?.some((step) => step.status === 'running'));
    if (running || before.autoCreationRuns.some((run) => run.projectId === projectId && ['planning', 'running', 'stopping'].includes(run.status)) || before.shots.some((shot) => removed.has(shot.sessionId) && shot.status === 'generating')) {
      before.showToast('请先结束这个项目里的对话或生图任务，再删除项目。', 'warn');
      return false;
    }
    get().setProjectArchived(projectId, true);
    const state = get();
    const inactiveComposerDrafts = new Map(state.inactiveComposerDrafts);
    const sentAttachmentsByMessage = new Map(state.sentAttachmentsByMessage);
    releaseSessionImages(state, removed);
    if (isTauriRuntime()) {
      for (const id of removed) void deleteSessionRefs(id).catch(() => {});
    }
    for (const id of removed) inactiveComposerDrafts.delete(id);
    for (const message of state.messages) {
      if (removed.has(message.sessionId)) sentAttachmentsByMessage.delete(message.id);
    }
    set({
      autoCreationRuns: state.autoCreationRuns.filter((run) => run.projectId !== projectId),
      projects: state.projects.filter((project) => project.id !== projectId),
      sessions: state.sessions.filter((session) => !removed.has(session.id)),
      messages: state.messages.filter((message) => !removed.has(message.sessionId)),
      shots: state.shots.filter((shot) => !removed.has(shot.sessionId)),
      recipePresets: state.recipePresets.filter((preset) => preset.projectId !== projectId),
      avoidRules: state.avoidRules.filter((rule) => rule.project_id !== projectId),
      inactiveComposerDrafts,
      sentAttachmentsByMessage,
    });
    return true;
  },

  toggleProjectExpanded: (projectId) =>
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId ? { ...p, expanded: !p.expanded } : p,
      ),
    })),

  createNewSession: (projectId, dailyDrawDate) => {
    const state = get();
    const targetProj =
      projectId ??
      state.sessions.find((session) => session.id === state.activeSessionId)
        ?.projectId ??
      state.projects[0].id;
    const targetProject = state.projects.find((project) => project.id === targetProj);
    const id = `sess_${crypto.randomUUID()}`;
    const defaults: SessionDraftDefaults = dailyDrawDate
      ? { draftAttachments: [], excludedContext: [], freshMix: undefined }
      : {
          draftAttachments: [],
          excludedContext: [...NEW_CREATION_EXCLUDED],
          freshMix: { selectedLoras: [], autoLoras: true },
        };
    set((s) => ({
      ...buildPinnedPatch(s, targetProj, targetProject?.pinnedContext),
      ...switchComposerDraft(s, id, defaults),
      selectedLoras: [],
      autoLoras: true,
      projects: s.projects.map((project) =>
        project.id === targetProj ? { ...project, expanded: true } : project,
      ),
      sessions: [
        {
          id,
          projectId: targetProj,
          title: dailyDrawDate ? `每日一抽 · ${dailyDrawDate}` : '新创作会话',
          updatedLabel: '刚刚',
          updatedAt: Date.now(),
          dailyDrawDate,
          loraMix: { selectedLoras: [], autoLoras: true, removedLoras: [] },
        },
        ...s.sessions.map((session) =>
          session.id === s.activeSessionId
            ? { ...session, loraMix: { selectedLoras: (s.freshMix ?? s).selectedLoras, autoLoras: (s.freshMix ?? s).autoLoras, removedLoras: s.removedLoras } }
            : session,
        ),
      ],
      activeSessionId: id,
      navSection: 'workspace',
      sessionTab: 'chat',
      heroShotId: null,
    }));
  },

  createCarryOverSession: (sourceSessionId) => {
    const state = get();
    const targetSessionId = sourceSessionId ?? state.activeSessionId;
    const sourceSession = state.sessions.find((session) => session.id === targetSessionId);
    if (!sourceSession) return;
    if (!sessionHasDistillableContent(targetSessionId, state.messages, state.shots)) {
      get().showToast('当前对话还没有可沉淀的聊天或成图内容', 'info');
      return;
    }

    const isSourceActive = targetSessionId === state.activeSessionId;
    const projectId = sourceSession.projectId;
    const project = state.projects.find((item) => item.id === projectId);
    const fallbackPinned = project?.pinnedContext;
    const liveMix = state.freshMix ?? state;

    const carryOver = distillSessionToCarryOver({
      sourceSessionId: targetSessionId,
      sourceSessionTitle: sourceSession.title,
      shots: state.shots,
      messages: state.messages,
      workflowId: isSourceActive
        ? state.selectedComfyWorkflow || fallbackPinned?.workflowId
        : fallbackPinned?.workflowId,
      workflowLabel: isSourceActive
        ? state.activeWorkflowTopology?.title ?? fallbackPinned?.workflowLabel
        : fallbackPinned?.workflowLabel,
      topology: isSourceActive ? state.activeWorkflowTopology : null,
      checkpoint: isSourceActive
        ? state.selectedCheckpoint || fallbackPinned?.checkpoint
        : fallbackPinned?.checkpoint,
      modelKind: isSourceActive && state.selectedCheckpoint
        ? state.selectedModelKind
        : fallbackPinned?.modelKind,
      loras: isSourceActive && liveMix.selectedLoras.length > 0
        ? liveMix.selectedLoras
        : fallbackPinned?.loras,
      autoLoras: isSourceActive ? liveMix.autoLoras : fallbackPinned?.autoLoras,
      composition: isSourceActive ? state.composition : fallbackPinned?.composition,
      pipelineMode: isSourceActive
        ? state.pipelineMode ?? fallbackPinned?.pipelineMode
        : fallbackPinned?.pipelineMode,
      fallbackPinned,
    });

    const newSessionId = `sess_${crypto.randomUUID()}`;
    const draftAttachments = sessionCarryOverAttachments(state.shots, carryOver);
    const referenceCount = draftAttachments.filter((item) => item.shotId).length;
    const enabledLoraCount = carryOver.loras?.filter((lora) => lora.enabled).length ?? 0;
    const carryBullets = [
      carryOver.workflowLabel || carryOver.workflowId
        ? `- **工作流**：\`${carryOver.workflowLabel ?? carryOver.workflowId}\``
        : null,
      carryOver.checkpoint ? `- **底模**：\`${carryOver.checkpoint}\`` : null,
      enabledLoraCount > 0 ? `- **当前 LoRA 组合**：${enabledLoraCount} 项` : null,
      referenceCount > 0 ? `- **参考图**：${referenceCount} 张保留图，可在输入舱中移除或调整用途。` : null,
      `- **出图档位**：${carryOver.composition ? compositionLabel(carryOver.composition) : carryOver.pipelineMode === 'two_stage_hires' ? '双采直出' : '单采快验'}`,
      carryOver.autoSummary ? `- **本轮精华沉淀**：${carryOver.autoSummary}` : null,
    ].filter(Boolean);

    const welcomeId = `msg_carry_${Date.now()}`;
    set((s) => ({
      ...buildPinnedPatch(s, projectId, fallbackPinned),
      ...switchComposerDraft(s, newSessionId, {
        draftAttachments,
        excludedContext: [],
        freshMix: undefined,
      }),
      ...(carryOver.workflowId !== undefined ? { selectedComfyWorkflow: carryOver.workflowId } : {}),
      ...(carryOver.checkpoint !== undefined ? { selectedCheckpoint: carryOver.checkpoint } : {}),
      ...(carryOver.modelKind !== undefined ? { selectedModelKind: carryOver.modelKind } : {}),
      ...(carryOver.loras !== undefined ? {
        selectedLoras: carryOver.loras.map((item) => ({ ...item })),
        autoLoras: isSourceActive ? (s.freshMix ?? s).autoLoras : (carryOver.autoLoras ?? true),
      } : {
        selectedLoras: [],
        autoLoras: true,
      }),
      ...(carryOver.composition !== undefined ? { composition: carryOver.composition ?? undefined } : {}),
      ...(carryOver.pipelineMode !== undefined ? { pipelineMode: carryOver.pipelineMode } : {}),
      ...(!isSourceActive && carryOver.workflowId !== undefined && carryOver.workflowId !== s.selectedComfyWorkflow
        ? { activeWorkflowTopology: null }
        : {}),
      projects: s.projects.map((item) =>
        item.id === projectId
          ? { ...item, expanded: true }
          : item,
      ),
      sessions: [
        {
          id: newSessionId,
          projectId,
          title: '续接创作会话',
          updatedLabel: '刚刚',
          updatedAt: Date.now(),
          carryOver,
          loraMix: {
            selectedLoras: carryOver.loras ? carryOver.loras.map((item) => ({ ...item })) : [],
            autoLoras: isSourceActive ? (s.freshMix ?? s).autoLoras : (carryOver.autoLoras ?? true),
            removedLoras: [],
          },
        },
        ...s.sessions.map((sess) => {
          const withDistilled = sess.id === targetSessionId ? { ...sess, distilledAt: carryOver.distilledAt } : sess;
          return withDistilled.id === s.activeSessionId
            ? { ...withDistilled, loraMix: { selectedLoras: (s.freshMix ?? s).selectedLoras, autoLoras: (s.freshMix ?? s).autoLoras, removedLoras: s.removedLoras } }
            : withDistilled;
        }),
      ],
      activeSessionId: newSessionId,
      navSection: 'workspace',
      sessionTab: 'chat',
      heroShotId: null,
      messages: [
        ...s.messages,
        {
          id: welcomeId,
          sessionId: newSessionId,
          role: 'assistant',
          content: [
            `已为你从「${sourceSession.title}」提炼核心设定并开启延续创作的新对话（原对话历史仍保留在左侧栏）：`,
            ...carryBullets,
            '',
            '输入新构思后，可以先看方案或直接生图。手动固定的 LoRA 会保留，其余由 AI 按画面搭配。',
          ].join('\n'),
          timestamp: formatTimestamp(),
        },
      ],
    }));
    if (!isSourceActive && carryOver.workflowId !== undefined && isTauriRuntime()) {
      void get().refreshActiveWorkflowTopology(true);
    }
    get().showToast(`已沉淀「${sourceSession.title}」并开启延续创作新对话`, 'keep');
  },

  selectSession: (sessionId) =>
    set((state) => {
      const targetSession = state.sessions.find((session) => session.id === sessionId);
      const targetProject = state.projects.find((project) => project.id === targetSession?.projectId);
      const switching = sessionId !== state.activeSessionId;
      const targetMix = switching ? resolveSessionLoraMix(targetSession) : undefined;
      const draftPatch = switching
        ? switchComposerDraft(state, sessionId, defaultSessionDraft(targetSession, state.messages, state.shots))
        : undefined;
      return {
        ...buildPinnedPatch(state, targetSession?.projectId, targetProject?.pinnedContext),
        ...(switching && draftPatch ? {
          ...draftPatch,
          ...(draftPatch.freshMix && targetMix && (targetMix.selectedLoras.length > 0 || !targetMix.autoLoras)
            ? { freshMix: { selectedLoras: targetMix.selectedLoras, autoLoras: targetMix.autoLoras } }
            : {}),
          selectedLoras: targetMix!.selectedLoras,
          autoLoras: targetMix!.autoLoras,
          removedLoras: state.inactiveComposerDrafts.get(sessionId)?.removedLoras ?? targetMix!.removedLoras,
          sessions: state.sessions.map((session) =>
            session.id === state.activeSessionId
              ? { ...session, loraMix: { selectedLoras: (state.freshMix ?? state).selectedLoras, autoLoras: (state.freshMix ?? state).autoLoras, removedLoras: state.removedLoras } }
              : session,
          ),
        } : {}),
        activeSessionId: sessionId,
        navSection: 'workspace',
        sessionTab: 'chat',
        heroShotId:
          state.shots.find((shot) => shot.sessionId === sessionId)?.id ?? null,
      };
    }),

  renameSession: (sessionId, title) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    set((s) => ({
      sessions: s.sessions.map((sess) =>
        sess.id === sessionId ? { ...sess, title: trimmed } : sess,
      ),
    }));
  },

  moveSession: (sessionId, projectId) =>
    set((s) => {
      const previousProjectId = s.sessions.find((session) => session.id === sessionId)?.projectId;
      if (previousProjectId === projectId) return s;
      const moved = new Set(s.shots.filter((shot) => shot.sessionId === sessionId).map((shot) => shot.id));
      const remaining = (id: string, attachments: ReferenceAttachment[]) =>
        attachments.filter((item) => !item.shotId || item.revision || (id !== sessionId && !moved.has(item.shotId)));
      const inactiveComposerDrafts = new Map(s.inactiveComposerDrafts);
      for (const [id, draft] of inactiveComposerDrafts) {
        inactiveComposerDrafts.set(id, { ...draft, draftAttachments: remaining(id, draft.draftAttachments) });
      }
      return {
        inactiveComposerDrafts,
        draftAttachments: remaining(s.activeSessionId, s.draftAttachments),
        ...(s.activeSessionId === sessionId
          ? buildPinnedPatch(s, projectId, s.projects.find((project) => project.id === projectId)?.pinnedContext)
          : {}),
        projects: s.projects.map((project) => {
          if (project.id === projectId) return { ...project, expanded: true };
          const pinned = project.pinnedContext;
          if (project.id !== previousProjectId || !pinned?.referenceShotIds) return project;
          const referenceShotIds = pinned.referenceShotIds.filter((id) => !moved.has(id));
          return { ...project, pinnedContext: { ...pinned, referenceShotIds } };
        }),
        sessions: s.sessions.map((session) => {
          if (session.id === sessionId) {
            return {
              ...session,
              projectId,
              ...(session.carryOver?.referenceShotIds ? {
                carryOver: {
                  ...session.carryOver,
                  referenceShotIds: session.carryOver.referenceShotIds.filter((id) => !moved.has(id)),
                },
              } : {}),
            };
          }
          if (session.carryOver?.referenceShotIds) {
            const filtered = session.carryOver.referenceShotIds.filter((id) => !moved.has(id));
            if (filtered.length !== session.carryOver.referenceShotIds.length) {
              return { ...session, carryOver: { ...session.carryOver, referenceShotIds: filtered } };
            }
          }
          return session;
        }),
      };
    }),

  deleteSession: (sessionId) => {
    const state = get();
    if (state.autoCreationRuns.some((run) => run.sessionId === sessionId && ['planning', 'running', 'stopping'].includes(run.status)) ||
        state.messages.some((message) => message.sessionId === sessionId && message.toolSteps?.some((step) => step.status === 'running')) ||
        state.shots.some((shot) => shot.sessionId === sessionId && shot.status === 'generating')) {
      state.showToast('请先结束这个会话里的对话或生图任务。', 'warn');
      return;
    }
    const remaining = state.sessions.filter((s) => s.id !== sessionId);
    const nextSession = remaining.find((session) => state.projects.some((project) => project.id === session.projectId && !project.archived));
    if (state.activeSessionId === sessionId && !nextSession) {
      get().showToast('至少保留一个会话', 'info');
      return;
    }
    const nextActive = state.activeSessionId === sessionId && nextSession ? nextSession.id : state.activeSessionId;
    if (nextActive !== state.activeSessionId) get().selectSession(nextActive);

    const removedShotIds = new Set(state.shots.filter((shot) => shot.sessionId === sessionId).map((shot) => shot.id));
    releaseSessionImages(get(), new Set([sessionId]));
    if (isTauriRuntime()) {
      void deleteSessionRefs(sessionId).catch(() => {});
    }

    set((s) => {
      const inactiveComposerDrafts = new Map(s.inactiveComposerDrafts);
      inactiveComposerDrafts.delete(sessionId);
      const sentAttachmentsByMessage = new Map(s.sentAttachmentsByMessage);
      for (const message of s.messages) {
        if (message.sessionId === sessionId) sentAttachmentsByMessage.delete(message.id);
      }
      return {
        autoCreationRuns: s.autoCreationRuns.filter((run) => run.sessionId !== sessionId),
        sessions: remaining.map((session) => {
          if (!session.carryOver?.referenceShotIds) return session;
          const filtered = session.carryOver.referenceShotIds.filter((id) => !removedShotIds.has(id));
          if (filtered.length === session.carryOver.referenceShotIds.length) return session;
          return { ...session, carryOver: { ...session.carryOver, referenceShotIds: filtered } };
        }),
        activeSessionId: nextActive,
        inactiveComposerDrafts,
        sentAttachmentsByMessage,
        draftAttachments: s.draftAttachments.filter((attachment) => !attachment.shotId || !removedShotIds.has(attachment.shotId)),
        messages: s.messages.filter((m) => m.sessionId !== sessionId),
        shots: s.shots.filter((shot) => !removedShotIds.has(shot.id)),
      };
    });
  },

  markSessionToolkitLoaded: (sessionId, kit) => {
    const session = get().sessions.find((s) => s.id === sessionId);
    if (!session || session.loadedToolkits?.includes(kit)) return false;
    set((s) => ({
      sessions: s.sessions.map((item) =>
        item.id === sessionId
          ? { ...item, loadedToolkits: [...(item.loadedToolkits ?? []), kit] }
          : item,
      ),
    }));
    return true;
  },

  refreshActiveWorkflowTopology: async (silent = false) => {
    if (!isTauriRuntime()) {
      if (!silent) get().showToast('请在桌面端解析工作流结构', 'warn');
      return null;
    }
    const state = get();
    const projectId = activeProjectIdForSession(state);
    const workflowId = state.selectedComfyWorkflow;
    if (!workflowId && !state.comfyConnected) {
      if (!silent) {
        get().showToast('请先连接本地 ComfyUI 或选择一个工作流，也可直接导入 .json / .png 解析', 'info');
      }
      return null;
    }
    set({ topologyLoading: true });
    try {
      const topology = await inspectWorkflowTopology(
        workflowId
          ? { source: 'workflow_id', endpoint: state.comfyEndpoint, workflow_id: workflowId }
          : { source: 'live_latest', endpoint: state.comfyEndpoint },
      );
      if (activeProjectIdForSession(get()) !== projectId || get().selectedComfyWorkflow !== workflowId || get().comfyEndpoint !== state.comfyEndpoint) return null;
      set((s) => ({
        activeWorkflowTopology: topology,
        projects: projectId
          ? s.projects.map((project) =>
              project.id === projectId
                ? {
                    ...project,
                    pinnedContext: {
                      ...project.pinnedContext,
                      workflowId: workflowId || project.pinnedContext?.workflowId,
                      workflowLabel: topology.title,
                      workflowTopologyDigest: topology.markdownDigest,
                    },
                  }
                : project,
            )
          : s.projects,
      }));
      if (!silent) {
        get().showToast(`已透视工作流「${topology.title}」（${topology.nodeCount} 节点）`, 'keep');
      }
      return topology;
    } catch (error) {
      if (!silent) {
        get().showToast(error instanceof Error ? error.message : String(error), 'warn');
      }
      return null;
    } finally {
      set({ topologyLoading: false });
    }
  },

  inspectWorkflowFromFile: async (name, json) => {
    if (!isTauriRuntime()) {
      get().showToast('请在桌面端导入工作流文件进行解析', 'warn');
      return null;
    }
    const projectId = activeProjectIdForSession(get());
    set({ topologyLoading: true });
    try {
      const topology = await inspectWorkflowTopology({ source: 'raw_json', json, title: name });
      if (activeProjectIdForSession(get()) !== projectId) return null;
      get().showToast(`已透视工作流「${topology.title}」（${topology.nodeCount} 节点）`, 'keep');
      return topology;
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : String(error), 'warn');
      return null;
    } finally {
      set({ topologyLoading: false });
    }
  },

  continueFromShot: (shot) => {
    if (shot.sessionId !== get().activeSessionId) get().selectSession(shot.sessionId);
    const { draftAttachments, excludedContext, showToast } = get();
    const existing = draftAttachments.find((item) => item.shotId === shot.id);
    set({ lightboxShotId: null, navSection: 'workspace', sessionTab: 'chat', sendMode: 'agent' });
    if (!existing && draftAttachments.length === 4) {
      showToast('未带入成图。请先移除一张参考图，再点续改。', 'warn');
      return;
    }
    const reference: ReferenceAttachment = {
      id: `att_revision_${shot.id}`,
      shotId: shot.id,
      revision: true,
      name: shot.title,
      role: existing?.role ?? 'composition',
      previewUrl: shot.imageUrl,
    };
    set({
      heroShotId: shot.id,
      draftAttachments: existing
        ? draftAttachments.map((item) => item === existing ? reference : item)
        : [...draftAttachments, reference],
    });
    if (excludedContext.includes('images')) showToast('本轮已停用参考图，请在上下文中启用后再续改。', 'warn');
  },

  addDraftAttachment: async (file, role = 'input') => {
    const { activeSessionId, draftAttachments } = get();
    if (draftAttachments.length === 4) {
      get().showToast('每轮最多添加 4 张参考图。', 'info');
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    const id = `att_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const item: ReferenceAttachment = {
      id,
      name: file.name,
      previewUrl,
      role,
    };
    set((s) => ({
      draftAttachments: [...s.draftAttachments, item],
    }));
    try {
      const encoded = await encodeReferenceImage(file);
      set((s) => updateSessionDraft(s, activeSessionId, ({ draftAttachments }) => {
        if (draftAttachments.some((att) => att.id === id)) {
          cacheEncodedAttachment(id, encoded);
        }
        return {
          draftAttachments: draftAttachments.map((att) => att.id === id ? { ...att, ...encoded } : att),
        };
      }));
    } catch (error) {
      evictEncodedAttachment(id);
      URL.revokeObjectURL(previewUrl);
      set((s) => updateSessionDraft(s, activeSessionId, ({ draftAttachments }) => ({
        draftAttachments: draftAttachments.filter((att) => att.id !== id),
      })));
      get().showToast(`参考图「${file.name}」编码失败：${String(error)}`, 'warn');
    }
  },

  removeDraftAttachment: (id) => {
    const target = get().draftAttachments.find((a) => a.id === id);
    const referenced = get().messages.some((message) =>
      message.attachments?.some((item) => item.id === id) ||
      message.contextImages?.some((item) => item.id === id),
    );
    if (target && !referenced) {
      if (target.previewUrl.startsWith('blob:')) URL.revokeObjectURL(target.previewUrl);
      evictEncodedAttachment(id);
    }
    set((s) => ({
      draftAttachments: s.draftAttachments.filter((a) => a.id !== id),
    }));
  },

  setDraftAttachmentRole: (id, role) => set((s) => ({
    draftAttachments: s.draftAttachments.map((item) => item.id === id ? { ...item, role } : item),
  })),

  addDraftDocument: async (file, options) => {
    const { activeSessionId, draftDocuments } = get();
    if (!options?.replace && draftDocuments.length >= MAX_DRAFT_DOCUMENTS) {
      get().showToast(`每轮最多添加 ${MAX_DRAFT_DOCUMENTS} 个文档附件。`, 'info');
      return null;
    }
    try {
      const doc = await readDocumentAttachment(file);
      set((s) => updateSessionDraft(s, activeSessionId, (draft) => ({
        draftDocuments: options?.replace ? [doc] : [...draft.draftDocuments, doc],
      })));
      return doc;
    } catch (error) {
      get().showToast(`读取文件「${file.name}」失败：${error instanceof Error ? error.message : String(error)}`, 'warn');
      return null;
    }
  },

  removeDraftDocument: (id) =>
    set((s) => ({
      draftDocuments: s.draftDocuments.filter((doc) => doc.id !== id),
    })),

  clearDraftDocuments: () => set({ draftDocuments: [] }),

  setComposerDraft: (composerDraft) => set({ composerDraft }),

  appendComposerDraft: (snippet) =>
    set((s) => {
      const current = s.composerDraft;
      const needsSpace = current.length > 0 && !/\s$/.test(current);
      return {
        composerDraft: `${current}${needsSpace ? ' ' : ''}${snippet}`,
      };
    }),

  setComposerOverridesDraft: (composerOverridesDraft) => set({ composerOverridesDraft }),

  restoreMessageToComposer: (messageId) => {
    const state = get();
    const message = state.messages.find((item) => item.id === messageId);
    if (!message?.retryDraft) return;
    const sent = state.sentAttachmentsByMessage.get(messageId) ?? [];
    const restored = sent.filter((item) => message.retryDraft?.images?.some((image) => image.id === item.id));
    const existingIds = new Set(state.draftAttachments.map((item) => item.id));
    const attachments = restored.filter((item) => !existingIds.has(item.id));
    if (state.draftAttachments.length + attachments.length > 4) {
      state.showToast('输入舱最多保留 4 张参考图，请先移除一张再恢复。', 'info');
      return;
    }
    const existingDocIds = new Set(state.draftDocuments.map((doc) => doc.id));
    const restoredDocs = (message.retryDraft.documents ?? []).filter((doc) => !existingDocIds.has(doc.id));
    set({
      navSection: 'workspace',
      sessionTab: 'chat',
      composerDraft: message.retryDraft.prompt,
      composerOverridesDraft: overridesToDraft(message.retryDraft.generationOverrides),
      draftAttachments: [...state.draftAttachments, ...attachments],
      draftDocuments: [...state.draftDocuments, ...restoredDocs].slice(0, MAX_DRAFT_DOCUMENTS),
    });
    state.showToast(
      attachments.length || restoredDocs.length ? '已恢复原输入和附件到输入框' : '已恢复原输入到输入框',
      'info',
    );
  },

  retryFailedMessage: (messageId) => {
    const state = get();
    const message = state.messages.find((item) => item.id === messageId);
    if (!message?.retryDraft) return;
    const { prompt, images, documents, ...options } = message.retryDraft;
    const sent = state.sentAttachmentsByMessage.get(messageId) ?? [];
    const retryAttachments: ReferenceAttachment[] = [];
    for (const { id, role } of images ?? []) {
      const original = sent.find((item) => item.id === id) ?? state.draftAttachments.find((item) => item.id === id);
      if (!original || state.excludedContext.includes(imageSource(original))) {
        state.showToast('原参考图已移除或本轮停用。请恢复输入，确认参考图后再发送。', 'warn');
        return;
      }
      retryAttachments.push({ ...original, role });
    }
    const result = state.sendChatPrompt(prompt, {
      ...options,
      retryAttachments,
      retryDocuments: documents,
      retryContextImages: message.contextImages ?? [],
    });
    if (result !== false) set((s) => {
      const sentAttachmentsByMessage = new Map(s.sentAttachmentsByMessage);
      sentAttachmentsByMessage.delete(messageId);
      return { sentAttachmentsByMessage };
    });
  },

  abortAgentTurn: () => {
    const state = get();
    state.agentControllers.get(state.activeSessionId)?.abort();
  },

  updateRecipeField: (messageId, key, value) =>
    set((s) => ({
      messages: s.messages.map((m) =>
        m.id === messageId && m.recipe
          ? { ...m, recipe: { ...m.recipe, [key]: value, ...((key === 'width' || key === 'height') && { finalSize: true }) } }
          : m,
      ),
    })),

  rerunFromRecipe: (messageId) => {
    const state = get();
    const msg = state.messages.find((m) => m.id === messageId);
    if (!msg?.recipe) {
      get().showToast('未找到对应的白盒配方', 'warn');
      return;
    }
    const sourceShot = state.shots.find((shot) => shot.messageId === messageId && shot.output);
    void state
      .generateFromRecipe(
        msg.recipe,
        `${msg.recipe.profileLabel} 重跑`,
        messageId,
        sourceShot?.id,
      )
      .then((queued) => {
        if ('promptId' in queued)
          get().showToast('已按修改后的白盒配方提交 ComfyUI 重跑', 'keep');
      });
  },

  runProposalVariant: async (messageId, variant, signal): Promise<GenerationResult> => {
    const state = get();
    if (!isTauriRuntime()) {
      const error = '提交本地 ComfyUI 生图需在 Tauri 桌面端运行';
      get().showToast(error, 'warn');
      return { error };
    }
    if (!state.comfyConnected) {
      const error = '本地 ComfyUI 尚未连接，请先执行 /comfy start 启动服务';
      get().showToast(error, 'warn');
      return { error };
    }

    try {
      if (variant.workflowId && state.selectedComfyWorkflow !== variant.workflowId) {
        throw new Error('已切换工作流。请切回此方案的工作流，或为当前工作流生成新方案。');
      }
      if (isCustomWorkflow(state.selectedComfyWorkflow)) {
        const options = { endpoint: state.comfyEndpoint, sourceRevision: variant.sourceRevision };
        const current = await prepareCustomWorkflow(state.selectedComfyWorkflow, {}, options);
        const bindings = current.customWorkflow?.bindings;
        if (!bindings?.positive) throw new Error('请先到「底模方言与工作流」导入该流程并确认正向提示词的节点绑定。');
        const changes: WorkflowChanges = { positive: variant.positive };
        if (current.template && bindings.seed) changes.seed = String(randomSeed());
        if (bindings.character && variant.character !== undefined) changes.character = variant.character;
        if (bindings.style && variant.style !== undefined) changes.style = variant.style;
        if (bindings.negative) changes.negative = variant.supportsNegative === false ? '' : variant.negative;
        if (bindings.steps) changes.steps = variant.steps;
        if (bindings.cfg) changes.cfg = variant.cfg;
        if (bindings.width) changes.width = variant.width;
        if (bindings.height) changes.height = variant.height;
        const prepared = await prepareCustomWorkflow(state.selectedComfyWorkflow, changes, {
          ...options,
          sourceRevision: current.sourceRevision,
          pipelineMode: current.canChangePipeline ? variant.pipelineMode : undefined,
          hiresScale: variant.hiresScale,
          hiresDenoise: variant.hiresDenoise,
          loras: current.canEditLoras && current.sourceRevision ? variant.loras : undefined,
        });
        const customRecipe: RecipeData = {
          ...prepared,
          dialect: variant.compiled?.dialect ?? prepared.dialect,
          supportsNegative: variant.supportsNegative ?? prepared.supportsNegative,
          finalSize: variant.finalSize,
          composition: variant.composition,
          injectedTriggers: variant.injectedTriggers,
          id: `rec_${crypto.randomUUID()}`,
        };
        signal?.throwIfAborted();
        const queued = await get().generateFromRecipe(
          customRecipe,
          variant.title,
          messageId,
          undefined,
          true,
          undefined,
          undefined,
          variant.id,
        );
        if ('promptId' in queued) {
          get().showToast(`已提交提案「${variant.title}」`, 'keep');
        }
        return queued;
      }

      const ctx = createWorkflowContext({ ...state, selectedLoras: [], autoLoras: true, removedLoras: [] }, get, set, undefined, () => {}, true);
      const enabledLoras = variant.loras.filter((lora) => lora.enabled);
      const target = await ctx.resolveTarget({
        modelId: variant.modelId,
        workflowId: variant.resolvedWorkflowId,
        loras: enabledLoras.map((lora) => ({ filename: lora.filename, weight: lora.weight })),
      });
      if (variant.modelId && variant.modelId !== `${target.modelKind}::${target.checkpoint}`)
        throw new Error('底模已经改变，请重新设计方案。');
      let profile = variant.compiled;
      let { positive, negative = '', supportsNegative } = variant;
      if (!profile) {
        const compiled = await compileModelRecipe({ ...ctx.modelRequest(target.checkpoint, target.modelKind), positive, negative });
        profile = { profileLabel: compiled.profile.display_name, dialect: compiled.profile.prompt_style };
        supportsNegative = compiled.profile.supports_negative;
        ({ positive, negative } = compiled.prompt);
      }
      const recipe: RecipeData = {
        id: `rec_${crypto.randomUUID()}`,
        ...profile,
        supportsNegative: target.workflow.supports_negative && supportsNegative,
        injectedTriggers: variant.injectedTriggers,
        checkpoint: target.checkpoint,
        modelKind: target.modelKind,
        clipName: target.workflow.assets.text_encoders.length === 1 ? target.workflow.assets.text_encoders[0] : undefined,
        vaeName: target.workflow.assets.vaes.length === 1 ? target.workflow.assets.vaes[0] : undefined,
        sampler: target.workflow.sampler,
        scheduler: target.workflow.scheduler,
        steps: variant.steps,
        cfg: variant.cfg,
        finalSize: variant.finalSize,
        width: variant.width,
        height: variant.height,
        loraName: target.filename ?? '无',
        loraWeight: target.weight,
        loras: variant.loras,
        workflowName: target.workflowId,
        replacedFromCheckpoint: target.replacementReason ? target.workflow.checkpoint : undefined,
        checkpointReplacementReason: target.replacementReason,
        workflowJson: target.workflow.workflow_json,
        seed: randomSeed(),
        composition: variant.composition,
        pipelineMode: variant.pipelineMode,
        hiresScale: variant.hiresScale,
        hiresDenoise: variant.hiresDenoise,
        positive,
        negative: target.workflow.supports_negative ? negative : '',
      };

      signal?.throwIfAborted();
      const queued = await get().generateFromRecipe(recipe, variant.title, messageId, undefined, true, undefined, undefined, variant.id);
      if ('error' in queued) return queued;
      for (let i = 1; i < (variant.batchCount ?? 1); i++) {
        signal?.throwIfAborted();
        const result = await get().generateFromRecipe({
          ...recipe, id: `rec_${crypto.randomUUID()}`, seed: randomSeed(),
        }, variant.title, messageId, undefined, true, undefined, undefined, variant.id);
        if ('error' in result) throw new Error(`已提交 ${i} 张，后续提交失败：${result.error}`);
      }
      get().showToast(`已提交提案「${variant.title}」`, 'keep');
      return queued;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      get().showToast(`提交提案「${variant.title}」失败：${msg}`, 'warn');
      return { error: msg };
    }
  },

  runAllProposalVariants: async (messageId, variants) => {
    const pending = variants.filter((variant) => {
      const key = `${messageId}:${variant.id}`;
      return !inFlightProposalKeys.has(key) && !isProposalVariantGenerated(get().shots, messageId, variant);
    });
    const skipped = variants.length - pending.length;
    if (pending.length === 0) {
      get().showToast('这组方案均已生成，无需重复试跑', 'info');
      return;
    }
    let submitted = 0;
    for (const variant of pending) {
      const key = `${messageId}:${variant.id}`;
      inFlightProposalKeys.add(key);
      try {
        const result = await get().runProposalVariant(messageId, variant);
        if ('error' in result) break;
        submitted += 1;
      } finally {
        inFlightProposalKeys.delete(key);
      }
    }
    if (skipped > 0 && submitted > 0) {
      get().showToast(`已提交其余 ${submitted} 版方案（已跳过 ${skipped} 版已生成方案）`, 'keep');
    } else if (submitted > 1) {
      get().showToast(`已将 ${submitted} 版方案全部提交队列，生成完成后可点大图「对比」并排查看`, 'keep');
    }
  },

  saveRecipePreset: (messageId, name) => {
    const state = get();
    const message = state.messages.find((item) => item.id === messageId);
    const session = state.sessions.find((item) => item.id === message?.sessionId);
    if (message?.recipe && session) state.addRecipePreset(session.projectId, message.recipe, name);
  },

  addRecipePreset: (projectId, recipe, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const state = get();
    set({
      recipePresets: [
        {
          id: crypto.randomUUID(),
          projectId,
          name: trimmed,
          recipe,
        },
        ...state.recipePresets,
      ],
    });
    get().showToast('已存为项目配方预设', 'keep');
  },

  loadRecipePreset: (id) => {
    const state = get();
    const session = state.sessions.find(
      (item) => item.id === state.activeSessionId,
    );
    const preset = state.recipePresets.find((item) => item.id === id);
    if (!session || !preset || session.projectId !== preset.projectId) return;
    const token = crypto.randomUUID();
    set({
      sessionTab: 'chat',
      messages: [
        ...state.messages,
        {
          id: `msg_preset_${token}`,
          sessionId: session.id,
          role: 'assistant',
          content: `已载入配方预设「${preset.name}」。`,
          recipe: { ...preset.recipe, id: `rec_${token}` },
          timestamp: formatTimestamp(),
        },
      ],
    });
  },

  removeRecipePreset: (id) =>
    set((state) => ({
      recipePresets: state.recipePresets.filter((preset) => preset.id !== id),
    })),

  syncWorkflowToRecipe: async (file) => {
    if (!isTauriRuntime()) {
      get().showToast('请在桌面端同步 ComfyUI 工作流', 'warn');
      return;
    }
    const state = get();
    const sessionId = state.activeSessionId;
    try {
      const graph = file
        ? await importComfyWorkflow(await file.text())
        : await syncLatestComfyWorkflow(state.comfyEndpoint);
      const { profile } = await compileModelRecipe({
        model: graph.checkpoint,
        model_kind: graph.model_kind,
        install_path: state.comfyInstallPath,
        profile_override:
          state.activeProfileId === 'auto' ? null : state.activeProfileId,
        positive: '',
        negative: '',
      });
      if (!get().sessions.some((session) => session.id === sessionId)) return;
      const id = crypto.randomUUID();
      const recipe: RecipeData = {
        id: `rec_${id}`,
        profileLabel: profile.display_name,
        dialect: profile.prompt_style,
        supportsNegative: graph.supports_negative && profile.supports_negative,
        checkpoint: graph.checkpoint,
        modelKind: graph.model_kind,
        clipName: graph.assets.text_encoders.length === 1 ? graph.assets.text_encoders[0] : undefined,
        vaeName: graph.assets.vaes.length === 1 ? graph.assets.vaes[0] : undefined,
        positive: graph.positive,
        negative: graph.negative,
        width: graph.width,
        height: graph.height,
        steps: graph.steps,
        cfg: graph.cfg,
        sampler: graph.sampler,
        scheduler: graph.scheduler,
        seed: graph.seed,
        loraName: graph.lora_name ?? '无',
        loraWeight: graph.lora_weight ?? 0,
        loras: graph.loras,
        workflowJson: graph.workflow_json,
      };
      set((s) => ({
        ...(s.activeSessionId === sessionId
          ? { navSection: 'workspace', sessionTab: 'chat' }
          : {}),
        messages: [
          ...s.messages,
          {
            id: `msg_a_${id}`,
            sessionId,
            role: 'assistant',
            content: file
              ? `已导入工作流 ${file.name}。`
              : '已从 ComfyUI 同步最近完成的工作流。',
            recipe,
            timestamp: formatTimestamp(),
          },
        ],
      }));
    } catch (error) {
      get().showToast(
        error instanceof Error ? error.message : String(error),
        'warn',
      );
    }
  },

  sendImagePrompt: (request, sessionId = get().activeSessionId) => {
    runSendImagePrompt(request, sessionId, set);
  },

  generateFirstImage: async () => {
    const result = await get().sendChatPrompt(
      '/gen 1girl, white long hair, blue sailor collar, white lily hair ornament, purple eyes, seaside, blue sky, soft daylight',
      { firstImage: true },
    );
    return result || { error: '示例首图未提交，请在桌面端重试。' };
  },

  drawDailyImage: () => {
    const state = get();
    if (!isTauriRuntime()) {
      state.showToast('请在 Ekaki 桌面端使用每日一抽', 'info');
      return;
    }
    const date = localDrawDate();
    const daily = dailyDrawState(state, date);
    if (daily.sessionId) state.selectSession(daily.sessionId);
    if (daily.status === 'complete') {
      state.setOutputFilter('all');
      state.setSessionTab('gallery');
      set({ heroShotId: daily.shotId });
      return;
    }
    if (daily.status === 'running') return;
    if (!isLoopbackEndpoint(state.comfyEndpoint)) {
      state.showToast('每日一抽需要本机 ComfyUI，请检查设置中的连接地址', 'warn');
      return;
    }
    if (!daily.sessionId) state.createNewSession(undefined, date);
    void state.sendChatPrompt('每日一抽', { dailyDate: date });
  },

  sendChatPrompt: (text, options) => runSendChatPrompt(text, options, get, set),
});
