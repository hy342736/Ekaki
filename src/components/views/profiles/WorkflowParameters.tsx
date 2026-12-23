import { Button } from '@/components/ui/button';
import { workflowFieldLabels, type ParameterEdit, type WorkflowCandidate, type WorkflowOutput } from '@/lib/customWorkflows';
import { ASPECT_RATIO_PRESETS } from '@/lib/generationOverrides';
import type { WorkflowHealthReport } from '@/lib/workflowDoctor';
import { samplingFlow } from '@/lib/workflowGuide';

const labels: Record<string, string> = {
  width: '宽度', height: '高度', seed: '种子', noise_seed: '噪声种子', steps: '步数', cfg: 'CFG',
  denoise: '重绘强度', scale_by: '缩放倍率', alpha: '锐化强度', strength_model: '模型权重', strength_clip: 'CLIP 权重',
};
const control = 'min-w-0 rounded-control border border-border-subtle bg-surface px-2.5 py-1.5 text-[13px] text-ink focus:border-primary';

interface Props {
  output: WorkflowOutput;
  guide?: WorkflowHealthReport['guide'];
  disabled: boolean;
  edits: Record<string, ParameterEdit>;
  onChange: (edits: Record<string, ParameterEdit>) => void;
  onApply: () => void;
  onUndo?: () => void;
}

function key({ nodeId, input }: WorkflowCandidate) {
  return JSON.stringify([nodeId, input]);
}

export function WorkflowParameters({ output, guide, disabled, edits, onChange, onApply, onUndo }: Props) {
  const { fields } = output;
  const prompts = new Map<string, { item: WorkflowCandidate; label: string }>();
  for (const field of ['positive', 'character', 'style', 'negative'] as const) {
    for (const item of fields[field]) {
      const prior = prompts.get(key(item));
      const label = prior ? prior.label + ' / ' + workflowFieldLabels[field] : workflowFieldLabels[field];
      prompts.set(key(item), { item, label });
    }
  }
  const groups = new Map<string, WorkflowCandidate[]>();
  for (const item of [...fields.width, ...fields.height, ...fields.seed, ...fields.steps, ...fields.cfg, ...output.extras]) {
    const group = groups.get(item.nodeId) ?? [];
    group.push(item);
    groups.set(item.nodeId, group);
  }
  if (!prompts.size && !groups.size) return <p className="text-xs text-ink-muted">此输出没有可直接调整的创作参数。</p>;

  const flow = guide ? samplingFlow(guide.nodes, guide.stages) : [];
  const orderedIds = new Set([
    ...fields.width.map(item => item.nodeId),
    ...flow.map(stage => stage.nodeId).filter(id => groups.has(id)),
    ...groups.keys(),
  ]);
  const count = Object.keys(edits).length;
  const value = (item: WorkflowCandidate) => edits[key(item)]?.value ?? item.current;
  function change(...updates: [WorkflowCandidate, string][]) {
    const next = { ...edits };
    for (const [item, value] of updates) {
      if (value === item.current) delete next[key(item)];
      else next[key(item)] = { nodeId: item.nodeId, input: item.input, value };
    }
    onChange(next);
  }

  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-3 border-y border-border-subtle py-3 text-xs text-ink-secondary"
      onKeyDown={e => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault(); }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink">创作参数</h3>
        {onUndo && !count && <Button type="button" variant="ghost" size="sm" onClick={onUndo}>撤销调参</Button>}
      </div>
      {prompts.size > 0 && <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr))]">
        {[...prompts].map(([id, { item, label }]) => (
          <label key={id} className="min-w-0 space-y-1">
            <span>{label} <span className="font-mono text-ink-muted" title={item.title}>#{item.nodeId}.{item.input}</span></span>
            <textarea className={control + ' block w-full resize-y leading-5'} rows={3} value={value(item)}
              onChange={e => change([item, e.target.value])} />
          </label>
        ))}
      </div>}
      {[...orderedIds].map(id => {
        const items = groups.get(id)!;
        const first = items[0];
        const width = items.find(item => item.input === 'width');
        const height = items.find(item => item.input === 'height');
        const stage = flow.find(s => s.nodeId === id);
        const title = width || height ? '画幅'
          : first.input.startsWith('strength_') ? 'LoRA · ' + first.title
          : first.input === 'scale_by' || first.input === 'alpha' ? '后处理'
          : stage?.masked ? '局部重绘' : stage?.previous ? (flow.length === 2 ? '二采' : '后续采样')
          : flow.some(s => s.previous === id) ? '基础采样' : '采样';
        return (
          <div key={id} className="flex flex-wrap items-end gap-x-3 gap-y-1.5 border-t border-border-subtle pt-2">
            <div className="w-32 max-w-full break-all pb-2 font-medium text-ink"
              title={stage?.previous ? first.classType + ' · 来自 #' + stage.previous : first.classType}>
              {title} <span className="font-mono text-ink-muted">#{id}</span>
            </div>
            {items.map(item => {
              const seed = item.input === 'seed' || item.input === 'noise_seed';
              const label = labels[item.input];
              return (
                <label key={item.input} className={seed ? 'min-w-0 flex-[2_1_178px] space-y-1' : 'min-w-0 flex-[1_1_84px] space-y-1'}>
                  <span>{label}</span>
                  <input aria-label={label + ' #' + id} className={control + ' block w-full font-mono tabular-nums'}
                    type={seed ? 'text' : 'number'} inputMode={seed ? 'numeric' : 'decimal'} step={seed ? undefined : 'any'}
                    value={value(item)} onChange={e => change([item, e.target.value])} />
                </label>
              );
            })}
            {width && height && <select aria-label={'画幅预设 #' + id} className={control + ' max-w-full flex-[1_1_160px]'} value=""
              onChange={e => {
                const preset = ASPECT_RATIO_PRESETS[Number(e.target.value)];
                change([width, String(preset.width)], [height, String(preset.height)]);
              }}>
              <option value="" disabled>画幅预设</option>
              {ASPECT_RATIO_PRESETS.map((p, i) => <option key={p.ratio} value={i}>{p.label} · {p.width} × {p.height}</option>)}
            </select>}
          </div>
        );
      })}
      {count > 0 && <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-ink-secondary">已改 {count} 项，应用到 API 副本后可试跑或保存。</span>
        <Button type="button" size="sm" variant="ghost" onClick={() => onChange({})}>放弃修改</Button>
        <Button type="button" size="sm" onClick={onApply}>应用参数</Button>
      </div>}
    </fieldset>
  );
}
