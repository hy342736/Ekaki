import { agentApprovalDenied, approveAgentAction } from '@/lib/agentPermissions';
import { listLocalModels, missingWorkflowAssets, selectLocalModel } from '@/lib/localModels';
import { loraFeedback, retainedLoraRuns, type RetainedLoraRuns } from '@/lib/loraEvidence';
import {
  compileModelRecipe,
  inspectComfyEnvironment,
  launchComfy,
  listComfyWorkflows,
  listComfyLoras,
  readComfyWorkflow,
  readComfyWorkflowCandidate,
  readLatestComfyWorkflowCandidate,
  resolveCardLora,
  type CardAsset,
  type ComfyEnvironment,
  type ImportedRecipe,
  type LoraEntry,
} from '@/lib/tauri-ipc';
import type { StudioState } from '@/stores/types';
import { LORA_CATEGORIES, type CharacterCard, type ChatMessage, type LoraSelection, type ToolStep } from '@/types/studio';

const isComfyWorkflowFile = (id: string) => /\.json$/i.test(id);

export function formatTimestamp(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

export function randomSeed(): number {
  return Math.floor(Math.random() * 2_147_483_647) + 1;
}

export function shortCheckpointName(ckpt: string): string {
  const base = ckpt.split(/[\\/]/).pop() ?? ckpt;
  return base.replace(/\.safetensors$|\.ckpt$/i, '') || 'ComfyUI';
}

export function studioCard({ card, cover_base64 }: CardAsset): CharacterCard {
  return {
    id: card.id,
    kind: card.type,
    name: card.name,
    triggerWord: card.trigger_word,
    avatarUrl: `data:image/png;base64,${cover_base64}`,
    loraName: card.loras[0]?.filename ?? '无',
    loraReady: false,
    defaultWeight: card.loras[0]?.default_weight ?? 0,
    appearanceTags: card.appearance_tags,
    negativeAvoid: card.negative_avoid,
    recommendedProfile: card.recommended_profile ?? 'auto',
    portable: card,
  };
}

export function patchMessageToolStep(
  messages: ChatMessage[],
  messageId: string,
  stepId: string,
  patch: Partial<ToolStep>,
): ChatMessage[] {
  return messages.map((m) =>
    m.id === messageId && m.toolSteps
      ? {
          ...m,
          toolSteps: m.toolSteps.map((step) =>
            step.id === stepId ? { ...step, ...patch } : step,
          ),
        }
      : m,
  );
}

export async function waitForLocalComfy(
  get: () => StudioState,
  set: (partial: Partial<StudioState>) => void,
  signal?: AbortSignal,
) {
  const state = get();
  if (state.comfyConnected) return;
  if (!state.comfyLaunching) {
    set({ comfyLaunching: true });
    try {
      await launchComfy(state.comfyInstallPath || null, state.comfyEndpoint);
    } catch (error) {
      set({ comfyLaunching: false });
      throw error;
    }
  }
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (get().comfyConnected) return;
    await get().pollHardwareAndComfy();
    if (get().comfyConnected) return;
    await new Promise((resolve) => window.setTimeout(resolve, 1000));
  }
  set({ comfyLaunching: false });
  throw new Error('ComfyUI 未在 90 秒内就绪，请检查启动日志');
}

function normalizeLoraKey(raw: string): string {
  return raw.trim().replace(/\\/g, '/').toLowerCase();
}

function loraBasename(raw: string): string {
  const norm = normalizeLoraKey(raw);
  return norm.split('/').pop() ?? norm;
}

function stripLoraExt(base: string): string {
  return base.replace(/\.(?:safetensors|ckpt|pt)$/i, '');
}

export function resolveLoraEntry(
  entries: LoraEntry[],
  requested: string,
  idMap?: ReadonlyMap<string, string>,
): LoraEntry | undefined {
  const trimmed = requested.trim();
  if (!trimmed) return undefined;
  const mapped = idMap?.get(trimmed) ?? idMap?.get(trimmed.toUpperCase());
  const target = mapped ?? trimmed;
  const exact = entries.find((item) => item.filename === target);
  if (exact) return exact;
  const targetNorm = normalizeLoraKey(target);
  const normalized = entries.find((item) => normalizeLoraKey(item.filename) === targetNorm);
  if (normalized) return normalized;
  const targetBase = loraBasename(target);
  const targetStem = stripLoraExt(targetBase);
  const byBase = entries.filter((item) => loraBasename(item.filename) === targetBase);
  if (byBase.length === 1) return byBase[0];
  const byStem = entries.filter((item) => stripLoraExt(loraBasename(item.filename)) === targetStem);
  if (byStem.length === 1) return byStem[0];
  return undefined;
}

export function chooseLoras(entries: LoraEntry[], modelId: string,
  picks: { filename: string; weight?: number }[], runs: RetainedLoraRuns,
  idMap?: ReadonlyMap<string, string>): LoraSelection[] {
  const preferredWeight = (entry: LoraEntry) => entry.profile.recommended_weights[modelId]
    ?? runs.get(entry.filename)?.find((run) => !run.paired_with.length && (!run.rating || run.rating >= 4))?.weight;
  return picks.map((pick): LoraSelection => {
    const entry = resolveLoraEntry(entries, pick.filename, idMap);
    if (!entry) {
      const needle = stripLoraExt(loraBasename(pick.filename));
      const hints = entries
        .filter((item) => {
          const stem = stripLoraExt(loraBasename(item.filename));
          return needle.length >= 3 && (stem.includes(needle) || needle.includes(stem));
        })
        .slice(0, 3)
        .map((item) => item.filename);
      const hintText = hints.length ? ` 相近候选：${hints.join('、')}` : '';
      throw new Error(`LoRA「${pick.filename}」与当前底模（${modelId}）的兼容性未确认。${hintText}`);
    }
    return { filename: entry.filename, category: entry.category, enabled: true,
      weight: pick.weight ?? preferredWeight(entry) ?? 0.75 };
  });
}

export function combineLoras(
  state: Pick<StudioState, 'autoLoras' | 'selectedLoras' | 'removedLoras'>,
  suggested: LoraSelection[],
  noPeople = false,
): LoraSelection[] {
  const mix = new Map<string, LoraSelection>();
  if (state.autoLoras) {
    for (const item of suggested) {
      if (noPeople && item.category === 'character') continue;
      if (!state.removedLoras.includes(item.filename)) mix.set(item.filename, item);
    }
  }
  for (const item of state.selectedLoras) {
    if (!state.autoLoras || item.locked) mix.set(item.filename, item);
  }
  return [...mix.values()].sort((a, b) => LORA_CATEGORIES.indexOf(a.category) - LORA_CATEGORIES.indexOf(b.category));
}

export function createWorkflowContext(
  state: StudioState,
  get: () => StudioState,
  set: (partial: Partial<StudioState>) => void,
  references: { cards: CharacterCard[]; noPeople: boolean } | undefined,
  updateMessage: (fn: (m: ChatMessage) => ChatMessage) => void,
  allowImplicitStart: boolean,
  approvedMissingCardLoras?: Set<string>,
) {
  const profileOverride =
    state.activeProfileId === 'auto' ? null : state.activeProfileId;
  const modelRequest = (model: string, modelKind: 'checkpoint' | 'unet') => ({
    model,
    model_kind: modelKind,
    install_path: state.comfyInstallPath,
    profile_override: profileOverride,
  });
  // Inspection, LoRA selection and submission read the same model header in one turn.
  const profiles = new Map<string, Awaited<ReturnType<typeof compileModelRecipe>>>();
  const readModelProfile = async (checkpoint: string, modelKind: 'checkpoint' | 'unet') => {
    const key = `${modelKind}::${checkpoint}`;
    const cached = profiles.get(key);
    if (cached) return cached;
    const result = await compileModelRecipe({ ...modelRequest(checkpoint, modelKind), positive: '', negative: '' });
    profiles.set(key, result);
    return result;
  };

  let environment: Promise<ComfyEnvironment> | undefined;
  const getEnvironment = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (get().comfyEndpoint !== state.comfyEndpoint)
      throw new Error('ComfyUI 端点已更改，请重新发送指令。');
    if (!get().comfyConnected && !allowImplicitStart)
      throw new Error('ComfyUI 未连接。若使用本机安装，请先调用启动 ComfyUI 工具。');
    return environment ??= (async () => {
      if (!get().comfyConnected) {
        updateMessage((message) => ({ ...message, content: '正在连接本机 ComfyUI。' }));
        await waitForLocalComfy(get, set, signal);
      }
      const env = await inspectComfyEnvironment(state.comfyEndpoint).catch(
        (error: unknown) => {
          throw new Error(
            `无法读取 ComfyUI（${state.comfyEndpoint}）的本机资产：${String(error)}`,
          );
        },
      );
      set({ comfyEnv: env });
      return env;
    })();
  };

  const preferredModelId = state.selectedCheckpoint
    ? `${state.selectedModelKind}::${state.selectedCheckpoint}`
    : undefined;
  let workflowPaths: Promise<string[]> | undefined;
  const getWorkflowPaths = () =>
    (workflowPaths ??= listComfyWorkflows(state.comfyEndpoint));
  const getWorkflow = async (id: string) => {
    if (id === 'ComfyUI 最近成功的工作流') {
      const latest = await readLatestComfyWorkflowCandidate(state.comfyEndpoint);
      if (!latest) throw new Error('最近的工作流已不可用，请重新设计方案。');
      return latest;
    }
    if (!(await getWorkflowPaths()).includes(id))
      throw new Error(`当前 ComfyUI 未列出工作流：${id}`);
    return readComfyWorkflow(state.comfyEndpoint, id);
  };

  const inventoryRequests = new Map<string, ReturnType<typeof listComfyLoras>>();
  const getLoraInventory = (modelId: string) => {
    const existing = inventoryRequests.get(modelId);
    if (existing) return existing;
    const request = listComfyLoras(state.comfyEndpoint, state.comfyInstallPath, modelId).catch((error) => {
      inventoryRequests.delete(modelId);
      throw error;
    });
    inventoryRequests.set(modelId, request);
    return request;
  };

  const cardBindings = references?.cards.flatMap((card) => card.portable?.loras ?? []).filter((binding) =>
    state.autoLoras && binding.default_weight !== 0 && !state.removedLoras.includes(binding.filename) &&
    !state.selectedLoras.some((item) => item.locked && item.filename === binding.filename)) ?? [];
  const cardRequests = new Map<string, Promise<LoraSelection[]>>();
  const resolveBindings = async (
    target: string, entries: Pick<LoraEntry, 'filename' | 'category'>[], fixed: boolean, signal?: AbortSignal,
  ) => {
    const available = entries.map((entry) => entry.filename);
    const matched: LoraSelection[] = [];
    const missing = new Set<string>();
    for (const binding of cardBindings) {
      const match = await resolveCardLora(state.comfyInstallPath, available, [binding]);
      if (!match) {
        missing.add(binding.filename);
        continue;
      }
      if (state.removedLoras.includes(match.filename) ||
        state.selectedLoras.some((item) => item.locked && item.filename === match.filename)) {
        continue;
      }
      const category = entries.find((entry) => entry.filename === match.filename)?.category ?? 'other';
      matched.push({ filename: match.filename, weight: match.weight, category, enabled: true, reason: '来自引用卡片' });
    }
    if (missing.size) {
      const skipKey = `${target}::${[...missing].sort().join('|')}`;
      if (!approvedMissingCardLoras?.has(skipKey)) {
        if (!await approveAgentAction('ask', {
          label: '卡片中有 LoRA 未匹配',
          scope: fixed ? '工作流的 LoRA 已固定，以下搭配未启用。跳过后沿用工作流原搭配，仍使用卡片提示词。'
            : '当前底模下找不到以下兼容文件。跳过后仍会使用卡片提示词和已匹配的搭配，原卡保持不变。',
          session: target, requiresApproval: true, missingLoras: [...missing],
        }, signal)) throw new Error(agentApprovalDenied);
        approvedMissingCardLoras?.add(skipKey);
      }
    }
    return matched;
  };
  // All variants in a turn share one decision for the same model or fixed workflow.
  const checkCardLoras = (
    target: string, entries: Pick<LoraEntry, 'filename' | 'category'>[], signal?: AbortSignal, fixed = false,
  ) => {
    if (!cardBindings.length) return [];
    let request = cardRequests.get(target);
    if (!request) {
      request = resolveBindings(target, entries, fixed, signal);
      cardRequests.set(target, request);
    }
    return request;
  };
  const mergeReferencedLoras = async (modelId: string, loras: LoraSelection[], signal?: AbortSignal) => {
    if (!state.autoLoras || !cardBindings.length) return combineLoras(state, loras, references?.noPeople);
    const inventory = await getLoraInventory(modelId);
    const entries = Object.values(inventory.groups).flat();
    const picked = new Map(loras.map((lora) => [lora.filename, lora]));
    for (const item of await checkCardLoras(modelId, entries, signal)) picked.set(item.filename, item);
    return combineLoras(state, [...picked.values()], references?.noPeople);
  };

  const resolveWorkflow = async (
    {
      modelId,
      workflowId,
    }: {
      modelId?: string;
      workflowId?: string;
    },
    signal?: AbortSignal,
  ) => {
    const env = await getEnvironment(signal);
    const localModels = listLocalModels(env);
    const installed = new Set(localModels.map((model) => model.id));
    if (!installed.size)
      throw new Error('当前 ComfyUI 没有列出可用的本机底模。请检查设置中的连接地址和模型清单。');
    let firstMissing: string | undefined;
    const candidate = (
      workflow: ImportedRecipe,
      id: string,
      checkpoint = workflow.checkpoint,
      modelKind = workflow.model_kind,
    ) => {
      const filename = workflow.lora_name;
      const missing = missingWorkflowAssets(env, workflow, filename);
      if (!installed.has(`${modelKind}::${checkpoint}`))
        missing.unshift(`底模 ${checkpoint}`);
      if (missing.length) {
        firstMissing ??= `工作流 ${id} 缺少本机资产：${missing.join('、')}。请在 ComfyUI 换用已安装的文件，或选择其他已有工作流。`;
        return;
      }
      const weight = filename ? workflow.lora_weight ?? 0.8 : 0;
      const replacementReason = checkpoint === workflow.checkpoint
        ? undefined
        : installed.has(`${workflow.model_kind}::${workflow.checkpoint}`)
          ? 'requested' as const
          : 'missing' as const;
      return { checkpoint, modelKind, workflow, workflowId: id, filename, weight, replacementReason };
    };

    const targetId = modelId ?? preferredModelId;
    const requestedModel = targetId ? selectLocalModel(env, targetId) : undefined;
    const sameFamilyModel = async (
      workflow: ImportedRecipe,
      models: typeof localModels,
    ) => {
      const candidates = models.filter((model) => model.kind === workflow.model_kind);
      if (!candidates.length) return;
      const { detected_profile_id: original } = await readModelProfile(
        workflow.checkpoint,
        workflow.model_kind,
      );
      if (original.startsWith('_') || original === 'krea2') return;
      for (const model of candidates) {
        signal?.throwIfAborted();
        if (
          (await readModelProfile(model.name, model.kind)).detected_profile_id ===
          original
        )
          return model;
      }
    };
    const selectedWorkflowId = state.selectedComfyWorkflow || workflowId;
    if (selectedWorkflowId) {
      const workflow = await getWorkflow(selectedWorkflowId);
      const originalId = `${workflow.model_kind}::${workflow.checkpoint}`;
      if (
        state.selectedComfyWorkflow &&
        ((modelId && modelId !== originalId) || (workflowId && workflowId !== selectedWorkflowId))
      ) {
        throw new Error(`输入舱选中的工作流「${selectedWorkflowId}」与本轮指定的模型或工作流不一致。请切换工作流后重试。`);
      }
      let replacement: (typeof localModels)[number] | undefined;
      if (
        !state.selectedComfyWorkflow &&
        requestedModel &&
        requestedModel.id !== originalId
      ) {
        replacement = await sameFamilyModel(workflow, [requestedModel]);
        if (!replacement)
          throw new Error(
            `工作流 ${selectedWorkflowId} 与底模 ${requestedModel.name} 不兼容。`,
          );
      } else if (isComfyWorkflowFile(selectedWorkflowId) && !installed.has(originalId)) {
        replacement = await sameFamilyModel(
          workflow,
          requestedModel ? [requestedModel] : localModels,
        );
      }
      const target = candidate(
        workflow,
        selectedWorkflowId,
        replacement?.name,
        replacement?.kind,
      );
      if (target) return target;
      throw new Error(firstMissing);
    }

    const missingModels: { workflow: ImportedRecipe; id: string }[] = [];
    const exactCandidate = (workflow: ImportedRecipe | null, id: string) => {
      if (!workflow) return;
      const originalId = `${workflow.model_kind}::${workflow.checkpoint}`;
      if (!installed.has(originalId)) missingModels.push({ workflow, id });
      if (!targetId || targetId === originalId) return candidate(workflow, id);
    };
    const paths = await getWorkflowPaths();
    const builtins = paths.filter((id) => !isComfyWorkflowFile(id));
    const preferBuiltin = state.selectedLoras.some((lora) => lora.enabled && (lora.locked || !state.autoLoras));
    if (preferBuiltin && targetId) {
      for (const id of builtins) {
        const target = exactCandidate(await getWorkflow(id), id);
        if (target) return target;
      }
    }
    const apiName = /(?:^|[/_. -])api(?:[_. -]|$)/i;
    const candidates = paths.filter(isComfyWorkflowFile).sort(
      (a, b) => Number(apiName.test(b)) - Number(apiName.test(a)),
    );
    for (const id of candidates) {
      signal?.throwIfAborted();
      const target = exactCandidate(
        await readComfyWorkflowCandidate(state.comfyEndpoint, id),
        id,
      );
      if (target) return target;
    }
    const latest = exactCandidate(
      await readLatestComfyWorkflowCandidate(state.comfyEndpoint),
      'ComfyUI 最近成功的工作流',
    );
    if (latest) return latest;
    for (const id of builtins) {
      signal?.throwIfAborted();
      const workflow = await getWorkflow(id);
      const originalId = `${workflow.model_kind}::${workflow.checkpoint}`;
      if (targetId && targetId !== originalId) continue;
      const target = candidate(workflow, id);
      if (target) return target;
    }
    for (const { workflow, id } of missingModels) {
      const model = await sameFamilyModel(
        workflow,
        requestedModel ? [requestedModel] : localModels,
      );
      if (!model) continue;
      const target = candidate(workflow, id, model.name, model.kind);
      if (target) return target;
    }
    throw new Error(
      firstMissing ??
        '没有匹配当前底模的本机工作流。请在 ComfyUI 运行一次所需工作流，或将其导出为 API 格式后选择。',
    );
  };

  const resolveTarget = async (
    selection: { modelId?: string; workflowId?: string; loras?: { filename: string; weight?: number }[] } = {},
    signal?: AbortSignal,
  ) => {
    const target = await resolveWorkflow(selection, signal);
    let loras = selection.loras === undefined ? target.workflow.loras ?? [] : [];
    if (state.autoLoras && selection.loras?.length) {
      const { groups, model_id } = await getLoraInventory(`${target.modelKind}::${target.checkpoint}`);
      loras = chooseLoras(Object.values(groups).flat(), model_id, selection.loras,
        retainedLoraRuns(loraFeedback(state), state.comfyEndpoint, model_id));
    }
    loras = await mergeReferencedLoras(`${target.modelKind}::${target.checkpoint}`, loras, signal);
    // The workflow's primary loader is separate from the managed chain.
    if (target.filename) {
      const primary = loras.find((item) => item.filename === target.filename);
      const disabled = !state.autoLoras || state.removedLoras.includes(target.filename) || selection.loras !== undefined;
      return { ...target, loras, weight: primary ? (primary.enabled ? primary.weight : 0) : disabled ? 0 : target.weight };
    }
    return { ...target, loras };
  };

  return {
    modelRequest,
    readModelProfile,
    getEnvironment,
    preferredModelId,
    getWorkflowPaths,
    getWorkflow,
    getLoraInventory,
    checkFixedLoras: (id: string, loras: LoraSelection[], signal?: AbortSignal) =>
      checkCardLoras(id, loras.filter((item) => item.enabled && item.weight !== 0), signal, true),
    mergeReferencedLoras,
    resolveWorkflow,
    resolveTarget,
  };
}
