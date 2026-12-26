import { useEffect, useRef, useState } from 'react';
import { readCreationFile, type CreationFile } from '@/lib/creationFiles';
import type { WorkflowFile } from '@/components/layout/CreationFiles';
import { WorkflowHealthPanel } from './WorkflowHealthPanel';
import { WorkflowPatchPanel } from './WorkflowPatchPanel';
import { WorkflowParameters } from './WorkflowParameters';
import {
  applyWorkflowModelReplacements, exportRepairedWorkflow, inspectWorkflowHealth,
  type ModelReplacement, type WorkflowHealthReport,
} from '@/lib/workflowDoctor';
import { Button } from '@/components/ui/button';
import {
  applyWorkflowParameters,
  deleteCustomWorkflow,
  inspectCustomWorkflow,
  listCustomWorkflows,
  readComfyWorkflowJson,
  readCustomWorkflowForEdit,
  receiveBridgeWorkflow,
  saveCustomWorkflow,
  workflowFieldLabels,
  type SavedWorkflow,
  type ParameterEdit,
  type PatchPreview,
  type WorkflowBindings,
  type WorkflowCandidate,
  type WorkflowField,
  type WorkflowOutput,
} from '@/lib/customWorkflows';
import { isTauriRuntime, listComfyWorkflows } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';

const fields = Object.keys(workflowFieldLabels) as WorkflowField[];
const inputClass = 'w-full rounded-control border border-border-subtle bg-surface px-2.5 py-1.5 text-[13px] text-ink focus:border-primary';

type Choices = Partial<Record<WorkflowField, string>>;

interface ImportDraft {
  original: string;
  sourceCanvasJson?: string;
  conversionError?: string;
  workflowJson: string;
  outputs: WorkflowOutput[];
  replacing?: SavedWorkflow;
  editingExisting?: boolean;
  name: string;
  patch?: { before: ImportDraft; choices: Choices; changes: string[]; warnings: string[] };
  tuned?: { before: ImportDraft; warnings: string[] };
}

function candidateKey({ nodeId, input, classType }: Pick<WorkflowCandidate, 'nodeId' | 'input' | 'classType'>) {
  return JSON.stringify([nodeId, input, classType]);
}

function localWorkflowName(path: string) {
  return path.replace(/^.*[\\/]/, '').replace(/\.json$/i, '');
}

function pickBestOutput(outputs: WorkflowOutput[]): WorkflowOutput | undefined {
  if (outputs.length <= 1) return outputs[0];
  const score = (item: WorkflowOutput) =>
    (/saveimage|保存图像/i.test(item.title) ? 100 : 0) +
    fields.reduce((total, field) => total + (item.fields[field].length > 0 ? 1 : 0), 0);
  return [...outputs].sort((a, b) => score(b) - score(a))[0];
}

export interface WorkflowFileProps {
  pendingFile?: WorkflowFile;
  onConsumed: () => void;
  onOpenFile: (data: CreationFile) => void;
}

export function CustomWorkflowLibrary({ pendingFile, onConsumed, onOpenFile }: WorkflowFileProps) {
  const selected = useStudioStore((state) => state.selectedComfyWorkflow);
  const setSelected = useStudioStore((state) => state.setSelectedComfyWorkflow);
  const setNavSection = useStudioStore((state) => state.setNavSection);
  const showToast = useStudioStore((state) => state.showToast);
  const fileInput = useRef<HTMLInputElement>(null);
  const replacing = useRef<SavedWorkflow | undefined>(undefined);
  const [saved, setSaved] = useState<SavedWorkflow[]>([]);
  const [draft, setDraft] = useState<ImportDraft | null>(null);
  const [outputId, setOutputId] = useState('');
  const [choices, setChoices] = useState<Choices>({});
  const [processing, setBusy] = useState(false);
  const [trialRunning, setTrialRunning] = useState(false);
  const [pendingPatch, setPendingPatch] = useState(false);
  const [edits, setEdits] = useState<Record<string, ParameterEdit>>({});
  const dirty = Object.keys(edits).length > 0;
  const busy = processing || trialRunning;
  const [error, setError] = useState('');

  const endpoint = useStudioStore((state) => state.comfyEndpoint);
  const comfyConnected = useStudioStore((state) => state.comfyConnected);
  const [localWorkflows, setLocalWorkflows] = useState<string[]>([]);
  const [localLoading, setLocalLoading] = useState(false);
  const [localError, setLocalError] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);
  const [quickNote, setQuickNote] = useState('');
  const [report, setReport] = useState<WorkflowHealthReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [healthError, setHealthError] = useState('');
  const [revision, setRevision] = useState(0);
  const [warnings, setWarnings] = useState<string[]>([]);
  const json = draft?.conversionError || outputId ? draft?.workflowJson : undefined;

  useEffect(() => {
    setReport(null);
    setHealthError('');
    if (!json) return;
    let active = true;
    setChecking(true);
    void inspectWorkflowHealth(json, endpoint, outputId || null).then(
      (next) => { if (active) setReport(next); },
      (failure) => { if (active) setHealthError(String(failure)); },
    ).finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, [json, endpoint, outputId, revision]);

  const desktop = isTauriRuntime();
  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void listCustomWorkflows().then(
      (items) => { if (active) setSaved(items); },
      (failure) => { if (active) setError(String(failure)); },
    );
    return () => { active = false; };
  }, [desktop]);

  useEffect(() => {
    if (!desktop || !comfyConnected) {
      setLocalWorkflows([]);
      setLocalError('');
      setLocalLoading(false);
      return;
    }
    let active = true;
    setLocalLoading(true);
    setLocalError('');
    void listComfyWorkflows(endpoint).then(
      (paths) => { if (active) setLocalWorkflows(paths.filter((path) => !path.startsWith('内置：'))); },
      (failure) => { if (active) setLocalError(String(failure)); },
    ).finally(() => { if (active) setLocalLoading(false); });
    return () => { active = false; };
  }, [desktop, comfyConnected, endpoint, localRefresh]);

  const output = draft?.outputs.find((item) => item.nodeId === outputId);
  const old = draft?.replacing;
  const lostOutput = old && !draft.conversionError && !draft?.outputs.some((item) => item.nodeId === old.outputId);
  const lostFields = old && (output || lostOutput)
    ? fields.flatMap((field) => {
        const binding = old.bindings[field];
        return binding && !output?.fields[field].some((candidate) => candidateKey(candidate) === candidateKey(binding))
          ? [{ field, binding }]
          : [];
      })
    : [];

  function chooseOutput(next?: WorkflowOutput, previous?: SavedWorkflow, preserveClosed = false) {
    setOutputId(next?.nodeId ?? '');
    const defaults: Partial<Record<WorkflowField, string>> = {};
    if (next) {
      for (const field of fields) {
        const candidates = next.fields[field];
        const oldBinding = previous?.bindings[field];
        const matching = oldBinding && candidates.find((candidate) => candidateKey(candidate) === candidateKey(oldBinding));
        if (matching) defaults[field] = candidateKey(matching);
        else if (preserveClosed && candidates.length > 0 && !oldBinding) defaults[field] = 'closed';
        else if (candidates.length === 1 && !oldBinding) defaults[field] = candidateKey(candidates[0]);
      }
    }
    setChoices(defaults);
  }

  const consumed = useRef<WorkflowFile | undefined>(undefined);
  useEffect(() => {
    if (!pendingFile || consumed.current === pendingFile) return;
    consumed.current = pendingFile;
    onConsumed();
    void inspectFile(pendingFile);
  }, [pendingFile, onConsumed]);

  async function inspectFile(file: File | WorkflowFile, previous?: SavedWorkflow) {
    setBusy(true);
    setError('');
    setEdits({});
    setWarnings([]);
    setQuickNote('');
    try {
      let workflowJson: string;
      if (file instanceof File) {
        const data = await readCreationFile(file);
        if (!previous && (data.image || data.recipe)) return onOpenFile(data);
        if (!data.workflowJson) throw new Error('文件中没有可用的工作流。');
        workflowJson = data.workflowJson;
      } else workflowJson = file.json;
      setDraft(null);
      let outputs: WorkflowOutput[] = [];
      let conversionError: string | undefined;
      try {
        outputs = await inspectCustomWorkflow(workflowJson);
      } catch (failure) {
        conversionError = String(failure);
      }
      const remembered = outputs.find((item) => item.nodeId === previous?.outputId);
      chooseOutput(remembered ?? (!previous && outputs.length === 1 ? outputs[0] : undefined), previous);
      setDraft({ original: workflowJson, conversionError, workflowJson, outputs, replacing: previous, name: previous?.name ?? file.name.replace(/\.json$/i, '') });
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function quickImportLocal(path: string, existing?: SavedWorkflow) {
    setBusy(true);
    setError('');
    setEdits({});
    setWarnings([]);
    setQuickNote('');
    setDraft(null);
    try {
      const payload = await readComfyWorkflowJson(endpoint, path);
      let outputs: WorkflowOutput[] = [];
      let conversionError: string | undefined;
      try {
        outputs = await inspectCustomWorkflow(payload.workflowJson);
      } catch (failure) {
        conversionError = String(failure);
      }
      const best = outputs.find((item) => item.nodeId === existing?.outputId) ?? pickBestOutput(outputs);
      chooseOutput(best, existing);
      if (best) {
        const autoOpenCount = fields.filter((field) => {
          const candidates = best.fields[field];
          const oldBinding = existing?.bindings[field];
          return (oldBinding && candidates.some((c) => candidateKey(c) === candidateKey(oldBinding))) || (candidates.length === 1 && !oldBinding);
        }).length;
        const pendingCount = fields.filter((field) => {
          const candidates = best.fields[field];
          const oldBinding = existing?.bindings[field];
          const matched = oldBinding && candidates.some((c) => candidateKey(c) === candidateKey(oldBinding));
          return !matched && candidates.length > 1;
        }).length;
        const actionLabel = existing ? '确认替换' : '保存并选用';
        setQuickNote(
          pendingCount === 0
            ? `已自动识别输出 #${best.nodeId}（${best.title}）并开放 ${autoOpenCount} 项参数，点击「${actionLabel}」即可在对话中随时切换尺寸与参数。`
            : `已自动识别输出 #${best.nodeId}（${best.title}）并开放 ${autoOpenCount} 项参数；另有 ${pendingCount} 项存在多个候选节点，请核对下方选项后点击「${actionLabel}」。`,
        );
      }
      setDraft({
        original: payload.workflowJson,
        sourceCanvasJson: payload.sourceCanvasJson ?? undefined,
        conversionError,
        workflowJson: payload.workflowJson,
        outputs,
        replacing: existing,
        name: existing?.name ?? localWorkflowName(path),
      });
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function receiveCanvas() {
    setBusy(true);
    setError('');
    setQuickNote('');
    try {
      const snapshot = await receiveBridgeWorkflow(endpoint);
      const { workflowJson, outputs } = snapshot;
      chooseOutput(outputs.length === 1 ? outputs[0] : undefined);
      setWarnings([]);
      setDraft({
        ...snapshot, original: workflowJson, name: 'ComfyUI 画布',
        conversionError: outputs.length ? undefined : '无法绑定成图输出，请在原生画布添加 SaveImage 后重新发送。',
      });
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function editSaved(workflow: SavedWorkflow) {
    setBusy(true);
    setError('');
    setEdits({});
    setDraft(null);
    setWarnings([]);
    setQuickNote('');
    try {
      const editable = await readCustomWorkflowForEdit(workflow.id);
      const currentOutput = editable.outputs.find((item) => item.nodeId === editable.summary.outputId)
        ?? (editable.outputs.length === 1 ? editable.outputs[0] : undefined);
      chooseOutput(currentOutput, editable.summary, true);
      setDraft({
        original: editable.workflowJson,
        sourceCanvasJson: editable.sourceCanvasJson ?? undefined,
        workflowJson: editable.workflowJson,
        outputs: editable.outputs,
        replacing: editable.summary,
        editingExisting: true,
        name: editable.summary.name,
      });
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function updateCopy(replacements?: ModelReplacement[]) {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      const result = replacements && await applyWorkflowModelReplacements(draft.workflowJson, replacements);
      setWarnings(result?.warnings ?? []);
      const workflowJson = result?.workflowJson ?? draft.original;
      const outputs = draft.conversionError ? [] : await inspectCustomWorkflow(workflowJson);
      setRevision(revision + 1);
      setDraft({ ...draft, workflowJson, outputs });
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  function applyPatch(preview: PatchPreview) {
    if (!draft || !output) return;
    const next = preview.outputs.find(item => item.nodeId === outputId)!;
    const updated = { ...choices };
    for (const field of fields) {
      if (output.fields[field].length === 1 && next.fields[field].length > 1 && choices[field] !== 'closed') {
        delete updated[field];
      }
    }
    setChoices(updated);
    setRevision(revision + 1);
    setDraft({
      original: preview.workflowJson, workflowJson: preview.workflowJson, outputs: preview.outputs,
      sourceCanvasJson: draft.sourceCanvasJson,
      name: draft.tuned ? draft.name : draft.name + ' · 改造副本',
      patch: { before: draft, choices, changes: preview.changes, warnings },
    });
    setWarnings([]);
    setError('');
  }

  async function applyParameters() {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      const { workflowJson, outputs } = await applyWorkflowParameters(draft.workflowJson, outputId, Object.values(edits));
      setRevision(revision + 1);
      setDraft({
        original: workflowJson, workflowJson, outputs, patch: draft.patch,
        sourceCanvasJson: draft.sourceCanvasJson,
        name: draft.tuned || draft.patch ? draft.name : draft.name + ' · 调参副本',
        tuned: { before: draft, warnings },
      });
      setWarnings([]);
      setEdits({});
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  function undoPatch() {
    if (!draft?.patch) return;
    setRevision(revision + 1);
    setChoices(draft.patch.choices);
    setWarnings(draft.patch.warnings);
    setDraft(draft.patch.before);
    setError('');
  }

  async function exportCopy(sourceCanvas?: string) {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      const path = await exportRepairedWorkflow(sourceCanvas ?? draft.workflowJson, draft.name + (sourceCanvas ? '_canvas.json' : '_repaired.json'));
      if (path) showToast(sourceCanvas ? '已导出发送时的原画布' : '已导出修复副本', 'keep');
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function removeSaved(workflow: SavedWorkflow) {
    if (!window.confirm(`确认删除已保存工作流「${workflow.name}」？`)) return;
    setBusy(true);
    setError('');
    try {
      await deleteCustomWorkflow(workflow.id);
      setSaved((items) => items.filter((item) => item.id !== workflow.id));
      if (selected === workflow.id) setSelected('');
      if (draft?.replacing?.id === workflow.id) setDraft(null);
      window.dispatchEvent(new Event('ekaki-template-saved'));
      showToast('已删除工作流「' + workflow.name + '」', 'info');
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!draft || !output) return;
    const bindings: WorkflowBindings = {};
    for (const field of fields) {
      const candidate = output.fields[field].find((item) => candidateKey(item) === choices[field]);
      if (candidate) {
        const { nodeId, input, classType } = candidate;
        bindings[field] = { nodeId, input, classType };
      }
    }
    setBusy(true);
    setError('');
    try {
      const workflow = await saveCustomWorkflow({
        id: old?.id, template: old?.template, name: draft.name, workflowJson: draft.workflowJson, outputId, bindings,
        sourceCanvasJson: draft.sourceCanvasJson,
      });
      setSaved((items) => [...items.filter((item) => item.id !== workflow.id), workflow]);
      setDraft(null);
      setQuickNote('');
      window.dispatchEvent(new Event('ekaki-template-saved'));
      if (!old) {
        setSelected(workflow.id);
        setNavSection('workspace');
      }
      showToast('已保存工作流「' + workflow.name + '」', 'keep');
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  const available = fields.filter(field => output?.fields[field].length);
  const modelChanged = draft?.workflowJson !== draft?.original;
  const undoTune = !modelChanged && draft?.tuned;
  const targets = available.map(field => choices[field]).filter(key => key && key !== 'closed');
  const duplicate = new Set(targets).size !== targets.length;
  const unresolved = available.filter(field => !choices[field]);
  const ready = output && !dirty && !duplicate && !unresolved.length;
  return (
    <section className="space-y-3 border-b border-border-subtle pb-4"
      onDragOver={event => event.preventDefault()}
      onDrop={event => {
        event.preventDefault();
        const file = event.dataTransfer.files[0];
        if (!file || busy) return;
        if (draft) return showToast('请先保存或取消当前工作流草稿。', 'warn');
        void inspectFile(file);
      }}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-[15px] font-semibold text-ink">自定义工作流</h2>
        <Button variant="secondary" size="sm" disabled={busy || !desktop || !!draft}
          onClick={() => void receiveCanvas()}>接收本机画布</Button>
        <Button variant="secondary" size="sm" disabled={busy || !desktop || !!draft} onClick={() => {
          replacing.current = undefined;
          fileInput.current?.click();
        }}>导入工作流</Button>
        <input ref={fileInput} type="file" hidden accept=".json,application/json,.png,image/png" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) void inspectFile(file, replacing.current);
          event.currentTarget.value = '';
        }} />
      </div>
      <p className="text-[12px] text-ink-secondary">支持工作流、配方 JSON 和含工作流的 PNG。也可以从 ComfyUI「文件」菜单发送画布。</p>
      {error && !dirty && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      {processing && <p role="status" className="text-[12px] text-ink-muted">{draft ? '正在处理…' : '正在读取工作流…'}</p>}
      {draft && (
        <form className="space-y-3 border-y border-border-subtle py-3" onSubmit={(event) => {
          event.preventDefault();
          if (ready && !busy && !pendingPatch) void save();
        }}>
          {draft.sourceCanvasJson && <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
            <span>已接收原生画布。调参和修复只改 API 副本。</span>
            <Button type="button" variant="ghost" size="sm" disabled={busy}
              onClick={() => void exportCopy(draft.sourceCanvasJson)}>导出原画布</Button>
          </div>}
          {quickNote && !draft.conversionError && <p role="status" className="text-[12px] text-primary-text">{quickNote}</p>}
          {!draft.conversionError && <>
            <label className="block space-y-1 text-[12px] text-ink-secondary">
              <span>工作流名称</span>
              <input disabled={busy} required className={inputClass} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </label>
            <label className="block space-y-1 text-[12px] text-ink-secondary">
              <span>最终成图输出</span>
              <select disabled={busy || dirty || !!draft.patch || !!draft.tuned} className={inputClass} value={outputId} onChange={(event) => chooseOutput(
                draft.outputs.find((item) => item.nodeId === event.target.value), old, draft.editingExisting,
              )}>
                <option value="" disabled>选择输出节点后开始体检</option>
                {draft.outputs.map((item) => <option key={item.nodeId} value={item.nodeId}>#{item.nodeId} · {item.title}</option>)}
              </select>
            </label>
          </>}
          {json && <WorkflowHealthPanel
            key={JSON.stringify([endpoint, outputId])}
            draftKey={revision} report={report} loading={checking} error={healthError}
            endpoint={endpoint} canSaveBinding={!draft.conversionError}
            conversionErrorFallback={draft.conversionError ?? null}
            modifiedInMemory={modelChanged}
            patched={!!draft.patch || !!draft.tuned}
            busy={busy || dirty} replacementWarnings={warnings}
            selectedOutputId={outputId} onSelectOutput={setOutputId}
            onRecheck={() => setRevision(revision + 1)}
            onApplyModelReplacements={updateCopy} onRevertOriginal={() => void updateCopy()}
            onExportRepaired={() => void exportCopy()}
          />}
          {output && <WorkflowParameters output={output} guide={report?.selectedOutputId === outputId ? report.guide : undefined}
            disabled={busy || pendingPatch} edits={edits} onChange={next => { setEdits(next); setError(''); }}
            onApply={() => void applyParameters()} onUndo={undoTune ? () => {
              setRevision(revision + 1);
              setWarnings(undoTune.warnings);
              setDraft(undoTune.before);
              setError('');
            } : undefined} />}
          {dirty && error && <p role="alert" className="text-[13px] text-danger-text">{error}</p>}
          {output && report?.convertibleToApi && report.selectedOutputId === outputId && (
            <WorkflowPatchPanel key={JSON.stringify([endpoint, outputId, revision])}
              report={report} endpoint={endpoint} outputId={outputId} workflowJson={draft.workflowJson}
              disabled={busy || checking || dirty} applied={draft.patch && (draft.tuned ? [] : draft.patch.changes)}
              onApply={applyPatch} onUndo={draft.tuned || modelChanged ? undefined : undoPatch}
              onRunningChange={setTrialRunning} onPendingChange={setPendingPatch} />
          )}
          {draft.patch && !draft.tuned && !modelChanged && healthError && <Button type="button" variant="ghost" size="sm" disabled={busy || dirty} onClick={undoPatch}>撤销改造</Button>}
          {(lostOutput || lostFields.length > 0) && (
            <div role="alert" className="space-y-1 text-[12px] text-warn-text">
              {lostOutput && <p>原输出节点 #{old?.outputId} 已失效。</p>}
              {lostFields.map(({ field, binding }) => (
                <p key={field}>{workflowFieldLabels[field]}原绑定 #{binding.nodeId}.{binding.input} 已失效。</p>
              ))}
            </div>
          )}
          {output && available.length > 0 && (
            <details open={duplicate || unresolved.length ? true : undefined} className="space-y-2 text-xs text-ink-secondary">
              <summary className="cursor-pointer font-semibold text-ink">对话可调项 · {targets.length} 项已开放</summary>
              {unresolved.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2">
                <span>选择对话时可改的位置，其他参数沿用当前工作流的值。</span>
                <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => {
                  const next = { ...choices };
                  for (const field of unresolved) next[field] = 'closed';
                  setChoices(next);
                }}>暂不开放待选项</Button>
              </div>}
              {duplicate && <p role="alert" className="text-warn-text">同一位置只能开放给一个字段，请调整选择。</p>}
              <div className="grid gap-x-3 gap-y-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr))]">
                {available.map(field => (
                  <label key={field} className="block min-w-0 space-y-1">
                    <span>{workflowFieldLabels[field]}{!choices[field] && ' · 请选择'}</span>
                    <select disabled={busy} className={inputClass} value={choices[field] ?? ''} onChange={event => setChoices({
                      ...choices, [field]: event.target.value,
                    })}>
                      <option value="" disabled>选择要开放的位置</option>
                      <option value="closed">不开放</option>
                      {output.fields[field].map(candidate => (
                        <option key={candidateKey(candidate)} value={candidateKey(candidate)}>
                          #{candidate.nodeId} · {candidate.title} · {candidate.input} · {candidate.current.slice(0, 45) || '空文本'}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
            </details>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { setDraft(null); setEdits({}); setError(''); setQuickNote(''); }}>取消</Button>
            {!draft.conversionError && <Button type="submit" size="sm" disabled={busy || pendingPatch || !ready || !draft.name.trim()}>
              {draft.patch || draft.tuned ? '保存副本并选用' : draft.editingExisting ? '保存修改' : old ? '确认替换' : '保存并选用'}
            </Button>}
          </div>
        </form>
      )}
      {saved.map((workflow) => (
        <div key={workflow.id} className="-mx-2 flex flex-wrap items-center justify-between gap-2 rounded-control border-t border-border-subtle/80 px-2 pt-2 pb-1 transition-colors hover:bg-surface/75">
          <div className="min-w-0">
            <span className="break-all text-[13px] font-medium text-ink">{workflow.name}</span>
            <span className="ml-2 font-mono text-[11px] text-ink-muted">
              {workflow.template && '模板 · '}输出 #{workflow.outputId} · 已开放 {Object.keys(workflow.bindings).length} 项
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void editSaved(workflow)}>编辑参数与映射</Button>
            <Button variant="ghost" size="sm" disabled={busy || !!draft} aria-label={'替换 ' + workflow.name} onClick={() => {
              replacing.current = workflow;
              fileInput.current?.click();
            }}>替换 JSON</Button>
            <Button variant="ghost" size="sm" disabled={busy} className="text-danger-text hover:text-danger" onClick={() => void removeSaved(workflow)}>删除</Button>
            <Button variant="secondary" size="sm" onClick={() => {
              if (selected !== workflow.id) setSelected(workflow.id, workflow.template);
              setNavSection('workspace');
            }}>{selected === workflow.id ? '返回对话' : '在对话中选用'}</Button>
          </div>
        </div>
      ))}
      <div className="space-y-2 border-t border-border-subtle pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[13px] font-semibold text-ink">本机 ComfyUI 工作流</h3>
          {comfyConnected && localWorkflows.length > 0 && (
            <span className="font-mono text-[11px] text-ink-muted">{localWorkflows.length} 个</span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto"
            disabled={busy || localLoading || !desktop || !comfyConnected}
            onClick={() => setLocalRefresh((value) => value + 1)}
          >
            {localLoading ? '读取中…' : '刷新列表'}
          </Button>
        </div>
        {!comfyConnected ? (
          <p className="text-[12px] text-ink-muted">连接本机 ComfyUI 后，可扫描并一键导入 workflows 目录中的工作流。</p>
        ) : localError ? (
          <p role="alert" className="text-[12px] text-danger-text">{localError}</p>
        ) : !localLoading && localWorkflows.length === 0 ? (
          <p className="text-[12px] text-ink-muted">未在 ComfyUI 工作流目录中找到 .json 文件。</p>
        ) : (
          localWorkflows.map((path) => {
            const name = localWorkflowName(path);
            const existing = saved.find((item) => item.name === name);
            return (
              <div key={path} className="-mx-2 flex flex-wrap items-center justify-between gap-2 rounded-control border-t border-border-subtle/80 px-2 pt-2 pb-1 transition-colors hover:bg-surface/75">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="break-all font-mono text-[12.5px] text-ink">{path}</span>
                  {existing && (
                    <span className="rounded-chip bg-keep-soft px-1.5 py-0.5 text-[11px] font-medium text-keep-text">已导入</span>
                  )}
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={busy || !!draft}
                  onClick={() => void quickImportLocal(path, existing)}
                >
                  {existing ? '重新导入' : '一键导入并开放参数'}
                </Button>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
