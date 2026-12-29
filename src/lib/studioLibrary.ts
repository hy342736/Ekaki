import { buildMediaUrl, invokeDesktop as invoke } from '@/lib/desktop-ipc';
import { agentPermissionModes } from '@/lib/agentPermissions';
import { buildShotImageUrl } from '@/lib/comfyOutput';
import { buildS11MockFixtures } from '@/lib/mocks/s11';
import {
  getNetworkSettings,
  getPreferences,
  getSetupState,
  listAvoidRules,
  saveNetworkSettings,
  setSetupState,
} from '@/lib/s1Api';
import { isTauriRuntime } from '@/lib/tauri-ipc';
import { PERSISTED_DOC_PREVIEW_CHARS } from '@/lib/documentAttachments';
import { defaultSessionDraft, resolveSessionLoraMix } from '@/stores/chat';
import { useStudioStore } from '@/stores/studioStore';
import type { AutoCreationRun } from '@/types/autoCreation';
import type { ChatMessage, RecipeData, RecipePreset, ShotItem } from '@/types/studio';

type State = ReturnType<typeof useStudioStore.getState>;
type SavedShot = Omit<ShotItem, 'imageUrl' | 'cancelRequested' | 'samplingStep' | 'totalSteps' | 'status' | 'output'> & {
  status: Exclude<ShotItem['status'], 'generating'>;
  output: NonNullable<ShotItem['output']>;
};
type PendingComfyShot = Omit<SavedShot, 'status' | 'output' | 'comfyEndpoint' | 'promptId'> & {
  promptId: string;
  comfyEndpoint: string;
};

function preferences(state: State) {
  return {
    activeProfileId: state.activeProfileId,
    visualProfile: state.visualProfile,
    visualProfileUpdatedAt: state.visualProfileUpdatedAt,
    visualProfileRatedCount: state.visualProfileRatedCount,
    ratingSeqCounter: state.ratingSeqCounter,
    aestheticGenome: state.aestheticGenome,
    aestheticGenomeHistory: state.aestheticGenomeHistory,
    outputView: state.outputView,
    comfyEndpoint: state.comfyEndpoint,
    comfyInstallPath: state.comfyInstallPath,
    selectedComfyWorkflow: state.selectedComfyWorkflow,
    llmReasoning: state.llmReasoning,
    agentPermissionMode: state.agentPermissionMode,
    pipelineMode: state.pipelineMode,
  };
}

function sanitizePersistedAttachments(items?: ChatMessage['attachments']) {
  if (!items?.length) return undefined;
  return items.map(({ id, name, role, shotId, revision, persistedRefPath }) => ({
    id,
    name,
    role,
    previewUrl: '',
    ...(shotId !== undefined && { shotId }),
    ...(revision !== undefined && { revision }),
    ...(persistedRefPath !== undefined && { persistedRefPath }),
  }));
}

function hydratePersistedAttachments(
  items: ChatMessage['attachments'] | undefined,
  shotUrlById: Map<string, string>,
) {
  if (!items?.length) return undefined;
  return items.map((att) => ({
    ...att,
    previewUrl: att.persistedRefPath
      ? buildMediaUrl('session-ref', att.persistedRefPath)
      : att.shotId
        ? shotUrlById.get(att.shotId) ?? ''
        : '',
  }));
}

function sanitizePersistedDocuments(items?: ChatMessage['documents']) {
  if (!items?.length) return undefined;
  return items.map((doc) => {
    const cap = doc.localPath && doc.content.length > PERSISTED_DOC_PREVIEW_CHARS
      ? 4_000
      : PERSISTED_DOC_PREVIEW_CHARS;
    if (doc.content.length <= cap) return doc;
    return {
      ...doc,
      content: doc.content.slice(0, cap),
      truncated: true,
    };
  });
}

function snapshot(state: State, galleryUnchanged: boolean) {
  const gallery = galleryUnchanged ? undefined : state.shots.flatMap((shot): SavedShot[] => {
    const { imageUrl, cancelRequested, samplingStep, totalSteps, status, output, ...metadata } = shot;
    return status === 'generating' || !output ? [] : [{ ...metadata, status, output }];
  });
  const pendingComfy = state.shots.flatMap((shot): PendingComfyShot[] => {
    const { imageUrl, cancelRequested, samplingStep, totalSteps, status, output, promptId, comfyEndpoint, ...metadata } = shot;
    return status === 'generating' && promptId && comfyEndpoint ? [{ ...metadata, promptId, comfyEndpoint }] : [];
  });
  return {
    projects: state.projects,
    sessions: state.sessions,
    activeSessionId: state.activeSessionId,
    preferences: preferences(state),
    messages: state.messages.map(({ attachments, documents, contextImages, recipe, recipeExpanded, shotIds, ...message }) => {
      const persistedAttachments = sanitizePersistedAttachments(attachments);
      const persistedDocuments = sanitizePersistedDocuments(documents);
      const persistedContextImages = sanitizePersistedAttachments(contextImages);
      return {
        ...message,
        ...(persistedAttachments && { attachments: persistedAttachments }),
        ...(persistedDocuments && { documents: persistedDocuments }),
        ...(persistedContextImages && { contextImages: persistedContextImages }),
      };
    }),
    recipes: state.messages.flatMap((message) => message.recipe ? [{
      id: message.id,
      sessionId: message.sessionId,
      recipe: message.recipe,
      timestamp: message.timestamp,
      recipeExpanded: message.recipeExpanded,
    }] : []),
    gallery,
    pendingComfy,
    recipePresets: state.recipePresets,
    autoCreationRuns: state.autoCreationRuns,
    tasteMemories: state.tasteMemories,
  };
}

type StudioLibrary = Omit<ReturnType<typeof snapshot>, 'gallery' | 'messages' | 'pendingComfy' | 'recipePresets' | 'autoCreationRuns' | 'tasteMemories'> & {
  preferences: Omit<ReturnType<typeof preferences>, 'agentPermissionMode' | 'pipelineMode'> & {
    agentPermissionMode?: State['agentPermissionMode'];
    pipelineMode?: State['pipelineMode'];
    setupDismissed?: boolean;
    proxyUrl?: string;
    proxyEnabled?: boolean;
    preferredStyle?: string;
    negativeMemory?: string;
  };
  gallery?: SavedShot[];
  messages?: ReturnType<typeof snapshot>['messages'];
  pendingComfy?: PendingComfyShot[];
  recipePresets?: RecipePreset[];
  autoCreationRuns?: AutoCreationRun[];
  tasteMemories?: State['tasteMemories'];
};
let initialization: Promise<void> | undefined;
let activeFlush: (() => Promise<void>) | null = null;

export async function flushStudioLibrarySave(): Promise<void> {
  if (activeFlush) {
    await activeFlush();
  }
}

export function initializeStudioLibrary(): Promise<void> {
  return initialization ??= (async () => {
    if (!isTauriRuntime()) {
      const [setup, network, avoidRules, userPreferences] = await Promise.all([
        getSetupState().catch(() => ({ completed: false, skipped: false })),
        getNetworkSettings().catch(() => ({ proxy_enabled: false, proxy_url: null })),
        listAvoidRules(null).catch(() => []),
        getPreferences().catch(() => useStudioStore.getState().userPreferences),
      ]);
      const params =
        typeof window !== 'undefined'
          ? new URLSearchParams(window.location.search)
          : null;
      const mockS11 = params?.get('mockGallery') === 's11';
      const fixtures = mockS11 ? buildS11MockFixtures() : null;
      useStudioStore.setState({
        setupState: setup,
        networkSettings: network,
        avoidRules,
        userPreferences,
        ...(fixtures
          ? {
              messages: fixtures.messages,
              shots: fixtures.shots,
              heroShotId: fixtures.shots[0]?.id ?? null,
            }
          : {}),
      });
      return;
    }
    const retainedLegacy: Pick<StudioLibrary['preferences'], 'setupDismissed' | 'proxyUrl' | 'proxyEnabled'> = {};
    try {
      const library = await invoke<StudioLibrary | null>('load_studio_library');
      const [loadedSetup, loadedNetwork] = await Promise.allSettled([
        getSetupState(),
        getNetworkSettings(),
      ]);
      const current = useStudioStore.getState();
      let setup = loadedSetup.status === 'fulfilled' ? loadedSetup.value : current.setupState;
      let network = loadedNetwork.status === 'fulfilled' ? loadedNetwork.value : current.networkSettings;
      for (const result of [loadedSetup, loadedNetwork]) {
        if (result.status === 'rejected') current.showToast(`读取本地设置失败：${String(result.reason)}`, 'warn');
      }
      const [avoidRules, userPreferences] = await Promise.all([
        listAvoidRules(null).catch((error) => {
          current.showToast(`读取雷区失败：${String(error)}`, 'warn');
          return current.avoidRules;
        }),
        getPreferences().catch((error) => {
          current.showToast(`读取偏好失败：${String(error)}`, 'warn');
          return current.userPreferences;
        }),
      ]);
      if (library) {
        if (loadedSetup.status === 'rejected') {
          retainedLegacy.setupDismissed = library.preferences.setupDismissed;
        } else if (library.preferences.setupDismissed && !setup.completed && !setup.skipped) {
          const skipped = { completed: false, skipped: true };
          try {
            await setSetupState(skipped);
            setup = skipped;
          } catch (error) {
            retainedLegacy.setupDismissed = true;
            useStudioStore.getState().showToast(`迁移体检状态失败：${String(error)}`, 'warn');
          }
        }
        if (loadedNetwork.status === 'rejected') {
          retainedLegacy.proxyEnabled = library.preferences.proxyEnabled;
          retainedLegacy.proxyUrl = library.preferences.proxyUrl;
        } else if (
          !network.proxy_enabled &&
          !network.proxy_url &&
          (library.preferences.proxyEnabled || library.preferences.proxyUrl)
        ) {
          try {
            network = await saveNetworkSettings({
              proxy_enabled: Boolean(library.preferences.proxyEnabled),
              proxy_url: library.preferences.proxyUrl ?? null,
            });
          } catch (error) {
            retainedLegacy.proxyEnabled = library.preferences.proxyEnabled;
            retainedLegacy.proxyUrl = library.preferences.proxyUrl;
            useStudioStore.getState().showToast(`迁移旧代理失败，请检查网络设置：${String(error)}`, 'warn');
          }
        }
        const {
          setupDismissed: _legacySetupDismissed,
          proxyUrl: _legacyProxyUrl,
          proxyEnabled: _legacyProxyEnabled,
          preferredStyle: _legacyPreferredStyle,
          negativeMemory: _legacyNegativeMemory,
          agentPermissionMode,
          pipelineMode,
          ...restPrefs
        } = library.preferences;
        void _legacySetupDismissed;
        void _legacyProxyUrl;
        void _legacyProxyEnabled;
        void _legacyPreferredStyle;
        void _legacyNegativeMemory;
        const pending = library.pendingComfy ?? [];
        const shots: ShotItem[] = [
          ...pending.map((shot): ShotItem => ({ ...shot, status: 'generating', imageUrl: '', totalSteps: shot.recipe?.steps })),
          ...(library.gallery ?? []).map((shot): ShotItem => ({
            ...shot,
            imageUrl: buildShotImageUrl(shot.output, shot.comfyEndpoint),
          })),
        ];
        const pendingMessages = new Set(pending.map((shot) => shot.messageId));
        const recipes = new Map(library.recipes.map(({ id, recipe, recipeExpanded }) => [id, { recipe, recipeExpanded }]));
        const savedMessages = library.messages ?? library.recipes.map(({ id, sessionId, timestamp }): ChatMessage => ({
          id, sessionId, timestamp,
          role: 'assistant',
          content: '已保存的配方',
        }));
        const shotsByMessage = new Map<string, string[]>();
        for (const shot of [...shots].reverse()) {
          if (!shot.messageId) continue;
          const ids = shotsByMessage.get(shot.messageId) ?? [];
          ids.push(shot.id);
          shotsByMessage.set(shot.messageId, ids);
        }
        const savedRuns = library.autoCreationRuns ?? [];
        const interruptedPlanning = new Map(savedRuns.filter((run) => run.status === 'planning')
          .map((run) => [run.messageId, '应用重启时计划拆解尚未完成，请重新创建任务。']));
        const shotUrlById = new Map(shots.map((shot) => [shot.id, shot.imageUrl]));
        const messages: ChatMessage[] = savedMessages.map((message) => {
          const interruptedPlanMessage = interruptedPlanning.get(message.id);
          const interrupted = message.toolSteps?.some((step) => step.status === 'running' &&
            !(step.name === 'queue_txt2img' && pendingMessages.has(message.id)));
          const hydratedAttachments = hydratePersistedAttachments(message.attachments, shotUrlById);
          const hydratedContextImages = hydratePersistedAttachments(message.contextImages, shotUrlById);
          return {
            ...message,
            ...(hydratedAttachments && { attachments: hydratedAttachments }),
            ...(hydratedContextImages && { contextImages: hydratedContextImages }),
            ...recipes.get(message.id),
            shotIds: shotsByMessage.get(message.id),
            ...(interruptedPlanMessage && { isError: true }),
            content: interruptedPlanMessage ?? (message.role === 'assistant' && message.content === '正在等待 Pi Agent 回复。'
              ? '正在等待 Ekaki 回复。'
              : message.content),
            toolSteps: message.toolSteps?.map((step) => {
              const label = step.name === 'pi_agent' ? 'Ekaki' : step.label;
              return step.status === 'running' &&
                !(step.name === 'queue_txt2img' && pendingMessages.has(message.id))
                ? { ...step, label, status: 'error', detail: '关闭 Ekaki 时未记录到此步骤的结果。' }
                : { ...step, label };
            }),
            ...(interrupted ? {
              isError: message.isError || !pendingMessages.has(message.id),
            } : {}),
          };
        });
        const activeSession = library.sessions.find((session) => session.id === library.activeSessionId);
        const pinned = library.projects.find((project) => project.id === activeSession?.projectId)?.pinnedContext;
        const effectivePinned = activeSession?.carryOver ?? pinned;
        const sessionMix = resolveSessionLoraMix(activeSession);
        const draftDefaults = defaultSessionDraft(activeSession, messages, shots);
        useStudioStore.setState({
          projects: library.projects,
          sessions: library.sessions,
          activeSessionId: library.activeSessionId,
          ...restPrefs,
          selectedComfyWorkflow: effectivePinned?.workflowId ?? restPrefs.selectedComfyWorkflow,
          selectedCheckpoint: effectivePinned?.checkpoint ?? '',
          selectedModelKind: effectivePinned?.modelKind ?? 'checkpoint',
          selectedLoras: sessionMix.selectedLoras,
          autoLoras: sessionMix.autoLoras,
          removedLoras: sessionMix.removedLoras,
          ratingSeqCounter: restPrefs.ratingSeqCounter ?? 0,
          aestheticGenome: restPrefs.aestheticGenome,
          aestheticGenomeHistory: restPrefs.aestheticGenomeHistory ?? [],
          agentPermissionMode: agentPermissionMode && agentPermissionModes.includes(agentPermissionMode)
            ? agentPermissionMode : 'ask',
          composition: effectivePinned?.composition,
          pipelineMode: effectivePinned?.pipelineMode ?? pipelineMode,
          navSection: 'workspace',
          setupState: setup,
          networkSettings: network,
          avoidRules,
          userPreferences,
          shots,
          messages,
          draftAttachments: draftDefaults.draftAttachments,
          excludedContext: draftDefaults.excludedContext,
          freshMix: draftDefaults.freshMix,
          recipePresets: library.recipePresets ?? [],
          tasteMemories: library.tasteMemories ?? [],
          heroShotId: shots.find((shot) => shot.sessionId === library.activeSessionId)?.id ?? null,
        });
        useStudioStore.getState().restoreAutoCreationRuns(savedRuns);
      } else {
        const current = useStudioStore.getState();
        const activeSession = current.sessions.find((session) => session.id === current.activeSessionId);
        const draftDefaults = defaultSessionDraft(activeSession, current.messages, current.shots);
        useStudioStore.setState({
          navSection: 'workspace',
          setupState: setup,
          networkSettings: network,
          avoidRules,
          userPreferences,
          draftAttachments: draftDefaults.draftAttachments,
          excludedContext: draftDefaults.excludedContext,
          freshMix: draftDefaults.freshMix,
        });
      }
    } catch (error) {
      useStudioStore.getState().showToast(`读取工作区失败：${String(error)}`, 'warn');
      return;
    }

    let savedShots = useStudioStore.getState().shots;
    const sameGallery = (a: ShotItem[], b: ShotItem[]) => a === b || a.length === b.length &&
      a.every((item, i) => item === b[i] || (item.status === 'generating' && b[i].status === 'generating' &&
        item.id === b[i].id && item.promptId === b[i].promptId && item.recipe === b[i].recipe));
    let pending: State | undefined;
    let saving = false;
    let flushPromise: Promise<void> | null = null;
    let timer: number | undefined;
    const flush = async () => {
      window.clearTimeout(timer);
      timer = undefined;
      if (saving) {
        if (flushPromise) await flushPromise;
        if (!pending) return;
      }
      saving = true;
      flushPromise = (async () => {
        try {
          while (pending && timer === undefined) {
            const state = pending;
            pending = undefined;
            const galleryUnchanged = sameGallery(state.shots, savedShots);
            const library = snapshot(state, galleryUnchanged);
            Object.assign(library.preferences, retainedLegacy);
            await invoke('save_studio_library', { library, galleryUnchanged });
            savedShots = state.shots;
          }
        } catch (error) {
          useStudioStore.getState().showToast(`保存工作区失败：${String(error)}`, 'warn');
        } finally {
          saving = false;
          flushPromise = null;
        }
      })();
      await flushPromise;
    };
    activeFlush = flush;
    useStudioStore.subscribe((state, previous) => {
      if (state.networkSettings !== previous.networkSettings) {
        delete retainedLegacy.proxyEnabled;
        delete retainedLegacy.proxyUrl;
      }
      if (state.setupState !== previous.setupState &&
          (state.setupState.completed || state.setupState.skipped)) delete retainedLegacy.setupDismissed;
      if (state.projects === previous.projects && state.sessions === previous.sessions &&
          state.activeSessionId === previous.activeSessionId && sameGallery(state.shots, previous.shots) &&
          state.messages === previous.messages && state.recipePresets === previous.recipePresets &&
          state.autoCreationRuns === previous.autoCreationRuns &&
          state.tasteMemories === previous.tasteMemories &&
          state.networkSettings === previous.networkSettings && state.setupState === previous.setupState &&
          JSON.stringify(preferences(state)) === JSON.stringify(preferences(previous))) return;
      pending = state;
      // Coalesce streaming updates before building a snapshot. Always flush the final reply.
      if (state.messages !== previous.messages && state.agentControllers.size &&
          state.sessions === previous.sessions && sameGallery(state.shots, previous.shots) &&
          state.messages.some((message, index) => message !== previous.messages[index] &&
            message.toolSteps?.some((step) => step.id === 'step_agent' && step.status === 'running'))) {
        timer ??= window.setTimeout(flush, 500);
      } else {
        void flush();
      }
    });
  })();
}

export function downloadFile(filename: string, data: Blob) {
  const url = URL.createObjectURL(data);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportRecipe(recipe: RecipeData) {
  downloadFile(`${recipe.id}.json`, new Blob([JSON.stringify(recipe, null, 2)], { type: 'application/json' }));
}

export function exportWorkflow(recipe: RecipeData) {
  if (recipe.workflowJson) downloadFile(`${recipe.id}.api.json`, new Blob([recipe.workflowJson], { type: 'application/json' }));
}
