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
  const hasRunningTool = toolSteps.some((step) => step.status === 'running');
  const waitingForModel = steps.some((step) => step.id === 'step_agent' && step.status === 'running');
  const hasError = steps.some((s) => s.status === 'error');
  const [expanded, setExpanded] = useState(false);

  const totalMs = toolSteps.reduce((acc, st) => acc + (st.durationMs ?? 0), 0);
  let summary = '对话详情';
  if (hasRunningTool) summary = '正在执行工具调用…';
  else if (waitingForModel) summary = '等待模型回复…';
  else if (toolSteps.length) {
    const duration = totalMs > 0 ? ` · ${(totalMs / 1000).toFixed(2)}s` : '';
    summary = `已执行 ${toolSteps.length} 项工具调用${duration}`;
  }

  return (
    <div className="rounded-control border border-border-subtle/75 bg-surface/80 px-2.5 py-1.5 text-ink-secondary transition-colors hover:border-border-strong/70">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 text-left"
      >
        <span className="flex min-w-0 items-center gap-2 font-mono text-[11.5px] font-semibold text-ink-secondary">
          {hasRunningTool || waitingForModel ? (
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
        <div className="mt-2 ml-1.5 flex flex-col gap-2 border-l border-border-subtle pt-0.5 pl-3">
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
                <span className="shrink-0 rounded-chip bg-app px-1.5 py-0.5 font-mono text-[10px] text-ink-muted tabular-nums">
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
