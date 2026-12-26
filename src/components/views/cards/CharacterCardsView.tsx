import { CardContentFields } from './CardContentFields';
import { cardTerms, switchCardKind, type CardDraft } from '@/lib/cardDraft';
import { FileExportDialog, type ExportContents } from '@/components/recipe/FileExportDialog';
import { useEffect, useRef, useState } from 'react';
import { AtSign, Download, Pencil, Sparkles, Trash2, Upload } from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { encodeReferenceImage } from '@/lib/imageEncoding';
import { isCustomWorkflow, prepareCustomWorkflow } from '@/lib/customWorkflows';
import { isTauriRuntime, listComfyLoras, saveCardFromImage } from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import type { CharacterCard, PortableCard } from '@/types/studio';
import { studioCard } from '@/stores/comfyWorkflowResolver';

export type ReferenceCardDraft = CardDraft & {
  file?: File;
  coverUrl?: string;
  original?: PortableCard;
  cardId?: string;
};

export function CharacterCardsView({
  kind, setKind, cardDraft, setCardDraft,
  onOpenFile,
}: {
  kind: PortableCard['type'];
  setKind: (kind: PortableCard['type']) => void;
  cardDraft?: ReferenceCardDraft;
  onOpenFile: (file: File) => void;
  setCardDraft: (draft: ReferenceCardDraft | undefined) => void;
}) {
  const characters = useStudioStore((s) => s.characters);
  const [sharing, setSharing] = useState<ExportContents>();
  const deleteCard = useStudioStore((s) => s.deleteCard);
  const appendComposerDraft = useStudioStore((s) => s.appendComposerDraft);
  const addDraftAttachment = useStudioStore((s) => s.addDraftAttachment);
  const setNavSection = useStudioStore((s) => s.setNavSection);
  const setSessionTab = useStudioStore((s) => s.setSessionTab);
  const comfyConnected = useStudioStore((s) => s.comfyConnected);
  const comfyEndpoint = useStudioStore((s) => s.comfyEndpoint);
  const comfyInstallPath = useStudioStore((s) => s.comfyInstallPath);
  const comfyEnv = useStudioStore((s) => s.comfyEnv);
  const selectedCheckpoint = useStudioStore((s) => s.selectedCheckpoint);
  const selectedModelKind = useStudioStore((s) => s.selectedModelKind);
  const workflowId = useStudioStore((s) => s.selectedComfyWorkflow);
  const showToast = useStudioStore((s) => s.showToast);
  const referenceInput = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [compatibleLoras, setCompatibleLoras] = useState<{ filename: string; recommendedWeight?: number }[]>([]);
  const [savingCard, setSavingCard] = useState(false);
  const [cardError, setCardError] = useState('');

  const filtered = characters.filter((card) => card.kind === kind);
  const selectedCard: CharacterCard | undefined = characters.find((card) => card.id === selectedId);
  const extracting = cardDraft?.kind === 'style' && cardDraft.extraction?.state === 'pending';
  const draftOpen = !!cardDraft;
  const editingDraft = Boolean(cardDraft?.cardId ?? cardDraft?.original);

  useEffect(() => {
    let cancelled = false;

    const loadCompatibleLoras = async () => {
      setCompatibleLoras([]);
      if (!draftOpen || !isTauriRuntime() || !comfyConnected) return;

      const fallbackId = selectedCheckpoint
        ? `${selectedModelKind}::${selectedCheckpoint}`
        : comfyEnv?.checkpoints[0]
          ? `checkpoint::${comfyEnv.checkpoints[0]}`
          : comfyEnv?.diffusion_models[0]
            ? `unet::${comfyEnv.diffusion_models[0]}`
            : '';
      try {
        const workflow = isCustomWorkflow(workflowId) ? await prepareCustomWorkflow(workflowId, {}, { endpoint: comfyEndpoint }) : undefined;
        const activeModelId = workflow?.checkpoint ? `${workflow.modelKind ?? 'checkpoint'}::${workflow.checkpoint}` : fallbackId;
        if (!activeModelId) return;
        const inventory = await listComfyLoras(comfyEndpoint, comfyInstallPath, activeModelId);
        if (cancelled) return;
        setCompatibleLoras(
          Object.values(inventory.groups).flat().map((entry) => ({
            filename: entry.filename,
            recommendedWeight: entry.profile.recommended_weights[inventory.model_id],
          })),
        );
      } catch (error) {
        if (!cancelled) showToast('无法读取推荐权重，仍可手动编辑 LoRA。' + String(error), 'warn');
      }
    };

    void loadCompatibleLoras();
    return () => {
      cancelled = true;
    };
  }, [
    draftOpen,
    showToast,
    comfyConnected,
    comfyEndpoint,
    comfyInstallPath,
    selectedCheckpoint,
    selectedModelKind,
    comfyEnv,
    workflowId,
  ]);

  function openFile(file: File) {
    setSelectedId(null);
    onOpenFile(file);
  }

  function shareCard(card: CharacterCard) {
    if (!card.portable) return;
    setSelectedId(null);
    setSharing({ card: card.portable, cover: async () => (await fetch(card.avatarUrl)).arrayBuffer() });
  }

  function editCard(card: CharacterCard) {
    if (!card.portable) return;
    setCardError('');
    setCardDraft({ cardId: card.id, original: card.portable, coverUrl: card.avatarUrl, kind: card.kind, name: card.name,
      prompt: card.appearanceTags.join(', '), loras: card.portable.loras });
    setSelectedId(null);
  }

  const availableLoras = new Map((comfyEnv?.loras ?? []).map((filename) => [filename, 0.75]));
  for (const item of compatibleLoras) availableLoras.set(item.filename, item.recommendedWeight ?? 0.75);

  async function saveReferenceCard() {
    if (savingRef.current) return;
    if (!cardDraft?.name.trim() || extracting) return;
    const coverSource = cardDraft.file ?? cardDraft.coverUrl;
    if (!coverSource) return;
    savingRef.current = true;
    setSavingCard(true);
    setCardError('');
    const original = cardDraft.original;
    const editingId = cardDraft.cardId ?? original?.id;
    try {
      let cover: Uint8Array;
      if (coverSource instanceof File || !original) {
        const file = typeof coverSource !== 'string' ? coverSource : new File(
          [await (await fetch(coverSource)).blob()], '参考图',
        );
        const { dataBase64 } = await encodeReferenceImage(file, 1024, true);
        cover = Uint8Array.from(atob(dataBase64), (value) => value.charCodeAt(0));
      } else {
        cover = new Uint8Array(await (await fetch(coverSource)).arrayBuffer());
      }
      const name = cardDraft.name.trim();
      const prompt = cardDraft.prompt.trim();
      const asset = await saveCardFromImage({
        ...original,
        schema_version: '1.0', id: editingId ?? crypto.randomUUID(), type: cardDraft.kind,
        name, trigger_word: cardDraft.kind === 'style' ? name : (original?.trigger_word?.trim() || name),
        appearance_tags: prompt === original?.appearance_tags.join(', ') ? original.appearance_tags : cardDraft.source ? cardTerms(prompt) : prompt ? [prompt] : [],
        negative_avoid: original?.negative_avoid ?? [],
        loras: cardDraft.loras, reference_images: original?.reference_images ?? [],
      }, cover);
      const card = studioCard(asset);
      useStudioStore.setState((state) => ({
        characters: editingId ? state.characters.map((item) => item.id === card.id ? card : item) : [...state.characters, card],
      }));
      setKind(card.kind);
      setSelectedId(card.id);
      setCardDraft(undefined);
      showToast(`${editingId ? '已修改' : '已创建'}${card.kind === 'style' ? '画风卡' : '角色卡'}「${card.name}」`, 'keep');
    } catch (failure) {
      setCardError(String(failure));
      showToast(`保存卡片失败：${String(failure)}`, 'warn');
    } finally {
      savingRef.current = false;
      setSavingCard(false);
    }
  }

  const handleUseInChat = (card: CharacterCard) => {
    appendComposerDraft(`@${card.kind === 'style' ? '画风卡' : '角色'}/${card.name} `);
    setNavSection('workspace');
    setSessionTab('chat');
  };

  const handleDelete = async (card: CharacterCard) => {
    if (!window.confirm(`确认删除${card.kind === 'style' ? '画风卡' : '角色卡'}「${card.name}」？`)) return;
    await deleteCard(card.id);
    if (selectedId === card.id) setSelectedId(null);
  };

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const file = e.dataTransfer.files[0];
        if (file && !savingCard) openFile(file);
      }}
      className={cn(
        'relative flex min-h-0 flex-1 flex-col overflow-hidden bg-surface transition-colors',
        dragOver && 'ring-2 ring-inset ring-primary',
      )}
    >
      <div className="relative z-10 flex min-h-0 flex-1 overflow-hidden">
        <div className="@container flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6 sm:px-8">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle/80 pb-3">
              <div className="flex items-center gap-6" role="group" aria-label="卡片分类">
                {(['style', 'character'] as const).map((type) => (
                  <button key={type} type="button" aria-pressed={kind === type} onClick={() => setKind(type)}
                    className="flex h-9 items-center gap-2 border-b-2 border-transparent text-sm font-medium text-ink-secondary transition-colors hover:text-ink aria-pressed:border-primary aria-pressed:font-semibold aria-pressed:text-primary-text">
                    {type === 'style' ? '画风卡' : '角色卡'}
                    <span className="rounded-full bg-surface-subtle px-2 py-0.5 font-mono text-[10.5px] tabular-nums">{characters.filter((card) => card.kind === type).length}</span>
                  </button>
                ))}
              </div>
              <Button type="button" variant="primary" size="md" onClick={() => referenceInput.current?.click()}>
                <Upload className="size-4" aria-hidden="true" />
                导入图片或卡片
              </Button>
              <input ref={referenceInput} type="file" accept="image/*" hidden onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (file) openFile(file);
                event.currentTarget.value = '';
              }} />
            </div>

            {filtered.length === 0 ? (
              <div
                className={cn(
                  'flex min-h-[340px] flex-col items-center justify-center rounded-card border border-dashed bg-surface/90 p-8 text-center shadow-subtle',
                  dragOver ? 'border-primary' : 'border-border-strong/65',
                )}
              >
                <div className="grid size-12 place-items-center rounded-full bg-iris-soft text-iris">
                  <Sparkles className="size-5" aria-hidden="true" />
                </div>
                <h2 className="mt-3 text-[16px] font-bold text-ink">
                  {kind === 'style' ? '还没有画风卡' : '还没有角色卡'}
                </h2>
                <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-ink-secondary">
                  拖入图片或卡片 PNG，也可以从对话方案或成图中存为卡片。
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-4">
                {filtered.map((card) => {
                  const isStyle = card.kind === 'style';
                  const active = selectedId === card.id;
                  return (
                    <article
                      key={card.id}
                      className={cn(
                        'min-w-0 overflow-hidden rounded-card border bg-surface shadow-subtle transition-all hover:shadow-card',
                        active ? 'border-primary/70 ring-1 ring-primary/20 shadow-card' : 'border-border-subtle/65 hover:border-border-strong/80',
                      )}
                    >
                      <button type="button" onClick={() => setSelectedId(card.id)} aria-label={`查看卡片：${card.name}`}
                        className="block aspect-[4/3] w-full overflow-hidden bg-surface-subtle focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary">
                        <img src={card.avatarUrl} alt={card.name} className="size-full object-contain" />
                      </button>
                      <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
                        <div className="min-w-0">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="min-w-0 truncate text-[14.5px] font-semibold text-ink">{card.name}</h3>
                            <span className={cn('shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium', isStyle ? 'bg-primary-soft/80 text-primary-text' : 'bg-iris-soft text-iris-text')}>
                              {isStyle ? '画风' : '角色'}
                            </span>
                          </div>
                          {isStyle ? (
                            <p className="mt-1 truncate font-mono text-[11px] text-ink-muted" title={`@画风卡/${card.name}`}>
                              @画风卡/{card.name}
                            </p>
                          ) : card.triggerWord ? (
                            <p className="mt-1 truncate font-mono text-[11px] text-ink-muted" title={card.triggerWord}>
                              {card.triggerWord}
                            </p>
                          ) : null}
                          {card.loraName && card.loraName !== '无' && (
                            <p className="mt-1.5 truncate font-mono text-[10.5px] text-ink-secondary" title={card.loraName}>
                              LoRA · {card.loraName.split(/[\\/]/).pop()}
                            </p>
                          )}
                        </div>
                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border-subtle/70 pt-2">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleUseInChat(card);
                            }}
                            className="inline-flex h-6 items-center gap-1 rounded-chip bg-primary-soft px-2 text-[11px] font-semibold text-primary-text hover:bg-primary hover:text-ink-on-dark"
                          >
                            <AtSign className="size-3" aria-hidden="true" />
                            <span>引用</span>
                          </button>
                          {card.portable && <button type="button" onClick={e => { e.stopPropagation(); shareCard(card); }}
                            className="inline-flex h-6 items-center gap-1 rounded-chip px-1.5 text-[11px] text-ink-secondary hover:bg-app hover:text-ink">
                            <Download className="size-3" aria-hidden="true" />
                            分享卡片
                          </button>}
                          <button
                            type="button"
                            aria-label={`删除卡片 ${card.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDelete(card);
                            }}
                            className="ml-auto grid size-6 place-items-center rounded-chip text-ink-muted hover:bg-danger-soft hover:text-danger-text"
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {sharing && <FileExportDialog data={sharing} onClose={() => setSharing(undefined)} />}
        <Dialog open={!!selectedCard} onOpenChange={(open) => { if (!open) setSelectedId(null); }}>
          {selectedCard && (
            <DialogContent aria-describedby={undefined} className="max-h-[85vh] gap-0 overflow-hidden p-0 sm:max-w-md">
              <DialogHeader className="border-b border-border-subtle px-4 py-3 pr-10">
                <DialogTitle className="break-words">{selectedCard.name}</DialogTitle>
              </DialogHeader>
            <div className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto p-4 text-[12.5px]">
              <div className="overflow-hidden rounded-control border border-border-subtle bg-app">
                <img src={selectedCard.avatarUrl} alt={selectedCard.name} className="max-h-64 w-full object-contain" />
              </div>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-[12px]">
                <dt className="text-ink-muted">类型</dt>
                <dd className="text-ink">{selectedCard.kind === 'style' ? '画风卡' : '角色卡'}</dd>
                {selectedCard.kind === 'style' ? (
                  <>
                    <dt className="text-ink-muted">对话引用</dt>
                    <dd className="break-all font-mono text-ink">@画风卡/{selectedCard.name}</dd>
                  </>
                ) : selectedCard.triggerWord ? (
                  <>
                    <dt className="text-ink-muted">触发词</dt>
                    <dd className="break-all font-mono text-ink">{selectedCard.triggerWord}</dd>
                  </>
                ) : null}
                <dt className="text-ink-muted">推荐方言</dt>
                <dd className="text-ink">{selectedCard.recommendedProfile}</dd>
              </dl>
              {selectedCard.appearanceTags.length > 0 && (
                <div>
                  <div className="mb-1 text-[11.5px] font-semibold text-ink-muted">外观 / 风格标签</div>
                  <p className="rounded-control bg-app p-2.5 font-mono text-[11.5px] leading-relaxed text-ink-secondary">
                    {selectedCard.appearanceTags.join(', ')}
                  </p>
                </div>
              )}
              {selectedCard.portable?.loras?.length ? (
                <div>
                  <div className="mb-1 text-[11.5px] font-semibold text-ink-muted">绑定 LoRA</div>
                  <ul className="space-y-1 rounded-control bg-app p-2.5 font-mono text-[11px] text-ink-secondary">
                    {selectedCard.portable.loras.map((lora) => (
                      <li key={lora.filename} className="flex items-center justify-between gap-2">
                        <span className="truncate">{lora.filename}</span>
                        <span className="shrink-0 tabular-nums">{lora.default_weight.toFixed(2)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle p-3.5">
              {selectedCard.portable && <Button variant="soft" size="md" onClick={() => editCard(selectedCard)}>
                <Pencil className="size-3.5" aria-hidden="true" /> 编辑卡片
              </Button>}
              <Button variant="primary" size="md" className="flex-1" onClick={() => handleUseInChat(selectedCard)}>
                <AtSign className="size-3.5" aria-hidden="true" />
                <span>在对话中 @ 使用</span>
              </Button>
              {selectedCard.portable && <Button onClick={() => shareCard(selectedCard)}>分享卡片</Button>}
            </div>
            </DialogContent>
          )}
        </Dialog>

        <Dialog
          open={draftOpen}
          onOpenChange={(open) => {
            if (open || savingCard) return;
            setCardError('');
            setCardDraft(undefined);
          }}
        >
          {cardDraft && (
            <DialogContent aria-describedby={undefined} className="max-h-[85vh] gap-0 overflow-hidden p-0 sm:max-w-md">
              <DialogHeader className="border-b border-border-subtle px-4 py-3 pr-10">
                <DialogTitle>{editingDraft ? '编辑卡片' : '新建卡片'}</DialogTitle>
              </DialogHeader>
              <form
                aria-label={editingDraft ? '编辑卡片' : '创建卡片'}
                className="flex min-h-0 flex-col text-[12px] text-ink-secondary"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveReferenceCard();
                }}
              >
                <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto p-4">
                  <label className="flex flex-wrap items-center gap-2">
                    封面
                    {cardDraft.coverUrl && !cardDraft.file && <img src={cardDraft.coverUrl} alt="卡片封面" className="size-12 rounded-control object-cover" />}
                    <input type="file" accept="image/*" required={!cardDraft.file && !cardDraft.coverUrl} disabled={savingCard} onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) setCardDraft({ ...cardDraft, file });
                    }} className="min-w-0 max-w-full file:mr-2 file:rounded-control file:border-0 file:bg-primary-soft file:px-2 file:py-1 text-ink-secondary file:text-primary-text" />
                    {cardDraft.file && <span className="break-all">{cardDraft.file.name}</span>}
                  </label>
                  <label className="grid gap-1">名称
                    <input required value={cardDraft.name} onChange={(event) => setCardDraft({ ...cardDraft, name: event.target.value })}
                      className="rounded-control border border-border-subtle bg-surface px-2 py-1.5" />
                  </label>
                  <label className="grid gap-1">类型
                    <select value={cardDraft.kind} onChange={(event) => setCardDraft({ ...cardDraft, ...switchCardKind(cardDraft, event.target.value === 'character' ? 'character' : 'style') })}
                      className="rounded-control border border-border-subtle bg-surface px-2 py-1.5">
                      <option value="style">画风</option><option value="character">角色</option>
                    </select>
                  </label>
                  <CardContentFields cover={cardDraft.file ?? cardDraft.coverUrl} draft={cardDraft} onChange={(patch) => setCardDraft({ ...cardDraft, ...patch })}
                    available={Array.from(availableLoras, ([filename, default_weight]) => ({ filename, default_weight }))} />
                  {cardError && <p role="alert" className="text-danger-text">{cardError}</p>}
                </div>
                <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle p-3.5">
                  <Button size="sm" type="submit" disabled={savingCard || extracting}>{savingCard ? '保存中…' : '保存卡片'}</Button>
                  {cardDraft.file && !cardDraft.original && (
                    <Button size="sm" variant="soft" type="button" disabled={savingCard} onClick={async () => {
                      if (!cardDraft.file) return;
                      await addDraftAttachment(cardDraft.file, cardDraft.kind);
                      appendComposerDraft(`/plan 请反推这张参考图的${cardDraft.kind === 'style' ? '画风' : '角色'}并整理成可试跑的方案。`);
                      setNavSection('workspace');
                      setSessionTab('chat');
                    }}>带参考图去对话</Button>
                  )}
                  <Button size="sm" variant="ghost" type="button" disabled={savingCard} onClick={() => {
                    setCardError('');
                    setCardDraft(undefined);
                  }}>取消</Button>
                </div>
              </form>
            </DialogContent>
          )}
        </Dialog>
      </div>
    </div>
  );
}
