import { useCallback, useEffect, useRef, useState } from 'react';
import { OutputGuide } from '@/components/layout/WorkflowGuide';
import { Button } from '@/components/ui/button';
import { MissingModelSearch } from './MissingModelSearch';
import {
  getComfyManagerQueueStatus, installComfyManagerPackages, workflowModelTypeLabels,
  type ManagerInstallablePackage, type ManagerInstallResult, type ManagerQueueStatus,
  type MissingNodeItem, type ModelReplacement, type WorkflowHealthOutputOption,
  type WorkflowHealthReport, type WorkflowModelItem,
} from '@/lib/workflowDoctor';

const selectCls = 'min-w-0 w-full rounded-control border border-border-strong bg-surface px-2.5 py-1.5 text-[12.5px] text-ink focus:border-primary disabled:opacity-50';
const NODE_STATUS: Record<MissingNodeItem['resolutionStatus'], string> = {
  ambiguous: '多包匹配', manual_url: '仓库链接', unknown: '来源不明', unverified: '未核验', installable: '可安装',
};
const SOURCE_KIND = { registry: 'CNR', url: '仓库 URL', unknown: '未知来源' } as const;
const filenameOnly = (path: string) => path.replace(/^.*[\\/]/, '');
interface Submission {
  pkg: ManagerInstallablePackage;
  taskId: string | null;
  revision: number;
}
const INIT_MGR = {
  confirmPkgId: null as string | null, installing: false,
  installResult: null as ManagerInstallResult | null, installError: '',
  queueLoading: false, queueStatus: null as ManagerQueueStatus | null, queueError: '',
};
const fmtOutput = (o: WorkflowHealthOutputOption) =>
  `#${o.nodeId} · ${o.title} (${o.classType})${o.mode === 2 ? '（已静音）' : o.mode === 4 ? '（已旁路）' : ''}`;

function fmtQueue(s: ManagerQueueStatus): string {
  if (!s.available) return `Manager 队列不可用${s.error ? `：${s.error}` : ''}`;
  const busy = s.inProgressCount > 0 ? ` · 进行中 ${s.inProgressCount}` : '';
  const state = s.isProcessing ? '执行中' : '空闲';
  return s.apiVersion === 'v2'
    ? `Manager 队列（v2）：当前未完成 ${s.totalCount} · 已完成 ${s.doneCount}${busy} · ${state}`
    : `Manager 队列（经典版）：已完成 ${s.doneCount} / 总计 ${s.totalCount}${busy} · ${state}`;
}

export interface WorkflowHealthPanelProps {
  draftKey: number;
  report: WorkflowHealthReport | null;
  loading: boolean;
  error: string;
  endpoint: string;
  canSaveBinding: boolean;
  conversionErrorFallback: string | null;
  modifiedInMemory: boolean;
  patched: boolean;
  busy: boolean;
  replacementWarnings: string[];
  selectedOutputId: string;
  onSelectOutput: (outputId: string) => void;
  onRecheck: () => void;
  onApplyModelReplacements: (replacements: ModelReplacement[]) => Promise<void>;
  onRevertOriginal: () => void;
  onExportRepaired: () => void;
}

export function WorkflowHealthPanel({
  draftKey, report, loading, error, endpoint, canSaveBinding,
  conversionErrorFallback, modifiedInMemory, patched, busy, replacementWarnings,
  selectedOutputId, onSelectOutput, onRecheck, onApplyModelReplacements,
  onRevertOriginal, onExportRepaired,
}: WorkflowHealthPanelProps) {
  const [mgr, setMgr] = useState(INIT_MGR);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const lock = useRef({ epoch: 0, installing: false, queuing: false, replacing: false });

  const outputId = selectedOutputId || report?.selectedOutputId || '';
  const convertible = Boolean(canSaveBinding && (report ? report.convertibleToApi : true));
  const convError = report?.conversionError ?? conversionErrorFallback;
  const packages = report?.manager?.installablePackages ?? [];
  const canInstall = Boolean(report?.manager?.available && report.manager.canInstall);
  const showExport = Boolean(report && (!convertible || modifiedInMemory || patched));

  useEffect(() => {
    lock.current = { epoch: lock.current.epoch + 1, installing: false, queuing: false, replacing: false };
    setMgr(INIT_MGR);
    setChoices({});
  }, [draftKey]);

  const missingByClass = new Map((report?.missingNodes ?? []).map((n) => [n.classType, n]));
  const covered = new Set(packages.flatMap((p) => p.nodeTypes));
  const manualNodes = (report?.missingNodes ?? []).filter((n) => !covered.has(n.classType));
  const missingModels = (report?.models ?? []).filter((m) => m.status === 'missing');
  const unverifiedModels = (report?.models ?? []).filter((m) => m.status === 'unverified');
  const shownModels = report?.comfyOnline ? [...missingModels, ...unverifiedModels] : missingModels;
  const okModels = (report?.models ?? []).length - missingModels.length - unverifiedModels.length;
  const queue = mgr.queueStatus;
  const queueBusy = queue && (queue.isProcessing || queue.inProgressCount > 0 ||
    (queue.apiVersion === 'v2' ? queue.totalCount > 0 : queue.totalCount > queue.doneCount));
  const submitted = submissions.map(({ pkg, taskId, revision }) => {
    const task = taskId ? queue?.tasks[taskId] : undefined;
    const checked = report?.comfyOnline && revision < draftKey;
    const found = report?.comfyOnline ? pkg.nodeTypes.filter(t => report.registeredNodeTypes.includes(t)) : [];
    const missing = checked ? pkg.nodeTypes.filter(t => missingByClass.has(t)) : [];
    const verified = found.length === pkg.nodeTypes.length;
    const retry = !queueBusy && (task?.success === false || missing.length > 0);
    return { pkg, task, found, missing, verified, retry };
  });

  const showInstallResult = mgr.installResult && (!queue || mgr.installResult.status !== 'queued');
  const hasIssues = Boolean(report && (
    !report.comfyOnline || !convertible || report.missingNodes.length > 0 || shownModels.length > 0 ||
    report.uncertainties.length > 0 || replacementWarnings.length > 0 ||
    mgr.installResult || mgr.installError || mgr.queueStatus || mgr.queueError
  ));
  const issueText = !report ? '工作流体检' : !report.comfyOnline ? 'ComfyUI 离线' : ([
    report.missingNodes.length > 0 && `缺 ${report.missingNodes.length} 类节点`,
    missingModels.length > 0 && `缺 ${missingModels.length} 个模型`,
    unverifiedModels.length > 0 && `有 ${unverifiedModels.length} 个模型待核对`,
    !convertible && '仅能导出副本',
    report.uncertainties.length > 0 && `${report.uncertainties.length} 项不确定`,
  ].filter(Boolean).join(' · ') || '工作流体检');

  async function installPackage(pkg: ManagerInstallablePackage) {
    if (lock.current.installing || !canInstall) return;
    const { epoch } = lock.current;
    lock.current.installing = true;
    setMgr((s) => ({ ...s, installing: true, installError: '', installResult: null }));
    try {
      const res = await installComfyManagerPackages(endpoint, pkg.nodeTypes, [pkg.packageId]);
      if (epoch !== lock.current.epoch) return;
      const outcome = res.outcomes[0];
      if (outcome.queued) {
        setSubmissions((items) => [...items.filter(item => item.pkg.packageId !== pkg.packageId),
          { pkg, taskId: outcome.taskId, revision: draftKey }]);
      }
      setMgr((s) => ({ ...s, installing: false, confirmPkgId: null, installResult: res, queueStatus: null, queueError: '' }));
    } catch (e) {
      if (epoch === lock.current.epoch) setMgr((s) => ({ ...s, installing: false, confirmPkgId: null, installError: String(e) }));
    } finally {
      if (epoch === lock.current.epoch) lock.current.installing = false;
    }
  }

  const checkQueue = useCallback(async () => {
    if (lock.current.queuing) return;
    const { epoch } = lock.current;
    lock.current.queuing = true;
    setMgr((s) => ({ ...s, queueLoading: true, queueError: '' }));
    try {
      const status = await getComfyManagerQueueStatus(endpoint, submissions.flatMap(s => s.taskId ? [s.taskId] : []));
      if (epoch === lock.current.epoch) setMgr((s) => ({ ...s, queueLoading: false, queueStatus: status }));
    } catch (e) {
      if (epoch === lock.current.epoch) setMgr((s) => ({ ...s, queueLoading: false, queueError: String(e) }));
    } finally {
      if (epoch === lock.current.epoch) lock.current.queuing = false;
    }
  }, [endpoint, submissions]);

  useEffect(() => {
    if (mgr.queueLoading || mgr.queueError || !(queue ? queueBusy : mgr.installResult?.queueStarted)) return;
    const timer = window.setTimeout(() => void checkQueue(), 2000);
    return () => window.clearTimeout(timer);
  }, [checkQueue, mgr.installResult, mgr.queueLoading, mgr.queueError, queue, queueBusy]);

  async function replaceModel(item: WorkflowModelItem, replacement: string) {
    if (!replacement || replacement === item.filename || busy || lock.current.replacing) return;
    const { epoch } = lock.current;
    lock.current.replacing = true;
    try { await onApplyModelReplacements([{ id: item.id, nodeId: item.nodeId, field: item.field, replacement }]); }
    finally { if (epoch === lock.current.epoch) lock.current.replacing = false; }
  }

  const stats = report ? [
    report.format === 'ui' ? '画布 JSON' : 'API JSON', `总节点 ${report.summary.totalNodes}`, `有效上游 ${report.summary.activeUpstreamNodes}`,
    report.summary.unrelatedBranchNodes > 0 && `无关分支 ${report.summary.unrelatedBranchNodes}`,
    report.summary.mutedNodes > 0 && `静音 ${report.summary.mutedNodes}`, report.summary.bypassedNodes > 0 && `旁路 ${report.summary.bypassedNodes}`,
    report.summary.virtualNodes > 0 && `虚拟 ${report.summary.virtualNodes}`, report.summary.subgraphInstances > 0 && `子图 ${report.summary.subgraphInstances}`,
    okModels > 0 && `已就绪模型 ${okModels}`, !report.comfyOnline && unverifiedModels.length > 0 && `未核验模型 ${unverifiedModels.length}`,
  ].filter(Boolean).join(' · ') : '';

  return (
    <section aria-label="工作流体检" className="space-y-2 border-b border-border-subtle pb-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="status" aria-live="polite" className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px]">
          {loading && !report ? (
            <span className="text-ink-secondary">正在核对节点和模型…</span>
          ) : report && !hasIssues ? (
            <span className="font-medium text-keep-text">{outputId ? `输出 #${outputId} ` : ''}未发现缺失节点或模型</span>
          ) : (
            <><span className="font-semibold text-ink">{issueText}</span>{outputId && convertible && <span className="font-mono text-[11.5px] text-ink-muted tabular-nums">输出 #{outputId}</span>}</>
          )}
          {modifiedInMemory && <span className="text-[12px] text-primary-text">副本已修改</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {modifiedInMemory && <Button type="button" variant="ghost" size="sm" disabled={loading || busy} onClick={onRevertOriginal}>撤销全部替换</Button>}
          {showExport && <Button type="button" variant="secondary" size="sm" disabled={loading || busy} onClick={onExportRepaired}>导出修复副本</Button>}
          <Button type="button" variant="ghost" size="sm" disabled={loading || busy || mgr.installing} onClick={onRecheck}>{loading ? '体检中…' : '重新体检'}</Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-l-2 border-danger bg-danger-soft px-2.5 py-1.5 text-[12px] text-danger-text">
          <span className="min-w-0 flex-1 break-all">体检失败：{error}</span>
          <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={onRecheck}>重试</Button>
        </div>
      )}

      {report && submitted.map(({ pkg, task, found, missing, verified }) => (
        <div key={pkg.packageId} role="status" className="space-y-1 break-words text-[12px] text-ink-secondary">
          <span className="font-medium text-ink">{pkg.title} · </span>
          {verified ? <span className="text-keep-text">节点已生效（{found.join('、')}）</span>
            : !report.comfyOnline ? '等待 ComfyUI 上线后重新体检'
            : task && !task.success ? <span className="text-danger-text">安装未成功 · {task.message}</span>
            : queueBusy ? '队列处理中'
            : missing.length ? <span className="text-warn-text">仍缺 {missing.join('、')}{found.length > 0 && `，已识别 ${found.join('、')}`}。确认安装完成并重启后仍缺失，请检查插件加载日志。</span>
            : task?.success ? '安装完成，请手动重启 ComfyUI 后重新体检'
            : queue?.available ? '队列空闲，安装结果待核实。请在 Manager 确认后重启并重新体检。'
            : '已入队，等待核验'}
        </div>
      ))}

      {report && <details className="space-y-2 border-t border-border-subtle pt-2 text-xs text-ink-secondary">
        <summary className="cursor-pointer font-semibold text-ink">读懂这条工作流</summary>
        <OutputGuide key={draftKey} topology={report.guide} output={report.selectedOutputId ?? ''} endpoint={endpoint} health={report} />
      </details>}

      {report && hasIssues && (
        <div className="divide-y divide-border-subtle border-t border-border-subtle text-[12px]">
          {(!report.comfyOnline || !convertible) && (
            <div className="space-y-2 py-2">
              {!report.comfyOnline && <p role="status" className="border-l-2 border-warn bg-warn-soft px-2.5 py-1.5 text-warn-text">ComfyUI 未连接（{endpoint || '未配置地址'}），节点、模型与插件映射均未核验。请启动后重新体检。</p>}
              {!convertible && <p role="status" className="border-l-2 border-warn bg-warn-soft px-2.5 py-1.5 text-warn-text">这份工作流暂时无法直接在 Ekaki 运行。修复后可导出副本，在 ComfyUI 中打开。</p>}
              {!convertible && report.outputs.length > 0 && (
                <label className="block space-y-1 text-ink-secondary">
                  <span>体检目标输出</span>
                  <select aria-label="体检目标输出" className={selectCls} disabled={loading || busy} value={outputId} onChange={(e) => onSelectOutput(e.target.value)}>
                    {report.outputs.map((o) => <option key={o.nodeId} value={o.nodeId}>{fmtOutput(o)}</option>)}
                  </select>
                </label>
              )}
            </div>
          )}

          {(report.missingNodes.length > 0 || mgr.installResult || mgr.installError || mgr.queueStatus || mgr.queueError) && (
            <div className="space-y-1.5 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12.5px] font-semibold text-ink">缺失节点{report.missingNodes.length > 0 ? `（${report.missingNodes.length}）` : ''}</span>
                {report.manager?.available && <Button type="button" variant="ghost" size="sm" disabled={mgr.queueLoading} onClick={() => void checkQueue()}>{mgr.queueLoading ? '查询队列…' : '查看队列'}</Button>}
              </div>
              {report.comfyOnline && report.missingNodes.some(node => !node.inSubgraph) && (!report.manager?.available || !report.manager.canInstall) && (
                <p className="text-warn-text">{report.manager?.installDisabledReason ?? report.manager?.error ?? '未检测到可用的本机 ComfyUI-Manager，请手动安装缺失节点。'}</p>
              )}
              {mgr.queueError && <p role="alert" className="text-danger-text">查询队列失败：{mgr.queueError}</p>}
              {mgr.queueStatus && <p role="status" aria-live="polite" className="font-mono text-[11.5px] text-ink-secondary tabular-nums">{fmtQueue(mgr.queueStatus)}</p>}
              {queue?.available && queue.error && <p role="alert" className="text-warn-text">{queue.error}</p>}
            </div>
          )}

          {packages.map((pkg) => {
            const nodeIds = Array.from(new Set(pkg.nodeTypes.flatMap((t) => missingByClass.get(t)?.nodeIds ?? [])));
            const inSubgraph = pkg.nodeTypes.some((t) => missingByClass.get(t)?.inSubgraph);
            const previous = submitted.find(item => item.pkg.packageId === pkg.packageId);
            const queued = previous && !previous.retry;
            const confirming = mgr.confirmPkgId === pkg.packageId;
            return (
              <div key={pkg.packageId} className="space-y-2 py-2">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="font-medium text-ink">{pkg.title}</span>
                      <span className="break-all font-mono text-[11px] text-ink-secondary">{pkg.packageId}</span>
                      {inSubgraph && <span className="text-[11px] text-ink-muted">子图内</span>}
                    </div>
                    <div className="break-all font-mono text-[11px] text-ink-muted tabular-nums">
                      {pkg.nodeTypes.join(', ')}{nodeIds.length > 0 ? `（${nodeIds.map((id) => `#${id}`).join(', ')}）` : ''}
                    </div>
                  </div>
                  <Button type="button" variant={queued ? 'ghost' : 'secondary'} size="sm" disabled={!canInstall || mgr.installing || queued || confirming || !!queueBusy} onClick={() => setMgr((s) => ({ ...s, installError: '', confirmPkgId: pkg.packageId }))}>
                    {queued ? (previous.task?.success ? '待重启' : '已入队') : previous ? '重新安装' : '安装'}
                  </Button>
                </div>
                {confirming && (
                  <div role="region" aria-label="确认安装第三方插件" className="space-y-1.5 border-l-2 border-primary bg-primary-soft px-2.5 py-2 text-ink">
                    <p>确认安装第三方包「{pkg.title}」（<span className="font-mono">{pkg.packageId}</span>）？将下载第三方代码并在 ComfyUI 环境安装其 Python 依赖，可能影响现有节点兼容性。安装完成后需手动重启 ComfyUI。</p>
                    <div className="flex flex-wrap justify-end gap-1.5">
                      <Button type="button" variant="ghost" size="sm" disabled={mgr.installing} onClick={() => setMgr((s) => ({ ...s, confirmPkgId: null }))}>取消</Button>
                      <Button type="button" variant="primary" size="sm" disabled={mgr.installing} onClick={() => void installPackage(pkg)}>{mgr.installing ? '提交中…' : '确认安装'}</Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {(mgr.installError || showInstallResult) && (
            <div className="space-y-1.5 py-2">
              {mgr.installError && <p role="alert" className="border-l-2 border-danger bg-danger-soft px-2.5 py-1.5 text-danger-text break-all">提交安装失败：{mgr.installError}</p>}
              {showInstallResult && mgr.installResult && (
                <div role={mgr.installResult.status === 'failed' ? 'alert' : 'status'} aria-live={mgr.installResult.status === 'failed' ? undefined : 'polite'} className={`space-y-1 border-l-2 px-2.5 py-2 ${mgr.installResult.status === 'failed' ? 'border-danger bg-danger-soft text-danger-text' : mgr.installResult.status === 'partial_failure' ? 'border-warn bg-warn-soft text-ink' : 'border-primary bg-primary-soft text-ink'}`}>
                  <p className="font-medium">{mgr.installResult.message}</p>
                  {mgr.installResult.outcomes.filter(o => !o.queued).map((o) => <p key={o.packageId} className="break-all font-mono text-[11px]">{o.title} · {o.error}</p>)}
                  {mgr.installResult.queueStarted && mgr.installResult.restartRequired && <p className="text-[11.5px] text-ink-secondary">等队列安装完成并手动重启 ComfyUI 后，点击「重新体检」。</p>}
                </div>
              )}
            </div>
          )}

          {manualNodes.map((n) => (
            <div key={n.classType} className="space-y-1 py-2">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="break-all font-mono font-medium text-ink">{n.classType}</span>
                <span className="text-[11px] text-warn-text">{NODE_STATUS[n.resolutionStatus]}</span>
                {n.inSubgraph && <span className="text-[11px] text-ink-muted">子图内</span>}
                {n.nodeIds.length > 0 && <span className="font-mono text-[11px] text-ink-muted tabular-nums">{n.nodeIds.map((id) => `#${id}`).join(', ')}</span>}
              </div>
              {n.reason && <p className="text-[11.5px] text-ink-secondary">{n.reason}</p>}
              {n.candidates.length > 0 && (
                <div className="space-y-0.5 pl-2 font-mono text-[11px] text-ink-secondary">
                  <div className="font-sans text-ink-muted">候选来源（需手动核实安装）：</div>
                  {n.candidates.map((c, i) => <div key={`${c.rawKey}-${i}`} className="break-all">[{SOURCE_KIND[c.sourceKind]}] {c.title} · {c.rawKey}</div>)}
                </div>
              )}
            </div>
          ))}

          {replacementWarnings.length > 0 && (
            <div className="py-2"><p role="alert" className="border-l-2 border-warn bg-warn-soft px-2.5 py-1.5 text-warn-text">{replacementWarnings.join('；')}</p></div>
          )}

          {shownModels.length > 0 && (
            <div className="flex flex-wrap items-baseline justify-between gap-2 py-2">
              <span className="text-[12.5px] font-semibold text-ink">{missingModels.length === shownModels.length ? '缺失模型' : '模型问题'}（{shownModels.length}）</span>
            </div>
          )}

          {shownModels.map((item) => {
            const filename = filenameOnly(item.filename);
            const matches = item.availableOptions.filter(path => filenameOnly(path).toLowerCase() === filename.toLowerCase());
            const raw = choices[item.id] ?? (matches.length === 1 ? matches[0] : '');
            const chosen = raw && raw !== item.filename && item.availableOptions.includes(raw) ? raw : '';
            return (
              <div key={item.id} className="space-y-1.5 py-2">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-[11px] font-medium text-ink-secondary">{workflowModelTypeLabels[item.modelType]}</span>
                  <span className="break-all font-mono font-medium text-ink">{item.filename || '（空文件名）'}</span>
                  <span className="font-mono text-[11px] text-ink-muted tabular-nums">#{item.nodeId} {item.nodeTitle} · {item.field}</span>
                  {item.inSubgraph && <span className="text-[11px] text-ink-muted">子图内</span>}
                  {item.status === 'unverified' && <span className="text-[11px] text-warn-text">未核验</span>}
                </div>
                {item.reason && <p className="text-[11.5px] text-ink-secondary">{item.reason}</p>}
                {item.status === 'missing' && (item.replaceable && item.availableOptions.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <select aria-label={`为节点 #${item.nodeId} 的 ${item.filename} 选择替代模型`} className={`${selectCls} sm:min-w-[200px] sm:flex-1`} disabled={busy || loading} value={chosen} onChange={(e) => setChoices((p) => ({ ...p, [item.id]: e.target.value }))}>
                      <option value="">{matches.length > 1 ? '多个同名文件，请选择路径' : '选择本机同类模型…'}</option>
                      {matches.map(opt => <option key={opt} value={opt}>同名 · {opt}</option>)}
                      {item.availableOptions.filter(opt => !matches.includes(opt)).map(opt => <option key={opt} value={opt}>{opt}</option>)}
                    </select>
                    <Button type="button" variant="soft" size="sm" disabled={!chosen || busy || loading} onClick={() => void replaceModel(item, chosen)}>{busy ? '替换中…' : '替换'}</Button>
                  </div>
                ) : (
                  <p className="text-[11.5px] text-warn-text">{!item.replaceable ? '请在 ComfyUI 画布中手动修改此项。' : '本机没有同类模型，请放入对应目录后重新体检。'}</p>
                ))}
                {item.status === 'missing' && filename && (
                  <MissingModelSearch
                    filename={filename}
                    kind={
                      item.modelType === 'lora'
                        ? 'LORA'
                        : item.modelType === 'vae'
                          ? 'VAE'
                          : item.modelType === 'upscale'
                            ? 'Upscaler'
                            : item.modelType === 'controlnet'
                              ? 'Controlnet'
                              : 'Checkpoint'
                    }
                    allowCivitai={
                      item.modelType === 'checkpoint' ||
                      item.modelType === 'lora' ||
                      item.modelType === 'vae' ||
                      item.modelType === 'upscale' ||
                      item.modelType === 'controlnet'
                    }
                  />
                )}
              </div>
            );
          })}

          {report.uncertainties.length > 0 && (
            <div className="space-y-1 py-2">
              <span className="text-[12.5px] font-semibold text-warn-text">静态分析说明（{report.uncertainties.length}）</span>
              {report.uncertainties.map((u, i) => (
                <p key={`${u.code}-${i}`} className="break-words text-ink-secondary">
                  • {u.message}{u.nodeIds.length > 0 && <span className="ml-1 font-mono text-[11px] text-ink-muted tabular-nums">[{u.nodeIds.map((id) => `#${id}`).join(', ')}]</span>}
                </p>
              ))}
            </div>
          )}

          <details className="pt-2 text-[11.5px] text-ink-muted">
            <summary className="cursor-pointer select-none font-medium text-ink-secondary hover:text-ink">技术细节</summary>
            <div className="mt-1.5 space-y-1 font-mono text-[11px] tabular-nums">
              <p>{stats}</p>
              {!convertible && convError && <p className="break-all text-ink-secondary">转换详情：{convError}</p>}
              {!report.comfyOnline && report.comfyError && <p className="break-all text-ink-secondary">连接详情：{report.comfyError}</p>}
            </div>
          </details>
        </div>
      )}
    </section>
  );
}
