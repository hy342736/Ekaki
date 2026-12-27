import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useCreationFiles } from './CreationFiles';
import { ArrowDown, BookOpen, FolderOpen, Palette, PanelRight, PanelRightOpen, Repeat, Sparkles } from 'lucide-react';
import { ChatMessageNavigator } from '@/components/chat/ChatMessageNavigator';
import { ChatTurnItem } from '@/components/chat/ChatTurnItem';
import { ToolStepsTrace } from '@/components/chat/ToolStepsTrace';
import { ComfyOutputStage } from '@/components/comfy/ComfyOutputStage';
import { MarineBackdropCanvas, MarineCornerHalftone } from '@/components/comfy/MarinePixelBackdrop';
import { BottomAgentComposer } from '@/components/layout/BottomAgentComposer';
import { ProjectContextBar } from '@/components/layout/ProjectContextBar';
import { UpdateNotificationCard } from '@/components/layout/UpdateNotificationCard';
import { WindowControls } from '@/components/layout/WindowControls';
import { WhiteboxRecipeCard } from '@/components/recipe/WhiteboxRecipeCard';
import { TrainerPreviewTab } from '@/components/trainer/TrainerPreviewTab';
import type { ReferenceCardDraft } from '@/components/views/cards/CharacterCardsView';
import { sessionHasDistillableContent } from '@/lib/creativeMemory';
import {
  controlDesktopWindow,
  getDesktopPlatform,
  getDesktopWindowState,
  isDesktopRuntime,
} from '@/lib/desktop-ipc';
import { getComfyOutputRoot } from '@/lib/tauri-ipc';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import type { SessionTab } from '@/types/studio';

const SettingsView = lazy(() => import('@/components/views/settings/SettingsView').then((module) => ({ default: module.SettingsView })));
const AutoCreationTasksView = lazy(() => import('@/components/views/auto/AutoCreationTasksView').then((module) => ({ default: module.AutoCreationTasksView })));
const LoraLibraryView = lazy(() => import('@/components/views/loras/LoraLibraryView').then((module) => ({ default: module.LoraLibraryView })));
const CharacterCardsView = lazy(() => import('@/components/views/cards/CharacterCardsView').then((module) => ({ default: module.CharacterCardsView })));
const DialectProfilesView = lazy(() => import('@/components/views/profiles/DialectProfilesView').then((module) => ({ default: module.DialectProfilesView })));

export function CenterStage() {
  const navSection = useStudioStore((s) => s.navSection);
  const sessionTab = useStudioStore((s) => s.sessionTab);
  const setSessionTab = useStudioStore((s) => s.setSessionTab);
  const sessions = useStudioStore((s) => s.sessions);
  const activeSessionId = useStudioStore((s) => s.activeSessionId);
  const messages = useStudioStore((s) => s.messages);
  const recipePresets = useStudioStore((s) => s.recipePresets);
  const loadRecipePreset = useStudioStore((s) => s.loadRecipePreset);
  const removeRecipePreset = useStudioStore((s) => s.removeRecipePreset);
  const shots = useStudioStore((s) => s.shots);
  const comfyDrawerOpen = useStudioStore((s) => s.comfyDrawerOpen);
  const toggleComfyDrawer = useStudioStore((s) => s.toggleComfyDrawer);
  const activeWorkflowTopology = useStudioStore((s) => s.activeWorkflowTopology);
  const topologyLoading = useStudioStore((s) => s.topologyLoading);
  const comfyEndpoint = useStudioStore((s) => s.comfyEndpoint);
  const comfyConnected = useStudioStore((s) => s.comfyConnected);
  const refreshActiveWorkflowTopology = useStudioStore((s) => s.refreshActiveWorkflowTopology);
  const inspectWorkflowFromFile = useStudioStore((s) => s.inspectWorkflowFromFile);
  const setNavSection = useStudioStore((s) => s.setNavSection);
  const setAutoCreationOpen = useStudioStore((s) => s.setAutoCreationOpen);
  const setComposerDraft = useStudioStore((s) => s.setComposerDraft);
  const createCarryOverSession = useStudioStore((s) => s.createCarryOverSession);
  const pushOverlay = useStudioStore((s) => s.pushOverlay);
  const popOverlay = useStudioStore((s) => s.popOverlay);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottom = useRef(true);
  const previousScrollTop = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const jumpToUserMessage = useCallback((messageId: string) => {
    const node = scrollRef.current?.querySelector<HTMLElement>(`[data-user-message-id="${CSS.escape(messageId)}"]`);
    if (!node) return;
    pinnedToBottom.current = false;
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedMessageId(messageId);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedMessageId((current) => (current === messageId ? null : current));
      highlightTimerRef.current = null;
    }, 1400);
  }, []);
  useEffect(() => () => {
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
  }, []);
  const [cardDraft, setCardDraft] = useState<ReferenceCardDraft>();
  const saveCard = useCallback((draft: ReferenceCardDraft) => {
    setCardDraft(draft);
    setNavSection('cards');
  }, [setNavSection]);
  const activeSession =
    sessions.find((s) => s.id === activeSessionId) ?? sessions[0];
  const files = useCreationFiles(activeSession?.projectId, saveCard);
  const fileInput = useRef<HTMLInputElement>(null);
  const isWinDesktop = isDesktopRuntime() && getDesktopPlatform() === 'win32';
  const { resolved: resolvedTheme } = useTheme();
  async function viewOutputPath() {
    const state = useStudioStore.getState();
    try {
      const root = await getComfyOutputRoot(comfyEndpoint);
      if (!root.path) {
        state.showToast('尚未找到本机输出目录。可在「设置 → ComfyUI」中指定。', 'warn');
        return;
      }
      const separator = root.path.includes('\\') ? '\\' : '/';
      const slug = (activeSession?.projectId ?? 'default').toLowerCase();
      const path = [root.path.replace(/[\\/]+$/, ''), 'ekaki', slug].join(separator);
      await navigator.clipboard.writeText(path);
      state.showToast(`已复制项目输出目录：${path}`, 'info');
    } catch (error) {
      state.showToast(`读取项目输出目录失败：${String(error)}`, 'warn');
    }
  }

  const sessionMessages = useMemo(
    () => messages.filter((m) => m.sessionId === activeSessionId),
    [messages, activeSessionId],
  );
  const sessionShots = shots.filter((s) => s.sessionId === activeSessionId);
  const emptyChat = sessionTab === 'chat' && sessionMessages.length === 0;
  useLayoutEffect(() => {
    pinnedToBottom.current = true;
    setShowJumpLatest(false);
    const el = scrollRef.current;
    if (!el) return;
    const followLatest = () => {
      if (pinnedToBottom.current) {
        el.scrollTop = el.scrollHeight;
        previousScrollTop.current = el.scrollTop;
      }
    };
    followLatest();
    const observer = new ResizeObserver(followLatest);
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => observer.disconnect();
  }, [activeSessionId, sessionTab, navSection, emptyChat]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom <= 72 ||
      (pinnedToBottom.current && el.scrollTop >= previousScrollTop.current);
    previousScrollTop.current = el.scrollTop;
    pinnedToBottom.current = isNearBottom;
    setShowJumpLatest(!isNearBottom);
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedToBottom.current = true;
    setShowJumpLatest(false);
    el.scrollTop = el.scrollHeight;
  };

  const traceMessages = sessionMessages.filter(
    (m) => m.recipe || (m.toolSteps && m.toolSteps.length > 0),
  );
  const projectPresets = recipePresets.filter((preset) => preset.projectId === activeSession?.projectId);

  const sessionTabs: Array<{ id: SessionTab; label: string; count?: number }> = [
    { id: 'chat', label: '对话' },
    { id: 'gallery', label: '本轮成图', count: sessionShots.length },
    { id: 'trace', label: '配方与轨迹' },
  ];

  const headerTitle =
    navSection === 'workspace'
      ? activeSession?.title ?? '新创作会话'
      : navSection === 'cards'
        ? '角色卡与画风卡'
        : navSection === 'profiles'
          ? '底模方言与工作流'
          : navSection === 'loras'
            ? 'LoRA 信息管理'
      : navSection === 'trainer'
            ? '炼丹工坊'
            : navSection === 'auto-tasks'
                ? '创作任务'
            : '系统设置';

  return (
    <div className="@container relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface"
      onDragOver={event => { if (navSection === 'workspace' && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={event => {
        if (event.defaultPrevented || navSection !== 'workspace') return;
        event.preventDefault();
        const file = event.dataTransfer.files[0];
        if (file) void files.openFile(file);
      }}>
      {files.dialog}
      <header
        onDoubleClick={(event) => {
          if (!isWinDesktop) return;
          const target = event.target as HTMLElement | null;
          if (target?.closest('button, a, input, select, textarea, [role="button"], .app-no-drag')) {
            return;
          }
          void getDesktopWindowState().then((winState) => {
            if (winState.fullScreen) void controlDesktopWindow('exit-fullscreen');
          });
        }}
        className={cn(
          'relative z-20 flex min-h-12 flex-none items-center justify-between gap-2 border-b border-border-subtle/45 bg-surface pl-3 @min-[700px]:pl-6',
          isWinDesktop && 'app-drag',
          isWinDesktop && !comfyDrawerOpen ? 'pr-0' : 'pr-3 @min-[700px]:pr-6',
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col justify-center @min-[700px]:flex-row @min-[700px]:items-center @min-[700px]:justify-start @min-[700px]:gap-5">
          <div className="flex min-w-0 items-center gap-2">
            <h1 title={headerTitle} className="min-w-0 truncate pt-1 text-[13.5px] font-semibold tracking-[-0.01em] text-ink @min-[700px]:pt-0 @min-[700px]:text-[15px]">
              {headerTitle}
            </h1>
            {navSection === 'workspace' && activeSession?.carryOver?.sourceSessionTitle && (
              <span
                title={`承接自「${activeSession.carryOver.sourceSessionTitle}」`}
                className="hidden h-5 max-w-32 shrink-0 items-center truncate rounded-full bg-app px-2 text-[10.5px] font-medium text-ink-muted @min-[540px]:inline-flex"
              >
                承接自「{activeSession.carryOver.sourceSessionTitle}」
              </span>
            )}
          </div>

          {navSection === 'workspace' ? (
            <nav aria-label="会话视图切换" className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-full border border-border-subtle/45 bg-app/90 p-0.5">
              {sessionTabs.map((tab) => {
                const active = sessionTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setSessionTab(tab.id)}
                    className={cn(
                      'relative flex h-full items-center gap-1 whitespace-nowrap rounded-full px-3 text-[12px] transition-all duration-150 @min-[700px]:gap-1.5',
                      active
                        ? 'bg-surface font-semibold text-ink shadow-pill'
                        : 'font-medium text-ink-muted hover:text-ink',
                    )}
                  >
                    <span>{tab.label}</span>
                    {tab.count ? (
                      <span className={cn(
                        'rounded-full px-1.5 py-px font-mono text-[10px] leading-tight tabular-nums',
                        active ? 'bg-primary-soft text-primary-text' : 'bg-surface-subtle/80 text-ink-muted',
                      )}>
                        {tab.count}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </nav>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {navSection === 'workspace' && <>
            <ProjectContextBar
              canDistillSession={sessionHasDistillableContent(activeSessionId, messages, shots)}
              sessionDistilled={Boolean(activeSession?.distilledAt)}
              carriedFromTitle={activeSession?.carryOver?.sourceSessionTitle}
              topology={activeWorkflowTopology}
              topologyLoading={topologyLoading}
              comfyConnected={comfyConnected}
              onOutputPath={() => void viewOutputPath()}
              onInspectLiveWorkflow={() => void refreshActiveWorkflowTopology(false)}
              onInspectWorkflowFile={inspectWorkflowFromFile}
              onOpenFile={files.showFile}
              onCarryOverNewSession={() => createCarryOverSession(activeSessionId)}
              onOverlayChange={(open) => {
                if (open) pushOverlay();
                else popOverlay();
              }}
            />
            <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border-subtle/70" />
            <input ref={fileInput} type="file" accept="image/*,.json,application/json" hidden onChange={event => {
              const file = event.target.files?.[0];
              if (file) void files.openFile(file);
              event.target.value = '';
            }} />
            <button type="button" aria-label="打开创作文件" title="打开配方、工作流或图片" onClick={() => fileInput.current?.click()}
              className="grid size-8 shrink-0 place-items-center rounded-control text-ink-muted transition-colors hover:bg-app hover:text-ink">
              <FolderOpen className="size-3.5" aria-hidden="true" />
            </button>
          </>}
          <button
            type="button"
            onClick={toggleComfyDrawer}
            aria-expanded={comfyDrawerOpen}
            aria-label={comfyDrawerOpen ? '收起 ComfyUI 画布' : 'ComfyUI 画布'}
            title="在最右端展开或收起本地 ComfyUI 原生画布（快捷键 ]）"
            className={cn(
              'inline-flex h-8 items-center gap-1.5 rounded-control border border-transparent px-2.5 text-[12px] font-medium transition-colors',
              comfyDrawerOpen
                ? 'bg-primary-soft/85 text-primary-text'
                : 'bg-transparent text-ink-secondary hover:bg-app hover:text-ink',
            )}
          >
            {comfyDrawerOpen ? (
              <PanelRightOpen className="size-3.5" aria-hidden="true" />
            ) : (
              <PanelRight className="size-3.5" aria-hidden="true" />
            )}
            {comfyConnected && <span aria-label="已连接" className="size-1.5 rounded-full bg-keep" />}
            <span className="hidden @min-[820px]:inline">ComfyUI 画布</span>
          </button>
          {isWinDesktop && !comfyDrawerOpen ? (
            <WindowControls tone={resolvedTheme === 'dark' ? 'dark' : 'light'} className="ml-1 self-start" />
          ) : null}
        </div>
      </header>

      <Suspense fallback={<div role="status" className="p-5 text-sm text-ink-secondary">正在打开…</div>}>
        {navSection === 'auto-tasks' ? (
          <AutoCreationTasksView />
        ) : navSection === 'cards' ? (
          <CharacterCardsView kind={files.cardKind} setKind={files.setCardKind} onOpenFile={files.openFile} cardDraft={cardDraft} setCardDraft={setCardDraft} />
        ) : navSection === 'loras' ? (
          <LoraLibraryView />
        ) : navSection === 'profiles' ? (
          <DialectProfilesView pendingFile={files.workflow} onConsumed={() => files.setWorkflow(undefined)} onOpenFile={files.showFile} />
        ) : navSection === 'trainer' ? (
          <TrainerPreviewTab />
        ) : navSection === 'settings' ? (
          <SettingsView />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {sessionTab === 'gallery' ? (
              <ComfyOutputStage />
            ) : sessionTab === 'trace' ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {traceMessages.length > 0 || projectPresets.length > 0 ? (
                  <div className="relative z-10 flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6">
                    <div className="mx-auto flex w-full max-w-[740px] flex-col gap-4">
                      {projectPresets.length > 0 && (
                        <section aria-labelledby="project-presets-heading">
                          <h2 id="project-presets-heading" className="pb-2 text-[14px] font-bold text-ink">项目配方预设</h2>
                          <ul className="divide-y divide-border-subtle border-y border-border-subtle">
                            {projectPresets.map((preset) => (
                              <li key={preset.id} className="flex min-h-9 items-center gap-2 py-1.5 text-[12.5px]">
                                <span className="min-w-0 flex-1 truncate text-ink" title={preset.name}>{preset.name}</span>
                                <button
                                  type="button"
                                  aria-label={`载入配方 ${preset.name}`}
                                  onClick={() => loadRecipePreset(preset.id)}
                                  className="shrink-0 px-2 font-medium text-primary-text hover:underline"
                                >
                                  载入
                                </button>
                                <button
                                  type="button"
                                  aria-label={`移除配方 ${preset.name}`}
                                  onClick={() => {
                                    if (window.confirm(`移除配方预设「${preset.name}」？`)) removeRecipePreset(preset.id);
                                  }}
                                  className="shrink-0 px-2 text-ink-secondary hover:text-danger"
                                >
                                  移除
                                </button>
                              </li>
                            ))}
                          </ul>
                        </section>
                      )}
                      {traceMessages.map((m) => (
                        <div key={m.id} className="flex flex-col gap-2">
                          <div className="flex items-center justify-end font-mono text-[11px] text-ink-muted">
                            <span className="tabular-nums">{m.timestamp}</span>
                          </div>
                          {m.toolSteps?.length ? <ToolStepsTrace steps={m.toolSteps} /> : null}
                          {m.recipe ? (
                            <WhiteboxRecipeCard
                              messageId={m.id}
                              recipe={m.recipe}
                            />
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="relative z-10 flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
                    <h2 className="mt-1.5 text-[17px] font-bold text-ink">
                      暂无工具调用轨迹与白盒配方
                    </h2>
                    <p className="mt-1 max-w-md text-[13px] leading-relaxed text-ink-secondary">
                      当发起生成、执行方言编译或提交 ComfyUI 工作流后，每次调用的明文参数与配方都会记录在此。
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
                {emptyChat ? (
                  <div className="relative min-h-0 flex-1 bg-canvas/55" role="img" aria-label="EKAKI">
                    <MarineCornerHalftone />
                    <MarineBackdropCanvas />
                    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 hidden justify-center px-3 @min-[540px]:flex sm:px-5">
                      <div className="pointer-events-auto grid w-full max-w-[740px] grid-cols-2 gap-2 @min-[740px]:grid-cols-4">
                        {([
                          {
                            title: '设计 3 版方案',
                            desc: '对比构图与 LoRA 搭配',
                            icon: Sparkles,
                            action: () => setComposerDraft('按当前工作流设计 3 版不同构图与光影的方案，并推荐兼容 LoRA 与权重'),
                          },
                          {
                            title: '开启持续抽卡',
                            desc: '后台连抽，学习审美',
                            icon: Repeat,
                            action: () => setAutoCreationOpen(true),
                          },
                          {
                            title: '反推参考画风',
                            desc: '提炼线条色彩与光影',
                            icon: Palette,
                            action: () => setComposerDraft('参考拖入图片的线条、色彩与光影，给出 3 版可试跑的画风方案'),
                          },
                          {
                            title: '工作流与方言',
                            desc: '导入模板与底模方言',
                            icon: BookOpen,
                            action: () => setNavSection('profiles'),
                          },
                        ] as const).map(({ title, desc, icon: Icon, action }) => (
                          <button
                            key={title}
                            type="button"
                            onClick={action}
                            className="group flex flex-col gap-1 rounded-[14px] border border-border-subtle/60 bg-surface/95 px-3.5 py-2.5 text-left shadow-subtle transition-all duration-150 hover:-translate-y-0.5 hover:border-border-strong/75 hover:bg-surface hover:shadow-card"
                          >
                            <span className="flex items-center gap-1.5 text-[12px] font-semibold text-ink group-hover:text-primary-text">
                              <span className="grid size-5 shrink-0 place-items-center rounded-chip bg-primary-soft/80 text-primary">
                                <Icon className="size-3" aria-hidden="true" />
                              </span>
                              <span className="truncate">{title}</span>
                            </span>
                            <span className="truncate pl-[26px] text-[11px] text-ink-muted">{desc}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
                    <div
                      ref={scrollRef}
                      onScroll={handleScroll}
                      className="relative z-10 flex min-h-0 flex-1 flex-col overflow-y-auto [overflow-anchor:none] px-3 py-6 @min-[680px]:px-6"
                    >
                      <div className="mx-auto flex w-full max-w-[740px] flex-col gap-8">
                        {sessionMessages.map((msg) => (
                          <ChatTurnItem
                            key={msg.id}
                            msg={msg}
                            onSaveCard={saveCard}
                            highlighted={highlightedMessageId === msg.id}
                          />
                        ))}
                      </div>
                    </div>
                    <ChatMessageNavigator
                      messages={sessionMessages}
                      scrollContainerRef={scrollRef}
                      onJumpToMessage={jumpToUserMessage}
                    />
                    {showJumpLatest && (
                      <button
                        type="button"
                        onClick={jumpToLatest}
                        className="ekaki-pop-enter absolute right-6 bottom-3 z-20 inline-flex h-8 items-center gap-1.5 rounded-full border border-border-subtle bg-surface px-3 text-[12px] font-semibold text-primary-text shadow-float transition-colors hover:border-border-strong hover:bg-primary-soft"
                      >
                        <ArrowDown className="size-3.5" aria-hidden="true" />
                        <span>回到最新</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            <BottomAgentComposer />
          </div>
        )}
      </Suspense>
      <UpdateNotificationCard />
    </div>
  );
}
