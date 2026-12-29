import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, ChevronDown, FileText, Image, ListTodo, Pause, Play, Search, Square, Trash2 } from 'lucide-react';
import { AutoCreationPlanEditor } from '@/components/views/auto/AutoCreationPlanEditor';
import { AutoCreationTaskResults } from '@/components/views/auto/AutoCreationTaskResults';
import { isCustomWorkflow, listCustomWorkflows, type SavedWorkflow } from '@/lib/customWorkflows';
import { formatFileSize } from '@/lib/documentAttachments';
import { isTauriRuntime, listComfyWorkflows } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';
import type { AutoCreationRun, AutoCreationStatus } from '@/types/autoCreation';

const modeLabels: Record<string, string> = {
  explore: '灵感抽卡',
  series: '主题系列',
  checklist: '素材清单',
};

const statusLabels: Record<AutoCreationStatus, string> = {
  planning: '整理计划中',
  awaiting_confirmation: '待确认计划',
  running: '创作中',
  paused: '已暂停',
  stopping: '正在停止',
  stopped: '已停止',
  completed: '已完成',
  failed: '失败',
  superseded: '已替代',
};

const terminalStatuses = new Set<AutoCreationStatus>(['completed', 'stopped', 'failed', 'superseded']);
const statusTones: Record<AutoCreationStatus, string> = {
  planning: 'bg-surface-subtle text-ink-secondary',
  awaiting_confirmation: 'bg-warn-soft text-warn-text',
  running: 'bg-primary-soft text-primary-text',
  paused: 'bg-warn-soft text-warn-text',
  stopping: 'bg-warn-soft text-warn-text',
  stopped: 'bg-surface-subtle text-ink-secondary',
  completed: 'bg-keep-soft text-keep-text',
  failed: 'bg-danger-soft text-danger-text',
  superseded: 'bg-surface-subtle text-ink-muted',
};

function fileName(path: string) {
  return path.split(/[\\/]/).pop() ?? path;
}

function TaskRecord({ run, workflowName, workflowOptions, projectName, sessionName }: {
  run: AutoCreationRun;
  workflowName: string;
  workflowOptions: Map<string, string>;
  projectName: string;
  sessionName: string;
}) {
  const shots = useStudioStore((state) => state.shots);
  const progress = useStudioStore((state) => run.status === 'running' || run.status === 'planning'
    ? state.messages.find((message) => message.id === run.messageId)?.content : undefined);
  const sessions = useStudioStore((state) => state.sessions);
  const pause = useStudioStore((state) => state.pauseAutoCreation);
  const resume = useStudioStore((state) => state.resumeAutoCreation);
  const stop = useStudioStore((state) => state.stopAutoCreation);
  const updatePlan = useStudioStore((state) => state.updateAutoCreationPlan);
  const updateRun = useStudioStore((state) => state.updateAutoCreationRun);
  const confirmPlan = useStudioStore((state) => state.confirmAutoCreationPlan);
  const retryPlanItem = useStudioStore((state) => state.retryAutoCreationPlanItem);
  const skipPlanItem = useStudioStore((state) => state.skipAutoCreationPlanItem);
  const deleteRun = useStudioStore((state) => state.deleteAutoCreationRun);
  const selectSession = useStudioStore((state) => state.selectSession);
  const setNavSection = useStudioStore((state) => state.setNavSection);
  const setSessionTab = useStudioStore((state) => state.setSessionTab);
  const openLightbox = useStudioStore((state) => state.openLightbox);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [requestDraft, setRequestDraft] = useState(run.request);
  const [workflowDraft, setWorkflowDraft] = useState(run.settings?.workflowId ?? '');
  const [widthDraft, setWidthDraft] = useState(run.settings?.width?.toString() ?? '');
  const [heightDraft, setHeightDraft] = useState(run.settings?.height?.toString() ?? '');
  const [pipelineDraft, setPipelineDraft] = useState(run.settings?.pipelineMode ?? 'single_pass');
  const shotsById = useMemo(() => new Map(shots.map((shot) => [shot.id, shot])), [shots]);
  const total = run.mode === 'checklist' ? run.plan?.length : typeof run.count === 'number' ? run.count : undefined;
  const ratio = total ? Math.min(100, Math.round((run.completedCount / total) * 100)) : undefined;
  const canDelete = terminalStatuses.has(run.status);
  const workflow = run.settings?.workflowId ? workflowName : '自动匹配工作流';
  const adjustable = ['awaiting_confirmation', 'running', 'paused'].includes(run.status);

  return (
    <article className="mb-3 rounded-card border border-border-subtle/65 bg-surface px-4 py-3.5 shadow-none transition-colors hover:border-border-strong/75">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="min-w-0 flex-1 text-sm font-semibold leading-6 text-ink">{run.request}</h3>
            {run.mode && (
              <span className="rounded-chip bg-surface-subtle px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
                {modeLabels[run.mode] ?? run.mode}
              </span>
            )}
            <span className={`rounded-chip px-2 py-0.5 text-[11px] font-semibold ${statusTones[run.status]}`}>{statusLabels[run.status]}</span>
          </div>
          {run.checklistFile && (
            <details className="mt-1.5 overflow-hidden rounded-control border border-border-subtle/70 bg-canvas">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1.5 text-[11.5px] hover:bg-app/60">
                <FileText className="size-3.5 shrink-0 text-primary-text" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-medium text-ink" title={run.checklistFile.localPath || run.checklistFile.name}>
                  {run.checklistFile.name}
                </span>
                <span className="shrink-0 font-mono text-[10.5px] text-ink-muted tabular-nums">
                  {run.checklistFile.lineCount} 行 · {formatFileSize(run.checklistFile.sizeBytes)}
                </span>
              </summary>
              <div className="border-t border-border-subtle/60 px-2.5 py-2">
                {run.checklistFile.localPath && (
                  <p className="mb-1 truncate font-mono text-[10.5px] text-ink-muted" title={run.checklistFile.localPath}>
                    {run.checklistFile.localPath}
                  </p>
                )}
                <pre className="max-h-48 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-ink-secondary">
                  {run.checklistFile.content}
                </pre>
              </div>
            </details>
          )}
          <p className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-[11px] text-ink-secondary">
            <span>{run.mode === 'checklist' && !run.plan ? '按清单完成' : `${run.completedCount} / ${total ? `${total} 张` : '持续'}`}</span>
            <span aria-hidden="true">·</span><span>{workflow}</span>
            <span aria-hidden="true">·</span><span>{run.settings?.width && run.settings?.height ? `${run.settings.width}×${run.settings.height}` : '工作流尺寸'}</span>
            <span aria-hidden="true">·</span><span>{run.settings?.pipelineMode === 'two_stage_hires' ? '二采' : '单次采样'}</span>
            {run.conceptLedger && run.conceptLedger.length > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>概念账本 {run.conceptLedger.length} 条</span>
              </>
            )}
          </p>
          <p className="mt-1 text-[11px] text-ink-muted">
            {projectName} · {sessionName} · {new Date(run.createdAt).toLocaleString()}
          </p>
          {ratio !== undefined && <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-subtle" aria-label={`任务进度 ${ratio}%`}>
            <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${ratio}%` }} />
          </div>}
          {progress?.startsWith('创作请求中断') && <p className="mt-1 text-xs text-warn-text">{progress}</p>}
          {run.error && <p role="alert" className="mt-2 text-xs text-danger-text">{run.error}</p>}
          {(run.pausedByRestart || (run.status === 'paused' && run.currentShotId)) && (
            <p className="mt-1 text-xs text-warn-text">{run.pausedByRestart ? '应用重启后任务已暂停，请核对正在处理的图片后再继续。' : '当前图片已提交，任务已暂停。'}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {adjustable && <button type="button" aria-expanded={adjustOpen} onClick={() => {
            if (!adjustOpen) {
              setRequestDraft(run.request);
              setWorkflowDraft(run.settings?.workflowId ?? '');
              setWidthDraft(run.settings?.width?.toString() ?? '');
              setHeightDraft(run.settings?.height?.toString() ?? '');
              setPipelineDraft(run.settings?.pipelineMode ?? 'single_pass');
            }
            setAdjustOpen((open) => !open);
          }}
            className="h-8 rounded-control px-2 text-xs font-semibold text-primary-text hover:bg-primary-soft">{adjustOpen ? '收起调整' : '调整后续创作'}</button>}
          {run.status === 'running' && <button type="button" onClick={() => pause(run.id)} aria-label="暂停创作任务" title="暂停任务" className="grid size-8 place-items-center rounded-control text-ink-secondary hover:bg-surface-subtle"><Pause className="size-4" aria-hidden="true" /></button>}
          {run.status === 'paused' && <button type="button" onClick={() => void resume(run.id)} aria-label="继续创作任务" title="继续任务" className="grid size-8 place-items-center rounded-control text-primary-text hover:bg-primary-soft"><Play className="size-4" aria-hidden="true" /></button>}
          {['running', 'paused', 'planning', 'awaiting_confirmation'].includes(run.status) && <button type="button" onClick={() => void stop(run.id)} aria-label="停止创作任务" title="停止任务" className="grid size-8 place-items-center rounded-control text-danger-text hover:bg-danger-soft"><Square className="size-3.5" aria-hidden="true" /></button>}
          <button type="button" disabled={!canDelete} onClick={() => {
            if (window.confirm('删除这条任务记录？已生成的图片会保留在图库中。')) deleteRun(run.id);
          }} aria-label={`删除任务记录：${run.request}`} title={canDelete ? '删除任务记录，保留成图' : '请先结束任务再删除记录'}
            className="grid size-8 place-items-center rounded-control text-ink-muted hover:bg-danger-soft hover:text-danger-text disabled:cursor-not-allowed disabled:opacity-35">
            <Trash2 className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {adjustOpen && run.settings && <div className="mt-3 grid gap-3 border-t border-border-subtle pt-3">
        <label className="grid gap-1 text-xs text-ink-secondary">后续创作方向
          <textarea aria-label="后续创作方向" rows={2} value={requestDraft} onChange={(event) => setRequestDraft(event.target.value)}
            className="min-w-0 rounded-control border border-border-subtle bg-surface px-2 py-1.5 text-sm text-ink outline-none focus:border-primary" />
        </label>
        <div className="flex flex-wrap items-center gap-3 text-xs text-ink-secondary">
          <label className="inline-flex items-center gap-1.5">工作流
            <select aria-label="后续工作流" value={workflowDraft} onChange={(event) => setWorkflowDraft(event.target.value)}
              className="h-8 max-w-56 rounded-control border border-border-subtle bg-surface px-2 text-ink">
              <option value="">自动匹配</option>
              {run.settings.workflowId && !workflowOptions.has(run.settings.workflowId) &&
                <option value={run.settings.workflowId}>{workflowName}</option>}
              {[...workflowOptions].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <label className="inline-flex items-center gap-1.5">最终宽度
            <input aria-label="后续最终宽度" type="number" min={256} max={16384} step={8} value={widthDraft}
              onChange={(event) => setWidthDraft(event.target.value)} className="h-8 w-24 rounded-control border border-border-subtle bg-surface px-2 font-mono text-ink" />
          </label>
          <label className="inline-flex items-center gap-1.5">最终高度
            <input aria-label="后续最终高度" type="number" min={256} max={16384} step={8} value={heightDraft}
              onChange={(event) => setHeightDraft(event.target.value)} className="h-8 w-24 rounded-control border border-border-subtle bg-surface px-2 font-mono text-ink" />
          </label>
          <label className="inline-flex items-center gap-1.5">采样
            <select aria-label="后续采样方式" value={pipelineDraft} onChange={(event) => setPipelineDraft(event.target.value as typeof pipelineDraft)}
              className="h-8 rounded-control border border-border-subtle bg-surface px-2 text-ink">
              <option value="single_pass">单采</option><option value="two_stage_hires">二采</option>
            </select>
          </label>
          <button type="button" onClick={() => {
            const width = widthDraft.trim() ? Number(widthDraft) : undefined;
            const height = heightDraft.trim() ? Number(heightDraft) : undefined;
            if ((width !== undefined && (!Number.isInteger(width) || width < 256 || width > 16384)) ||
                (height !== undefined && (!Number.isInteger(height) || height < 256 || height > 16384))) return;
            updateRun(run.id, { request: requestDraft, settings: { workflowId: workflowDraft, width, height, pipelineMode: pipelineDraft } });
            setAdjustOpen(false);
          }} className="h-8 rounded-control bg-primary-text px-3 font-semibold text-ink-on-dark hover:bg-border-ink">应用到后续</button>
          <span className="text-ink-muted">当前已提交图片不变；空白尺寸使用工作流尺寸。自定义工作流仅能修改已开放的参数。</span>
        </div>
      </div>}

      {run.seriesBible && (
        <details className="mt-3 border-t border-border-subtle pt-2">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1 text-xs font-semibold text-primary-text">
            <ChevronDown className="size-3.5 transition-transform open:rotate-180" aria-hidden="true" />
            系列总设 · {run.seriesBible.title}（{run.seriesBible.acts.length} 幕）
          </summary>
          <div className="space-y-1 pt-2 text-[11.5px] leading-5 text-ink-secondary">
            <p><span className="font-medium text-ink">世界观：</span>{run.seriesBible.worldSetting}</p>
            {run.seriesBible.characterAnchor && <p><span className="font-medium text-ink">角色锚点：</span><span className="font-mono">{run.seriesBible.characterAnchor}</span></p>}
            {run.seriesBible.palette && <p><span className="font-medium text-ink">主色板：</span>{run.seriesBible.palette}</p>}
            <ul className="mt-1 space-y-0.5 border-t border-border-subtle/50 pt-1">
              {run.seriesBible.acts.map((act) => (
                <li key={act.index} className="flex flex-wrap gap-x-2">
                  <span className="font-mono text-ink-muted">第{act.index}幕</span>
                  <span className="font-medium text-ink">{act.name}</span>
                  <span>{act.location} · {act.cameraAngle}/{act.shotSize} · {act.timeOfDay}</span>
                </li>
              ))}
            </ul>
          </div>
        </details>
      )}

      {run.plan && <details className="mt-3 border-t border-border-subtle pt-2">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1 text-xs font-semibold text-primary-text">
          <ChevronDown className="size-3.5 transition-transform open:rotate-180" aria-hidden="true" />
          素材清单计划 · {run.plan.length} 项
        </summary>
        <div className="pt-2">
          <AutoCreationPlanEditor
            items={run.plan}
            confirmed={run.planConfirmed === true}
            disabled={['stopping', 'stopped', 'completed', 'failed'].includes(run.status)}
            maxItems={typeof run.count === 'number' ? run.count : 50}
            busy={!!run.currentPlanItemId || !!run.currentShotId || run.status === 'running'}
            onChangeItems={(items) => updatePlan(run.id, items)}
            onConfirm={() => confirmPlan(run.id)}
            onRetryItem={(itemId) => retryPlanItem(run.id, itemId)}
            onSkipItem={(itemId) => skipPlanItem(run.id, itemId)}
          />
        </div>
      </details>}

      {run.shotIds.length > 0 && <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-border-subtle pt-2">
        <button type="button" aria-expanded={galleryOpen} onClick={() => setGalleryOpen((open) => !open)}
          className="inline-flex h-8 items-center gap-1.5 rounded-control px-1 text-xs font-semibold text-primary-text hover:bg-primary-soft">
          <Image className="size-3.5" aria-hidden="true" />
          {galleryOpen ? '收起成图' : '展开成图'}
          <span className="font-mono tabular-nums">{run.shotIds.length}</span>
          <ChevronDown className={`size-3.5 transition-transform ${galleryOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
        </button>
        <button type="button" onClick={() => {
          if (!sessions.some((session) => session.id === run.sessionId)) return;
          if (run.sessionId !== useStudioStore.getState().activeSessionId) selectSession(run.sessionId);
          setNavSection('workspace');
          setSessionTab('gallery', run.id);
        }} className="inline-flex h-8 items-center gap-1 rounded-control px-1 text-xs font-medium text-ink-secondary hover:bg-surface-subtle hover:text-ink">
          在图库中查看<ArrowUpRight className="size-3.5" aria-hidden="true" />
        </button>
      </div>}
      {galleryOpen && <div className="pt-2"><AutoCreationTaskResults run={run} shotsById={shotsById} onOpenShot={openLightbox} /></div>}
    </article>
  );
}

export function AutoCreationTasksView() {
  const runs = useStudioStore((state) => state.autoCreationRuns);
  const projects = useStudioStore((state) => state.projects);
  const sessions = useStudioStore((state) => state.sessions);
  const setAutoCreationOpen = useStudioStore((state) => state.setAutoCreationOpen);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | AutoCreationStatus>('all');
  const [workflowNames, setWorkflowNames] = useState(() => new Map<string, string>());
  const [workflowError, setWorkflowError] = useState('');

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void Promise.all([listCustomWorkflows(), listComfyWorkflows(useStudioStore.getState().comfyEndpoint)]).then(([saved, comfy]: [SavedWorkflow[], string[]]) => {
      const names = new Map(saved.map((workflow) => [workflow.id, workflow.name]));
      for (const workflow of comfy) names.set(workflow, fileName(workflow).replace(/\.json$/i, ''));
      setWorkflowNames(names);
      setWorkflowError('');
    }, (error: unknown) => setWorkflowError(String(error)));
  }, []);

  const filtered = [...runs].reverse().filter((run) => {
    if (statusFilter !== 'all' && run.status !== statusFilter) return false;
    const project = projects.find((item) => item.id === run.projectId)?.name ?? '';
    const session = sessions.find((item) => item.id === run.sessionId)?.title ?? '';
    const workflowId = run.settings?.workflowId ?? '';
    const workflow = workflowNames.get(workflowId) ?? (isCustomWorkflow(workflowId) ? fileName(workflowId).replace(/\.json$/i, '') : workflowId);
    const text = `${run.request} ${project} ${session} ${workflow}`.toLocaleLowerCase();
    return text.includes(query.trim().toLocaleLowerCase());
  });
  const activeCount = runs.filter((run) => ['planning', 'awaiting_confirmation', 'running', 'paused', 'stopping'].includes(run.status)).length;

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-7 @min-[900px]:px-12">
      <div className="mx-auto w-full max-w-4xl">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border-subtle/55 pb-4">
          <div>
            <h2 className="flex items-center gap-2 text-[20px] font-semibold tracking-[-0.02em] text-ink">
              <ListTodo className="size-5 text-primary" aria-hidden="true" />
              创作任务
            </h2>
            <p className="mt-1 text-xs text-ink-secondary">查看批量进度、处理失败条目、回看成图并整理历史记录。</p>
          </div>
          <div className="flex items-center gap-3 text-xs text-ink-secondary">
            <span>共 {runs.length} 项</span><span>进行中 {activeCount} 项</span>
            <button type="button" onClick={() => setAutoCreationOpen(true)} className="inline-flex h-8 items-center gap-1.5 rounded-control bg-primary px-3.5 font-semibold text-ink-on-dark shadow-btn-primary transition-colors hover:bg-primary-hover">
              新建任务<ArrowUpRight className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle py-3">
          <label className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-muted" aria-hidden="true" />
            <input aria-label="搜索创作任务" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索描述、项目、会话或工作流"
              className="h-9 w-full rounded-control border border-border-subtle/85 bg-surface pl-8 pr-3 text-xs text-ink shadow-subtle outline-none placeholder:text-ink-muted focus:border-primary focus:ring-2 focus:ring-primary/12" />
          </label>
          <label className="flex h-9 items-center gap-2 text-xs text-ink-secondary">
            状态
            <select aria-label="按状态筛选创作任务" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}
              className="h-9 rounded-control border border-border-subtle/85 bg-surface px-2.5 text-xs text-ink shadow-subtle focus:border-primary focus:outline-none">
              <option value="all">全部状态</option>
              {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        </div>
        {workflowError && <p role="alert" className="border-b border-border-subtle py-2 text-xs text-warn-text">工作流名称读取失败：{workflowError}</p>}

        {filtered.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm font-semibold text-ink">{runs.length === 0 ? '还没有创作任务' : '没有找到符合条件的任务'}</p>
            <p className="mt-1 text-xs text-ink-secondary">{runs.length === 0 ? '创建批量任务后，运行状态和成图会保存在这里。' : '试试更短的关键词，或切换状态筛选。'}</p>
            {runs.length === 0 && <button type="button" onClick={() => setAutoCreationOpen(true)} className="mt-4 rounded-control bg-primary-soft px-3 py-2 text-xs font-semibold text-primary-text hover:bg-surface-hover">开始自动创作</button>}
          </div>
        ) : filtered.map((run) => {
          const projectName = projects.find((item) => item.id === run.projectId)?.name ?? '已移除项目';
          const sessionName = sessions.find((item) => item.id === run.sessionId)?.title ?? '已移除会话';
          const workflowId = run.settings?.workflowId ?? '';
          const workflowName = workflowNames.get(workflowId) ?? fileName(workflowId).replace(/\.json$/i, '');
          return <TaskRecord key={run.id} run={run} workflowName={workflowName} workflowOptions={workflowNames} projectName={projectName} sessionName={sessionName} />;
        })}
      </div>
    </section>
  );
}
