import { useEffect, useState } from 'react';
import { GenerationFields } from '@/components/recipe/GenerationFields';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { useAgentApprovals } from '@/lib/agentPermissions';
import { readGenerationDraft, type GenerationDraft } from '@/lib/generationOverrides';
import { useStudioStore } from '@/stores/studioStore';

export function AgentApprovalDialog() {
  const request = useAgentApprovals((state) => state.pending[0]);
  const pushOverlay = useStudioStore((s) => s.pushOverlay);
  const popOverlay = useStudioStore((s) => s.popOverlay);

  useEffect(() => {
    if (!request) return;
    pushOverlay();
    return popOverlay;
  }, [request, pushOverlay, popOverlay]);

  return request ? <ApprovalForm key={request.id} request={request} /> : null;
}

function ApprovalForm({ request }: { request: ReturnType<typeof useAgentApprovals.getState>['pending'][number] }) {
  const permissionMode = useStudioStore((s) => s.agentPermissionMode);
  const setAgentPermissionMode = useStudioStore((s) => s.setAgentPermissionMode);
  const [draft, setDraft] = useState<GenerationDraft>({});
  const generation = request.generation;
  const revision = generation?.revision;
  const source = revision?.recipe;
  const [adjust, setAdjust] = useState(false);
  const bindings = source?.customWorkflow?.bindings;
  const samplingFields = (['steps', 'cfg'] as const).filter((field) =>
    !bindings || bindings[field]);
  const visibleDraft = { ...generation?.draft, ...draft };
  const { values, errors } = readGenerationDraft(visibleDraft, !!source?.customWorkflow);
  const hasErrors = Object.values(errors).some(Boolean);
  const isTextParameters = typeof request.parameters === 'string';
  const parameters: string = typeof request.parameters === 'string'
    ? request.parameters
    : JSON.stringify(generation && request.parameters && typeof request.parameters === 'object'
      ? Object.fromEntries(Object.entries(request.parameters).filter(([key]) => !['positive', 'negative', 'steps', 'cfg', 'width', 'height', 'batchCount'].includes(key)))
      : request.parameters, null, 2);

  const edits = generation ? {
    ...(draft.positive !== undefined && values.positive ? { positive: values.positive } : {}),
    ...(draft.negative !== undefined ? { negative: values.negative } : {}),
    ...(draft.steps !== undefined ? { steps: values.steps } : {}),
    ...(draft.cfg !== undefined ? { cfg: values.cfg } : {}),
    ...(draft.width !== undefined ? { width: values.width } : {}),
    ...(draft.height !== undefined ? { height: values.height } : {}),
    ...(draft.batchCount !== undefined ? { batchCount: values.batchCount } : {}),
  } : undefined;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) request.resolve(false); }}>
      <DialogContent hideClose className="max-h-[calc(100dvh-2rem)] overflow-y-auto" onPointerDownOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{request.label}</DialogTitle>
          <DialogDescription>{request.scope}</DialogDescription>
        </DialogHeader>
        {request.missingLoras && (
          <ul className="max-h-40 overflow-y-auto break-all font-mono text-xs text-warn-text">
            {request.missingLoras.map((name) => <li key={name}>{name}</li>)}
          </ul>
        )}
        {revision && source && (
          <div className="grid gap-2 text-[13px] text-ink-secondary">
            <p className="truncate font-semibold text-ink" title={revision.title}>{revision.title}</p>
            <div className="max-h-36 overflow-auto break-words">
              {revision.find ? <><del className="text-danger-text">{revision.find}</del> → </> : '追加 '}
              <ins className="text-keep-text no-underline">{revision.text}</ins>
            </div>
            <div className="grid gap-1 border-y border-border-subtle py-2 font-mono text-xs tabular-nums">
              <span className="break-all">保持原图 · {source.workflowName || source.checkpoint}
                {source.width > 0 && source.height > 0 && ` · ${source.width} × ${source.height}`}</span>
              <span>{(!bindings || bindings.seed) && `Seed ${source.seed} · `}LoRA 沿用原图</span>
              {samplingFields.map((field) => (
                <span key={field}>{field === 'steps' ? '步数' : 'CFG'} {source[field]}
                  {values[field] !== undefined && values[field] !== source[field] && ` → ${values[field]}`}</span>
              ))}
            </div>
            {samplingFields.length > 0 && <label className="flex items-center gap-2">
              <input type="checkbox" checked={adjust} onChange={(event) => {
                setAdjust(event.target.checked);
                setDraft({});
              }} />调整采样参数
            </label>}
            {adjust && <div className="flex gap-3">
              {samplingFields.map((field) => (
                <label key={field} className="grid min-w-0 gap-1">
                  {field === 'steps' ? '步数' : 'CFG'}
                  <input inputMode={field === 'steps' ? 'numeric' : 'decimal'} placeholder={String(source[field])}
                    value={draft[field] ?? ''} aria-invalid={errors[field]}
                    onChange={(event) => setDraft({ ...draft, [field]: event.target.value })}
                    className="min-w-0 rounded-control border border-border-subtle bg-canvas px-2 py-1.5 font-mono tabular-nums aria-invalid:border-danger" />
                </label>
              ))}
            </div>}
          </div>
        )}
        {request.codingPreview?.kind === 'command' && (
          <div className="grid gap-1.5 rounded-chip border border-border-subtle bg-app p-2.5 text-xs">
            {request.codingPreview.remoteHostWarning && (
              <p role="alert" className="rounded-control border border-warn/40 bg-warn-soft px-2.5 py-1.5 font-medium text-warn-text">
                {request.codingPreview.remoteHostWarning}
              </p>
            )}
            {request.codingPreview.highRiskReason && (
              <p role="alert" className="rounded-control border border-danger/40 bg-danger-soft px-2.5 py-1.5 font-medium text-danger-text">
                {request.codingPreview.highRiskReason}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 text-ink-muted">
              <span className="truncate font-mono">工作目录：{request.codingPreview.cwd || '默认当前目录'}</span>
              {request.codingPreview.timeoutSec ? (
                <span className="shrink-0 font-mono tabular-nums">超时 {request.codingPreview.timeoutSec}s</span>
              ) : null}
            </div>
            <pre className="max-h-44 overflow-auto rounded-control bg-island-dark px-2.5 py-2 font-mono text-[12px] whitespace-pre-wrap break-all text-ink-on-dark">
              {request.codingPreview.command}
            </pre>
          </div>
        )}
        {(request.codingPreview?.kind === 'edit' || request.codingPreview?.kind === 'write') && (
          <div className="grid gap-1.5 rounded-chip border border-border-subtle bg-app p-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="truncate font-mono font-semibold text-ink">{request.codingPreview.path}</span>
              {request.codingPreview.summary ? (
                <span className="shrink-0 text-ink-muted">{request.codingPreview.summary}</span>
              ) : null}
            </div>
            <div className="max-h-56 overflow-auto rounded-control border border-border-subtle bg-surface font-mono text-[11.5px]">
              {request.codingPreview.diffLines.map((line, index) => (
                <div
                  key={index}
                  className={
                    line.kind === 'add'
                      ? 'bg-keep-soft px-2 py-0.5 whitespace-pre-wrap break-all text-keep-text'
                      : line.kind === 'del'
                        ? 'bg-danger-soft px-2 py-0.5 whitespace-pre-wrap break-all text-danger-text'
                        : 'px-2 py-0.5 whitespace-pre-wrap break-all text-ink-muted'
                  }
                >
                  {line.kind === 'add' ? `+ ${line.text}` : line.kind === 'del' ? `- ${line.text}` : line.text}
                </div>
              ))}
            </div>
          </div>
        )}
        {request.codingPreview?.kind === 'workflow' && (
          <div className="grid gap-1.5 rounded-chip border border-border-subtle bg-app p-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-semibold text-ink">
                {request.codingPreview.isUpdate ? '更新工作流' : '新建工作流'} · {request.codingPreview.name}
              </span>
              <span className="shrink-0 font-mono text-ink-muted tabular-nums">
                {request.codingPreview.nodeCount} 个节点
              </span>
            </div>
            {request.codingPreview.nodeSummary.length > 0 && (
              <ul className="max-h-40 overflow-auto rounded-control border border-border-subtle bg-surface px-2.5 py-1.5 font-mono text-[11px] text-ink-secondary">
                {request.codingPreview.nodeSummary.map((line, idx) => (
                  <li key={idx} className="truncate">{line}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {!revision && !request.codingPreview && parameters && parameters !== '{}' && (
          <pre className={`${isTextParameters ? 'max-h-60' : 'max-h-40'} overflow-auto rounded-chip bg-app p-2.5 font-mono text-[12px] whitespace-pre-wrap wrap-anywhere text-ink-secondary`}>
            {parameters}
          </pre>
        )}
        {generation && !revision && <GenerationFields draft={visibleDraft} errors={errors} positiveRequired onChange={(field, value) => {
          setDraft((current) => ({ ...current, [field]: value }));
        }} />}
        <div className="truncate text-[12px] text-ink-muted">{request.session}</div>
        <DialogFooter className="flex-wrap gap-2">
          <button
            type="button"
            onClick={() => request.resolve(false)}
            className="rounded-chip border border-border-subtle px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-primary"
          >
            {request.missingLoras ? '取消' : '拒绝'}
          </button>
          {permissionMode === 'ask' && !request.requiresApproval && (
            <button
              type="button"
              disabled={hasErrors || Boolean(generation && !values.positive)}
              onClick={() => {
                setAgentPermissionMode('auto');
                request.resolve(true, edits);
              }}
              className="rounded-chip border border-primary/40 bg-primary-soft px-3 py-1.5 text-[13px] font-medium text-primary-text hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50"
            >
              自动放行本机查询
            </button>
          )}
          <button
            type="button"
            disabled={hasErrors || Boolean(generation && !values.positive)}
            onClick={() => request.resolve(true, edits)}
            className="rounded-chip bg-primary px-3 py-1.5 text-[13px] font-semibold text-ink-on-dark hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50"
          >
            {request.missingLoras ? '仅本次跳过' : '仅允许这次'}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
