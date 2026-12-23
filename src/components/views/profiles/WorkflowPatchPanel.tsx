import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { previewWorkflowPatch, queueWorkflowTrial, type PatchPreview, type WorkflowPatch } from '@/lib/customWorkflows';
import { getLlmSettings, interruptComfy, recoverComfyJobs, subscribeComfyEvents } from '@/lib/tauri-ipc';
import type { WorkflowHealthReport } from '@/lib/workflowDoctor';

const options = [
  { key: 'scale', label: '放大倍率', value: 1.5, min: 1.01, max: 2 },
  { key: 'denoise', label: '二采强度', value: 0.25, min: 0.01, max: 1 },
  { key: 'sharpen', label: '锐化强度', value: 0.4, min: 0.01, max: 2 },
] as const;
const inputClass = 'min-w-0 rounded-control border border-border-subtle bg-surface px-2 py-1.5 text-xs text-ink focus:border-primary';

interface Props {
  workflowJson: string;
  outputId: string;
  endpoint: string;
  report: WorkflowHealthReport;
  disabled: boolean;
  applied?: string[];
  onApply: (preview: PatchPreview) => void;
  onUndo?: () => void;
  onRunningChange: (running: boolean) => void;
  onPendingChange: (pending: boolean) => void;
}

export function WorkflowPatchPanel({ workflowJson, outputId, endpoint, report, disabled, applied, onApply, onUndo, onRunningChange, onPendingChange }: Props) {
  const [request, setRequest] = useState('');
  const [patch, setPatch] = useState<WorkflowPatch>({});
  const [preview, setPreview] = useState<PatchPreview>();
  const [planning, setPlanning] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const selected = options.some(o => patch[o.key] !== undefined);
  const pending = !applied && (selected || !!request.trim() || planning);
  useEffect(() => {
    onPendingChange(pending);
    return () => onPendingChange(false);
  }, [onPendingChange, pending]);

  async function propose(withAi: boolean) {
    setPlanning(true);
    setPreview(undefined);
    setError('');
    const abort = new AbortController();
    controller.current = abort;
    try {
      let next = patch;
      if (withAi) {
        const route = await getLlmSettings();
        if (!route) throw new Error('请配置对话模型，或在下方手动选择改动。');
        const { planWorkflowPatch } = await import('@/lib/studioAgent');
        next = await planWorkflowPatch(route, {
          需求: request.trim(), 输出: outputId,
          连线: report.guide.nodes.map(n => [n.id, n.classType, n.inputs]),
        }, abort.signal);
        setPatch(next);
      }
      setPreview(await previewWorkflowPatch(workflowJson, outputId, next));
    } catch (err) {
      if (!abort.signal.aborted) setError(String(err));
    } finally {
      setPlanning(false);
    }
  }

  const blocked = !report.comfyOnline ? '连接 ComfyUI 后重新体检即可试跑。'
    : report.missingNodes.some(n => !n.inSubgraph) || report.models.some(m => m.status === 'missing' && !m.inSubgraph)
      ? '请先补齐当前输出缺少的节点和模型。' : '';
  const changes = applied ?? preview?.changes;
  return (
    <details open={applied ? true : undefined} className="space-y-2 border-b border-border-subtle pb-3 text-xs text-ink-secondary">
      <summary className="cursor-pointer font-semibold text-ink">{applied ? '已应用到副本' : '改造与试跑'}</summary>
      {!applied && <fieldset disabled={disabled || planning} className="min-w-0 space-y-2" onKeyDown={e => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault();
      }}>
        <div className="flex items-center gap-2">
          <input className={inputClass + ' flex-1'} aria-label="改造需求" placeholder="例如，放大 1.5 倍后再低强度二采"
            value={request} onChange={e => { setRequest(e.target.value); setPreview(undefined); }} />
          <Button type="button" size="sm" variant="secondary" disabled={!request.trim()} onClick={() => void propose(true)}>AI 拟方案</Button>
        </div>
        <p className="text-[11px] text-ink-muted">AI 仅接收你的需求和当前输出的节点连线。也可直接勾选步骤。</p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {options.map(({ key, label, value, min, max }) => (
            <div key={key} className="flex items-center gap-1.5">
              <label className="flex items-center gap-1.5">
                <input type="checkbox" className="accent-primary" checked={patch[key] !== undefined}
                  onChange={e => { setPatch({ ...patch, [key]: e.target.checked ? value : undefined }); setPreview(undefined); }} />
                {label}
              </label>
              {patch[key] !== undefined && <input type="number" aria-label={label + '数值'} className={inputClass + ' w-20'}
                min={min} max={max} step="0.01" value={Number.isNaN(patch[key]) ? '' : patch[key]}
                onChange={e => { setPatch({ ...patch, [key]: e.target.valueAsNumber }); setPreview(undefined); }} />}
            </div>
          ))}
          <Button type="button" size="sm" variant="secondary" disabled={!selected
            || options.some(o => patch[o.key] !== undefined && !Number.isFinite(patch[o.key]))}
            onClick={() => void propose(false)}>预览改动</Button>
          {pending && <Button type="button" size="sm" variant="ghost" onClick={() => {
            setPatch({}); setRequest(''); setPreview(undefined); setError('');
          }}>放弃方案</Button>}
        </div>
      </fieldset>}
      {planning && <p role="status">正在准备改造方案…</p>}
      {error && <p role="alert" className="break-words text-danger-text">{error}</p>}
      {changes && <div className="space-y-1 border-l-2 border-primary pl-2 leading-5">
        <p className="font-medium text-ink">输出 #{outputId} · {applied ? 'API 副本' : '改动预览'}</p>
        {changes.map(change => <p key={change}>{change}</p>)}
        {!applied && <p>仅改 API 副本，原画布布局保留在原文件中。</p>}
        {preview && <Button type="button" size="sm" disabled={disabled} onClick={() => onApply(preview)}>应用到副本</Button>}
        {applied && onUndo && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={onUndo}>撤销改造</Button>}
      </div>}
      {pending && !planning && !preview && <p>预览并应用改动后，即可试跑或保存副本。</p>}
      {!pending && <WorkflowTrial workflowJson={workflowJson} outputId={outputId} endpoint={endpoint}
        disabled={disabled} blocked={blocked} onRunningChange={onRunningChange} />}
    </details>
  );
}

function WorkflowTrial({ workflowJson, outputId, endpoint, disabled, blocked, onRunningChange }: Pick<Props, 'workflowJson' | 'outputId' | 'endpoint' | 'disabled' | 'onRunningChange'> & { blocked: string }) {
  const [job, setJob] = useState<{ shot_id: string; prompt_id: string }>();
  const [progress, setProgress] = useState('');
  const [image, setImage] = useState('');
  const [error, setError] = useState('');
  const current = useRef('');
  useEffect(() => () => onRunningChange(false), [onRunningChange]);

  function finish(url: string, failure = '') {
    onRunningChange(false);
    current.current = '';
    setJob(undefined);
    setProgress('');
    setImage(url);
    setError(failure);
  }

  useEffect(() => subscribeComfyEvents({
    onProgress: ev => { if (ev.shot_id === current.current) setProgress(`采样 ${ev.value} / ${ev.max}`); },
    onPreview: ev => { if (ev.shot_id === current.current) setImage(ev.data_url); },
    onCompleted: ev => { if (ev.shot_id === current.current) finish(ev.image_url); },
    onError: ev => { if (ev.shot_id === current.current) finish('', ev.error.title + ' · ' + ev.error.detail); },
  }), []);

  useEffect(() => {
    if (!job) return;
    const timer = window.setInterval(async () => {
      try {
        const [update] = await recoverComfyJobs(endpoint, [job]);
        if (current.current !== job.shot_id || !update) return;
        if (update.status === 'completed') finish(update.event.image_url);
        else finish('', update.event.error.detail);
      } catch (err) {
        if (current.current === job.shot_id) setError(String(err));
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [endpoint, job]);

  async function run() {
    onRunningChange(true);
    const shot = crypto.randomUUID();
    current.current = shot;
    setError('');
    setImage('');
    setProgress('正在核验并提交…');
    try {
      const prompt = await queueWorkflowTrial(workflowJson, outputId, endpoint, shot);
      if (current.current !== shot) return;
      setJob({ shot_id: shot, prompt_id: prompt });
      setProgress('已提交，等待出图…');
    } catch (err) {
      finish('', String(err));
    }
  }

  return (
    <div className="space-y-2 border-t border-border-subtle pt-2">
      <div className="flex flex-wrap items-center gap-2">
        {job ? <Button type="button" size="sm" variant="ghost" onClick={() => void interruptComfy(job.prompt_id, endpoint, job.shot_id)
          .catch(err => setError(String(err)))}>停止试跑</Button>
          : <Button type="button" size="sm" variant="secondary" disabled={disabled || !!blocked || !!progress} onClick={() => void run()}>试跑一张</Button>}
        <span role="status">{progress || blocked || (image ? '试跑完成' : '按当前副本的原有提示词运行，图片保存到 ComfyUI 的 ekaki/trials。')}</span>
      </div>
      {error && <p role="alert" className="break-words text-danger-text">{error}</p>}
      {image && <img src={image} alt={progress ? '试跑预览' : '试跑成图'} className="max-h-80 max-w-full object-contain" />}
    </div>
  );
}
