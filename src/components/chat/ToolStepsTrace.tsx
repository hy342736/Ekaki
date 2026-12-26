import { useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Loader2,
  Terminal,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ToolStep } from '@/types/studio';

export function ToolStepsTrace({ steps }: { steps: ToolStep[] }) {
  const toolSteps = steps.filter((step) => step.id !== 'step_agent');
  const runningTool = toolSteps.find((step) => step.status === 'running');
  const waitingForModel = steps.some((step) => step.id === 'step_agent' && step.status === 'running');
  const hasError = steps.some((s) => s.status === 'error');
  const [expanded, setExpanded] = useState(false);

  const totalMs = toolSteps.reduce((acc, st) => acc + (st.durationMs ?? 0), 0);
  let summary = '对话详情';
  if (runningTool) summary = `正在执行：${runningTool.label}…`;
  else if (waitingForModel) summary = '正在思考…';
  else if (toolSteps.length) {
    const duration = totalMs > 0 ? ` · ${(totalMs / 1000).toFixed(2)}s` : '';
    summary = `已执行 ${toolSteps.length} 项步骤${duration}`;
  }

  return (
    <div
      className={cn(
        'text-ink-secondary transition-all duration-150',
        expanded
          ? 'w-full rounded-card border border-border-subtle/85 bg-surface/90 px-3 py-2 shadow-subtle'
          : 'w-fit max-w-full rounded-full border border-border-subtle/75 bg-surface/75 px-3 py-1 hover:border-border-strong/80 hover:bg-surface',
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={cn(
          'flex items-center gap-2 text-left',
          expanded ? 'w-full justify-between' : 'max-w-full',
        )}
      >
        <span className="flex min-w-0 items-center gap-2 font-mono text-[11.5px] font-semibold text-ink-secondary">
          {runningTool || waitingForModel ? (
            <Loader2
              className="size-3.5 shrink-0 animate-spin text-primary"
              aria-hidden="true"
            />
          ) : hasError ? (
            <AlertCircle
              className="size-3.5 shrink-0 text-danger"
              aria-hidden="true"
            />
          ) : (
            <Terminal
              className="size-3.5 shrink-0 text-keep"
              aria-hidden="true"
            />
          )}
          <span className="truncate">{summary}</span>
        </span>
        {expanded ? (
          <ChevronDown
            className="size-3.5 shrink-0 text-ink-muted"
            aria-hidden="true"
          />
        ) : (
          <ChevronRight
            className="size-3.5 shrink-0 text-ink-muted"
            aria-hidden="true"
          />
        )}
      </button>

      {expanded ? (
        <div className="mt-2.5 ml-1.5 flex flex-col gap-2 border-l border-border-subtle/90 pt-0.5 pl-3.5">
          {steps.map((step) => (
            <div
              key={step.id}
              className="flex items-start justify-between gap-3 text-[12px]"
            >
              <div className="flex min-w-0 items-start gap-2">
                {step.status === 'running' ? (
                  <Loader2
                    className="mt-0.5 size-3 shrink-0 animate-spin text-primary"
                    aria-hidden="true"
                  />
                ) : step.status === 'error' ? (
                  <span
                    className="mt-1.5 size-2 shrink-0 rounded-full bg-danger"
                    aria-hidden="true"
                  />
                ) : (
                  <span
                    className="mt-1.5 size-2 shrink-0 rounded-full bg-keep"
                    aria-hidden="true"
                  />
                )}
                <div className="min-w-0">
                  <div className="font-mono text-[11.5px] font-medium text-ink">
                    {step.label}
                  </div>
                  {step.summary ? (
                    <div className="truncate font-mono text-[11px] text-ink-muted">
                      {step.summary}
                    </div>
                  ) : null}
                  {step.detail && step.detail !== step.summary ? (
                    <div
                      className={cn(
                        'mt-0.5 text-[11.5px] leading-snug break-words',
                        step.status === 'error'
                          ? 'text-danger-text'
                          : 'text-ink-muted',
                      )}
                    >
                      {step.detail}
                    </div>
                  ) : null}
                </div>
              </div>
              {step.durationMs !== undefined ? (
                <span className="shrink-0 rounded-full border border-border-subtle/75 bg-canvas px-2 py-0.5 font-mono text-[10px] text-ink-muted tabular-nums">
                  {step.durationMs}ms
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
