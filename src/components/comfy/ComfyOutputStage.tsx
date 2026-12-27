import { CancelGenerationButton } from '@/components/comfy/CancelGenerationButton';
import { SaveTemplate } from '@/components/comfy/SaveTemplate';
import { ShotLikes } from '@/components/comfy/ShotLikes';
import { useState } from 'react';
import {
  Bookmark,
  CheckSquare,
  Columns2,
  Expand,
  Image,
  LayoutGrid,
  Loader2,
  Paintbrush,
  RotateCcw,
  Scaling,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { ShotImageFrame } from '@/components/comfy/ShotImageFrame';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { canInpaintShot, canRefineShot } from '@/stores/gallery';
import { useStudioStore } from '@/stores/studioStore';
import type { OutputFilter, ShotItem } from '@/types/studio';

const actionClass =
  'grid size-7 shrink-0 place-items-center rounded-chip text-ink-muted transition-colors hover:bg-surface-subtle hover:text-primary-text';

const toolbarSwitchClass =
  'grid size-7 shrink-0 place-items-center rounded-chip text-ink-secondary transition-colors hover:bg-app hover:text-primary-text aria-pressed:bg-primary-soft aria-pressed:text-primary-text';

function ShotCard({
  shot,
  large = false,
  selectMode = false,
  selected = false,
  onToggleSelect,
}: {
  shot: ShotItem;
  large?: boolean;
  selectMode?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
}) {
  const keep = useStudioStore((s) => s.toggleKeepShot);
  const drop = useStudioStore((s) => s.toggleDropShot);
  const reroll = useStudioStore((s) => s.rerollShot);
  const inpaint = useStudioStore((s) => s.openInpaint);
  const upscale = useStudioStore((s) => s.upscaleShot);
  const expand = useStudioStore((s) => s.openLightbox);
  const generating = shot.status === 'generating';
  const kept = shot.status === 'kept';
  const dropped = shot.status === 'dropped';
  const step = shot.samplingStep ?? 0;
  const total = shot.totalSteps ?? 28;
  const aspectRatio = shot.width > 0 && shot.height > 0 ? shot.width / shot.height : 4 / 3;
  const gridPreviewHeight = 450;
  const derivedLabel = shot.recipe?.refinement?.mode === 'inpaint'
    ? '局部重绘'
    : shot.recipe?.refinement?.mode === 'upscale'
      ? '二采放大'
      : shot.sourceShotId
        ? '派生续改'
        : null;

  return (
    <figure
      data-gallery-shot={selectMode ? undefined : shot.id}
      data-gallery-primary={large || undefined}
      className={cn(
        'group flex min-h-0 min-w-0 flex-col overflow-hidden rounded-card border bg-surface shadow-subtle transition-all duration-150 hover:border-border-strong/80 hover:shadow-card',
        selected ? 'border-primary ring-2 ring-primary/25' : 'border-border-subtle/65',
        !large && 'mx-auto w-full',
        kept && !selected && 'border-b-keep/75',
      )}
      style={large ? undefined : { maxWidth: Math.max(252, aspectRatio * gridPreviewHeight + 22) }}
    >
      <div
        className={cn(
          'relative grid min-h-0 min-w-0 place-items-center overflow-hidden p-2.5',
          large && 'flex-1 @min-[560px]:p-5',
        )}
      >
        {selectMode && !generating && (
          <button
            type="button"
            aria-pressed={selected}
            aria-label={selected ? '取消选中' : '选中成图'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect?.();
            }}
            className={cn(
              'absolute top-3 left-3 z-10 grid size-6 place-items-center rounded-chip border shadow-card transition-colors',
              selected ? 'border-primary bg-primary text-ink-on-dark' : 'border-border-strong bg-surface text-ink-muted hover:border-primary',
            )}
          >
            {selected ? <CheckSquare className="size-3.5" aria-hidden="true" /> : <Square className="size-3.5" aria-hidden="true" />}
          </button>
        )}
        {derivedLabel && !generating && (
          <span className="pointer-events-none absolute top-3 right-3 z-10 rounded-chip border border-border-subtle bg-surface/90 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary-text shadow-card">
            {derivedLabel}
          </span>
        )}
        <div
          className={cn(
            'relative grid w-full min-h-0 min-w-0 place-items-center overflow-hidden transition-opacity',
            large ? 'h-full' : 'min-h-32',
            !generating && shot.imageUrl && (selectMode ? 'cursor-pointer' : 'cursor-zoom-in'),
            dropped && 'opacity-50 grayscale-[0.6] group-hover:opacity-95 group-hover:grayscale-0',
          )}
          style={large ? undefined : { aspectRatio, maxHeight: gridPreviewHeight }}
          onClick={() => {
            if (generating) return;
            if (selectMode) onToggleSelect?.();
            else if (shot.imageUrl) expand(shot.id);
          }}
        >
          {generating && !shot.imageUrl ? (
            <div className="flex items-center gap-2 text-[12px] text-ink-secondary">
              <Loader2 className="size-4 animate-spin text-primary" aria-hidden="true" />
              等待预览
            </div>
          ) : (
            <ShotImageFrame shot={shot} variant="stage" imgClassName="absolute inset-0 size-full object-contain" />
          )}
        </div>
      </div>

      <figcaption
        className={cn(
          'border-t border-border-subtle/70 bg-surface px-3',
          large
            ? 'flex min-h-10 flex-wrap items-center justify-between gap-x-2.5 gap-y-1 py-1.5'
            : 'flex flex-col gap-1.5 py-2',
        )}
      >
        <div
          className={cn(
            'flex flex-wrap items-baseline gap-x-2 gap-y-0.5 overflow-hidden',
            large ? 'min-w-[180px] flex-1' : 'w-full min-w-0',
          )}
        >
          <span className="max-w-full truncate text-[12px] font-medium text-ink-secondary" title={shot.modelShort}>
            {shot.modelShort}
          </span>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 font-mono text-[10.5px] text-ink-muted tabular-nums">
            {generating ? (
              <span>{step}/{total} 步</span>
            ) : (
              <>
                <span className="whitespace-nowrap">{shot.width} × {shot.height}</span>
                {shot.seed !== undefined && (
                  <span className="truncate opacity-85" title={String(shot.seed)}>
                    Seed {shot.seed}
                  </span>
                )}
                {kept && <span className="text-keep-text">已保留</span>}
                {dropped && <span className="text-danger-text">已弃用</span>}
              </>
            )}
          </div>
        </div>

        <div
          className={cn(
            'flex max-w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5',
            large && 'gap-x-2.5 gap-y-1',
          )}
        >
          <ShotLikes shot={shot} />
          {generating ? (
            <div className="ml-auto flex items-center gap-2">
              <progress className="h-1.5 w-18 accent-primary" aria-label="生成进度" value={Math.min(step, total)} max={total} />
              <CancelGenerationButton shot={shot} />
            </div>
          ) : (
            <div className="ml-auto flex shrink-0 items-center gap-0.5" aria-label="成图操作">
            <button
              type="button"
              className={cn(
                actionClass,
                kept && 'bg-keep-soft text-keep-text hover:bg-keep-soft hover:text-keep-text',
              )}
              aria-pressed={kept}
              aria-label="保留"
              title="保留 · K"
              onClick={() => keep(shot.id)}
            >
              <Bookmark className={cn('size-3.5', kept && 'fill-current')} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={cn(
                actionClass,
                dropped && 'bg-danger-soft text-danger-text hover:bg-danger-soft hover:text-danger-text',
              )}
              aria-pressed={dropped}
              aria-label="弃用"
              title="弃用 · X"
              onClick={() => drop(shot.id)}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
            <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border-subtle/85" />
            <SaveTemplate shot={shot} />
            <button type="button" className={actionClass} aria-label="同配方重抽" title="同配方重抽 · R" onClick={() => reroll(shot.id)}>
              <RotateCcw className="size-3.5" aria-hidden="true" />
            </button>
            {canInpaintShot(shot) && (
              <button type="button" className={actionClass} aria-label="局部重绘" title="局部重绘 · E" onClick={() => inpaint(shot.id)}>
                <Paintbrush className="size-3.5" aria-hidden="true" />
              </button>
            )}
            {canRefineShot(shot) && (
              <button type="button" className={actionClass} aria-label="二采放大" title="二采放大 1.5×" onClick={() => void upscale(shot.id)}>
                <Scaling className="size-3.5" aria-hidden="true" />
              </button>
            )}
            {shot.imageUrl && (
              <button type="button" className={actionClass} aria-label="查看大图" title="查看大图" onClick={() => expand(shot.id)}>
                <Expand className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          )}
        </div>
      </figcaption>
    </figure>
  );
}

export function ComfyOutputStage() {
  const allShots = useStudioStore((s) => s.shots);
  const activeSessionId = useStudioStore((s) => s.activeSessionId);
  const heroShotId = useStudioStore((s) => s.heroShotId);
  const outputView = useStudioStore((s) => s.outputView);
  const setOutputView = useStudioStore((s) => s.setOutputView);
  const filter = useStudioStore((s) => s.outputFilter);
  const setFilter = useStudioStore((s) => s.setOutputFilter);
  const promote = useStudioStore((s) => s.promoteToHero);
  const removeShots = useStudioStore((s) => s.removeShots);

  const task = useStudioStore((s) => s.autoCreationRuns.find((run) => run.id === s.galleryRunId && run.sessionId === s.activeSessionId));
  const setSessionTab = useStudioStore((s) => s.setSessionTab);
  const [scope, setScope] = useState<'session' | 'all'>('session');
  const [query, setQuery] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [pendingDelete, setPendingDelete] = useState<{ mode: 'dropped' | 'selected'; ids: string[] } | null>(null);
  const [deleteLocalFiles, setDeleteLocalFiles] = useState(false);
  const [cleaning, setCleaning] = useState(false);

  const taskIds = task && new Set(task.shotIds);
  const scopedShots = taskIds ? allShots.filter((shot) => taskIds.has(shot.id))
    : scope === 'all' ? allShots : allShots.filter((shot) => shot.sessionId === activeSessionId);
  const uniqueModels = Array.from(new Set(scopedShots.map((shot) => shot.modelShort).filter(Boolean))).sort();
  const normalizedQuery = query.trim().toLowerCase();
  const matchesSearch = (shot: ShotItem) => {
    if (modelFilter && shot.modelShort !== modelFilter) return false;
    if (!normalizedQuery) return true;
    return [shot.title, shot.modelShort, shot.recipe?.positive, shot.recipe?.workflowName, String(shot.seed ?? '')]
      .filter(Boolean)
      .some((text) => text!.toLowerCase().includes(normalizedQuery));
  };

  const searchedShots = scopedShots.filter(matchesSearch);
  const droppedInScope = scopedShots.filter((shot) => shot.status === 'dropped');
  const fiveStar = searchedShots.filter((shot) => shot.rating === 5 && shot.status !== 'dropped');
  const kept = searchedShots.filter((shot) => shot.status === 'kept');
  const generating = searchedShots.filter((shot) => shot.status === 'generating');
  const visible = filter === 'five_star' ? fiveStar : filter === 'kept' ? kept : filter === 'generating' ? generating : searchedShots;
  const hero = visible.find((shot) => shot.id === heroShotId) ?? visible[0];
  const multiple = visible.length > 1;
  const effectiveView = task || scope === 'all' || selectMode ? 'grid' : outputView;

  const filters: { id: OutputFilter; label: string; count: number }[] = [
    { id: 'all', label: '全部', count: searchedShots.length },
    { id: 'five_star', label: '5 星', count: fiveStar.length },
    { id: 'kept', label: '已保留', count: kept.length },
    { id: 'generating', label: '生成中', count: generating.length },
  ];

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const openDroppedCleanup = () => {
    if (!droppedInScope.length) return;
    setDeleteLocalFiles(true);
    setPendingDelete({ mode: 'dropped', ids: droppedInScope.map((shot) => shot.id) });
  };

  const handleBatchRemove = () => {
    if (!selectedIds.length) return;
    setDeleteLocalFiles(false);
    setPendingDelete({ mode: 'selected', ids: [...selectedIds] });
  };

  const confirmDelete = async () => {
    if (!pendingDelete || cleaning) return;
    setCleaning(true);
    try {
      await removeShots(pendingDelete.ids, { deleteLocalFiles });
      if (pendingDelete.mode === 'selected') {
        setSelectedIds([]);
        setSelectMode(false);
      } else {
        const removed = new Set(pendingDelete.ids);
        setSelectedIds((prev) => prev.filter((id) => !removed.has(id)));
      }
      setPendingDelete(null);
    } finally {
      setCleaning(false);
    }
  };

  return (
    <section aria-label="成图与图库画板" className="@container flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="mx-auto flex min-h-0 w-full max-w-[1220px] flex-1 flex-col px-3.5 pt-3 pb-2 @min-[680px]:px-6 @min-[680px]:pt-4">
        {(allShots.length > 0 || scope === 'all') && (
          <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {/* Scope toggle: Current Session vs All Workspace Gallery */}
              <div className="inline-flex items-center gap-0.5 rounded-full border border-border-subtle/45 bg-app/90 p-0.5" aria-label="图库范围">
                {task && <span className="max-w-48 truncate rounded-full bg-surface px-2.5 py-1 text-xs font-medium text-ink shadow-pill" title={task.request}>本次任务 · {task.request}</span>}
                <button
                  type="button"
                  aria-pressed={!task && scope === 'session'}
                  onClick={() => { setSessionTab('gallery'); setScope('session'); setSelectedIds([]); }}
                  className="inline-flex h-7 items-center whitespace-nowrap rounded-full px-3 text-[12px] text-ink-muted transition-all hover:text-ink aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-pill"
                >
                  本会话
                </button>
                <button
                  type="button"
                  aria-pressed={scope === 'all'}
                  onClick={() => { setSessionTab('gallery'); setScope('all'); setSelectedIds([]); }}
                  className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[12px] text-ink-muted transition-all hover:text-ink aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-pill"
                >
                  <span>全部图库</span>
                  <span className="font-mono text-[10.5px] opacity-80 tabular-nums">{allShots.length}</span>
                </button>
              </div>

              <div
                className="inline-flex items-center gap-0.5 rounded-full border border-border-subtle/45 bg-app/90 p-0.5"
                aria-label="成图筛选"
              >
                {filters.map(({ id, label, count }) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={filter === id}
                    onClick={() => setFilter(id)}
                    className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-[12px] text-ink-muted transition-all hover:text-ink aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-pill"
                  >
                    <span>{label}</span>
                    {count > 0 && <span className="font-mono text-[10.5px] opacity-80 tabular-nums">{count}</span>}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {scopedShots.length > 1 && (
                <div className="relative flex items-center">
                  <Search className="pointer-events-none absolute left-2 size-3.5 text-ink-muted" aria-hidden="true" />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    aria-label="搜索成图提示词或底模"
                    placeholder="搜索提示词 / Seed…"
                    className="h-8 w-40 rounded-control border border-border-subtle/85 bg-surface pr-2 pl-7 text-[12px] text-ink shadow-subtle placeholder:text-ink-muted focus:border-primary focus:ring-2 focus:ring-primary/12 focus:outline-none"
                  />
                </div>
              )}
              {uniqueModels.length > 1 && (
                <select
                  aria-label="按底模筛选"
                  value={modelFilter}
                  onChange={(e) => setModelFilter(e.target.value)}
                  className="h-8 max-w-40 rounded-control border border-border-subtle/85 bg-surface px-2 text-[12px] text-ink shadow-subtle focus:border-primary focus:outline-none"
                >
                  <option value="">全部底模</option>
                  {uniqueModels.map((model) => (
                    <option key={model} value={model}>{model}</option>
                  ))}
                </select>
              )}

              {!selectMode && droppedInScope.length > 0 && (
                <button
                  type="button"
                  onClick={openDroppedCleanup}
                  className="inline-flex h-8 items-center gap-1 rounded-control border border-danger/30 bg-danger-soft/75 px-2.5 text-[12px] font-medium text-danger-text shadow-subtle transition-colors hover:bg-danger hover:text-ink-on-dark"
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  <span>清理已弃用 ({droppedInScope.length})</span>
                </button>
              )}

              {visible.some((shot) => shot.status !== 'generating') && (
                selectMode ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={selectedIds.length === 0}
                      onClick={handleBatchRemove}
                      className="inline-flex h-8 items-center gap-1 rounded-control border border-danger/30 bg-danger-soft px-2.5 text-[12px] font-semibold text-danger-text hover:bg-danger hover:text-ink-on-dark disabled:opacity-45"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      <span>移出 ({selectedIds.length})</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => { setSelectMode(false); setSelectedIds([]); }}
                      className="h-8 rounded-control border border-border-subtle bg-surface px-2.5 text-[12px] text-ink-secondary hover:text-ink"
                    >
                      完成
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => { setSelectMode(true); setSelectedIds([]); }}
                    className="inline-flex h-8 items-center gap-1 rounded-control border border-border-subtle/85 bg-surface px-2.5 text-[12px] text-ink-secondary shadow-subtle transition-colors hover:border-border-strong hover:text-primary-text"
                  >
                    <CheckSquare className="size-3.5" aria-hidden="true" />
                    <span>批量管理</span>
                  </button>
                )
              )}

              {multiple && !task && scope === 'session' && !selectMode && (
                <div className="inline-flex items-center gap-0.5 rounded-full border border-border-subtle/45 bg-app/90 p-0.5">
                  <button
                    type="button"
                    aria-label="焦点视图"
                    title="焦点视图"
                    aria-pressed={outputView === 'asymmetric'}
                    onClick={() => setOutputView('asymmetric')}
                    className={toolbarSwitchClass}
                  >
                    <Columns2 className="size-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="网格视图"
                    title="网格视图"
                    aria-pressed={outputView === 'grid'}
                    onClick={() => setOutputView('grid')}
                    className={toolbarSwitchClass}
                  >
                    <LayoutGrid className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {!hero ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-4 text-center">
            <div className="grid size-12 place-items-center rounded-card border border-border-subtle/85 bg-surface shadow-subtle">
              <Image className="size-5 text-primary" strokeWidth={1.5} aria-hidden="true" />
            </div>
            <h2 className="font-serif text-[19px] font-semibold tracking-[0.01em] text-ink">
              {query || modelFilter ? '没有匹配的成图' : filter === 'kept' ? '还没有保留的成图' : filter === 'generating' ? '当前没有生成任务' : scope === 'all' ? '图库中还没有成图' : '本轮还没有成图'}
            </h2>
            {query || modelFilter || filter !== 'all' ? (
              <button
                onClick={() => { setQuery(''); setModelFilter(''); setFilter('all'); }}
                type="button"
                className="text-[13px] font-medium text-primary-text hover:underline"
              >
                清除筛选查看全部
              </button>
            ) : (
              <p className="text-[13px] text-ink-secondary">在下方描述画面，成图会出现在这里。</p>
            )}
          </div>
        ) : !multiple && !selectMode ? (
          <div className="mx-auto grid min-h-0 w-full max-w-[920px] flex-1 grid-rows-[minmax(0,1fr)] pb-1">
            <ShotCard shot={hero} large />
          </div>
        ) : effectiveView === 'grid' ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-1">
            <div
              className={cn(
                'grid content-start items-start gap-4 @min-[500px]:grid-cols-2 @min-[680px]:gap-5',
                visible.length >= 5 && '@min-[980px]:grid-cols-3',
              )}
            >
              {visible.map((shot) => (
                <ShotCard
                  key={shot.id}
                  shot={shot}
                  selectMode={selectMode}
                  selected={selectedIds.includes(shot.id)}
                  onToggleSelect={() => toggleSelect(shot.id)}
                />
              ))}
            </div>
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_auto] gap-3.5 pb-1 @min-[810px]:grid-cols-[minmax(0,1fr)_minmax(0,224px)] @min-[810px]:grid-rows-[minmax(0,1fr)] @min-[810px]:gap-4">
            <ShotCard shot={hero} large />
            <div
              aria-label="切换成图"
              className="flex min-w-0 gap-2.5 overflow-auto p-0.5 @min-[810px]:grid @min-[810px]:auto-rows-max @min-[810px]:grid-cols-2 @min-[810px]:content-start"
            >
              {visible.map((shot) => {
                const isSelected = shot.id === hero.id;
                const isKept = shot.status === 'kept';
                const isDropped = shot.status === 'dropped';
                const isGenerating = shot.status === 'generating';

                return (
                  <button
                    key={shot.id}
                    type="button"
                    aria-label={shot.title}
                    aria-pressed={isSelected}
                    data-gallery-shot={shot.id}
                    onClick={() => promote(shot.id)}
                    className={cn(
                      'relative grid h-[68px] w-[86px] shrink-0 place-items-center overflow-hidden rounded-control bg-app/60 p-1.5 transition-all @min-[810px]:aspect-square @min-[810px]:h-auto @min-[810px]:w-full',
                      isSelected
                        ? 'bg-surface shadow-card ring-2 ring-primary'
                        : 'ring-1 ring-inset ring-border-subtle hover:bg-surface hover:ring-border-strong',
                    )}
                  >
                    {shot.imageUrl ? (
                      <img
                        src={shot.imageUrl}
                        alt=""
                        loading="lazy"
                        className={cn(
                          'size-full min-h-0 object-contain',
                          isDropped && 'opacity-50 grayscale-[0.6]',
                        )}
                      />
                    ) : (
                      <Image className="size-4 text-ink-muted" aria-hidden="true" />
                    )}

                    {(isKept || isDropped || isGenerating) && (
                      <span
                        aria-hidden="true"
                        className={cn(
                          'absolute top-1.5 right-1.5 size-2 rounded-full ring-2 ring-surface',
                          isKept ? 'bg-keep' : isDropped ? 'bg-danger/80' : 'animate-pulse bg-primary',
                        )}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <Dialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open && !cleaning) setPendingDelete(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {pendingDelete?.mode === 'dropped' ? '清理已弃用成图' : '移出选中成图'}
            </DialogTitle>
            <DialogDescription>
              将从图库移出 {pendingDelete?.ids.length ?? 0} 张成图记录（不影响保留图和正在生成的任务）。已打分或标注过偏好的成图会自动保留为轻量长期审美记忆，删除图片不会丢失 AI 学到的偏好与避坑经验。
            </DialogDescription>
          </DialogHeader>
          <label className="flex cursor-pointer items-start gap-2.5 rounded-control border border-border-subtle bg-canvas px-3 py-2.5 text-[12.5px] text-ink">
            <input
              type="checkbox"
              checked={deleteLocalFiles}
              disabled={cleaning}
              onChange={(event) => setDeleteLocalFiles(event.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-danger"
            />
            <span className="flex flex-col gap-0.5">
              <span className="font-medium">同时删除本机 ComfyUI 输出目录中的原图文件（不可恢复）</span>
              <span className="text-[11.5px] text-ink-muted">
                仅删除已定位到本机输出目录的图片文件；云主机或未定位目录的原图仅移出图库记录。
              </span>
            </span>
          </label>
          <DialogFooter>
            <Button variant="ghost" disabled={cleaning} onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button variant="danger" disabled={cleaning} onClick={() => void confirmDelete()}>
              {cleaning ? '清理中…' : deleteLocalFiles ? '确认清理并删原图' : '仅移出图库记录'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
