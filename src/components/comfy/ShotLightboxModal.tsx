import { CardContentFields } from '@/components/views/cards/CardContentFields';
import { combinedTasteShots } from '@/lib/aestheticMemory';
import { shotMixRating } from '@/lib/loraEvidence';
import { cardTerms, draftFromRecipe, switchCardKind, type CardDraft } from '@/lib/cardDraft';
import { SaveTemplate } from '@/components/comfy/SaveTemplate';
import { ShotLikes } from '@/components/comfy/ShotLikes';
import { useEffect, useMemo, useState } from 'react';
import {
  Ban,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  FolderOpen,
  MessageSquarePlus,
  Paintbrush,
  RotateCcw,
  Scaling,
  Share2,
  Sparkles,
  X,
} from 'lucide-react';
import { ShotImageFrame } from '@/components/comfy/ShotImageFrame';
import { ShotSplitCompare } from '@/components/comfy/ShotSplitCompare';
import { FileExportDialog, type ExportContents } from '@/components/recipe/FileExportDialog';
import { Button } from '@/components/ui/button';
import { exportShotImage, isTauriRuntime, readShotReference, revealShotFile } from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { canInpaintShot, canRefineShot } from '@/stores/gallery';
import { useStudioStore } from '@/stores/studioStore';
import type { PortableCard } from '@/types/studio';

function revealSubpanel(element: HTMLElement | null) {
  if (!element) return;
  window.requestAnimationFrame(() => {
    element.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
}

export function ShotLightboxModal() {
  const lightboxShotId = useStudioStore((s) => s.lightboxShotId);
  const shots = useStudioStore((s) => s.shots);
  const openLightbox = useStudioStore((s) => s.openLightbox);
  const closeLightbox = useStudioStore((s) => s.closeLightbox);
  const toggleKeepShot = useStudioStore((s) => s.toggleKeepShot);
  const toggleDropShot = useStudioStore((s) => s.toggleDropShot);
  const rerollShot = useStudioStore((s) => s.rerollShot);
  const openInpaint = useStudioStore((s) => s.openInpaint);
  const upscaleShot = useStudioStore((s) => s.upscaleShot);
  const continueFromShot = useStudioStore((s) => s.continueFromShot);
  const saveCardFromShot = useStudioStore((s) => s.saveCardFromShot);
  const showToast = useStudioStore((s) => s.showToast);

  const [decodedSize, setDecodedSize] = useState<{ shotId: string; width: number; height: number } | null>(null);
  const [compareMode, setCompareMode] = useState(false);
  const [split, setSplit] = useState(50);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [panel, setPanel] = useState<'share' | 'card'>();
  const [preview, setPreview] = useState<ExportContents>();
  const [exporting, setExporting] = useState(false);
  const [cardDraft, setCardDraft] = useState<CardDraft>();
  const extracting = cardDraft?.kind === 'style' && cardDraft.extraction?.state === 'pending';
  const [savingCard, setSavingCard] = useState(false);

  useEffect(() => {
    if (!lightboxShotId) return;
    useStudioStore.getState().pushOverlay();
    return () => {
      useStudioStore.getState().popOverlay();
    };
  }, [lightboxShotId]);

  const tasteMemories = useStudioStore((s) => s.tasteMemories);
  const setShotNote = useStudioStore((s) => s.setShotNote);
  const shot = shots.find((s) => s.id === lightboxShotId);
  const [noteDraft, setNoteDraft] = useState(shot?.note ?? '');
  useEffect(() => {
    setNoteDraft(shot?.note ?? '');
  }, [shot?.id, shot?.note]);
  const mix = useMemo(() => shot && shotMixRating(shot, combinedTasteShots(shots, tasteMemories)), [shot, shots, tasteMemories]);
  const task = useStudioStore((s) => s.navSection === 'auto-tasks'
    ? s.autoCreationRuns.find((run) =>
        run.messageId === shot?.messageId ||
        Boolean(shot?.messageId && run.messageIds?.includes(shot.messageId)) ||
        Boolean(shot && run.shotIds.includes(shot.id)),
      )
    : s.sessionTab === 'gallery' && s.autoCreationRuns.find((run) => run.id === s.galleryRunId));
  const taskIds = task && new Set(task.shotIds);
  const navigable = shot ? shots.filter((item) => (!taskIds || taskIds.has(item.id)) &&
    item.sessionId === shot.sessionId && item.status !== 'generating' && item.imageUrl) : [];
  const currentIndex = shot ? navigable.findIndex((item) => item.id === shot.id) : -1;
  const prevShot = currentIndex > 0 ? navigable[currentIndex - 1] : null;
  const nextShot = currentIndex >= 0 && currentIndex < navigable.length - 1 ? navigable[currentIndex + 1] : null;
  const sourceShot = shot?.sourceShotId ? shots.find((item) => item.id === shot.sourceShotId && item.imageUrl) : undefined;

  useEffect(() => {
    setCompareMode(false);
    setSplit(50);
    setPanel(undefined);
    setCardDraft(undefined);
    setPreview(undefined);
  }, [lightboxShotId]);

  useEffect(() => {
    if (!shot || preview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (useStudioStore.getState().inpaintShotId) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select')) return;
      if (event.key === 'ArrowLeft' && prevShot) {
        event.preventDefault();
        openLightbox(prevShot.id);
      } else if (event.key === 'ArrowRight' && nextShot) {
        event.preventDefault();
        openLightbox(nextShot.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shot, prevShot, nextShot, openLightbox, preview]);

  if (!shot) return null;

  const isKept = shot.status === 'kept';
  const isDropped = shot.status === 'dropped';
  const canRefine = canRefineShot(shot);
  const canContinue = !!shot.output && !shot.output.source;
  const activeDecoded = decodedSize && decodedSize.shotId === shot.id ? decodedSize : null;

  const copyText = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value);
    setCopiedField(key);
    window.setTimeout(() => setCopiedField((prev) => (prev === key ? null : prev)), 1400);
  };

  const handleExport = async (mode: 'image_only' | 'with_workflow') => {
    if (!isTauriRuntime() || !shot.output) {
      showToast('当前环境不支持导出本地成图文件', 'warn');
      return;
    }
    setExporting(true);
    try {
      const res = await exportShotImage({
        endpoint: shot.comfyEndpoint ?? null,
        subfolder: shot.output.subfolder,
        filename: shot.output.filename,
        mode,
        workflow_json: mode === 'with_workflow' ? shot.recipe?.workflowJson ?? null : null,
        suggested_name: shot.title,
      });
      setPanel(undefined);
      showToast(
        mode === 'with_workflow' ? '已导出原图与 ComfyUI 工作流 JSON' : '已导出纯成图（已剥离工作流元数据）',
        'keep',
        {
          label: res.workflow_path ? '复制两个文件路径' : '复制图片路径',
          onClick: () => void navigator.clipboard?.writeText([res.image_path, res.workflow_path].filter(Boolean).join('\n')),
        },
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'warn');
    } finally {
      setExporting(false);
    }
  };

  const handleRevealFile = async () => {
    if (!isTauriRuntime() || !shot.output) return;
    try {
      await revealShotFile({
        endpoint: shot.comfyEndpoint ?? null,
        subfolder: shot.output.subfolder,
        filename: shot.output.filename,
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'warn');
    }
  };

  const openCard = () => {
    setCardDraft(cardDraft ?? draftFromRecipe(shot.recipe ?? { positive: '' }, 'style', shot.title.slice(0, 16), useStudioStore.getState().characters));
    setPanel('card');
  };

  const closeCard = () => {
    setPanel(undefined);
    setCardDraft(undefined);
  };

  const makeCard = (draft: CardDraft): PortableCard => {
    const name = draft.name.trim();
    return {
      schema_version: '1.0',
      type: draft.kind,
      id: crypto.randomUUID(),
      name,
      trigger_word: draft.kind === 'style' ? name : (draft.trigger?.trim() || name),
      appearance_tags: cardTerms(draft.prompt),
      negative_avoid: [],
      loras: draft.loras,
      reference_images: [],
      recommended_profile: shot.recipe?.profileLabel,
      recommended_sampler: shot.recipe?.sampler,
      recommended_cfg: shot.recipe?.cfg,
    };
  };

  const handleSaveCard = async () => {
    if (!cardDraft?.name.trim() || extracting || savingCard) return;
    setSavingCard(true);
    try {
      const saved = await saveCardFromShot(shot.id, makeCard(cardDraft));
      if (saved) closeCard();
    } finally {
      setSavingCard(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="成图详情灯箱"
      onClick={event => { if (event.target === event.currentTarget && !preview) closeLightbox(); }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-island-dark/65 p-5"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="ekaki-dialog-enter flex h-[90vh] w-full max-w-[1260px] overflow-hidden rounded-float border border-border-subtle/40 bg-surface shadow-float"
      >
        {/* Left Image Stage */}
        <div className="relative flex min-w-0 flex-1 items-center justify-center bg-canvas/90 p-4 sm:p-7">
          {compareMode && sourceShot ? (
            <ShotSplitCompare sourceShot={sourceShot} derivedShot={shot} split={split} onSplitChange={setSplit} />
          ) : (
            <ShotImageFrame
              shot={shot}
              variant="lightbox"
              imgClassName="max-h-full max-w-full object-contain"
              onDecodedSize={(width, height) => setDecodedSize({ shotId: shot.id, width, height })}
              onBeforeNavigateSettings={closeLightbox}
            />
          )}

          {/* Top-left badges & A/B compare toggle */}
          <div className="absolute top-4 left-4 flex items-center gap-2">
            {isKept && (
              <span className="rounded-chip bg-keep-soft px-2 py-0.5 text-[11px] font-semibold text-keep-text">
                已保留
              </span>
            )}
            {sourceShot && (
              <button
                type="button"
                aria-pressed={compareMode}
                onClick={() => setCompareMode((v) => !v)}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-control border px-2.5 text-[11.5px] font-semibold shadow-card transition-colors',
                  compareMode
                    ? 'border-primary bg-primary text-ink-on-dark'
                    : 'border-border-subtle bg-surface text-ink hover:bg-primary-soft hover:text-primary-text',
                )}
              >
                <Columns2 className="size-3.5" aria-hidden="true" />
                <span>{compareMode ? '退出对比' : '对比原图'}</span>
              </button>
            )}
          </div>

          {/* Prev / Next Navigation */}
          {prevShot && (
            <button
              type="button"
              onClick={() => openLightbox(prevShot.id)}
              aria-label="上一张成图"
              title="上一张 (←)"
              className="absolute top-1/2 left-3 grid size-9 -translate-y-1/2 place-items-center rounded-full border border-border-subtle bg-surface/90 text-ink shadow-card hover:bg-surface hover:text-primary-text"
            >
              <ChevronLeft className="size-5" aria-hidden="true" />
            </button>
          )}
          {nextShot && (
            <button
              type="button"
              onClick={() => openLightbox(nextShot.id)}
              aria-label="下一张成图"
              title="下一张 (→)"
              className="absolute top-1/2 right-3 grid size-9 -translate-y-1/2 place-items-center rounded-full border border-border-subtle bg-surface/90 text-ink shadow-card hover:bg-surface hover:text-primary-text"
            >
              <ChevronRight className="size-5" aria-hidden="true" />
            </button>
          )}
          {navigable.length > 1 && (
            <span className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-border-subtle bg-surface/90 px-2.5 py-0.5 font-mono text-[11px] text-ink-secondary tabular-nums shadow-card">
              {currentIndex + 1} / {navigable.length}
            </span>
          )}
        </div>

        {/* Right Metadata & Quick Curation Drawer */}
        <aside className="flex w-[min(44%,22rem)] flex-none flex-col border-l border-border-subtle/80 bg-surface">
          <div className="flex min-h-12 items-start justify-between gap-2 px-4 pt-4 sm:px-5">
            <div className="min-w-0 pt-1">
              <h2 className="font-serif text-[18px] font-semibold leading-snug break-words text-ink">{shot.title}</h2>
              <p className="mt-1.5 text-[12px] leading-relaxed break-words text-ink-secondary">
                {shot.modelShort} · {activeDecoded ? `${activeDecoded.width} × ${activeDecoded.height}` : `${shot.width} × ${shot.height}`}
              </p>
              {shot.seed !== undefined && (
                <button
                  type="button"
                  onClick={() => copyText('seed', String(shot.seed))}
                  title="点击复制 Seed"
                  className="mt-0.5 inline-flex items-center gap-1 font-mono text-[11px] break-all text-ink-secondary tabular-nums hover:text-primary-text"
                >
                  <span>Seed {shot.seed}</span>
                  {copiedField === 'seed' ? <Check className="size-3 text-keep" /> : <Copy className="size-3 opacity-60" />}
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={closeLightbox}
              aria-label="关闭大图预览"
              className="grid size-8 shrink-0 place-items-center rounded-control text-ink-secondary hover:bg-app hover:text-ink"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-4 text-[12.5px] sm:px-5">
            {shot.recipe ? (
              <>
                <div className="border-t border-border-subtle pt-3">
                  <div className="mb-1 flex items-center justify-between font-mono text-[10.5px] font-bold text-ink-muted">
                    <span>正向提示词</span>
                    <button
                      type="button"
                      onClick={() => copyText('positive', shot.recipe?.positive ?? '')}
                      className="inline-flex items-center gap-1 font-normal text-primary-text hover:underline"
                    >
                      {copiedField === 'positive' ? '已复制' : '复制'}
                    </button>
                  </div>
                  <p className="rounded-control bg-app p-2.5 font-mono text-[11.5px] leading-relaxed text-ink-secondary">
                    {shot.recipe.positive}
                  </p>
                </div>
                {shot.recipe.negative ? (
                  <div>
                    <div className="mb-1 font-mono text-[10.5px] font-bold text-ink-muted">
                      负向提示词
                    </div>
                    <p className="rounded-control bg-app p-2.5 font-mono text-[11px] leading-relaxed text-ink-muted">
                      {shot.recipe.negative}
                    </p>
                  </div>
                ) : null}
                <div className="grid grid-cols-2 gap-2 border-t border-border-subtle pt-3 font-mono text-[11px] text-ink-secondary tabular-nums">
                  <span>采样器 {shot.recipe.sampler}</span>
                  <span>{shot.recipe.steps} 步</span>
                  <span>CFG {shot.recipe.cfg}</span>
                  <span>{shot.durationSec.toFixed(1)} 秒</span>
                </div>
                {shot.recipe.loras?.some((item) => item.enabled) && (
                  <div className="border-t border-border-subtle pt-2.5">
                    <div className="mb-1 text-[11px] font-semibold text-ink-muted">已启用 LoRA</div>
                    <ul className="space-y-1 font-mono text-[11px] text-ink-secondary">
                      {shot.recipe.loras.filter((item) => item.enabled).map((item) => (
                        <li key={item.filename} className="flex items-center justify-between gap-2">
                          <span className="truncate">{item.filename.split(/[\\/]/).pop()}</span>
                          <span className="shrink-0 tabular-nums">{item.weight.toFixed(2)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            ) : null}

            {/* Quick Utility Actions */}
            <div className="flex flex-wrap gap-1.5 border-t border-border-subtle pt-3">
              <button
                type="button"
                disabled={!canContinue}
                title={canContinue ? undefined : '仅支持本机 ComfyUI 成图。其他图片可拖入对话框作为参考。'}
                onClick={() => continueFromShot(shot)}
                className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center gap-1 rounded-control border border-border-subtle bg-app px-2 text-[11.5px] font-medium text-ink-secondary hover:border-primary hover:text-primary-text"
              >
                <MessageSquarePlus className="size-3.5" aria-hidden="true" />
                <span>带入对话续改</span>
              </button>
              {shot.output && !shot.output.source && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleRevealFile()}
                    className="inline-flex h-7 items-center gap-1 rounded-control border border-border-subtle bg-app px-2 text-[11.5px] font-medium text-ink-secondary hover:border-primary hover:text-primary-text"
                  >
                    <FolderOpen className="size-3.5" aria-hidden="true" />
                    <span>打开目录</span>
                  </button>
                  <button
                    type="button"
                    aria-expanded={panel === 'share'}
                    onClick={() => setPanel(panel === 'share' ? undefined : 'share')}
                    className={cn(
                      'inline-flex h-7 items-center gap-1 rounded-control border px-2 text-[11.5px] font-medium transition-colors',
                      panel === 'share'
                        ? 'border-primary bg-primary-soft text-primary-text'
                        : 'border-border-subtle bg-app text-ink-secondary hover:border-primary hover:text-primary-text',
                    )}
                  >
                    <Share2 className="size-3.5" aria-hidden="true" />
                    <span>分享导出</span>
                  </button>
                  <button
                    type="button"
                    aria-expanded={panel === 'card'}
                    onClick={() => panel === 'card' ? setPanel(undefined) : openCard()}
                    className={cn(
                      'inline-flex h-7 items-center gap-1 rounded-control border px-2 text-[11.5px] font-medium transition-colors',
                      panel === 'card'
                        ? 'border-primary bg-primary-soft text-primary-text'
                        : 'border-border-subtle bg-app text-ink-secondary hover:border-primary hover:text-primary-text',
                    )}
                  >
                    <Sparkles className="size-3.5" aria-hidden="true" />
                    <span>存为卡片</span>
                  </button>
                </>
              )}
            </div>

            {preview && <FileExportDialog data={preview} onClose={() => setPreview(undefined)} />}
            {/* Share Export Subpanel */}
            {panel === 'share' && (
              <div ref={revealSubpanel} className="space-y-2 rounded-control border border-border-subtle bg-app p-2.5">
                <p className="text-[11.5px] font-semibold text-ink">选择要带走的内容</p>
                <div className="flex flex-col gap-1.5">
                  <button
                    type="button"
                    disabled={exporting}
                    onClick={() => void handleExport('image_only')}
                    className="h-8 rounded-control border border-border-strong bg-surface px-2.5 text-left text-[12px] font-medium text-ink hover:border-primary hover:text-primary-text disabled:opacity-50"
                  >
                    仅保存图片（移除生成信息）
                  </button>
                  <Button disabled={exporting} className="justify-start" onClick={openCard}>分享角色或画风</Button>
                  {shot.recipe && <Button disabled={exporting} className="justify-start" onClick={() => {
                    if (shot.recipe) setPreview({ recipe: shot.recipe });
                  }}>保存完整配方</Button>}
                  {shot.recipe?.workflowJson && (
                    <button
                      type="button"
                      disabled={exporting}
                      onClick={() => void handleExport('with_workflow')}
                      className="h-8 rounded-control border border-border-strong bg-surface px-2.5 text-left text-[12px] font-medium text-ink hover:border-primary hover:text-primary-text disabled:opacity-50"
                    >
                      原图与工作流（含提示词和执行参数）
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Save as Style/Character Card Subpanel */}
            {cardDraft && panel === 'card' && (
              <form ref={revealSubpanel}
                className="min-w-0 space-y-2 border-t border-border-subtle pt-2.5 text-xs text-ink-secondary"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSaveCard();
                }}
              >
                <div className="flex items-center gap-1.5">
                  {(['style', 'character'] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      aria-pressed={cardDraft.kind === kind}
                      onClick={() => setCardDraft(switchCardKind(cardDraft, kind))}
                      className={cn(
                        'rounded-chip px-2 py-0.5 text-[11.5px] font-semibold',
                        cardDraft.kind === kind
                          ? kind === 'style' ? 'bg-primary-soft text-primary-text' : 'bg-iris-soft text-iris-text'
                          : 'text-ink-secondary hover:bg-surface',
                      )}
                    >
                      {kind === 'style' ? '画风卡' : '角色卡'}
                    </button>
                  ))}
                </div>
                <input
                  required
                  value={cardDraft.name}
                  onChange={(e) => setCardDraft({ ...cardDraft, name: e.target.value })}
                  placeholder="卡片名称（用于 @ 引用）"
                  className="h-8 w-full rounded-control border border-border-subtle bg-surface px-2 text-[12px] text-ink"
                />
                {cardDraft.kind === 'character' && (
                  <input
                    value={cardDraft.trigger}
                    onChange={(e) => setCardDraft({ ...cardDraft, trigger: e.target.value })}
                    placeholder="触发词（留空默认同名称）"
                    className="h-8 w-full rounded-control border border-border-subtle bg-surface px-2 font-mono text-[12px] text-ink"
                  />
                )}
                <CardContentFields cover={shot} draft={cardDraft} onChange={(patch) => setCardDraft({ ...cardDraft, ...patch })} />
                <div className="flex flex-wrap justify-end gap-1.5">
                  <button type="button" onClick={closeCard} className="h-7 rounded-control px-2 text-[12px] text-ink-secondary hover:bg-surface">
                    取消
                  </button>
                  <Button size="sm" disabled={!cardDraft.name.trim() || extracting || savingCard || cardDraft.loras.some((item) => !Number.isFinite(item.default_weight))}
                    onClick={() => {
                      const output = shot.output;
                      if (!output) return;
                      setPreview({ card: makeCard(cardDraft),
                        cover: () => readShotReference({ endpoint: shot.comfyEndpoint, subfolder: output.subfolder, filename: output.filename }) });
                    }}>预览并导出</Button>
                  <button
                    type="submit"
                    disabled={!cardDraft.name.trim() || extracting || savingCard}
                    className="h-7 rounded-control bg-primary px-3 text-[12px] font-semibold text-ink-on-dark hover:bg-primary-hover disabled:opacity-50"
                  >
                    {savingCard ? '保存中…' : '存入卡库'}
                  </button>
                </div>
              </form>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3.5 pb-2">
            <ShotLikes shot={shot} />
            {mix && <span className="text-[11.5px] text-ink-secondary tabular-nums">
              {mix.filenames.length || mix.second?.filenames.length ? '组合均分' : '无 LoRA 均分'} {mix.average.toFixed(1)} · {mix.count} 张
            </span>}
            <input
              type="text"
              aria-label="审美短评"
              value={noteDraft}
              onChange={(event) => setNoteDraft(event.target.value)}
              onBlur={() => {
                if (noteDraft.trim() !== (shot.note ?? '')) setShotNote(shot.id, noteDraft);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.currentTarget.blur();
                }
              }}
              placeholder="可选一句话短评（如：俯拍很有想象力）"
              className="mt-1 h-7 w-full rounded-control border border-border-subtle bg-canvas px-2 text-[11.5px] text-ink placeholder:text-ink-muted focus:border-primary focus:outline-none"
            />
          </div>
          <div className="grid grid-cols-2 gap-2 border-t border-border-subtle p-3.5">
            <button
              type="button"
              onClick={() => toggleKeepShot(shot.id)}
              className={cn(
                'inline-flex h-8 items-center justify-center gap-1.5 rounded-control border text-[12px] font-semibold transition-colors',
                isKept
                  ? 'border-keep bg-keep text-ink-on-dark'
                  : 'border-border-strong bg-app text-ink-secondary hover:border-keep hover:text-keep-text',
              )}
            >
              <Check className="size-3.5" aria-hidden="true" />
              <span>保留 · K</span>
            </button>
            <button
              type="button"
              onClick={() => toggleDropShot(shot.id)}
              className={cn(
                'inline-flex h-8 items-center justify-center gap-1.5 rounded-control border text-[12px] font-semibold transition-colors',
                isDropped
                  ? 'border-danger bg-danger text-ink-on-dark'
                  : 'border-border-strong bg-app text-ink-secondary hover:border-danger hover:text-danger-text',
              )}
            >
              <Ban className="size-3.5" aria-hidden="true" />
              <span>弃用 · X</span>
            </button>
            <button
              type="button"
              onClick={() => {
                rerollShot(shot.id);
                closeLightbox();
              }}
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-control border border-border-strong bg-app text-[12px] font-semibold text-ink-secondary transition-colors hover:border-primary hover:text-primary-text"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              <span>重抽 · R</span>
            </button>
            <SaveTemplate shot={shot} expanded />
            {canInpaintShot(shot) ? (
              <button
                type="button"
                onClick={() => openInpaint(shot.id)}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-control bg-primary text-[12px] font-semibold text-ink-on-dark transition-colors hover:bg-primary-hover"
              >
                <Paintbrush className="size-3.5" aria-hidden="true" />
                <span>局部重绘 · E</span>
              </button>
            ) : (
              <div className="flex h-8 items-center justify-center rounded-control border border-border-subtle bg-app text-[11px] text-ink-muted">
                需要本机 ComfyUI 原图
              </div>
            )}
            {canRefine && (
              <button
                type="button"
                onClick={() => {
                  void upscaleShot(shot.id);
                  closeLightbox();
                }}
                className="col-span-2 inline-flex h-8 items-center justify-center gap-1.5 rounded-control border border-primary/40 bg-primary-soft text-[12px] font-semibold text-primary-text transition-colors hover:bg-surface-hover"
              >
                <Scaling className="size-3.5" aria-hidden="true" />
                <span>二采高清放大 1.5×</span>
              </button>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
