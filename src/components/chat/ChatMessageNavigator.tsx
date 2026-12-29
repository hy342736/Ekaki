import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ChatMessage } from '@/types/studio';

const MAX_VISIBLE_TICKS = 24;

function summarizeMessage(msg: ChatMessage): string {
  const trimmed = msg.content.replace(/\s+/g, ' ').trim();
  const docNames = msg.documents?.length ? msg.documents.map((doc) => doc.name).join('、') : '';
  if (trimmed) return docNames ? `${trimmed} · ${docNames}` : trimmed;
  if (docNames) return `[文件：${docNames}]`;
  if (msg.attachments?.length) return `[参考图 × ${msg.attachments.length}]`;
  return '（空消息）';
}

export function ChatMessageNavigator({
  messages,
  scrollContainerRef,
  onJumpToMessage,
}: {
  messages: ChatMessage[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onJumpToMessage: (messageId: string) => void;
}) {
  const prevUserMessagesRef = useRef<ChatMessage[]>([]);
  const userMessages = useMemo(() => {
    const next = messages.filter((msg) => msg.role === 'user');
    const prev = prevUserMessagesRef.current;
    if (prev.length === next.length && prev.every((item, idx) => item === next[idx])) {
      return prev;
    }
    prevUserMessagesRef.current = next;
    return next;
  }, [messages]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [searchFocused, setSearchFocused] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    if (searchFocused) return;
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, 180);
  }, [clearCloseTimer, searchFocused]);

  const updateActiveIndex = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el || userMessages.length === 0) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceToBottom <= 24) {
      setActiveIndex(userMessages.length - 1);
      return;
    }
    const containerTop = el.getBoundingClientRect().top;
    const threshold = containerTop + el.clientHeight * 0.35;
    let nextActive = 0;
    for (let i = 0; i < userMessages.length; i += 1) {
      const id = userMessages[i].id;
      const node = el.querySelector<HTMLElement>(`[data-user-message-id="${CSS.escape(id)}"]`);
      if (!node) continue;
      if (node.getBoundingClientRect().top <= threshold) {
        nextActive = i;
      } else {
        break;
      }
    }
    setActiveIndex(nextActive);
  }, [scrollContainerRef, userMessages]);

  useEffect(() => {
    setActiveIndex((prev) => Math.min(prev, Math.max(0, userMessages.length - 1)));
    const el = scrollContainerRef.current;
    if (!el || userMessages.length < 2) return;
    let rafId = 0;
    const scheduleUpdate = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        updateActiveIndex();
      });
    };
    updateActiveIndex();
    el.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      el.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
    };
  }, [scrollContainerRef, updateActiveIndex, userMessages.length]);

  useEffect(() => {
    if (!open) return;
    updateActiveIndex();
    const rafId = window.requestAnimationFrame(() => {
      const activeRow = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
      activeRow?.scrollIntoView({ block: 'nearest' });
    });
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        clearCloseTimer();
        setOpen(false);
        setSearchFocused(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearCloseTimer();
        setOpen(false);
        setSearchFocused(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [clearCloseTimer, open, updateActiveIndex]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  if (userMessages.length < 2) return null;

  const indexed = userMessages.map((msg, index) => ({
    msg,
    index,
    number: index + 1,
    summary: summarizeMessage(msg),
  }));
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = normalizedQuery
    ? indexed.filter(
        ({ summary, msg, number }) =>
          summary.toLowerCase().includes(normalizedQuery) ||
          msg.timestamp.toLowerCase().includes(normalizedQuery) ||
          String(number) === normalizedQuery,
      )
    : indexed;

  const total = userMessages.length;
  const windowSize = Math.min(total, MAX_VISIBLE_TICKS);
  const windowStart = Math.max(
    0,
    Math.min(activeIndex - Math.floor(windowSize / 2), total - windowSize),
  );
  const visibleTicks = indexed.slice(windowStart, windowStart + windowSize);

  return (
    <div
      ref={containerRef}
      data-testid="chat-message-navigator"
      className="absolute top-1/2 right-2 z-20 hidden -translate-y-1/2 flex-col items-end @min-[760px]:flex"
      onMouseEnter={() => {
        clearCloseTimer();
        setOpen(true);
      }}
      onMouseLeave={scheduleClose}
    >
      <div
        role="navigation"
        aria-label="历史消息定位"
        className="flex flex-col items-end gap-1.5 py-2 pr-0.5 pl-3"
      >
        {visibleTicks.map(({ msg, index, number, summary }) => {
          const active = index === activeIndex;
          return (
            <button
              key={msg.id}
              type="button"
              aria-label={`定位第 ${number} 条消息：${summary}`}
              aria-current={active ? 'location' : undefined}
              onClick={() => {
                setActiveIndex(index);
                onJumpToMessage(msg.id);
                setOpen(true);
              }}
              className="group flex h-2 w-6 cursor-pointer items-center justify-end focus:outline-none"
            >
              <span
                className={cn(
                  'block rounded-full transition-all duration-150',
                  active
                    ? 'h-[2.5px] w-4 bg-ink group-hover:bg-primary'
                    : 'h-[2px] w-2.5 bg-ink-muted/45 group-hover:w-3.5 group-hover:bg-primary/70',
                )}
              />
            </button>
          );
        })}
      </div>

      {open && (
        <div
          role="dialog"
          aria-label="筛选并跳转历史消息"
          className="absolute top-1/2 right-full mr-2 w-[300px] -translate-y-1/2 overflow-hidden rounded-card border border-border-subtle bg-surface shadow-float"
        >
          <div className="flex items-center gap-2 border-b border-border-subtle/70 bg-canvas px-3 py-2">
            <Search className="size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
            <input
              type="search"
              value={query}
              aria-label="筛选你的消息"
              placeholder="筛选你的消息"
              onChange={(event) => setQuery(event.target.value)}
              onFocus={() => {
                clearCloseTimer();
                setSearchFocused(true);
              }}
              onBlur={() => setSearchFocused(false)}
              className="w-full min-w-0 bg-transparent text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
            />
          </div>

          <div ref={listRef} className="max-h-[340px] overflow-y-auto py-1">
            {filtered.length === 0 ? (
              <p className="px-3 py-6 text-center text-[12px] text-ink-muted">
                没有匹配的历史消息
              </p>
            ) : (
              filtered.map(({ msg, index, number, summary }) => {
                const active = index === activeIndex;
                return (
                  <button
                    key={msg.id}
                    type="button"
                    data-active={active || undefined}
                    onClick={() => {
                      setActiveIndex(index);
                      onJumpToMessage(msg.id);
                      clearCloseTimer();
                      setOpen(false);
                      setSearchFocused(false);
                    }}
                    className={cn(
                      'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] transition-colors',
                      active
                        ? 'bg-primary-soft/60 text-ink'
                        : 'text-ink-secondary hover:bg-app hover:text-ink',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'h-4 w-[3px] shrink-0 rounded-full',
                        active ? 'bg-primary' : 'bg-transparent',
                      )}
                    />
                    <span className="w-6 shrink-0 text-right font-mono text-[11px] text-ink-muted tabular-nums">
                      {number}
                    </span>
                    <span className={cn('min-w-0 flex-1 truncate', active && 'font-semibold')}>
                      {summary}
                    </span>
                    <span className="shrink-0 font-mono text-[10.5px] text-ink-muted tabular-nums">
                      {msg.timestamp}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
