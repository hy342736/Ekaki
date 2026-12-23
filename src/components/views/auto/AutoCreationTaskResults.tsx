import { useId, useMemo, useState } from 'react';
import type { AutoCreationPlanItemStatus, AutoCreationRun } from '@/types/autoCreation';
import type { ShotItem } from '@/types/studio';

export interface AutoCreationTaskResultsProps {
  run: AutoCreationRun;
  shotsById: Map<string, ShotItem>;
  onOpenShot: (id: string) => void;
}

type ResultsScope = 'all' | 'plan';

const PLAN_STATUS: Record<AutoCreationPlanItemStatus, { label: string; chip: string }> = {
  pending: { label: '待生成', chip: 'bg-surface-subtle text-ink-secondary' },
  running: { label: '生成中', chip: 'bg-primary-soft text-primary-text' },
  completed: { label: '已完成', chip: 'bg-keep-soft text-keep-text' },
  failed: { label: '失败', chip: 'bg-danger-soft text-danger-text' },
  skipped: { label: '已跳过', chip: 'bg-warn-soft text-warn-text' },
};

const scopeButton =
  'inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-chip px-2.5 text-[12px] text-ink-secondary transition-colors hover:bg-app hover:text-ink aria-pressed:bg-primary-soft aria-pressed:font-semibold aria-pressed:text-primary-text';

function ShotThumbnail({ shot, onOpen }: { shot: ShotItem; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      aria-label={`查看成图：${shot.title}`}
      onClick={() => onOpen(shot.id)}
      className="block aspect-square w-full overflow-hidden rounded-control bg-app/60 ring-1 ring-inset ring-border-subtle transition-colors hover:ring-border-strong"
    >
      <img src={shot.imageUrl} alt={shot.title} loading="lazy" className="size-full object-contain" />
    </button>
  );
}

export function AutoCreationTaskResults({ run, shotsById, onOpenShot }: AutoCreationTaskResultsProps) {
  const headingId = useId();
  const [scope, setScope] = useState<ResultsScope>('all');
  const plan = run.plan ?? [];
  const hasPlan = plan.length > 0;
  const activeScope: ResultsScope = hasPlan ? scope : 'all';

  const runShots = useMemo(() => run.shotIds.flatMap((id) => {
    const shot = shotsById.get(id);
    return shot?.imageUrl ? [shot] : [];
  }), [run.shotIds, shotsById]);

  return (
    <section aria-labelledby={headingId} className="@container w-full">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-2">
        <h3 id={headingId} className="text-sm font-semibold text-ink">
          任务结果
        </h3>
        {hasPlan && (
          <div className="inline-flex items-center gap-0.5 rounded-control border border-border-subtle/85 bg-surface p-0.5" aria-label="结果范围">
            <button
              type="button"
              aria-pressed={activeScope === 'all'}
              onClick={() => setScope('all')}
              className={scopeButton}
            >
              <span>全部结果</span>
              <span className="font-mono text-[10.5px] opacity-80 tabular-nums">{runShots.length}</span>
            </button>
            <button
              type="button"
              aria-pressed={activeScope === 'plan'}
              onClick={() => setScope('plan')}
              className={scopeButton}
            >
              <span>计划条目</span>
              <span className="font-mono text-[10.5px] opacity-80 tabular-nums">{plan.length}</span>
            </button>
          </div>
        )}
      </div>

      {activeScope === 'plan' ? (
        <ol className="divide-y divide-border-subtle">
          {plan.map((item, index) => {
            const shot = item.shotId ? shotsById.get(item.shotId) : undefined;
            const status = PLAN_STATUS[item.status];
            return (
              <li key={item.id} className="flex items-start gap-3 py-3">
                {shot ? (
                  <div className="w-20 shrink-0">
                    <ShotThumbnail shot={shot} onOpen={onOpenShot} />
                  </div>
                ) : (
                  <div className="grid aspect-square w-20 shrink-0 place-items-center rounded-control bg-surface-subtle px-1 text-center text-[11px] text-ink-muted">
                    暂无成图
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] tabular-nums text-ink-muted">
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <span className="min-w-0 truncate text-[13.5px] font-medium text-ink" title={item.title}>
                      {item.title.trim() || '未命名条目'}
                    </span>
                    <span className={`rounded-chip px-1.5 py-0.5 text-[11px] font-semibold ${status.chip}`}>
                      {status.label}
                    </span>
                  </div>
                  {item.error && (
                    <p role="alert" className="mt-1 text-xs text-danger-text">
                      {item.error}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      ) : runShots.length === 0 ? (
        <p className="py-6 text-sm text-ink-muted">
          {hasPlan ? '这个任务还没有成图，确认计划并开始生成后会出现在这里。' : '这个任务还没有成图，开始生成后会出现在这里。'}
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-2.5 pt-3 @min-[520px]:grid-cols-3 @min-[760px]:grid-cols-4 @min-[1040px]:grid-cols-5">
          {runShots.map((shot) => (
            <ShotThumbnail key={shot.id} shot={shot} onOpen={onOpenShot} />
          ))}
        </div>
      )}
    </section>
  );
}
