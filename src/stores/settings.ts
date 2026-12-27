import {
  deleteCardPng,
  isTauriRuntime,
  saveCardFromShot as saveCardFromShotIpc,
} from '@/lib/tauri-ipc';
import { isCustomWorkflow } from '@/lib/customWorkflows';
import { studioCard } from '@/stores/comfyWorkflowResolver';
import type { SettingsSlice, StudioSliceCreator } from '@/stores/types';

export const createSettingsSlice: StudioSliceCreator<SettingsSlice> = (set, get) => ({
  selectedCheckpoint: '',
  selectedComfyWorkflow: '',
  selectedLoras: [],
  autoLoras: true,
  selectedModelKind: 'checkpoint',
  selectedClip: '',
  selectedVae: '',
  llmReasoning: {},
  agentPermissionMode: 'ask',
  pipelineMode: undefined,
  activeProfileId: 'auto',
  characters: [],
  activeCharacterId: null,

  networkSettings: { proxy_enabled: false, proxy_url: null },
  userPreferences: {
    system_prompt: '',
    liked_elements: '',
    preferred_style: '',
    default_width: 832,
    default_height: 1216,
    batch_size: 1,
    favorite_profile: null,
    default_backend: 'comfy',
  },
  avoidRules: [],
  tasteMemories: [],
  setupState: { completed: false, skipped: false },

  setSelectedCheckpoint: (selectedCheckpoint) =>
    set({ selectedCheckpoint, selectedModelKind: 'checkpoint' }),
  setSelectedComfyWorkflow: (selectedComfyWorkflow, template) => {
    if (template) {
      const { width, height, steps, cfg, ...rest } = get().composerOverridesDraft;
      get().setComposerOverridesDraft(rest);
      get().updateProjectSettings({ dimensions: undefined });
    }
    set((s) => {
      const projectId = s.sessions.find((session) => session.id === s.activeSessionId)?.projectId;
      const changed = !!template || s.selectedComfyWorkflow !== selectedComfyWorkflow;
      return {
        selectedComfyWorkflow,
        ...(changed && { composition: template?.composition, activeWorkflowTopology: null, selectedLoras: [], removedLoras: [], autoLoras: true,
          freshMix: s.freshMix && { selectedLoras: [], autoLoras: true } }),
        projects: s.projects.map((project) => project.id === projectId ? {
          ...project,
          pinnedContext: {
            ...project.pinnedContext,
            ...(changed && { composition: template?.composition, workflowTopologyDigest: undefined, loras: [], autoLoras: true }),
            workflowId: selectedComfyWorkflow || undefined,
            workflowLabel: selectedComfyWorkflow
              ? selectedComfyWorkflow.split(/[\\/]/).pop()?.replace(/\.json$/i, '') ?? selectedComfyWorkflow
              : undefined,
          },
        } : project),
      };
    });
    if (isTauriRuntime()) {
      void get().refreshActiveWorkflowTopology(true);
    }
  },
  updateProjectSettings: (patch) => set((s) => {
    const id = s.sessions.find((session) => session.id === s.activeSessionId)?.projectId;
    return { projects: s.projects.map((p) => p.id === id
      ? { ...p, pinnedContext: { ...p.pinnedContext, ...patch } } : p) };
  }),
  setLoraMix: (selectedLoras, autoLoras, removedLoras = get().removedLoras) => {
    if (get().freshMix) {
      set({ freshMix: { selectedLoras, autoLoras }, removedLoras });
      return;
    }
    set({ selectedLoras, autoLoras, removedLoras });
    get().updateProjectSettings({ loras: selectedLoras, autoLoras });
  },
  setSelectedModel: (selectedCheckpoint, selectedModelKind) => {
    const { selectedComfyWorkflow, freshMix } = get();
    set({ selectedCheckpoint, selectedModelKind, selectedClip: '', selectedVae: '' });
    if (!selectedComfyWorkflow) {
      set({ selectedLoras: [], autoLoras: true, removedLoras: [], freshMix: freshMix && { selectedLoras: [], autoLoras: true } });
      get().updateProjectSettings({ loras: [], autoLoras: true, checkpoint: selectedCheckpoint || undefined, modelKind: selectedModelKind });
    }
  },
  setSelectedClip: (selectedClip) => set({ selectedClip }),
  setSelectedVae: (selectedVae) => set({ selectedVae }),
  setLlmReasoning: (serviceId, level) =>
    set((state) => ({ llmReasoning: { ...state.llmReasoning, [serviceId]: level } })),
  setAgentPermissionMode: (agentPermissionMode) => set({ agentPermissionMode }),
  setComposition: (composition) => {
    const patch = isCustomWorkflow(get().selectedComfyWorkflow)
      ? { composition } : { composition, pipelineMode: 'single_pass' as const };
    set(patch);
    get().updateProjectSettings(patch);
  },
  setPipelineMode: (pipelineMode) => {
    set({ pipelineMode });
    get().updateProjectSettings({ pipelineMode });
  },
  setActiveProfileId: (activeProfileId) => set({ activeProfileId }),
  setActiveCharacter: (activeCharacterId) => set({ activeCharacterId }),

  deleteCard: async (id) => {
    if (!isTauriRuntime()) {
      set((s) => ({
        characters: s.characters.filter((item) => item.id !== id),
        activeCharacterId: s.activeCharacterId === id ? null : s.activeCharacterId,
      }));
      return;
    }
    try {
      await deleteCardPng(id);
      set((s) => ({
        characters: s.characters.filter((item) => item.id !== id),
        activeCharacterId: s.activeCharacterId === id ? null : s.activeCharacterId,
      }));
      get().showToast('已删除卡片', 'info');
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : String(error), 'warn');
    }
  },

  saveCardFromShot: async (shotId, card) => {
    if (!isTauriRuntime()) {
      get().showToast('请在桌面端从成图保存角色卡或画风卡', 'warn');
      return null;
    }
    const shot = get().shots.find((item) => item.id === shotId);
    if (!shot?.output || shot.output.source === 'image-api') {
      get().showToast('当前成图没有可用的本机 ComfyUI PNG 原图', 'warn');
      return null;
    }
    try {
      const asset = await saveCardFromShotIpc({
        endpoint: shot.comfyEndpoint ?? get().comfyEndpoint ?? null,
        subfolder: shot.output.subfolder,
        filename: shot.output.filename,
        card,
      });
      const saved = studioCard(asset);
      set((s) => ({
        characters: [...s.characters.filter((item) => item.id !== saved.id), saved],
        activeCharacterId: saved.id,
      }));
      get().showToast(`已保存${saved.kind === 'style' ? '画风卡' : '角色卡'}「${saved.name}」`, 'keep');
      return saved;
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : String(error), 'warn');
      return null;
    }
  },

  setNetworkSettings: (networkSettings) => set({ networkSettings }),
  setUserPreferences: (userPreferences) => set({ userPreferences }),
  setAvoidRules: (avoidRules) => set({ avoidRules }),
  clearTasteMemories: () => {
    set({ tasteMemories: [] });
    get().showToast('已清空已删图的长期审美记忆', 'info');
  },
  setSetupStateLocal: (setupState) => set({ setupState }),
});
