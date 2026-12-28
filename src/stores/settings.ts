import {
  clearTasteThumbs,
  deleteCardPng,
  isTauriRuntime,
  saveCardFromShot as saveCardFromShotIpc,
} from '@/lib/tauri-ipc';
import { isCustomWorkflow } from '@/lib/customWorkflows';
import { studioCard } from '@/stores/comfyWorkflowResolver';
import type { SettingsSlice, StudioSliceCreator } from '@/stores/types';
import type { AestheticGenome, GenomeRuleStatus } from '@/types/taste';

const MAX_GENOME_HISTORY = 12;

function pushGenomeHistory(current: AestheticGenome | undefined, history: AestheticGenome[]): AestheticGenome[] {
  if (!current) return history;
  return [current, ...history.filter((entry) => entry.genomeVersion !== current.genomeVersion)].slice(0, MAX_GENOME_HISTORY);
}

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
  ratingSeqCounter: 0,
  aestheticGenome: undefined,
  aestheticGenomeHistory: [],
  avoidRules: [],
  tasteMemories: [],
  setupState: { completed: false, skipped: false },

  setAestheticGenome: (genome, reason = '更新审美基因卡') => set((s) => {
    const history = pushGenomeHistory(s.aestheticGenome, s.aestheticGenomeHistory);
    const nextVersion = (s.aestheticGenome?.genomeVersion ?? 0) + 1;
    const stamped: AestheticGenome = {
      ...genome,
      genomeVersion: Math.max(genome.genomeVersion, nextVersion),
      parentVersion: s.aestheticGenome?.genomeVersion ?? null,
      updatedAt: new Date().toISOString(),
      changelog: [
        { version: Math.max(genome.genomeVersion, nextVersion), at: new Date().toISOString(), op: 'update' as const, reason },
        ...genome.changelog,
      ].slice(0, 60),
    };
    return { aestheticGenome: stamped, aestheticGenomeHistory: history };
  }),
  applyGenomeDiffOps: (ops, baseFamily) => set((s) => {
    const accepted = ops.filter((op) => op.userDecision === 'accepted' && op.admissionPassed);
    if (!accepted.length) return {};
    const prev = s.aestheticGenome;
    const nextVersion = (prev?.genomeVersion ?? 0) + 1;
    const now = new Date().toISOString();
    let rules = [...(prev?.rules ?? [])];
    const changelog = [...(prev?.changelog ?? [])];
    for (const op of accepted) {
      if (op.action === 'add' && op.after) {
        if (!rules.some((r) => r.ruleId === op.after!.ruleId)) {
          rules.push({ ...op.after, createdVersion: nextVersion, updatedVersion: nextVersion });
          changelog.unshift({ version: nextVersion, at: now, op: 'add', ruleId: op.after.ruleId, reason: op.rationaleZh });
        }
      } else if (op.action === 'update' && op.after) {
        rules = rules.map((r) => r.ruleId === op.ruleId && r.status !== 'user_pinned'
          ? { ...op.after!, createdVersion: r.createdVersion, updatedVersion: nextVersion }
          : r);
        changelog.unshift({ version: nextVersion, at: now, op: 'update', ruleId: op.ruleId, reason: op.rationaleZh });
      } else if (op.action === 'archive') {
        rules = rules.map((r) => r.ruleId === op.ruleId && r.status !== 'user_pinned'
          ? { ...r, status: 'archived' as const, updatedVersion: nextVersion }
          : r);
        changelog.unshift({ version: nextVersion, at: now, op: 'archive', ruleId: op.ruleId, reason: op.rationaleZh });
      }
    }
    const nextGenome: AestheticGenome = {
      schemaVersion: 1,
      genomeVersion: nextVersion,
      parentVersion: prev?.genomeVersion ?? null,
      checkpointFamily: prev?.checkpointFamily ?? baseFamily,
      updatedAt: now,
      ratedCount: prev?.ratedCount ?? 0,
      triageDeletedCount: prev?.triageDeletedCount ?? 0,
      rules,
      clusters: prev?.clusters ?? [],
      loraEnvelopes: prev?.loraEnvelopes ?? [],
      changelog: changelog.slice(0, 60),
    };
    return {
      aestheticGenome: nextGenome,
      aestheticGenomeHistory: pushGenomeHistory(prev, s.aestheticGenomeHistory),
    };
  }),
  updateGenomeRuleStatus: (ruleId, status: GenomeRuleStatus) => set((s) => {
    const prev = s.aestheticGenome;
    if (!prev) return {};
    const target = prev.rules.find((r) => r.ruleId === ruleId);
    if (!target || target.status === status) return {};
    const nextVersion = prev.genomeVersion + 1;
    const now = new Date().toISOString();
    const op: 'pin' | 'disable' | 'archive' | 'enable' = status === 'user_pinned' ? 'pin' : status === 'disabled' ? 'disable' : status === 'archived' ? 'archive' : 'enable';
    const nextRules = prev.rules.map((r) =>
      r.ruleId === ruleId
        ? {
            ...r,
            status,
            injectionSlot: (status === 'stable' || status === 'user_pinned' ? 'frozen_prefix' : 'dynamic_tail') as 'frozen_prefix' | 'dynamic_tail',
            updatedVersion: nextVersion,
          }
        : r,
    );
    return {
      aestheticGenome: {
        ...prev,
        genomeVersion: nextVersion,
        parentVersion: prev.genomeVersion,
        updatedAt: now,
        rules: nextRules,
        changelog: [
          { version: nextVersion, at: now, op, ruleId, reason: `用户将规则状态设为 ${status}` },
          ...prev.changelog,
        ].slice(0, 60),
      },
      aestheticGenomeHistory: pushGenomeHistory(prev, s.aestheticGenomeHistory),
    };
  }),
  deleteGenomeRule: (ruleId) => set((s) => {
    const prev = s.aestheticGenome;
    if (!prev || !prev.rules.some((r) => r.ruleId === ruleId)) return {};
    const nextVersion = prev.genomeVersion + 1;
    const now = new Date().toISOString();
    return {
      aestheticGenome: {
        ...prev,
        genomeVersion: nextVersion,
        parentVersion: prev.genomeVersion,
        updatedAt: now,
        rules: prev.rules.filter((r) => r.ruleId !== ruleId),
        changelog: [
          { version: nextVersion, at: now, op: 'archive' as const, ruleId, reason: '用户删除规则' },
          ...prev.changelog,
        ].slice(0, 60),
      },
      aestheticGenomeHistory: pushGenomeHistory(prev, s.aestheticGenomeHistory),
    };
  }),
  rollbackAestheticGenome: (genomeVersion) => set((s) => {
    const target = s.aestheticGenomeHistory.find((entry) => entry.genomeVersion === genomeVersion);
    if (!target || !s.aestheticGenome) return {};
    const now = new Date().toISOString();
    const nextVersion = s.aestheticGenome.genomeVersion + 1;
    const restored: AestheticGenome = {
      ...target,
      genomeVersion: nextVersion,
      parentVersion: s.aestheticGenome.genomeVersion,
      updatedAt: now,
      changelog: [
        { version: nextVersion, at: now, op: 'rollback' as const, reason: `回滚到基因卡 v${genomeVersion}` },
        ...s.aestheticGenome.changelog,
      ].slice(0, 60),
    };
    return {
      aestheticGenome: restored,
      aestheticGenomeHistory: pushGenomeHistory(s.aestheticGenome, s.aestheticGenomeHistory),
    };
  }),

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
        sessions: changed
          ? s.sessions.map((session) => session.id === s.activeSessionId
              ? { ...session, loraMix: { selectedLoras: [], autoLoras: true, removedLoras: [] } }
              : session)
          : s.sessions,
        projects: s.projects.map((project) => project.id === projectId ? {
          ...project,
          pinnedContext: {
            ...project.pinnedContext,
            ...(changed && { composition: template?.composition, workflowTopologyDigest: undefined }),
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
    set((s) => ({
      ...(s.freshMix
        ? { freshMix: { selectedLoras, autoLoras }, removedLoras }
        : { selectedLoras, autoLoras, removedLoras }),
      sessions: s.sessions.map((session) =>
        session.id === s.activeSessionId
          ? { ...session, loraMix: { selectedLoras, autoLoras, removedLoras } }
          : session,
      ),
    }));
  },
  setSelectedModel: (selectedCheckpoint, selectedModelKind) => {
    const { selectedComfyWorkflow, freshMix } = get();
    set({ selectedCheckpoint, selectedModelKind, selectedClip: '', selectedVae: '' });
    if (!selectedComfyWorkflow) {
      set((s) => ({
        selectedLoras: [],
        autoLoras: true,
        removedLoras: [],
        freshMix: freshMix && { selectedLoras: [], autoLoras: true },
        sessions: s.sessions.map((session) =>
          session.id === s.activeSessionId
            ? { ...session, loraMix: { selectedLoras: [], autoLoras: true, removedLoras: [] } }
            : session,
        ),
      }));
      get().updateProjectSettings({ checkpoint: selectedCheckpoint || undefined, modelKind: selectedModelKind });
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
    if (isTauriRuntime()) void clearTasteThumbs([]).catch(() => {});
    get().showToast('已清空已删图的长期审美记忆', 'info');
  },
  setSetupStateLocal: (setupState) => set({ setupState }),
});
