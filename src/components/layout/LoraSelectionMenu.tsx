import { LoraPresetBar } from './LoraPresetBar';
import { useEffect, useState } from 'react';
import { LockKeyhole, Plus, Sparkles, X } from 'lucide-react';
import { LoraControls } from '@/components/comfy/LoraControls';
import { isCustomWorkflow, prepareCustomWorkflow } from '@/lib/customWorkflows';
import { listLocalModels } from '@/lib/localModels';
import { isTauriRuntime, listComfyLoras, readComfyWorkflow, type LoraEntry, type LoraInventory } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';
import { LORA_CATEGORIES, type LoraSelection } from '@/types/studio';

const CATEGORY_LABEL = { character: '角色', style: '画风', lighting: '光影', other: '其他' };
const PENDING_REASON: Record<string, string> = {
  unreadable_header: '文件无法读取',
  remote_unverified: '云端待确认',
  unverified_model: '底模暂无适配',
  conflicting_metadata: '元数据冲突',
  unverified_weights: '权重未匹配',
  other_model: '归属其他底模',
};

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

export function LoraSelectionMenu() {
  const endpoint = useStudioStore((state) => state.comfyEndpoint);
  const installPath = useStudioStore((state) => state.comfyInstallPath);
  const connected = useStudioStore((state) => state.comfyConnected);
  const env = useStudioStore((state) => state.comfyEnv);
  const model = useStudioStore((state) => state.selectedCheckpoint);
  const kind = useStudioStore((state) => state.selectedModelKind);
  const setModel = useStudioStore((state) => state.setSelectedModel);
  const workflowId = useStudioStore((state) => state.selectedComfyWorkflow);
  const manualLoras = useStudioStore((state) => (state.freshMix ?? state).selectedLoras);
  const setNavSection = useStudioStore((state) => state.setNavSection);
  const agentMode = useStudioStore((state) => state.sendMode === 'agent');
  const auto = useStudioStore((state) => (state.freshMix ?? state).autoLoras);
  const removed = useStudioStore((state) => state.removedLoras);
  const setMix = useStudioStore((state) => state.setLoraMix);
  const updateProjectSettings = useStudioStore((state) => state.updateProjectSettings);
  const projectPresets = useStudioStore((state) => {
    const id = state.sessions.find((session) => session.id === state.activeSessionId)?.projectId;
    return state.projects.find((project) => project.id === id)?.pinnedContext?.loraPresets;
  }) ?? [];
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<{ request: string; value: { inventory: LoraInventory; loras: LoraSelection[]; editable: boolean } | string }>();
  const modelId = model ? kind + '::' + model : '';
  const request = JSON.stringify([endpoint, installPath, connected, workflowId || modelId]);

  useEffect(() => {
    if (!isTauriRuntime() || !connected || !(workflowId || modelId)) return;
    let current = true;
    const readInventory = async () => {
      if (isCustomWorkflow(workflowId)) {
        const workflow = await prepareCustomWorkflow(workflowId, {}, { endpoint });
        const target = workflow.checkpoint ? (workflow.modelKind ?? 'checkpoint') + '::' + workflow.checkpoint : modelId;
        return { inventory: await listComfyLoras(endpoint, installPath, target), loras: workflow.loras ?? [], editable: !!workflow.canEditLoras };
      }
      const workflow = workflowId ? await readComfyWorkflow(endpoint, workflowId) : null;
      const target = workflow ? workflow.model_kind + '::' + workflow.checkpoint : modelId;
      return { inventory: await listComfyLoras(endpoint, installPath, target), loras: [], editable: true };
    };
    void readInventory().then(
      (value) => { if (current) setResult({ request, value }); },
      (error: unknown) => { if (current) setResult({ request, value: '读取 LoRA 清单失败：' + String(error) }); },
    );
    return () => { current = false; };
  }, [endpoint, installPath, connected, workflowId, modelId, request]);

  const value = result?.request === request ? result.value : undefined;
  const inventory = typeof value === 'string' ? undefined : value?.inventory;
  const followingWorkflow = isCustomWorkflow(workflowId) && typeof value !== 'string' && value && !value.editable;
  const loras = followingWorkflow ? value.loras : manualLoras;
  const presets = projectPresets.filter((preset) => preset.modelId === inventory?.model_id);
  const setLoras = (next: LoraSelection[]) =>
    setMix(next, auto, removed.filter((name) => !next.some((item) => item.filename === name)));
  const editable = !isCustomWorkflow(workflowId) || (typeof value !== 'string' && !!value?.editable);
  const matchedModel = inventory?.model_id.split('::').slice(1).join('::');
  const localModels = env ? listLocalModels(env) : [];
  const enabledCount = loras.filter((lora) => lora.enabled).length;
  const ordered = LORA_CATEGORIES.flatMap((category) => loras.filter((lora) => lora.category === category));
  const search = query.trim().toLowerCase();
  const matches = (entry: LoraEntry) => entry.filename.toLowerCase().includes(search);
  const groups = inventory && LORA_CATEGORIES.map((category) => ({
    category,
    entries: inventory.groups[category].filter(matches),
  }));
  const pendingGroups = inventory ? [
    { label: '待确认兼容性', entries: inventory.pending.filter(matches) },
    { label: '其他底模的 LoRA', entries: inventory.other_models.filter(matches) },
  ] : [];
  const matchingProfiles = pendingGroups.some(({ entries }) => entries.length > 0);
  const status = !connected ? '连接 ComfyUI 后查看本机 LoRA。'
    : !isTauriRuntime() ? '在 Ekaki 桌面端查看本机 LoRA。'
    : !(workflowId || modelId) ? '选定本轮底模后可添加兼容的 LoRA。'
    : typeof value === 'string' ? value
    : !groups ? '正在读取本机 LoRA…'
    : search && !matchingProfiles && groups.every(({ entries }) => !entries.length) ? '没有匹配的 LoRA。'
    : !search && groups.every(({ entries }) => !entries.length) ? '这个底模暂无可选 LoRA。'
    : null;
  const removeLora = (filename: string) => {
    setMix(loras.filter((item) => item.filename !== filename), auto, [...removed, filename]);
  };

  return (
    <section aria-label="LoRA 清单" className="flex max-h-[min(30rem,var(--radix-popover-content-available-height))] min-h-0 flex-col p-3">
      {editable && agentMode && (
        <div className="flex shrink-0 items-center justify-between gap-2 pb-2 text-xs">
          <label className="flex cursor-pointer items-center gap-2 font-semibold text-ink">
            <input type="checkbox" role="switch" className="size-4 accent-primary" checked={auto}
              onChange={(event) => setMix(loras, event.target.checked)} />
            AI 自动补充
          </label>
          {auto && <button type="button" className="text-primary-text hover:underline"
            title="保留固定项，下次按画面重新搭配" onClick={() => {
              setMix(loras.filter((item) => item.locked), true);
              setAdding(false);
            }}>仅保留固定项</button>}
        </div>
      )}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle text-[12px] font-semibold">
        <div className="flex items-center gap-2">
          <button type="button" aria-pressed={!adding} onClick={() => setAdding(false)} className="border-b-2 border-transparent px-1.5 py-2 text-ink-secondary hover:text-primary-text aria-pressed:border-primary aria-pressed:text-primary-text">
            {followingWorkflow ? '工作流组合' : '已选组合'} <span className="font-mono tabular-nums">{loras.length}</span>
          </button>
          <button type="button" aria-pressed={adding} disabled={!editable} onClick={() => setAdding(true)} className="inline-flex items-center gap-1 border-b-2 border-transparent px-1.5 py-2 text-ink-secondary hover:text-primary-text aria-pressed:border-primary aria-pressed:text-primary-text">
            <Plus className="size-3.5" aria-hidden="true" />添加 LoRA
          </button>
        </div>
        <button type="button" onClick={() => setNavSection('loras')} className="shrink-0 rounded-control px-1 text-[11px] text-primary-text hover:bg-app">LoRA 信息管理</button>
      </div>

      {adding ? (
        <>
          {connected && !workflowId && localModels.length > 0 && (
            <label className="flex shrink-0 items-center gap-2 pt-2 text-[12px] text-ink-secondary">
              <span className="shrink-0">本轮底模</span>
              <select
                className="h-7 w-full min-w-0 rounded-control border border-border-subtle bg-canvas px-1.5 text-ink"
                value={modelId}
                onChange={(event) => {
                  const selected = localModels.find((entry) => entry.id === event.target.value);
                  setModel(selected?.name ?? '', selected?.kind ?? 'checkpoint');
                }}
              >
                <option value="">自动选择</option>
                {localModels.map((entry) => <option key={entry.id} value={entry.id}>{fileName(entry.name)}</option>)}
              </select>
            </label>
          )}
          {workflowId && matchedModel && (
            <p title={matchedModel} className="shrink-0 truncate pt-2 text-[12px] text-ink-secondary">工作流底模 · {fileName(matchedModel)}</p>
          )}
          {inventory && (
            <input
              type="search"
              aria-label="搜索 LoRA"
              placeholder="搜索 LoRA"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="mt-2 h-7 w-full shrink-0 rounded-control border border-border-subtle bg-canvas px-2 text-[12px] text-ink"
            />
          )}
          <div aria-label="兼容 LoRA" className="min-h-0 overflow-y-auto overscroll-contain pt-1">
            {status && <p role="status" className="px-1 py-2 text-[12px] text-ink-secondary">{status}</p>}
            {inventory && groups?.map(({ category, entries }) => entries.length > 0 && (
              <fieldset key={category} className="min-w-0 px-1 pb-1.5">
                <legend className="pb-1 pt-2 text-[11px] font-semibold text-ink-secondary">{CATEGORY_LABEL[category]}</legend>
                {entries.map((entry) => {
                  const selected = loras.find((lora) => lora.filename === entry.filename);
                  return (
                    <div key={entry.filename} className="flex h-7 min-w-0 items-center rounded-control px-1.5 text-[12px] text-ink hover:bg-app has-checked:bg-primary-soft">
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 pr-1">
                        <input
                          type="checkbox"
                          checked={!!selected}
                          onChange={(event) => {
                            const weight = entry.profile.recommended_weights[inventory.model_id] ?? 0.8;
                            if (event.target.checked) setLoras([...loras, { filename: entry.filename, category, weight, enabled: true, locked: true }]);
                            else removeLora(entry.filename);
                          }}
                          className="size-3.5 shrink-0 accent-primary"
                        />
                        <span title={entry.filename} className="min-w-0 flex-1 truncate font-mono">{fileName(entry.filename)}</span>
                        {selected && !selected.enabled && <span className="shrink-0 text-[11px] text-ink-secondary">已关闭</span>}
                      </label>

                    </div>
                  );
                })}
              </fieldset>
            ))}
            {pendingGroups.map(({ label, entries }) => entries.length > 0 && (
              <details key={label} open={search ? true : undefined} className="border-t border-border-subtle px-1 py-2 text-[11.5px] text-ink-secondary">
                <summary className="cursor-pointer">{label}（{entries.length}）</summary>
                <ul className="divide-y divide-border-subtle pt-1">
                  {entries.map((entry) => (
                    <li key={entry.filename} className="flex min-w-0 items-center justify-between gap-2 py-1.5">
                      {editable && isCustomWorkflow(workflowId) && entry.reason !== 'other_model' ? (
                        <label className="flex min-w-0 items-center gap-2">
                          <input type="checkbox" checked={loras.some((item) => item.filename === entry.filename)} onChange={(event) => {
                            if (event.target.checked) setLoras([...loras, { filename: entry.filename, category: entry.category, weight: 0.8, enabled: true, locked: true }]);
                            else removeLora(entry.filename);
                          }} />
                          <span title={entry.filename} className="truncate font-mono text-ink">{fileName(entry.filename)}</span>
                        </label>
                      ) : <span title={entry.filename} className="truncate font-mono text-ink">{fileName(entry.filename)}</span>}
                      {entry.reason !== 'other_model' && entry.reason && <span className="shrink-0 text-[11px]">{PENDING_REASON[entry.reason]}</span>}

                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </div>
        </>
      ) : (
        <div className="min-h-0 divide-y divide-border-subtle overflow-y-auto overscroll-contain">
          {status && !value && <p className="px-1 py-2 text-[12px] text-ink-secondary">{status}</p>}
          {typeof value === 'string' && <p className="px-1 py-2 text-[12px] text-danger-text">{value}</p>}
          {isCustomWorkflow(workflowId) && value && !editable && <p className="px-1 py-2 text-[12px] text-ink-secondary">此工作流的 LoRA 由原图谱决定。</p>}
          {!!loras.length && <p className="px-1 py-2 text-[11px] text-ink-secondary">{enabledCount} 项启用</p>}
          {!loras.length && editable && <p className="px-1 py-3 text-[12px] text-ink-secondary">{agentMode && auto ? '生图时自动搭配，手动添加的 LoRA 会固定。' : '未添加 LoRA，按提示词生图。'}</p>}
          {ordered.map((lora) => (
            <div key={lora.filename} className="flex items-start gap-2 px-1">
              {editable && agentMode && auto && (
                <button type="button" aria-pressed={!!lora.locked}
                  aria-label={`${lora.locked ? '解锁' : '固定'} ${fileName(lora.filename)}`}
                  title={lora.locked ? '已固定，点击交给 AI 调整' : 'AI 可调整，点击固定'}
                  onClick={() => setLoras(loras.map((entry) => entry === lora ? { ...entry, locked: !entry.locked } : entry))}
                  className="mt-1 grid size-6 shrink-0 place-items-center rounded-control text-primary-text hover:bg-app aria-pressed:text-keep">
                  {lora.locked ? <LockKeyhole className="size-3.5" /> : <Sparkles className="size-3.5" />}
                </button>
              )}
              <div className="min-w-0 flex-1">
                {editable ? <LoraControls lora={lora} onChange={(next) => setLoras(loras.map((entry) => entry.filename === next.filename ? { ...next, locked: true } : entry))} />
                  : <p className="truncate py-1.5 font-mono text-[12px]" title={lora.filename}>{fileName(lora.filename)} · {lora.weight}</p>}
                {inventory && !LORA_CATEGORIES.some((category) => inventory.groups[category].some((entry) => entry.filename === lora.filename)) && (
                  <p className="pb-1.5 text-[11px] text-warn-text">当前底模未确认兼容</p>
                )}
              </div>
              {editable && <button type="button" aria-label={'移除 ' + fileName(lora.filename)} onClick={() => removeLora(lora.filename)} className="mt-1 grid size-6 shrink-0 place-items-center rounded-control text-ink-muted hover:bg-app hover:text-ink">
                <X className="size-3.5" aria-hidden="true" />
              </button>}
            </div>
          ))}
          {editable && manualLoras.length > 0 && (
            <div className="flex justify-end pt-1">
              <button type="button" onClick={() => setMix([], auto, [...removed, ...loras.map((item) => item.filename)])} className="rounded-control px-2 py-1 text-[12px] text-ink-secondary hover:bg-app hover:text-ink">清空组合</button>
            </div>
          )}
        </div>
      )}
      {editable && removed.length > 0 && (
        <button type="button" className="shrink-0 py-1 text-left text-[11px] text-primary-text hover:underline"
          title={removed.join('、')} onClick={() => setMix(loras, auto, [])}>本轮排除 {removed.length} 项 · 允许重新搭配</button>
      )}
      {editable && inventory && (
        <div className="shrink-0 border-t border-border-subtle pt-2">
          <LoraPresetBar names={presets.map((preset) => preset.name)} canSave={!!enabledCount}
            onSave={(name) => updateProjectSettings({ loraPresets: [...projectPresets, {
              name, modelId: inventory.model_id, loras: loras.map((item) => ({ ...item, locked: true })),
            }] })}
            onLoad={(name) => {
              const preset = presets.find((item) => item.name === name);
              if (preset) { setLoras(preset.loras); setAdding(false); }
            }}
            onDelete={(name) => updateProjectSettings({ loraPresets: projectPresets.filter((preset) =>
              preset.modelId !== inventory.model_id || preset.name !== name) })} />
        </div>
      )}
    </section>
  );
}
