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
    <div className="w-full text-ink-muted">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-1 text-left transition-colors hover:bg-app hover:text-ink-secondary"
      >
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium">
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
        <div className="mt-2 ml-2.5 flex flex-col gap-2 border-l border-border-subtle/75 pl-4">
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
                <span className="shrink-0 font-mono text-[10.5px] text-ink-muted tabular-nums">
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
