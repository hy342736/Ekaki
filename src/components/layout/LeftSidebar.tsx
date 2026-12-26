import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  Ellipsis,
  Folder,
  FolderInput,
  FolderPlus,
  Layers,
  ListTodo,
  MessageSquare,
  MessageSquarePlus,
  Moon,
  NotebookPen,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Settings,
  Sparkles,
  Sun,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Textarea } from '@/components/ui/textarea';
import { sessionHasDistillableContent } from '@/lib/creativeMemory';
import type { DownloadTask } from '@/lib/modelHubApi';
import { getDesktopPlatform, isDesktopRuntime } from '@/lib/desktop-ipc';
import { isTauriRuntime, pickWorkspaceFolder } from '@/lib/tauri-ipc';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import type { NavSection } from '@/types/studio';

const MODULE_ITEMS: Array<{
  id: NavSection;
  label: string;
  icon: typeof Sparkles;
}> = [
  { id: 'cards', label: '角色卡与画风卡', icon: Sparkles },
  { id: 'loras', label: 'LoRA 信息管理', icon: Layers },
  { id: 'profiles', label: '底模方言与工作流', icon: BookOpen },
  { id: 'trainer', label: '炼丹工坊', icon: Cpu },
];

const DEFAULT_SIDEBAR_WIDTH = 252;
const MIN_SIDEBAR_WIDTH = 200;
const MAX_SIDEBAR_WIDTH = 380;
const SIDEBAR_WIDTH_KEY = 'ekaki.leftSidebarWidth';

function clampSidebarWidth(width: number, max = MAX_SIDEBAR_WIDTH) {
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(max, Math.round(width)));
}

function EkakiMark() {
  return (
    <img src={`${import.meta.env.BASE_URL}ekaki.png`} alt="" draggable={false} className="size-8 shrink-0" />
  );
}

function SessionThumb({ src, active }: { src?: string; active: boolean }) {
  const [failedFor, setFailedFor] = useState<string | null>(null);
  if (src && failedFor !== src) {
    return (
      <img
        src={src}
        alt=""
        onError={() => setFailedFor(src)}
        className="size-5 shrink-0 rounded-chip bg-surface-subtle object-contain ring-1 ring-border-subtle/75"
      />
    );
  }
  return (
    <span className="grid size-5 shrink-0 place-items-center" aria-hidden="true">
      <MessageSquare className={cn('size-3.5', active ? 'text-primary-text' : 'text-ink-muted')} />
    </span>
  );
}

function AutoCreationTasksButton({ collapsed = false }: { collapsed?: boolean }) {
  const active = useStudioStore((state) => state.navSection === 'auto-tasks');
  const setNavSection = useStudioStore((state) => state.setNavSection);
  const runs = useStudioStore((state) => state.autoCreationRuns);
  const activeCount = runs.filter((r) => ['planning', 'awaiting_confirmation', 'running', 'paused', 'stopping'].includes(r.status)).length;
  const hasRunning = runs.some((r) => r.status === 'running');
  return (
    <button
      type="button"
      onClick={() => setNavSection('auto-tasks')}
      aria-label="创作任务"
      aria-current={active ? 'page' : undefined}
      title={activeCount > 0 ? `创作任务（${activeCount} 项进行中）` : '创作任务'}
      className={cn('relative flex min-w-0 items-center gap-2.5 rounded-control transition-all hover:bg-surface/75 hover:text-ink',
        active ? 'bg-surface font-medium text-ink shadow-subtle' : 'text-ink-secondary',
        collapsed ? 'size-9 justify-center' : 'h-8 w-full px-2.5 text-[13px] font-medium')}
    >
      <ListTodo className="size-4 shrink-0" aria-hidden="true" />
      {!collapsed && <span className="truncate">创作任务</span>}
      {!collapsed && activeCount > 0 && (
        <span className={cn(
          'ml-auto inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-bold text-primary-text tabular-nums',
          active ? 'bg-primary-soft' : 'bg-surface/90',
        )}>
          {hasRunning && <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-primary" />}
          {activeCount}
        </span>
      )}
      {collapsed && activeCount > 0 && (
        <span aria-hidden="true" className={cn('absolute top-1.5 right-1.5 size-2 rounded-full ring-2 ring-surface', hasRunning ? 'animate-pulse bg-primary' : 'bg-warn')} />
      )}
    </button>
  );
}

export function LeftSidebar() {
  const collapsed = useStudioStore((s) => s.leftSidebarCollapsed);
  const { resolved: resolvedTheme, toggle: toggleTheme } = useTheme();
  const isWinDesktop = isDesktopRuntime() && getDesktopPlatform() === 'win32';
  const toggleLeftSidebar = useStudioStore((s) => s.toggleLeftSidebar);
  const comfyDrawerOpen = useStudioStore((s) => s.comfyDrawerOpen);
  const navSection = useStudioStore((s) => s.navSection);
  const setNavSection = useStudioStore((s) => s.setNavSection);
  const openModelHub = useStudioStore((s) => s.openModelHub);
  const activeDownloads = useStudioStore((s) => s.activeDownloads);
  const runningDownloads = activeDownloads.filter((t: DownloadTask) => t.status === 'downloading' || t.status === 'queued');
  const downloadPercents = runningDownloads.map((t) => t.percent).filter((p): p is number => typeof p === 'number' && Number.isFinite(p));
  const downloadSummary = runningDownloads.length
    ? {
        count: runningDownloads.length,
        percent: downloadPercents.length
          ? Math.round(downloadPercents.reduce((sum, p) => sum + p, 0) / downloadPercents.length)
          : null,
      }
    : null;

  const projects = useStudioStore((s) => s.projects);
  const setProjectArchived = useStudioStore((s) => s.setProjectArchived);
  const deleteProject = useStudioStore((s) => s.deleteProject);
  const activeProjects = projects.filter((project) => !project.archived);
  const archivedProjects = projects.filter((project) => project.archived);
  const sessions = useStudioStore((s) => s.sessions);
  const activeSessionId = useStudioStore((s) => s.activeSessionId);
  const createNewSession = useStudioStore((s) => s.createNewSession);
  const createCarryOverSession = useStudioStore((s) => s.createCarryOverSession);
  const selectSession = useStudioStore((s) => s.selectSession);
  const renameSession = useStudioStore((s) => s.renameSession);
  const moveSession = useStudioStore((s) => s.moveSession);
  const deleteSession = useStudioStore((s) => s.deleteSession);
  const createProject = useStudioStore((s) => s.createProject);
  const renameProject = useStudioStore((s) => s.renameProject);
  const setProjectMemory = useStudioStore((s) => s.setProjectMemory);
  const toggleProjectExpanded = useStudioStore((s) => s.toggleProjectExpanded);

  const shots = useStudioStore((s) => s.shots);
  const messages = useStudioStore((s) => s.messages);
  const comfyConnected = useStudioStore((s) => s.comfyConnected);
  const sessionsWithActivity = new Set<string>();
  for (const msg of messages) sessionsWithActivity.add(msg.sessionId);
  for (const shot of shots) sessionsWithActivity.add(shot.sessionId);

  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [preferredWidth, setPreferredWidth] = useState(() => {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY)?.trim() || NaN);
    return Number.isFinite(saved) ? clampSidebarWidth(saved) : DEFAULT_SIDEBAR_WIDTH;
  });
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const dragStart = useRef<{ x: number; width: number } | null>(null);
  const [showProjects, setShowProjects] = useState(true);
  const [newProjectName, setNewProjectName] = useState<string | null>(null);
  const newProjectButton = useRef<HTMLButtonElement>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [movingSessionId, setMovingSessionId] = useState<string | null>(null);
  const [projectMemory, setEditingMemory] = useState<{ id: string; name: string; text: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const [drawerWidth, setDrawerWidth] = useState(340);
  useEffect(() => {
    if (!comfyDrawerOpen) return;
    const drawer = document.getElementById('comfy-drawer');
    if (!drawer) return;
    const measure = () => setDrawerWidth(drawer.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(drawer);
    return () => observer.disconnect();
  }, [comfyDrawerOpen]);
  const maxWidth = comfyDrawerOpen
    ? clampSidebarWidth(Math.floor(viewportWidth - drawerWidth - 360))
    : MAX_SIDEBAR_WIDTH;
  const width = clampSidebarWidth(dragWidth ?? preferredWidth, maxWidth);

  const saveWidth = (nextWidth: number) => {
    setPreferredWidth(nextWidth);
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(nextWidth));
  };

  const nameInput = (label: string, save: (name: string) => void) => (
    <input
      key={editingId}
      type="text"
      aria-label={label}
      value={editingTitle}
      onChange={(event) => setEditingTitle(event.target.value)}
      onBlur={() => {
        save(editingTitle);
        setEditingId(null);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') setEditingId(null);
      }}
      autoFocus
      className="h-8 w-full rounded-control border border-primary bg-app px-2 text-[12px] text-ink focus:outline-none"
    />
  );

  if (collapsed) {
    return (
      <aside className="flex h-full w-14 flex-none flex-col items-center justify-between border-r border-border-subtle/55 bg-app py-3">
        <div className="flex flex-col items-center gap-2.5">
          <button
            type="button"
            onClick={toggleLeftSidebar}
            aria-label="展开左侧边栏"
            title="展开侧边栏"
            className="grid size-9 place-items-center rounded-control hover:bg-app"
          >
            <EkakiMark />
          </button>

          <button
            type="button"
            onClick={() => createNewSession()}
            aria-label="新建创作会话"
            title="新建创作会话"
            className="grid size-9 place-items-center rounded-control border border-border-strong bg-app text-primary transition-colors hover:bg-primary-soft"
          >
            <Plus className="size-4" aria-hidden="true" />
          </button>

          <AutoCreationTasksButton collapsed />
          <div className="my-1 h-px w-7 bg-border-subtle" />

          {MODULE_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = navSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setNavSection(item.id)}
                aria-label={item.label}
                title={item.label}
                className={cn(
                  'grid size-9 place-items-center rounded-control transition-colors',
                  active
                    ? 'bg-primary-soft text-primary-text'
                    : 'text-ink-muted hover:bg-app hover:text-ink',
                )}
              >
                <Icon className="size-4" aria-hidden="true" />
              </button>
            );
          })}
        </div>

        <div className="flex flex-col items-center gap-1.5">
          {downloadSummary && (
            <button
              type="button"
              onClick={() => openModelHub({ tab: 'civitai' })}
              aria-label={`查看下载队列（${downloadSummary.count} 项下载中）`}
              title={`下载中 ${downloadSummary.count}${downloadSummary.percent !== null ? ` · ${downloadSummary.percent}%` : ''}`}
              className="relative grid size-9 place-items-center rounded-control bg-primary-soft/75 text-primary-text transition-colors hover:bg-primary-soft"
            >
              <Download className="size-4" aria-hidden="true" />
              <span aria-hidden="true" className="absolute top-1.5 right-1.5 size-1.5 animate-pulse rounded-full bg-primary" />
            </button>
          )}
          <button
            type="button"
            onClick={toggleTheme}
            aria-label="切换浅色/深色主题"
            title={resolvedTheme === 'dark' ? '切换为浅色模式' : '切换为深色模式'}
            className="grid size-9 place-items-center rounded-control text-ink-muted transition-colors hover:bg-surface/80 hover:text-ink"
          >
            {resolvedTheme === 'dark' ? <Sun className="size-4" aria-hidden="true" /> : <Moon className="size-4" aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={() => setNavSection('settings')}
            aria-label="设置"
            title="设置"
            className={cn(
              'grid size-9 place-items-center rounded-control transition-colors',
              navSection === 'settings'
                ? 'bg-surface text-ink shadow-subtle'
                : 'text-ink-muted hover:bg-surface/80 hover:text-ink',
            )}
          >
            <Settings className="size-4" aria-hidden="true" />
          </button>
        </div>
      </aside>
    );
  }

  return (
    <aside
      id="left-sidebar"
      style={{ width }}
      className="relative flex h-full flex-none flex-col border-r border-border-subtle/55 bg-app select-none"
    >
      {/* Brand Header */}
      <div className={cn('mx-3 flex h-12 flex-none items-center justify-between px-1', isWinDesktop && 'app-drag')}>
        <div className="flex min-w-0 items-center gap-2">
          <EkakiMark />
          <span className="truncate font-display text-[16.5px] leading-none font-bold tracking-[-0.03em] text-ink">Ekaki</span>
        </div>

        <button
          type="button"
          onClick={toggleLeftSidebar}
          aria-label="收起左侧边栏"
          title="收起侧边栏"
          className="grid size-7 shrink-0 place-items-center rounded-control text-ink-muted transition-colors hover:bg-surface/80 hover:text-ink"
        >
          <PanelLeftClose className="size-4" aria-hidden="true" />
        </button>
      </div>

      <section aria-label="项目和会话" className="flex min-h-0 flex-1 flex-col pt-2.5">
        <div onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setNewProjectName(null);
        }}>
          <div className="mx-3 mb-2 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setNewProjectName(null);
                setShowProjects(true);
                createNewSession();
              }}
              aria-label="新建创作会话"
              title="新建创作会话"
              className="flex h-8.5 min-w-0 flex-1 items-center gap-2 rounded-control px-2.5 text-[13px] font-medium text-ink transition-colors hover:bg-surface/80 active:scale-[0.99]"
            >
              <Plus className="size-4 shrink-0 text-ink-secondary" aria-hidden="true" />
              <span className="truncate">新建创作会话</span>
            </button>
            <button
              ref={newProjectButton}
              type="button"
              onClick={async () => {
                setShowProjects(true);
                if (!isTauriRuntime()) {
                  setNewProjectName((name) => name === null ? '' : null);
                  return;
                }
                try {
                  const folder = await pickWorkspaceFolder();
                  if (!folder) return;
                  const existing = projects.find((project) => project.folderPath === folder);
                  if (existing?.archived) {
                    setShowArchived(true);
                    return;
                  }
                  const session = sessions.find((item) => item.projectId === existing?.id);
                  if (session) useStudioStore.getState().selectSession(session.id);
                  else if (existing) createNewSession(existing.id);
                  else createProject(folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder, folder);
                } catch (error) {
                  useStudioStore.getState().showToast(`打开项目文件夹失败：${String(error)}`, 'warn');
                }
              }}
              aria-label="新建工作区项目"
              aria-expanded={newProjectName !== null}
              title="选择或新建项目文件夹"
              className="grid size-8.5 shrink-0 place-items-center rounded-control text-ink-secondary transition-colors hover:bg-surface/80 hover:text-ink active:scale-[0.985]"
            >
              <FolderPlus className="size-4" aria-hidden="true" />
            </button>
          </div>
          <div className="mx-3 mb-1.5 flex h-7 items-center gap-1">
            <button
              type="button"
              aria-expanded={showProjects}
              onClick={() => { setShowProjects(!showProjects); setNewProjectName(null); }}
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-control px-1.5 text-left text-[11px] font-semibold tracking-[0.06em] text-ink-muted hover:bg-app hover:text-ink"
            >
              {showProjects ? <ChevronDown className="size-3.5" aria-hidden="true" /> : <ChevronRight className="size-3.5" aria-hidden="true" />}
              项目
            </button>
          </div>
          {newProjectName !== null && (
            <div className="mx-3 mb-2 flex items-center gap-1.5">
              <input
                type="text"
                aria-label="新项目名称"
                value={newProjectName}
                onChange={(event) => setNewProjectName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === 'Escape') {
                    setNewProjectName(null);
                    newProjectButton.current?.focus();
                  } else if (event.key === 'Enter' && newProjectName.trim()) {
                    createProject(newProjectName);
                    setNewProjectName(null);
                  }
                }}
                placeholder="输入项目名回车…"
                autoFocus
                className="h-7 min-w-0 flex-1 rounded-chip border border-primary bg-app px-2 text-[12px] text-ink focus:outline-none"
              />
            </div>
          )}
        </div>

        <div hidden={!showProjects} className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 pb-3">
          {activeProjects.map((proj) => {
            const projSessions = sessions
              .map((sess, order) => ({ sess, order }))
              .filter(({ sess }) => sess.projectId === proj.id)
              .sort((a, b) => {
                const aTime = a.sess.updatedAt;
                const bTime = b.sess.updatedAt;
                if (aTime !== undefined && bTime !== undefined && aTime !== bTime) {
                  return bTime - aTime;
                }
                if (aTime !== undefined) return -1;
                if (bTime !== undefined) return 1;
                const aActive = sessionsWithActivity.has(a.sess.id);
                const bActive = sessionsWithActivity.has(b.sess.id);
                if (aActive !== bActive) return aActive ? -1 : 1;
                return a.order - b.order;
              })
              .map(({ sess }) => sess);
            return (
              <div key={proj.id} className="px-0.5 py-0.5">
                {editingId === proj.id ? nameInput('项目名称', (name) => renameProject(proj.id, name)) : (
                  <div className="group/project flex h-8 items-center gap-1 rounded-control pr-1 transition-colors hover:bg-surface/55">
                    <button
                      type="button"
                      onClick={() => toggleProjectExpanded(proj.id)}
                      aria-expanded={proj.expanded}
                      title={proj.folderPath ?? proj.name}
                      className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-control px-1.5 text-left text-[12.5px] font-semibold text-ink"
                    >
                      {proj.expanded ? (
                        <ChevronDown className="size-3.5 shrink-0 text-ink-muted" />
                      ) : (
                        <ChevronRight className="size-3.5 shrink-0 text-ink-muted" />
                      )}
                      <Folder className="size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
                      <span className="truncate">{proj.name}</span>
                    </button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={`项目操作：${proj.name}`}
                          title="项目操作"
                          className="grid size-6 shrink-0 place-items-center rounded-chip text-ink-muted opacity-0 group-focus-within/project:opacity-100 group-hover/project:opacity-100 data-[state=open]:opacity-100 hover:bg-surface hover:text-primary-text"
                        >
                          <Ellipsis className="size-4" aria-hidden="true" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => createNewSession(proj.id)}>
                          <Plus className="size-3.5" aria-hidden="true" /> 新建会话
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => setEditingMemory({ id: proj.id, name: proj.name, text: proj.memory ?? '' })}>
                          <NotebookPen className="size-3.5" aria-hidden="true" /> 项目记忆
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => {
                          setEditingTitle(proj.name);
                          setEditingId(proj.id);
                        }}>
                          <Pencil className="size-3.5" aria-hidden="true" /> 重命名项目
                        </DropdownMenuItem>
                        {proj.id !== 'proj_default' && (
                          <>
                            <DropdownMenuItem onSelect={() => setProjectArchived(proj.id, true)}>
                              <Archive className="size-3.5" aria-hidden="true" /> 归档项目
                            </DropdownMenuItem>
                            <DropdownMenuItem className="text-danger-text" onSelect={() => setPendingDelete(proj)}>
                              <Trash2 className="size-3.5" aria-hidden="true" /> 删除项目
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                )}

                {proj.expanded && projSessions.length > 0 && (
                  <div className="mt-0.5 mb-0.5 ml-[13px] flex flex-col gap-0.5 border-l border-border-subtle/45 pl-2">
                    {projSessions.map((sess) => {
                      const active =
                        navSection === 'workspace' && activeSessionId === sess.id;
                      const latestThumb = shots.find(
                        (sh) => sh.sessionId === sess.id && sh.imageUrl,
                      )?.imageUrl;
                      const isGenerating = shots.some(
                        (sh) => sh.sessionId === sess.id && sh.status === 'generating',
                      );

                      if (editingId === sess.id) return nameInput('会话名称', (name) => renameSession(sess.id, name));
                      if (movingSessionId === sess.id) {
                        return (
                          <form
                            key={sess.id}
                            onBlur={(event) => {
                              if (!event.currentTarget.contains(event.relatedTarget)) setMovingSessionId(null);
                            }}
                            onKeyDown={(event) => {
                              if (event.key === 'Escape') setMovingSessionId(null);
                            }}
                            onSubmit={(event) => {
                              event.preventDefault();
                              const projectId = new FormData(event.currentTarget).get('projectId');
                              if (typeof projectId === 'string') moveSession(sess.id, projectId);
                              setMovingSessionId(null);
                            }}
                            className="flex gap-1"
                          >
                            <select
                              name="projectId"
                              aria-label="移动会话到项目"
                              defaultValue=""
                              autoFocus
                              required
                              className="h-8 min-w-0 flex-1 rounded-control border border-primary bg-app px-2 text-[12px] text-ink"
                            >
                              <option value="" disabled>移动到项目…</option>
                              {activeProjects.filter((project) => project.id !== sess.projectId).map((project) => (
                                <option key={project.id} value={project.id}>{project.name}</option>
                              ))}
                            </select>
                            <button type="submit" className="rounded-control bg-primary-soft px-2 text-[12px] text-primary-text">
                              移动
                            </button>
                          </form>
                        );
                      }

                      return (
                        <div
                          key={sess.id}
                          className={cn(
                            'group/session relative flex h-8 w-full items-center gap-1 rounded-control pr-1 transition-all',
                            active
                              ? 'bg-surface font-medium text-ink shadow-subtle'
                              : 'text-ink-secondary hover:bg-surface/60 hover:text-ink',
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => selectSession(sess.id)}
                            aria-current={active ? 'page' : undefined}
                            title={sess.title}
                            className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-control pl-2 text-left text-[12.5px]"
                          >
                            <SessionThumb src={latestThumb} active={active} />
                            <span className="truncate">{sess.title}</span>
                            {isGenerating ? (
                              <span
                                aria-label="生成中"
                                title="该会话有任务生成中"
                                className="ml-auto size-1.5 shrink-0 animate-pulse rounded-full bg-primary"
                              />
                            ) : sess.distilledAt ? (
                              <span
                                aria-label="已沉淀"
                                title="该对话已沉淀"
                                className="ml-auto size-1.5 shrink-0 rounded-full bg-keep"
                              />
                            ) : null}
                          </button>

                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                aria-label={`会话操作：${sess.title}`}
                                title="会话操作"
                                className="grid size-6 shrink-0 place-items-center rounded-chip text-ink-muted opacity-0 group-focus-within/session:opacity-100 group-hover/session:opacity-100 data-[state=open]:opacity-100 hover:bg-surface hover:text-primary-text"
                              >
                                <Ellipsis className="size-4" aria-hidden="true" />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem
                                disabled={!sessionHasDistillableContent(sess.id, messages, shots)}
                                onSelect={() => createCarryOverSession(sess.id)}
                              >
                                <MessageSquarePlus className="size-3.5" aria-hidden="true" />{' '}
                                {sess.distilledAt ? '重新沉淀并开新对话' : '沉淀并开新对话'}
                              </DropdownMenuItem>
                              <DropdownMenuItem onSelect={() => {
                                setEditingId(sess.id);
                                setEditingTitle(sess.title);
                              }}>
                                <Pencil className="size-3.5" aria-hidden="true" /> 重命名会话
                              </DropdownMenuItem>
                              {activeProjects.length > 1 && (
                                <DropdownMenuItem onSelect={() => setMovingSessionId(sess.id)}>
                                  <FolderInput className="size-3.5" aria-hidden="true" /> 移动会话
                                </DropdownMenuItem>
                              )}
                              {sessions.length > 1 && (
                                <DropdownMenuItem className="text-danger-text" onSelect={() => deleteSession(sess.id)}>
                                  <Trash2 className="size-3.5" aria-hidden="true" /> 删除会话
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          {archivedProjects.length > 0 && (
            <button type="button" onClick={() => setShowArchived(true)} className="flex h-8 w-full items-center gap-2 rounded-control px-2 text-[12px] text-ink-secondary hover:bg-app hover:text-ink">
              <Archive className="size-4 shrink-0" aria-hidden="true" /> 已归档项目
            </button>
          )}
        </div>
      </section>

      <nav aria-label="功能与资产库" className="mx-3 flex shrink-0 flex-col gap-0.5 border-t border-border-subtle/50 py-2">
        <span className="px-2.5 pb-0.5 text-[10.5px] font-semibold tracking-[0.06em] text-ink-muted">创作工具</span>
        <AutoCreationTasksButton />
        {MODULE_ITEMS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setNavSection(id)}
            aria-current={navSection === id ? 'page' : undefined}
            title={label}
            className="flex h-8 min-w-0 items-center gap-2.5 rounded-control px-2.5 text-[13px] font-medium text-ink-secondary transition-all hover:bg-surface/65 hover:text-ink aria-[current=page]:bg-surface aria-[current=page]:font-medium aria-[current=page]:text-ink aria-[current=page]:shadow-subtle"
          >
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            <span className="truncate">{label}</span>
          </button>
        ))}
      </nav>

      {downloadSummary && (
        <div className="mx-3 mb-1.5">
          <button
            type="button"
            onClick={() => openModelHub({ tab: 'civitai' })}
            aria-label={`查看下载队列（${downloadSummary.count} 项下载中）`}
            className="flex w-full flex-col gap-1.5 rounded-control bg-primary-soft/75 px-2.5 py-2 text-left text-[11.5px] font-medium text-primary-text transition-colors hover:bg-primary-soft"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Download className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">下载中 {downloadSummary.count}</span>
              </span>
              {downloadSummary.percent !== null && (
                <span className="shrink-0 font-mono text-[10.5px] tabular-nums">{downloadSummary.percent}%</span>
              )}
            </div>
            <div className="h-0.5 w-full overflow-hidden rounded-full bg-surface-subtle">
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-150"
                style={{ width: `${Math.max(6, downloadSummary.percent ?? 12)}%` }}
              />
            </div>
          </button>
        </div>
      )}

      {/* Bottom Footer: Runtime Health & Settings */}
      <div className="flex flex-none items-center justify-between border-t border-border-subtle/50 bg-transparent px-3 py-2.5">
        <button
          type="button"
          onClick={() => useStudioStore.getState().openSettingsAt('comfy')}
          title="查看 ComfyUI 连接设置"
          className="flex min-w-0 items-center gap-2 rounded-control px-1.5 py-1 font-mono text-[11px] text-ink-secondary transition-colors hover:bg-surface hover:text-ink"
        >
          <span
            className={cn(
              'size-2 shrink-0 rounded-full',
              comfyConnected ? 'bg-keep ring-2 ring-keep/25' : 'bg-ink-muted/50',
            )}
            aria-hidden="true"
          />
          <span className="truncate">
            ComfyUI · {comfyConnected ? '在线' : '未连接'}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={toggleTheme}
            aria-label="切换浅色/深色主题"
            title={resolvedTheme === 'dark' ? '切换为浅色模式' : '切换为深色模式'}
            className="grid size-7 shrink-0 place-items-center rounded-control text-ink-secondary transition-colors hover:bg-surface/80 hover:text-ink"
          >
            {resolvedTheme === 'dark' ? <Sun className="size-3.5" aria-hidden="true" /> : <Moon className="size-3.5" aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={() => setNavSection('settings')}
            className={cn(
              'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-control px-2.5 text-[12.5px] font-medium whitespace-nowrap transition-all',
              navSection === 'settings'
                ? 'bg-surface text-ink shadow-subtle'
                : 'text-ink-secondary hover:bg-surface/80 hover:text-ink',
            )}
          >
            <Settings className="size-3.5" aria-hidden="true" />
            <span>设置</span>
          </button>
        </div>
      </div>
      <Dialog open={showArchived} onOpenChange={setShowArchived}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader><DialogTitle>已归档项目</DialogTitle></DialogHeader>
          <ul className="max-h-[50vh] divide-y divide-border-subtle overflow-y-auto">
            {archivedProjects.map((project) => (
              <li key={project.id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="min-w-0 flex-1 break-words text-sm text-ink">{project.name}</span>
                <Button size="sm" variant="soft" onClick={() => setProjectArchived(project.id, false)}>恢复</Button>
                <Button size="sm" variant="ghost" className="text-danger-text" onClick={() => setPendingDelete(project)}>删除</Button>
              </li>
            ))}
          </ul>
          {archivedProjects.length === 0 && <p className="text-sm text-ink-secondary">没有已归档的项目。</p>}
        </DialogContent>
      </Dialog>
      <Dialog open={pendingDelete !== null} onOpenChange={(open) => { if (!open) setPendingDelete(null); }}>
        {pendingDelete && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>删除「{pendingDelete.name}」？</DialogTitle>
              <DialogDescription>将删除 Ekaki 中的项目、会话、项目记忆和成图索引。磁盘上的项目文件夹和原始图片会保留。</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setPendingDelete(null)}>取消</Button>
              <Button variant="danger" onClick={() => {
                if (deleteProject(pendingDelete.id)) setPendingDelete(null);
              }}>删除项目</Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      <Dialog open={projectMemory !== null} onOpenChange={(open) => { if (!open) setEditingMemory(null); }}>
        {projectMemory && (
          <DialogContent>
            <form className="flex flex-col gap-4" onSubmit={(event) => {
              event.preventDefault();
              const text = new FormData(event.currentTarget).get('projectMemory');
              if (typeof text === 'string') setProjectMemory(projectMemory.id, text);
              setEditingMemory(null);
            }}>
              <DialogHeader>
                <DialogTitle>项目记忆</DialogTitle>
                <DialogDescription>手动保存的设定会提供给「{projectMemory.name}」里的每次 Agent 对话（包括新创作）。聊天记录留在各自的会话里；若要延续某轮对话，可点「沉淀并开新对话」单独提炼后开启。</DialogDescription>
              </DialogHeader>
              <Textarea name="projectMemory" aria-label="项目设定" rows={5} defaultValue={projectMemory.text}
                placeholder="记录角色设定、世界观、系列画风或本项目的创作约束。" />
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setEditingMemory(null)}>取消</Button>
                <Button type="submit" variant="primary">保存</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>
      <div
        role="separator"
        aria-label="调整左侧边栏宽度"
        aria-orientation="vertical"
        aria-controls="left-sidebar"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
        tabIndex={0}
        className={cn(
          'absolute inset-y-0 -right-1 z-30 w-2 cursor-col-resize touch-none after:absolute after:inset-y-0 after:left-[3px] after:w-px hover:after:bg-primary focus-visible:after:bg-primary',
          dragWidth !== null && 'after:bg-primary',
        )}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          dragStart.current = { x: event.clientX, width };
          setDragWidth(width);
        }}
        onPointerMove={(event) => {
          const start = dragStart.current;
          if (start && event.currentTarget.hasPointerCapture(event.pointerId)) {
            setDragWidth(clampSidebarWidth(start.width + event.clientX - start.x, maxWidth));
          }
        }}
        onPointerUp={(event) => {
          const start = dragStart.current;
          if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const next = clampSidebarWidth(start.width + event.clientX - start.x, maxWidth);
          if (next !== start.width) saveWidth(next);
        }}
        onLostPointerCapture={() => {
          dragStart.current = null;
          setDragWidth(null);
        }}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 32 : 8;
          let nextWidth: number;
          switch (event.key) {
            case 'ArrowLeft': nextWidth = width - step; break;
            case 'ArrowRight': nextWidth = width + step; break;
            case 'Home': nextWidth = MIN_SIDEBAR_WIDTH; break;
            case 'End': nextWidth = maxWidth; break;
            default: return;
          }
          event.preventDefault();
          const next = clampSidebarWidth(nextWidth, maxWidth);
          if (next !== width) saveWidth(next);
        }}
      />
    </aside>
  );
}

export { PanelLeftOpen };
