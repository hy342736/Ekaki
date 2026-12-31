import { CancelGenerationButton } from '@/components/comfy/CancelGenerationButton';
import { researchPreviews } from '@/lib/webSearch';
import { SaveTemplate } from '@/components/comfy/SaveTemplate';
import { ShotLikes } from '@/components/comfy/ShotLikes';
import { Fragment, memo, useState, type ReactNode } from 'react';
import {
  Check,
  Copy,
  CornerUpLeft,
  Expand,
  ExternalLink,
  FileText,
  Images,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import { ToolStepsTrace } from '@/components/chat/ToolStepsTrace';
import { ShotImageFrame } from '@/components/comfy/ShotImageFrame';
import { WhiteboxRecipeCard } from '@/components/recipe/WhiteboxRecipeCard';
import { RecipeProposalList } from '@/components/recipe/RecipeProposalList';
import { AutoCreationPlanEditor } from '@/components/views/auto/AutoCreationPlanEditor';
import { draftFromRecipe } from '@/lib/cardDraft';
import { formatFileSize } from '@/lib/documentAttachments';
import { stripThinkingText } from '@/lib/thinkingText';
import type { ReferenceCardDraft } from '@/components/views/cards/CharacterCardsView';
import { readShotReference } from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import type { ChatMessage, ShotItem } from '@/types/studio';

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="group/code my-2 overflow-hidden rounded-[14px] border border-border-subtle/60 bg-app/55">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle/50 bg-app/80 px-3.5 py-1.5">
        <span className="font-mono text-[10.5px] font-medium text-ink-muted">
          {lang || 'text'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="复制代码"
          className="inline-flex h-5 items-center gap-1 rounded-chip px-1.5 font-mono text-[10.5px] text-ink-muted transition-colors hover:bg-surface hover:text-ink"
        >
          {copied ? (
            <Check className="size-3 text-keep" aria-hidden="true" />
          ) : (
            <Copy className="size-3" aria-hidden="true" />
          )}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto px-3.5 py-3 font-mono text-[12px] leading-[1.6] text-ink">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|\/(?:open-comfy|plan|gen|search|avoid|comfy|check|free)(?=$|[\s,，。！？?!）)》」』:：;；])|@[^\s,，。]+)/gi;
  let lastIndex = 0;
  let match: RegExpExecArray | null = regex.exec(text);

  while (match !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const hasTokenBoundary = match.index === 0 || /[\s(（【「『《,，。;；:：]/.test(text[match.index - 1]);
    if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={match.index}
          className="rounded-[4px] border border-border-subtle/80 bg-canvas/90 px-1.5 py-px font-mono text-[12px] text-primary-text"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={match.index} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token);
      if (linkMatch) {
        parts.push(
          <a
            key={match.index}
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
            className="text-primary-text underline hover:opacity-80"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        parts.push(token);
      }
    } else if (token.startsWith('/') && hasTokenBoundary) {
      parts.push(
        <span
          key={match.index}
          className="rounded-[4px] bg-primary-soft px-1.5 py-0.5 font-mono text-[12px] font-semibold text-primary-text"
        >
          {token}
        </span>,
      );
    } else if (token.startsWith('@') && hasTokenBoundary) {
      parts.push(
        <span
          key={match.index}
          className="rounded-[4px] bg-iris-soft px-1.5 py-0.5 font-mono text-[12px] font-semibold text-iris-text"
        >
          {token}
        </span>,
      );
    } else {
      parts.push(token);
    }
    lastIndex = regex.lastIndex;
    match = regex.exec(text);
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function RichTextBlock({ content, streaming }: { content: string; streaming?: boolean }) {
  const lines = content.split('\n');
  const blocks: ReactNode[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx].trimEnd();
    if (!line.trim()) {
      idx += 1;
      continue;
    }

    // Fenced code block
    if (line.trimStart().startsWith('```')) {
      const lang = line.trimStart().slice(3).trim();
      idx += 1;
      const codeLines: string[] = [];
      while (idx < lines.length && !lines[idx].trimStart().startsWith('```')) {
        codeLines.push(lines[idx]);
        idx += 1;
      }
      if (idx < lines.length) idx += 1;
      blocks.push(
        <CodeBlock key={`code_${idx}`} lang={lang} code={codeLines.join('\n')} />,
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push(
        <hr key={`hr_${idx}`} className="my-2.5 border-t border-border-subtle/80" />,
      );
      idx += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (idx < lines.length && /^\s*>\s?/.test(lines[idx])) {
        quoteLines.push(lines[idx].replace(/^\s*>\s?/, ''));
        idx += 1;
      }
      blocks.push(
        <blockquote
          key={`bq_${idx}`}
          className="my-2 rounded-r-[10px] border-l-2 border-primary/50 bg-app/45 py-2 pr-3.5 pl-3.5 text-[13.5px] leading-[1.7] text-ink-secondary"
        >
          {quoteLines.map((ql, qi) => (
            <p key={qi}>{renderInlineMarkdown(ql)}</p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Markdown table block
    if (
      line.trimStart().startsWith('|') &&
      idx + 1 < lines.length &&
      /^\s*\|[\s:\-|]+\|\s*$/.test(lines[idx + 1])
    ) {
      const headers = line
        .trim()
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim());
      idx += 2;
      const rows: string[][] = [];
      while (idx < lines.length && lines[idx].trimStart().startsWith('|')) {
        const cols = lines[idx]
          .trim()
          .slice(1, -1)
          .split('|')
          .map((c) => c.trim());
        rows.push(cols);
        idx += 1;
      }

      blocks.push(
        <div
          key={`tbl_${idx}`}
          className="my-2.5 overflow-x-auto rounded-[12px] border border-border-subtle/60 bg-surface"
        >
          <table className="w-full border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-border-subtle/60 bg-app/50">
                {headers.map((h, hi) => (
                  <th
                    key={hi}
                    className="px-4 py-2 text-[12px] font-medium text-ink-secondary"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr
                  key={ri}
                  className="border-b border-border-subtle/45 transition-colors last:border-none hover:bg-app/40"
                >
                  {r.map((cell, ci) => (
                    <td key={ci} className="px-4 py-2.5 text-ink-secondary">
                      {renderInlineMarkdown(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings (#, ##, ###)
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      blocks.push(
        <h4
          key={`h_${idx}`}
          className={cn(
            'mt-1.5 mb-0.5 font-bold tracking-tight text-ink',
            level === 1 ? 'text-[16px]' : level === 2 ? 'text-[15px]' : 'text-[14px]',
          )}
        >
          {renderInlineMarkdown(headingMatch[2])}
        </h4>,
      );
      idx += 1;
      continue;
    }

    // Bullet list
    if (/^[-*]\s+/.test(line.trimStart())) {
      const items: string[] = [];
      while (idx < lines.length && /^[-*]\s+/.test(lines[idx].trimStart())) {
        items.push(lines[idx].trimStart().replace(/^[-*]\s+/, ''));
        idx += 1;
      }
      blocks.push(
        <ul key={`ul_${idx}`} className="my-1.5 flex flex-col gap-1.5 pl-4">
          {items.map((item, ii) => (
            <li
              key={ii}
              className="relative list-disc text-[14px] leading-[1.72] text-ink-secondary marker:text-primary/80"
            >
              {renderInlineMarkdown(item)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(line.trimStart())) {
      const items: string[] = [];
      while (idx < lines.length && /^\d+\.\s+/.test(lines[idx].trimStart())) {
        items.push(lines[idx].trimStart().replace(/^\d+\.\s+/, ''));
        idx += 1;
      }
      blocks.push(
        <ol key={`ol_${idx}`} className="my-1.5 flex flex-col gap-1.5 pl-5">
          {items.map((item, ii) => (
            <li
              key={ii}
              className="list-decimal text-[14px] leading-[1.72] text-ink-secondary marker:font-mono marker:text-[12px] marker:text-primary/80"
            >
              {renderInlineMarkdown(item)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph
    blocks.push(
      <p key={`p_${idx}`} className="text-[14.5px] leading-[1.78] text-ink">
        {renderInlineMarkdown(line)}
        {streaming && idx === lines.length - 1 && (
          <span aria-hidden className="ml-1 inline-block h-3.5 w-0.5 bg-primary align-middle motion-safe:animate-pulse" />
        )}
      </p>,
    );
    idx += 1;
  }

  return <div className="flex flex-col gap-2.5">{blocks}</div>;
}

function InlineContactSheet({ shots }: { shots: ShotItem[] }) {
  const toggleKeepShot = useStudioStore((s) => s.toggleKeepShot);
  const toggleDropShot = useStudioStore((s) => s.toggleDropShot);
  const rerollShot = useStudioStore((s) => s.rerollShot);
  const openInpaint = useStudioStore((s) => s.openInpaint);
  const openLightbox = useStudioStore((s) => s.openLightbox);
  const previewHeight = 360;

  return (
    <div
      className={cn(
        'grid items-start gap-3',
        shots.length === 1 ? 'max-w-[420px] grid-cols-1' : 'grid-cols-1 @min-[570px]:grid-cols-2',
      )}
    >
      {shots.map((shot) => {
        const isGenerating = shot.status === 'generating';
        const isKept = shot.status === 'kept';
        const isDropped = shot.status === 'dropped';
        const step = shot.samplingStep ?? 0;
        const total = shot.totalSteps ?? 28;
        const pct = total > 0 ? Math.round((step / total) * 100) : 0;
        const aspectRatio = shot.width > 0 && shot.height > 0 ? shot.width / shot.height : 4 / 3;

        return (
          <div
            key={shot.id}
            data-gallery-shot={shot.id}
            className={cn(
              'group min-w-0 overflow-hidden rounded-[14px] border bg-surface shadow-subtle transition-shadow hover:shadow-card',
              isKept ? 'border-keep/60' : 'border-border-subtle/65',
            )}
            style={{ maxWidth: Math.max(200, aspectRatio * previewHeight) }}
          >
            <div
              onClick={() => {
                if (!isGenerating && shot.imageUrl) openLightbox(shot.id);
              }}
              className={cn(
                'relative min-h-28 w-full overflow-hidden bg-canvas',
                !isGenerating && shot.imageUrl && 'cursor-zoom-in',
              )}
              style={{ aspectRatio, maxHeight: previewHeight }}
            >
              {shot.imageUrl || !isGenerating ? (
                <ShotImageFrame
                  shot={shot}
                  variant="chat"
                  imgClassName={cn('absolute inset-0 size-full object-contain', isDropped && 'opacity-55 grayscale-[0.55]')}
                />
              ) : (
                <div className="flex size-full flex-col items-center justify-center gap-2 text-center">
                  <Loader2 className="size-5 animate-spin text-primary" aria-hidden="true" />
                  <span className="text-xs text-ink-secondary">
                    等待预览
                  </span>
                </div>
              )}

              {!isGenerating && shot.imageUrl ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openLightbox(shot.id);
                  }}
                  aria-label="查看大图"
                  title="查看大图"
                  className="absolute top-2 left-2 grid size-8 place-items-center rounded-control border border-border-subtle bg-surface text-ink-secondary opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:text-primary-text"
                >
                  <Expand className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}

              {isGenerating ? (
                <div className="absolute inset-x-2 bottom-2 rounded-control border border-border-strong bg-surface/95 px-2.5 py-1.5 shadow-card">
                  <div className="mb-1 flex items-center justify-between font-mono text-[10.5px] tabular-nums">
                    <span className="font-bold text-ink">
                      {step}/{total} 步
                    </span>
                    <CancelGenerationButton shot={shot} />
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-app">
                    <div
                      className="h-full bg-primary transition-all duration-300"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              ) : (
                <div className="absolute right-2 bottom-2 left-2 flex items-center justify-around gap-1 rounded-control border border-border-subtle bg-surface/95 px-1 py-1 text-xs opacity-0 shadow-card transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                  <SaveTemplate shot={shot} />
                  <button
                    type="button"
                    aria-pressed={isKept}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleKeepShot(shot.id);
                    }}
                    className={cn(
                      'rounded-[4px] px-1.5 py-0.5 font-mono font-semibold',
                      isKept ? 'bg-keep-soft text-keep-text' : 'text-ink-secondary hover:bg-app',
                    )}
                  >
                    保留
                  </button>
                  <button
                    type="button"
                    aria-pressed={isDropped}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleDropShot(shot.id);
                    }}
                    className="rounded-[4px] px-1.5 py-0.5 font-mono font-semibold text-ink-secondary hover:bg-app"
                  >
                    弃用
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      rerollShot(shot.id);
                    }}
                    className="rounded-[4px] px-1.5 py-0.5 font-mono font-semibold text-ink-secondary hover:bg-app"
                  >
                    重抽
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      openInpaint(shot.id);
                    }}
                    className="rounded-[4px] bg-primary-soft px-1.5 py-0.5 font-mono font-semibold text-primary-text hover:bg-primary hover:text-ink-on-dark"
                  >
                    重绘
                  </button>
                </div>
              )}
            </div>

            {!isGenerating && <div className="px-2.5 py-1.5"><ShotLikes shot={shot} /></div>}
            <div className="flex items-center justify-between gap-2 border-t border-border-subtle px-2.5 py-1.5 font-mono text-[11px] text-ink-secondary tabular-nums">
              <span className="truncate">
                {shot.modelShort} · {shot.width}×{shot.height}
              </span>
              <span className="shrink-0">
                {isGenerating ? (shot.cancelRequested ? '正在取消' : step ? '采样中' : shot.promptId ? '等待采样' : '提交中') : isKept ? <span className="text-keep-text">已保留</span> : isDropped ? <span className="text-danger-text">已弃用</span> : `${shot.durationSec.toFixed(1)}s`}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

const ROLE_LABEL: Record<'input' | 'composition' | 'character' | 'style', string> = {
  input: '仅输入',
  composition: '构图参考',
  character: '角色参考',
  style: '画风参考',
};

export const ChatTurnItem = memo(function ChatTurnItem({ msg, onSaveCard, highlighted = false }: { msg: ChatMessage; onSaveCard: (draft: ReferenceCardDraft) => void; highlighted?: boolean }) {
  const shots = useStudioStore((s) => msg.shotIds?.length ? s.shots : undefined);
  const setSessionTab = useStudioStore((s) => s.setSessionTab);
  const restoreMessageToComposer = useStudioStore((s) => s.restoreMessageToComposer);
  const retryFailedMessage = useStudioStore((s) => s.retryFailedMessage);
  const runProposalVariant = useStudioStore((s) => s.runProposalVariant);
  const runAllProposalVariants = useStudioStore((s) => s.runAllProposalVariants);
  const workflowId = useStudioStore((s) => msg.proposals ? s.selectedComfyWorkflow : '');
  const task = useStudioStore((s) =>
    msg.planRunId
      ? s.autoCreationRuns.find((run) => run.id === msg.planRunId)
      : msg.id.startsWith('msg_auto_')
        ? s.autoCreationRuns.find((run) => run.messageId === msg.id)
        : undefined,
  );
  const running = useStudioStore((s) => !!msg.proposals && s.agentControllers.has(msg.sessionId));
  const [copied, setCopied] = useState(false);

  const isStreaming = msg.role === 'assistant' && Boolean(msg.toolSteps?.some((step) =>
    step.id === 'step_agent' && step.status === 'running'));
  const visibleContent = msg.role === 'assistant'
    ? stripThinkingText(msg.content, { streaming: isStreaming })
    : msg.content;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(visibleContent || msg.content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  if (msg.role === 'user') {
    return (
      <article data-user-message-id={msg.id} className="group/user ekaki-enter ml-auto flex w-fit max-w-[86%] min-w-0 flex-col items-end gap-1">
        <div
          className={cn(
            'w-fit max-w-full rounded-[22px] bg-user-bubble px-4.5 py-2.5 transition-shadow duration-300',
            highlighted && 'ring-2 ring-primary/55',
          )}
        >
          <div className="whitespace-pre-wrap break-words text-[14.5px] leading-[1.65] text-ink">
            {renderInlineMarkdown(msg.content)}
          </div>

          {msg.documents && msg.documents.length > 0 ? (
            <div className="mt-2 flex flex-col gap-1.5">
              {msg.documents.map((doc) => (
                <details
                  key={doc.id}
                  data-user-document-card={doc.name}
                  className="overflow-hidden rounded-[12px] border border-border-subtle/60 bg-surface/95"
                >
                  <summary className="flex cursor-pointer list-none items-center gap-2 px-2.5 py-2 text-[12px] hover:bg-app/60">
                    <span className="grid size-6 shrink-0 place-items-center rounded-chip bg-primary-soft text-primary-text">
                      <FileText className="size-3.5" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium text-ink" title={doc.localPath || doc.name}>
                      {doc.name}
                    </span>
                    <span className="shrink-0 font-mono text-[10.5px] text-ink-muted tabular-nums">
                      {doc.lineCount} 行 · {formatFileSize(doc.sizeBytes)}
                    </span>
                    <span className="shrink-0 text-[11px] font-medium text-primary-text">
                      预览
                    </span>
                  </summary>
                  <div className="border-t border-border-subtle/60 bg-canvas px-2.5 py-2">
                    {doc.localPath && (
                      <p className="mb-1.5 truncate font-mono text-[10.5px] text-ink-muted" title={doc.localPath}>
                        {doc.localPath}
                      </p>
                    )}
                    <pre className="max-h-56 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-ink-secondary">
                      {doc.content}
                    </pre>
                    {doc.truncated && (
                      <p className="mt-1 text-[10.5px] text-ink-muted">仅保存前段预览，完整内容以本机文件为准。</p>
                    )}
                  </div>
                </details>
              ))}
            </div>
          ) : null}

          {msg.attachments && msg.attachments.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-2">
              {msg.attachments.map((att) => (
                <div
                  key={att.id}
                  className="flex items-center gap-2 rounded-[12px] border border-border-subtle/55 bg-surface p-1.5"
                >
                  {att.previewUrl ? (
                    <img
                      src={att.previewUrl}
                      alt={att.name}
                      className="size-12 rounded-chip object-cover"
                    />
                  ) : (
                    <div className="grid size-12 place-items-center rounded-chip bg-app font-mono text-[10px] text-ink-muted">
                      IMG
                    </div>
                  )}
                  <div className="flex flex-col pr-1">
                    <span className="max-w-[120px] truncate text-[11px] font-medium text-ink">
                      {att.name}
                    </span>
                    <span className="font-mono text-[10px] text-primary-text">
                      {ROLE_LABEL[att.role]}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
        <span className="pr-1 font-mono text-[10px] text-ink-muted tabular-nums opacity-0 transition-opacity duration-150 group-focus-within/user:opacity-100 group-hover/user:opacity-100">
          {msg.timestamp}
        </span>
      </article>
    );
  }

  const turnShots = (msg.shotIds ?? [])
    .map((id) => shots?.find((s) => s.id === id))
    .filter((s): s is ShotItem => Boolean(s));

  return (
    <article className="group/turn ekaki-enter flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]">
      {/* Turn Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <img
            src={`${import.meta.env.BASE_URL}ekaki.png`}
            alt=""
            draggable={false}
            className="size-5 shrink-0 rounded-full ring-1 ring-border-subtle/60"
          />
          <span className="shrink-0 text-[13px] font-semibold tracking-tight text-ink">
            Ekaki
          </span>
          {msg.meta?.model || msg.agentRun?.modelId ? (
            <span className="truncate text-[11.5px] text-ink-muted">
              {msg.meta?.model ?? msg.agentRun?.modelId}
            </span>
          ) : null}
        </div>
        <span className="shrink-0 font-mono text-[10.5px] text-ink-muted tabular-nums opacity-0 transition-opacity duration-150 group-focus-within/turn:opacity-100 group-hover/turn:opacity-100">
          {msg.timestamp}
        </span>
      </div>

      {/* Collapsible Tool Timeline */}
      {msg.toolSteps?.some((step) => step.id !== 'step_agent' || step.status !== 'done') ? (
        <ToolStepsTrace steps={msg.toolSteps} />
      ) : null}

      {/* Structured Markdown Body */}
      {(visibleContent.trim().length > 0 || msg.isError) && (
        <div
          className={cn(
            'rounded-control px-0.5',
            msg.isError &&
              'border border-danger/35 bg-danger-soft/55 px-3.5 py-2.5',
          )}
        >
          {msg.webSources && !msg.agentRun
            ? <div className="whitespace-pre-wrap break-words text-sm leading-relaxed">{visibleContent}</div>
            : <RichTextBlock content={visibleContent} streaming={isStreaming} />}
        </div>
      )}

      {!!msg.webSources?.length && (
        <details className="min-w-0 rounded-card border border-border-subtle/80 bg-surface/90 px-3 py-2 text-[12px] text-ink-secondary shadow-subtle">
          <summary className="w-fit cursor-pointer hover:text-primary-text">网页来源 · {msg.webSources.length}</summary>
          <ol className="mt-1 divide-y divide-border-subtle">
            {msg.webSources.map(({ title, url }, index) => (
              <li key={url}>
                <a className="flex min-w-0 items-center gap-2 py-1.5 hover:text-primary-text" href={url} target="_blank" rel="noopener noreferrer">
                  <span className="font-mono text-ink-muted">{index + 1}.</span>
                  {researchPreviews.has(url) && <img alt="" src={researchPreviews.get(url)} className="size-16 shrink-0 object-contain" />}
                  <span className="min-w-0 flex-1 truncate" title={title}>{title}</span>
                  <span className="max-w-[38%] truncate text-ink-muted">{new URL(url).hostname}</span>
                  <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                </a>
              </li>
            ))}
          </ol>
        </details>
      )}

      {task && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3 text-xs text-primary-text">
            {task.status === 'running' && <button type="button" onClick={() => useStudioStore.getState().pauseAutoCreation(task.id)}>暂停</button>}
            {task.status === 'paused' && !task.plan?.some((item) => item.status === 'failed') &&
              <button type="button" onClick={() => void useStudioStore.getState().resumeAutoCreation(task.id)}>继续</button>}
            {['running', 'paused', 'planning', 'awaiting_confirmation'].includes(task.status) &&
              <button type="button" className="text-danger-text" onClick={() => void useStudioStore.getState().stopAutoCreation(task.id)}>停止</button>}
            <button type="button" onClick={() => useStudioStore.getState().setNavSection('auto-tasks')}>
              {task.status === 'awaiting_confirmation' ? '查看并确认清单' : '查看任务'}
            </button>
          </div>
          {task.plan && task.plan.length > 0 && (msg.planRunId === task.id || task.origin !== 'chat') && (
            <details
              open={task.status === 'awaiting_confirmation'}
              data-inline-plan-card={task.id}
              className="overflow-hidden rounded-card border border-border-subtle/80 bg-surface shadow-subtle"
            >
              <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 bg-canvas px-3 py-2 text-[12px] hover:bg-app/70">
                <span className="rounded-chip bg-primary-soft px-1.5 py-0.5 text-[10.5px] font-semibold text-primary-text">
                  {task.status === 'awaiting_confirmation'
                    ? '待确认清单'
                    : task.status === 'running'
                      ? '生成中'
                      : task.status === 'paused'
                        ? '已暂停'
                        : task.status === 'completed'
                          ? '已完成'
                          : task.status === 'superseded'
                            ? '已替代'
                            : task.status === 'stopped'
                              ? '已停止'
                              : '失败'}
                </span>
                <span className="min-w-0 flex-1 truncate font-semibold text-ink">{task.request}</span>
                <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
                  {task.completedCount}/{task.plan.length} 张 · v{task.revision ?? 1}
                </span>
                {task.status === 'awaiting_confirmation' && (
                  <button
                    type="button"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      useStudioStore.getState().confirmAutoCreationPlan(task.id, task.revision ?? 1);
                    }}
                    className="shrink-0 rounded-full bg-primary px-3 py-1 text-[11.5px] font-semibold text-ink-on-dark hover:bg-primary-hover"
                  >
                    确认并开始生成
                  </button>
                )}
              </summary>
              <div className="border-t border-border-subtle/70 px-3 py-3">
                <AutoCreationPlanEditor
                  items={task.plan}
                  confirmed={Boolean(task.planConfirmed)}
                  disabled={['completed', 'stopped', 'failed', 'superseded'].includes(task.status)}
                  busy={task.status === 'running' || task.status === 'stopping'}
                  onChangeItems={(items) => useStudioStore.getState().updateAutoCreationPlan(task.id, items)}
                  onConfirm={() => { useStudioStore.getState().confirmAutoCreationPlan(task.id, task.revision ?? 1); }}
                  onRetryItem={(itemId) => useStudioStore.getState().retryAutoCreationPlanItem(task.id, itemId)}
                  onSkipItem={(itemId) => useStudioStore.getState().skipAutoCreationPlanItem(task.id, itemId)}
                />
              </div>
            </details>
          )}
        </div>
      )}

      {/* Multi-Variant Interactive Proposal Cards */}
      {msg.proposals && msg.proposals.length > 0 ? (() => {
        const generatedVariantIds = new Set<string>();
        const generatingVariantIds = new Set<string>();
        for (const variant of msg.proposals) {
          const matching = turnShots.filter(
            (shot) =>
              shot.proposalId === variant.id ||
              (!shot.proposalId && shot.title === variant.title),
          );
          if (matching.length > 0) {
            generatedVariantIds.add(variant.id);
            if (matching.some((shot) => shot.status === 'generating')) {
              generatingVariantIds.add(variant.id);
            }
          }
        }
        return (
          <RecipeProposalList
            proposals={msg.proposals}
            generatedVariantIds={generatedVariantIds}
            generatingVariantIds={generatingVariantIds}
            disabled={running}
            onRunOne={(variant) => void runProposalVariant(msg.id, variant)}
            onRunAll={(variants) => void runAllProposalVariants(msg.id, variants)}
          onSaveCard={async (variant, kind) => {
            const state = useStudioStore.getState();
            const { messages } = state;
            const turnIndex = messages.findIndex((message) => message.id === msg.id);
            const userTurn = messages.slice(0, turnIndex).reverse().find((message) => message.sessionId === msg.sessionId && message.role === 'user');
            const cover = userTurn?.attachments?.find((item) => item.role === kind) ?? userTurn?.attachments?.[0];
            let file: File | undefined;
            if (cover?.shotId) {
              const shot = state.shots.find((item) => item.id === cover.shotId);
              if (shot?.output) {
                try {
                  const image = await readShotReference({ endpoint: shot.comfyEndpoint, filename: shot.output.filename, subfolder: shot.output.subfolder });
                  file = new File([image], shot.output.filename, { type: 'image/png' });
                } catch (error) {
                  state.showToast(`读取参考成图失败，请为卡片另选封面：${String(error)}`, 'warn');
                }
              }
            }
            onSaveCard({
              ...draftFromRecipe({ ...variant, dialect: variant.compiled?.dialect }, kind, variant.title, state.characters),
              file,
              coverUrl: cover?.shotId ? undefined : cover?.previewUrl,
            });
          }}
            workflowId={workflowId}
          />
        );
      })() : null}

      {/* Inline Contact Sheet (live previews & completed images inside conversation) */}
      {turnShots.length > 0 ? <InlineContactSheet shots={turnShots} /> : null}

      {/* Whitebox Prompt Compiler Card */}
      {msg.recipe ? (
        <WhiteboxRecipeCard
          messageId={msg.id}
          recipe={msg.recipe}
        />
      ) : null}

      {/* Turn Footer Action Bar */}
      <div className={cn('flex flex-wrap items-center justify-between gap-2 pt-0.5 font-mono text-[11px] text-ink-muted transition-opacity duration-150', msg.isError ? 'opacity-100' : 'opacity-0 group-focus-within/turn:opacity-100 group-hover/turn:opacity-100')}>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex h-6.5 items-center gap-1 rounded-full px-2.5 transition-colors hover:bg-app hover:text-ink"
          >
            {copied ? (
              <Check className="size-3 text-keep" aria-hidden="true" />
            ) : (
              <Copy className="size-3" aria-hidden="true" />
            )}
            <span>{copied ? '已复制' : '复制回复'}</span>
          </button>

          {msg.isError && msg.retryDraft ? (
            <>
              <button
                type="button"
                onClick={() => restoreMessageToComposer(msg.id)}
                className="inline-flex h-6 items-center gap-1 rounded-chip px-2 text-primary-text transition-colors hover:bg-primary-soft"
              >
                <CornerUpLeft className="size-3" aria-hidden="true" />
                <span>恢复输入</span>
              </button>
              <button
                type="button"
                onClick={() => retryFailedMessage(msg.id)}
                className="inline-flex h-6 items-center gap-1 rounded-chip bg-primary-soft px-2 font-semibold text-primary-text transition-colors hover:bg-primary hover:text-ink-on-dark"
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                <span>重试本轮</span>
              </button>
            </>
          ) : null}

          {turnShots.length > 0 ? (
            <button
              type="button"
              onClick={() => setSessionTab('gallery')}
              className="inline-flex h-6.5 items-center gap-1 rounded-full px-2.5 transition-colors hover:bg-app hover:text-primary-text"
            >
              <Images className="size-3" aria-hidden="true" />
              <span>查看成图</span>
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-3 tabular-nums">
          {msg.meta?.steps ? <span>{msg.meta.steps} 步</span> : null}
          {msg.meta?.durationSec ? (
            <Fragment>
              <span>·</span>
              <span>{msg.meta.durationSec.toFixed(1)}s</span>
            </Fragment>
          ) : null}
        </div>
      </div>
    </article>
  );
});
