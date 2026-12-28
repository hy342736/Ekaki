import { useMemo, useState } from 'react';
import { AlertTriangle, Check, Lock, RotateCcw, Sparkles, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import {
  aestheticTasteSignals,
  selectMatchedContrastiveSamples,
} from '@/lib/aestheticMemory';
import {
  evaluateRuleOutcomes,
  syncStatsIntoGenome,
} from '@/lib/aestheticGenome';
import { computeLoraSweetSpots } from '@/lib/loraTasteEngine';
import { distillAestheticGenomeDualPath } from '@/lib/studioAgent';
import { getLlmSettings } from '@/lib/tauri-ipc';
import { inferCheckpointFamily } from '@/lib/tasteVocab';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import type { GenomeDiffOp, GenomeRuleStatus } from '@/types/taste';

const STATUS_META: Record<GenomeRuleStatus, { label: string; className: string }> = {
  user_pinned: { label: '已钉选', className: 'bg-primary-soft text-primary-text' },
  stable: { label: '稳定', className: 'bg-keep-soft text-keep-text' },
  tentative: { label: '试探', className: 'bg-warn-soft text-warn-text' },
  proposed: { label: '待审', className: 'bg-surface-subtle text-ink-secondary' },
  disabled: { label: '已停用', className: 'bg-surface-subtle text-ink-muted' },
  archived: { label: '已归档', className: 'bg-surface-subtle text-ink-muted' },
};

const AXIS_LABEL: Record<string, string> = {
  composition: '构图',
  lighting: '光影',
  color: '色彩',
  style: '画风',
  texture: '质感',
  character: '角色',
  quality: '底线',
};

export function AestheticGenomePanel() {
  const shots = useStudioStore((s) => s.shots);
  const tasteMemories = useStudioStore((s) => s.tasteMemories);
  const selectedCheckpoint = useStudioStore((s) => s.selectedCheckpoint);
  const storedGenome = useStudioStore((s) => s.aestheticGenome);
  const history = useStudioStore((s) => s.aestheticGenomeHistory);
  const setAestheticGenome = useStudioStore((s) => s.setAestheticGenome);
  const applyGenomeDiffOps = useStudioStore((s) => s.applyGenomeDiffOps);
  const updateRuleStatus = useStudioStore((s) => s.updateGenomeRuleStatus);
  const deleteRule = useStudioStore((s) => s.deleteGenomeRule);
  const rollback = useStudioStore((s) => s.rollbackAestheticGenome);
  const showToast = useStudioStore((s) => s.showToast);

  const [distilling, setDistilling] = useState(false);
  const [diffOps, setDiffOps] = useState<GenomeDiffOp[]>();
  const [diffError, setDiffError] = useState('');

  const cpFamily = inferCheckpointFamily(selectedCheckpoint);
  const effectiveGenome = useMemo(
    () => syncStatsIntoGenome(storedGenome, shots, tasteMemories, cpFamily),
    [storedGenome, shots, tasteMemories, cpFamily],
  );
  const signals = useMemo(
    () => aestheticTasteSignals(shots, tasteMemories, cpFamily === 'other' ? undefined : cpFamily),
    [shots, tasteMemories, cpFamily],
  );
  const envelopes = useMemo(
    () => computeLoraSweetSpots(shots, tasteMemories, cpFamily === 'other' ? undefined : cpFamily),
    [shots, tasteMemories, cpFamily],
  );
  const telemetry = useMemo(
    () => evaluateRuleOutcomes(effectiveGenome, shots, tasteMemories),
    [effectiveGenome, shots, tasteMemories],
  );
  const telemetryByRule = useMemo(
    () => new Map(telemetry.map((t) => [t.ruleId, t])),
    [telemetry],
  );

  const visibleRules = effectiveGenome.rules.filter((r) => r.status !== 'archived');

  const handleSyncStats = () => {
    setAestheticGenome(effectiveGenome, '刷新 EB-Lift 与 LoRA 甜点统计');
    showToast(`已同步审美基因卡 v${(storedGenome?.genomeVersion ?? 0) + 1}`, 'keep');
  };

  const handleDualPathDistill = async () => {
    setDistilling(true);
    setDiffError('');
    try {
      const route = await getLlmSettings();
      if (!route) {
        showToast('请先在「对话 API」中选择支持看图和工具调用的模型。', 'warn');
        return;
      }
      const surfaceSamples = selectMatchedContrastiveSamples(shots, tasteMemories, 'surface', 8);
      const compSamples = selectMatchedContrastiveSamples(shots, tasteMemories, 'composition', 8);
      if (!surfaceSamples.length && !compSamples.length) {
        showToast('暂无可用于双路对比蒸馏的评分样本。', 'info');
        return;
      }
      const controller = new AbortController();
      const ops = await distillAestheticGenomeDualPath(
        route,
        surfaceSamples,
        compSamples,
        effectiveGenome,
        controller.signal,
      );
      if (!ops.length) {
        showToast('本轮未提取到新的可验证审美规则。', 'info');
        return;
      }
      setDiffOps(ops);
    } catch (error) {
      setDiffError(error instanceof Error ? error.message : String(error));
    } finally {
      setDistilling(false);
    }
  };

  const toggleDecision = (opId: string) => {
    setDiffOps((prev) =>
      prev?.map((op) =>
        op.opId === opId && op.admissionPassed
          ? { ...op, userDecision: op.userDecision === 'accepted' ? 'rejected' : 'accepted' }
          : op,
      ),
    );
  };

  const handleApplyDiff = () => {
    if (!diffOps) return;
    if (!storedGenome) {
      setAestheticGenome(effectiveGenome, '初始化审美基因卡');
    }
    applyGenomeDiffOps(diffOps, cpFamily);
    const accepted = diffOps.filter((op) => op.admissionPassed && op.userDecision === 'accepted').length;
    showToast(`已应用 ${accepted} 条通过零信任校验的审美规则`, 'keep');
    setDiffOps(undefined);
  };

  const ensureStoredBeforeMutate = (ruleId: string, status: GenomeRuleStatus) => {
    if (!storedGenome) {
      setAestheticGenome(effectiveGenome, '初始化审美基因卡');
    }
    updateRuleStatus(ruleId, status);
  };

  return (
    <section aria-label="审美基因卡" className="space-y-3 rounded-control border border-border-subtle/70 bg-canvas/70 p-3.5 text-xs text-ink-secondary">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto flex min-w-0 flex-wrap items-center gap-2">
          <h4 className="font-semibold text-ink">审美基因卡</h4>
          <span className="rounded-chip bg-surface px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted tabular-nums">
            v{storedGenome?.genomeVersion ?? effectiveGenome.genomeVersion}
          </span>
          {cpFamily !== 'other' && (
            <span className="rounded-chip bg-primary-soft px-1.5 py-0.5 font-mono text-[10.5px] text-primary-text">
              {cpFamily}
            </span>
          )}
          {signals.driftAlerts.length > 0 && (
            <span className="inline-flex items-center gap-1 rounded-chip bg-warn-soft px-1.5 py-0.5 text-[10.5px] font-medium text-warn-text">
              <AlertTriangle className="size-3" aria-hidden="true" />
              检测到 {signals.driftAlerts.length} 项口味漂移
            </span>
          )}
        </div>
        {history.length > 0 && (
          <select
            aria-label="回滚审美基因卡版本"
            defaultValue=""
            onChange={(e) => {
              const ver = Number(e.target.value);
              if (Number.isInteger(ver) && ver > 0) {
                rollback(ver);
                showToast(`已回滚到审美基因卡 v${ver}`, 'info');
              }
              e.target.value = '';
            }}
            className="h-7 rounded-control border border-border-subtle bg-surface px-2 text-[11px] text-ink"
          >
            <option value="">回滚版本…</option>
            {history.slice(0, 8).map((entry) => (
              <option key={entry.genomeVersion} value={entry.genomeVersion}>
                回到 v{entry.genomeVersion}（{entry.rules.length} 条）
              </option>
            ))}
          </select>
        )}
        <Button size="sm" variant="ghost" onClick={handleSyncStats}>
          <RotateCcw className="size-3" aria-hidden="true" />
          刷新统计
        </Button>
        <Button size="sm" variant="soft" disabled={distilling} onClick={() => void handleDualPathDistill()}>
          <Sparkles className="size-3" aria-hidden="true" />
          {distilling ? '双路分析中…' : '双路分轴进化'}
        </Button>
      </div>

      {diffError && <p role="alert" className="text-[11.5px] text-danger-text">{diffError}</p>}

      {visibleRules.length === 0 ? (
        <p className="leading-5 text-ink-muted">
          当前有效评分尚未达到 30 张冷启动线（已评 {signals.ratedCount} 张）。积累 30 张评分或点击「双路分轴进化」后，这里会生成可逐条钉选、停用和回滚的白盒规则。
        </p>
      ) : (
        <ul className="divide-y divide-border-subtle/60 rounded-control border border-border-subtle/60 bg-surface">
          {visibleRules.slice(0, 14).map((rule) => {
            const meta = STATUS_META[rule.status];
            const tel = telemetryByRule.get(rule.ruleId);
            const pinned = rule.status === 'user_pinned';
            const disabled = rule.status === 'disabled';
            return (
              <li key={rule.ruleId} className="flex flex-wrap items-center gap-2 px-2.5 py-2">
                <span className={cn('shrink-0 rounded-chip px-1.5 py-0.5 text-[10px] font-semibold', meta.className)}>
                  {meta.label}
                </span>
                <span className="shrink-0 rounded-chip bg-surface-subtle px-1.5 py-0.5 text-[10px] text-ink-muted">
                  {AXIS_LABEL[rule.axis] ?? rule.axis}
                </span>
                <span className={cn('min-w-0 flex-1 break-words text-[12px]', disabled ? 'text-ink-muted line-through' : 'text-ink')}>
                  {rule.statementZh}
                </span>
                {tel?.driftAlert && (
                  <span className="rounded-chip bg-warn-soft px-1.5 py-0.5 text-[10px] text-warn-text">
                    近期偏低建议复核
                  </span>
                )}
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label={pinned ? '取消钉选规则' : '钉选规则'}
                    onClick={() => ensureStoredBeforeMutate(rule.ruleId, pinned ? 'stable' : 'user_pinned')}
                    className={cn(
                      'grid size-6 place-items-center rounded-chip transition-colors hover:bg-surface-subtle',
                      pinned ? 'text-primary-text' : 'text-ink-muted',
                    )}
                  >
                    <Lock className="size-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={disabled ? '启用规则' : '停用规则'}
                    onClick={() => ensureStoredBeforeMutate(rule.ruleId, disabled ? 'tentative' : 'disabled')}
                    className="rounded-chip px-1.5 py-0.5 text-[10.5px] text-ink-secondary hover:bg-surface-subtle"
                  >
                    {disabled ? '启用' : '停用'}
                  </button>
                  {rule.origin !== 'rust_stats' && (
                    <button
                      type="button"
                      aria-label="删除规则"
                      onClick={() => deleteRule(rule.ruleId)}
                      className="grid size-6 place-items-center rounded-chip text-ink-muted hover:bg-danger-soft hover:text-danger-text"
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {envelopes.length > 0 && (
        <div className="space-y-1.5 border-t border-border-subtle/60 pt-2.5">
          <p className="font-medium text-ink">LoRA 权重甜点账本（3 档平滑岭回归）</p>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {envelopes.slice(0, 8).map((env) => (
              <div key={env.filename} className="flex flex-wrap items-center justify-between gap-1 rounded-control border border-border-subtle/60 bg-surface px-2.5 py-1.5 text-[11px]">
                <span className="min-w-0 truncate font-mono text-ink" title={env.filename}>{env.name}</span>
                <span className="shrink-0 font-mono tabular-nums text-ink-secondary">
                  {env.recommendedRange[0].toFixed(2)}–{env.recommendedRange[1].toFixed(2)}
                </span>
                {env.burnCeiling !== undefined && (
                  <span className="rounded-chip bg-danger-soft px-1.5 py-0.5 text-[10px] text-danger-text">
                    ≥{env.burnCeiling.toFixed(2)} 易崩
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {effectiveGenome.clusters.length > 0 && (
        <div className="space-y-1.5 border-t border-border-subtle/60 pt-2.5">
          <p className="font-medium text-ink">自动识别风格口味簇</p>
          <div className="flex flex-wrap gap-2">
            {effectiveGenome.clusters.map((cluster) => (
              <div key={cluster.clusterId} className="rounded-control border border-border-subtle/60 bg-surface px-2.5 py-1.5 text-[11px]">
                <span className="font-semibold text-ink">{cluster.name}</span>
                <span className="ml-1.5 text-ink-muted tabular-nums">
                  {cluster.memberIds.length} 张 · 均分 {cluster.avgRating}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {diffOps && (
        <Dialog open onOpenChange={(open) => { if (!open) setDiffOps(undefined); }}>
          <DialogContent className="max-h-[85vh] max-w-xl overflow-y-auto">
            <DialogTitle>审阅审美进化变更（最多 5 条）</DialogTitle>
            <DialogDescription>
              已通过物理双路隔离（纯构图样本已灰度去色）与零信任代码准入校验门。未通过校验的条目会自动拦截。
            </DialogDescription>
            <ul className="space-y-2">
              {diffOps.map((op) => {
                const accepted = op.admissionPassed && op.userDecision === 'accepted';
                return (
                  <li key={op.opId} className="rounded-control border border-border-subtle bg-canvas p-3 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded-chip bg-surface px-1.5 py-0.5 text-[10px] font-semibold text-ink-secondary">
                            {AXIS_LABEL[op.after?.axis ?? 'quality'] ?? op.after?.axis}
                          </span>
                          <span className={cn(
                            'rounded-chip px-1.5 py-0.5 text-[10px] font-semibold',
                            op.admissionPassed ? 'bg-keep-soft text-keep-text' : 'bg-danger-soft text-danger-text',
                          )}>
                            {op.admissionPassed ? '校验通过' : '已拦截（轴泄露或证据不足）'}
                          </span>
                        </div>
                        <p className="font-medium text-ink">{op.after?.statementZh}</p>
                        <p className="text-[11px] text-ink-muted">{op.rationaleZh}</p>
                      </div>
                      {op.admissionPassed && (
                        <button
                          type="button"
                          aria-pressed={accepted}
                          onClick={() => toggleDecision(op.opId)}
                          className={cn(
                            'inline-flex h-7 shrink-0 items-center gap-1 rounded-chip border px-2 text-[11px] font-medium',
                            accepted ? 'border-primary bg-primary-soft text-primary-text' : 'border-border-subtle bg-surface text-ink-secondary',
                          )}
                        >
                          {accepted && <Check className="size-3" aria-hidden="true" />}
                          {accepted ? '接受' : '跳过'}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDiffOps(undefined)}>取消</Button>
              <Button variant="primary" onClick={handleApplyDiff}>应用已选规则</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
