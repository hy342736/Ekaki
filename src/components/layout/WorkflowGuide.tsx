import { useEffect, useRef, useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import { workflowFieldLabels, type WorkflowField } from '@/lib/customWorkflows';
import { getLlmSettings, workflowNodeInfo, type WorkflowNodeInfo } from '@/lib/tauri-ipc';
import { groupPurpose, nodePurpose, samplingFlow, traceOutput, type GuideTopology } from '@/lib/workflowGuide';
import type { WorkflowHealthReport } from '@/lib/workflowDoctor';
import { useStudioStore } from '@/stores/studioStore';
import type { WorkflowTopology } from '@/types/studio';

const field = 'min-w-0 rounded-control border border-border-subtle bg-surface px-2 py-1.5 text-xs text-ink focus:border-primary';
const action = 'shrink-0 rounded-control bg-primary-soft px-2 py-1.5 font-semibold text-primary-text hover:bg-surface-subtle disabled:opacity-50';

export function WorkflowGuide({ topology }: { topology: WorkflowTopology }) {
  const outputs = topology.nodes.filter((n) => n.mode !== 2 && n.mode !== 4 && ['SaveImage', 'PreviewImage'].includes(n.classType));
  const [output, setOutput] = useState(topology.saved?.outputId ?? outputs.find(n => n.classType === 'SaveImage')?.id ?? outputs[0]?.id ?? '');
  const endpoint = useStudioStore(s => s.comfyEndpoint);
  return (
    <div className="space-y-2.5 text-xs text-ink-secondary">
      {topology.canvasWarning && (
        <details className="rounded-control bg-warn-soft px-2.5 py-1.5 text-[11px] leading-5 text-warn-text">
          <summary className="cursor-pointer font-medium">仅按画布连线分析，实际分支待确认</summary>
          <p className="break-words">{topology.canvasWarning}</p>
        </details>
      )}
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-semibold text-ink">出图流程</span>
        {outputs.length > 1 ? (
          <select aria-label="查看输出" className={field} value={output} onChange={e => setOutput(e.target.value)}>
            {outputs.map(n => <option key={n.id} value={n.id}>{nodePurpose(n)} #{n.id}{topology.saved?.outputId === n.id ? ' · 已绑定' : ''}</option>)}
          </select>
        ) : <span className="text-[11px] text-ink-muted">{output ? '输出 #' + output : '未识别标准输出 · 查看全部节点'}</span>}
      </div>
      <OutputGuide key={endpoint + '/' + output} topology={topology} output={output} endpoint={endpoint} />
    </div>
  );
}

export function OutputGuide({ topology, output, endpoint, health }: {
  topology: GuideTopology;
  output: string;
  endpoint: string;
  health?: WorkflowHealthReport;
}) {
  const { nodes, classes, groups, stages, loras, bindings } = traceOutput(topology, output, Boolean(health));
  const sampling = samplingFlow(nodes, stages);
  const samplingById = new Map(sampling.map(step => [step.nodeId, step]));
  const canvasOnly = Boolean(topology.canvasWarning || health?.conversionError);
  const serial = sampling.some(step => step.previous);
  const issues = health?.comfyOnline && (health.missingNodes.length > 0 || health.models.some(model => model.status === 'missing') || health.uncertainties.length > 0);
  const [type, setType] = useState('');
  const [info, setInfo] = useState<WorkflowNodeInfo | null>();
  const [checking, setChecking] = useState(false);
  const [lookupError, setLookupError] = useState('');
  const [question, setQuestion] = useState('');
  const [reply, setReply] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function lookup() {
    setChecking(true);
    setLookupError('');
    try {
      setInfo(await workflowNodeInfo(endpoint, type));
    } catch (err) {
      setLookupError(String(err));
    } finally {
      setChecking(false);
    }
  }

  async function ask(preset?: string) {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const route = await getLlmSettings();
      if (!route) throw new Error('请先在「设置 → 对话 API」中配置对话模型。');
      const { explainWorkflow } = await import('@/lib/studioAgent');
      if (controller.signal.aborted) return;
      const answer = await explainWorkflow(route, {
        问题: preset || question.trim() || (type ? '解释选中节点在这条分支的作用及注意事项。' : '这套工作流如何出图？我应该从哪里开始调整？'),
        上次讲解: !preset && question.trim() ? reply || undefined : undefined,
        输出: output || '未识别，以下为全图',
        依据: canvasOnly ? '仅画布连线' : '执行图静态依赖',
        节点: nodes.map(n => [n.id, groups.has(n.id) ? '子图' : n.classType, n.inputs,
          n.mode === 4 ? '旁路' : n.mode === 2 ? '停用' : '']),
        子图内候选类型: Object.fromEntries(groups),
        采样: stages.map(({ nodeId, steps, cfg, sampler, scheduler, denoise, width, height }) =>
          ({ nodeId, steps, cfg, sampler, scheduler, denoise, width, height })),
        采样衔接: sampling,
        LoRA: loras.map(({ nodeId, modelWeight, clipWeight }) => ({ nodeId, modelWeight, clipWeight })),
        已确认绑定: bindings,
        当前体检: health && {
          状态: health.comfyOnline ? '已读取本机节点定义' : '离线，插件和模型未核验',
          缺失节点: health.missingNodes.map(n => ({
            类型: n.classType, 节点: n.nodeIds, 子图内: n.inSubgraph,
            来源状态: n.resolutionStatus, 注册包: n.resolutionStatus === 'installable' ? n.packageId : undefined,
          })),
          待确认模型: health.models.filter(m => m.status !== 'ok').map(m => ({
            节点: m.nodeId, 类型: m.modelType, 状态: m.status, 本机同类候选数: m.availableOptions.length,
          })),
          待核对连线: health.uncertainties.map(({ code, nodeIds }) => ({ code, nodeIds })),
        },
        选中节点: type ? { type, ids: classes.get(type), 定义: info === null ? '当前服务未返回定义' : info } : undefined,
      }, controller.signal);
      if (controller.signal.aborted) return;
      setReply(answer);
      if (!preset) setQuestion('');
    } catch (err) {
      if (!controller.signal.aborted) setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  const milestones = nodes.filter(n => nodePurpose(n) || groups.has(n.id));
  return (
    <>
      {groups.size > 0 && <p className="text-[11px] text-ink-muted">子图用途按内部节点推测，开关状态需在画布核对。</p>}
      {canvasOnly && health && <p className="text-[11px] text-warn-text">仅按画布连线分析，实际分支需在 ComfyUI 核对。</p>}
      <ol className="max-h-52 overflow-auto border-l border-border-subtle pl-2.5 leading-6">
        {milestones.map(n => {
          const stage = stages.find(s => s.nodeId === n.id);
          const members = groups.get(n.id);
          const step = samplingById.get(n.id);
          const purpose = step?.masked ? '局部重绘'
            : step?.previous && nodePurpose(n) === '采样生成' ? '后续采样'
            : nodePurpose(n);
          const params = stage ? [
            step?.previous && '接 #' + step.previous,
            step?.previous && step.resized && '期间调整尺寸',
            step?.model,
            stage.steps != null && stage.steps + ' 步', stage.cfg != null && 'CFG ' + stage.cfg,
            stage.denoise != null && '重绘强度 ' + stage.denoise,
          ].filter(Boolean).join(' · ') : n.classType;
          return (
            <li key={n.id} className="flex items-baseline gap-2">
              <span className="w-12 shrink-0 truncate font-mono text-[11px] text-ink-muted" title={'#' + n.id}>#{n.id}</span>
              <span className="max-w-[55%] shrink-0 truncate font-medium text-ink">{members ? groupPurpose(members) : purpose}</span>
              <span className="min-w-0 break-words text-[11px] leading-4" title={members?.join('、') ?? n.classType}>
                {members ? members.join('、') : params}
              </span>
            </li>
          );
        })}
        {!milestones.length && <li>未识别常见处理阶段，可按节点类型查看。</li>}
      </ol>
      {bindings && Object.keys(bindings).length > 0 && <p className="leading-5">工作台已绑定 · {Object.entries(bindings).map(([name, item]) =>
        workflowFieldLabels[name as WorkflowField] + ' #' + item.nodeId).join('、')}</p>}
      <div className="flex gap-1.5">
        <select aria-label="查看节点与插件" className={field + ' flex-1'} value={type} disabled={checking || busy}
          onChange={event => { setType(event.target.value); setReply(''); setError(''); setInfo(undefined); setLookupError(''); }}>
          <option value="">节点与插件 · {classes.size} 种</option>
          {[...classes].map(([name, ids]) => <option key={name} value={name}>{name} · {ids.map(id => '#' + id).join(' ')}</option>)}
        </select>
        {type && <button type="button" disabled={checking || busy} onClick={lookup} className={action}>{checking ? '查询中' : '查节点定义'}</button>}
      </div>
      {type && <div className="space-y-1 break-words text-[11px] leading-5">
        {nodes.filter(n => classes.get(type)?.includes(n.id)).map(n =>
          <p key={n.id}>#{n.id}{groups.has(n.id) ? ' 子图内 · 实际分支待确认' : ''} {n.inputs.map(([name, id]) => name + ' ← #' + id).join(' · ')}</p>)}
        {info && <>
          {info.module && <p className="font-mono">{info.module}</p>}
          {info.description && <p>{info.description}</p>}
          {!!info.inputs.length && <p>输入 · {info.inputs.join('、')}</p>}
          {!!info.outputs.length && <p>输出 · {info.outputs.join('、')}</p>}
        </>}
        {info === null && <p>当前 ComfyUI 没有返回这个节点的定义，请核对插件或前端节点。</p>}
        {lookupError && <p role="alert" className="text-warn-text">{lookupError}</p>}
      </div>}
      {reply && <p role="status" className="whitespace-pre-wrap break-words border-t border-border-subtle pt-2 leading-5 text-ink">{reply}</p>}
      {error && <p role="alert" className="break-words text-warn-text">{error}</p>}
      {(issues || serial) && <div className="flex flex-wrap gap-x-3 gap-y-1">
        {issues && <button type="button" disabled={busy || checking} className="text-primary-text hover:underline disabled:opacity-50"
          onClick={() => void ask('为了让选中输出跑起来，我应该先处理什么？')}>先修什么</button>}
        {serial && <button type="button" disabled={busy || checking} className="text-primary-text hover:underline disabled:opacity-50"
          onClick={() => void ask('后续采样起什么作用？我想调整效果，应该改哪个节点的什么参数？')}>后续采样怎么调</button>}
      </div>}
      <div className="flex gap-1.5">
        <input aria-label="工作流问题" disabled={busy} className={field + ' flex-1'} value={question} onChange={e => setQuestion(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            if (!e.nativeEvent.isComposing && !busy && !checking) void ask();
          }}
          placeholder={type ? '这个节点有什么作用？' : '这套工作流怎么用？'} />
        {busy ? <button type="button" onClick={() => request.current?.abort()} className={action + ' flex items-center gap-1'}><Loader2 className="size-3 animate-spin" />停止</button>
          : <button type="button" onClick={() => void ask()} disabled={checking} className={action + ' flex items-center gap-1'}><Sparkles className="size-3.5" />AI 讲解</button>}
      </div>
      <p className="text-[10.5px] leading-4 text-ink-muted">提问时将流程结构、采样参数、体检摘要和已查节点说明发给对话模型，不附带原图和提示词正文。</p>
    </>
  );
}
