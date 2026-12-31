import { type ClipboardEvent, useEffect, useRef, useState } from 'react';
import * as Menu from '@radix-ui/react-dropdown-menu';
import * as Popover from '@radix-ui/react-popover';
import { ArrowUp, AtSign, Check, FileText, FileUp, ChevronDown, Globe, ImagePlus, Layers, Loader2, RefreshCw, SlidersHorizontal, Sparkles, Square, Terminal, X } from 'lucide-react';
import { CompositionMenu } from '@/components/layout/CompositionMenu';
import { ConversationContext, ConversationContextChips } from '@/components/layout/ConversationContext';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { imageSource } from '@/lib/creativeMemory';
import { ConversationModelMenu } from '@/components/layout/ConversationModelMenu';
import { LoraSelectionMenu } from '@/components/layout/LoraSelectionMenu';
import { GenerationFields } from '@/components/recipe/GenerationFields';
import { BUILTIN_PROFILES } from '@/data/modelProfiles';
import { isCustomWorkflow, listCustomWorkflows, prepareCustomWorkflow, type SavedWorkflow, type WorkflowBindings } from '@/lib/customWorkflows';
import {
  formatFileSize,
  isSupportedDocumentFile,
  mergeChecklistDocuments,
  SUPPORTED_DOC_ACCEPT,
} from '@/lib/documentAttachments';
import { ASPECT_RATIO_PRESETS, readGenerationDraft, type GenerationDraft } from '@/lib/generationOverrides';
import { isTauriRuntime, listComfyWorkflows } from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { setWebSearchMode, useWebSearchMode, WEB_SEARCH_MODE_OPTIONS, webSearchModes } from '@/lib/webSearchMode';
import type { AutoCreationMode } from '@/types/autoCreation';
import type { AgentToolkitId, CharacterCard } from '@/types/studio';
import { useStudioStore } from '@/stores/studioStore';

const SIZE_OPTIONS = [...ASPECT_RATIO_PRESETS.map(({ width, height }) => `${width}×${height}`), '1920×1080', '2560×1440', '3840×2160'];

const EMPTY_TOOLKITS: AgentToolkitId[] = [];
const TOOLKIT_OPTIONS: ReadonlyArray<{ id: AgentToolkitId; label: string }> = [
  { id: 'online', label: '联网检索' },
  { id: 'workflow', label: '工作流工程' },
  { id: 'coding', label: '本机文件与终端' },
];

const SLASH_HINTS = [
  { cmd: '/plan', desc: '只给方案，确认后再生图' },
  { cmd: '/gen', desc: '直接开始，AI 仍会设计提示词与搭配' },
  { cmd: '/search', desc: '搜索创作资料' },
  { cmd: '/avoid', desc: '记录后续创作要避开的元素' },
  { cmd: '/comfy start', desc: '启动本机 ComfyUI' },
  { cmd: '/open-comfy', desc: '打开 ComfyUI 画布' },
  { cmd: '/check', desc: '检查显卡和工作流环境' },
  { cmd: '/free', desc: '释放 ComfyUI 显存' },
];

const referenceActions = {
  input: '仅供理解本轮问题，不作为生图参考',
  composition: '沿用构图和姿势，重新设计主体和场景',
  character: '保留角色外貌与服装，重新设计姿势和环境',
  style: '提炼线条、色彩与光影，重新设计画面内容',
};
const toolButton = 'grid size-8 shrink-0 place-items-center rounded-full text-ink-muted transition-colors hover:bg-app hover:text-ink';
const selectClass = 'h-8 w-full min-w-0 rounded-control border border-border-subtle bg-canvas px-2 text-[12px] text-ink';

interface ActiveMention {
  start: number;
  end: number;
  query: string;
}

function findActiveMention(text: string, cursor: number): ActiveMention | null {
  const before = text.slice(0, cursor);
  const match = /(?:^|[^A-Za-z0-9._%+-])@([^\s@，。,！!？?\n]*)$/.exec(before);
  if (!match) return null;
  const query = match[1];
  return { start: cursor - query.length - 1, end: cursor, query };
}

export function BottomAgentComposer() {
  const compositionOverride = useStudioStore((s) => s.composition);
  const pipelineMode = useStudioStore((s) => s.pipelineMode);
  const setPipelineMode = useStudioStore((s) => s.setPipelineMode);
  const sendChatPrompt = useStudioStore((s) => s.sendChatPrompt);
  const abortAgentTurn = useStudioStore((s) => s.abortAgentTurn);
  const isAgentRunning = useStudioStore((s) => s.agentControllers.has(s.activeSessionId));
  const activeSessionId = useStudioStore((s) => s.activeSessionId);
  const loadedToolkits = useStudioStore((s) => s.sessions.find((item) => item.id === s.activeSessionId)?.loadedToolkits ?? EMPTY_TOOLKITS);
  const markSessionToolkitLoaded = useStudioStore((s) => s.markSessionToolkitLoaded);
  const draft = useStudioStore((s) => s.composerDraft);
  const setDraft = useStudioStore((s) => s.setComposerDraft);
  const generationDraft = useStudioStore((s) => s.composerOverridesDraft);
  const setGenerationDraft = useStudioStore((s) => s.setComposerOverridesDraft);
  const activeProfileId = useStudioStore((s) => s.activeProfileId);
  const setActiveProfileId = useStudioStore((s) => s.setActiveProfileId);
  const draftAttachments = useStudioStore((s) => s.draftAttachments);
  const addDraftAttachment = useStudioStore((s) => s.addDraftAttachment);
  const removeDraftAttachment = useStudioStore((s) => s.removeDraftAttachment);
  const setDraftAttachmentRole = useStudioStore((s) => s.setDraftAttachmentRole);
  const draftDocuments = useStudioStore((s) => s.draftDocuments);
  const addDraftDocument = useStudioStore((s) => s.addDraftDocument);
  const removeDraftDocument = useStudioStore((s) => s.removeDraftDocument);
  const comfyEnv = useStudioStore((s) => s.comfyEnv);
  const selectedCheckpoint = useStudioStore((s) => s.selectedCheckpoint);
  const selectedModelKind = useStudioStore((s) => s.selectedModelKind);
  const setSelectedModel = useStudioStore((s) => s.setSelectedModel);
  const selectedComfyWorkflow = useStudioStore((s) => s.selectedComfyWorkflow);
  const setSelectedComfyWorkflow = useStudioStore((s) => s.setSelectedComfyWorkflow);
  const selectedLoraCount = useStudioStore((s) => (s.freshMix ?? s).selectedLoras.filter((lora) => lora.enabled).length);
  const autoLoras = useStudioStore((s) => (s.freshMix ?? s).autoLoras);
  const updateProjectSettings = useStudioStore((s) => s.updateProjectSettings);
  const dimensions = useStudioStore((s) => {
    const id = s.sessions.find((session) => session.id === s.activeSessionId)?.projectId;
    return s.projects.find((project) => project.id === id)?.pinnedContext?.dimensions;
  });
  const comfyConnected = useStudioStore((s) => s.comfyConnected);
  const leftSidebarCollapsed = useStudioStore((s) => s.leftSidebarCollapsed);
  const comfyEndpoint = useStudioStore((s) => s.comfyEndpoint);
  const vramUsedGb = useStudioStore((s) => s.vramUsedGb);
  const vramTotalGb = useStudioStore((s) => s.vramTotalGb);
  const characters = useStudioStore((s) => s.characters);
  const setNavSection = useStudioStore((s) => s.setNavSection);
  const pushOverlay = useStudioStore((s) => s.pushOverlay);
  const popOverlay = useStudioStore((s) => s.popOverlay);

  const fileInput = useRef<HTMLInputElement>(null);
  const docInput = useRef<HTMLInputElement>(null);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [cardsOpen, setCardsOpen] = useState(false);
  const [mentionTrigger, setMentionTrigger] = useState<ActiveMention | null>(null);
  const [activeCardIndex, setActiveCardIndex] = useState(0);
  const [creationOpen, setCreationOpen] = useState(false);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [loraOpen, setLoraOpen] = useState(false);
  const [webModeOpen, setWebModeOpen] = useState(false);
  const webSearchMode = useWebSearchMode();
  const [dragOver, setDragOver] = useState(false);
  const mode = useStudioStore((s) => s.sendMode);
  const setMode = useStudioStore((s) => s.setSendMode);
  const excluded = useStudioStore((s) => s.excludedContext);
  const includedImages = draftAttachments.filter((item) => !excluded.includes(imageSource(item)));
  const [workflows, setWorkflows] = useState<string[]>([]);
  const [workflowsEndpoint, setWorkflowsEndpoint] = useState('');
  const [workflowRefresh, setWorkflowRefresh] = useState(0);
  const [savedWorkflows, setSavedWorkflows] = useState<SavedWorkflow[]>([]);
  const [workflowFields, setWorkflowFields] = useState<{ id: string; bindings: WorkflowBindings; pipeline?: string; editable?: boolean; editableLoras?: boolean; width?: number; height?: number; error?: string }>();
  const direct = mode === 'comfy';
  const agentMode = mode === 'agent';
  const automatic = useStudioStore((s) => s.autoCreationOpen);
  const setAutomatic = useStudioStore((s) => s.setAutoCreationOpen);
  const [autoMode, setAutoMode] = useState<AutoCreationMode>('explore');
  const [countChoice, setCountChoice] = useState('10');
  const [customCount, setCustomCount] = useState('18');
  const count = autoMode === 'checklist' ? 'checklist' : countChoice === 'continuous' ? 'continuous'
    : Number(countChoice === 'custom' ? customCount : countChoice);
  const invalidCount = typeof count === 'number' && (!Number.isInteger(count) || count < 1 || count > 50);
  const popupOpen = creationOpen || commandsOpen || loraOpen || cardsOpen || webModeOpen;
  const mentionQuery = mentionTrigger?.query.trim().toLowerCase() ?? '';
  const filteredCards = mentionQuery
    ? characters.filter((card) => {
        const kindLabel = card.kind === 'style' ? '画风卡' : '角色卡';
        const mentionPath = `@${card.kind === 'style' ? '画风卡' : '角色'}/${card.name}`;
        return (
          card.name.toLowerCase().includes(mentionQuery)
          || (card.kind !== 'style' && card.triggerWord.toLowerCase().includes(mentionQuery))
          || kindLabel.includes(mentionQuery)
          || mentionPath.toLowerCase().includes(mentionQuery)
        );
      })
    : characters;
  const highlightedCardIndex = filteredCards.length ? Math.min(activeCardIndex, filteredCards.length - 1) : 0;

  const selectCard = (card: CharacterCard) => {
    const token = `@${card.kind === 'style' ? '画风卡' : '角色'}/${card.name}`;
    if (mentionTrigger) {
      const before = draft.slice(0, mentionTrigger.start);
      const after = draft.slice(mentionTrigger.end);
      const leadSpace = before.length > 0 && !/[\s(（【「『《]$/.test(before) ? ' ' : '';
      const trailSpace = after.length > 0 && /^\s/.test(after) ? '' : ' ';
      const nextDraft = `${before}${leadSpace}${token}${trailSpace}${after}`;
      const nextCursor = before.length + leadSpace.length + token.length + trailSpace.length;
      setDraft(nextDraft);
      setMentionTrigger(null);
      setCardsOpen(false);
      requestAnimationFrame(() => {
        prompt.current?.focus();
        prompt.current?.setSelectionRange(nextCursor, nextCursor);
      });
      return;
    }
    const nextDraft = `${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}${token} `;
    setDraft(nextDraft);
    setCardsOpen(false);
    requestAnimationFrame(() => {
      prompt.current?.focus();
      prompt.current?.setSelectionRange(nextDraft.length, nextDraft.length);
    });
  };

  useEffect(() => {
    if (!popupOpen) return;
    pushOverlay();
    return popOverlay;
  }, [popupOpen, pushOverlay, popOverlay]);

  useEffect(() => {
    const refresh = () => setWorkflowRefresh((value) => value + 1);
    window.addEventListener('ekaki-template-saved', refresh);
    return () => window.removeEventListener('ekaki-template-saved', refresh);
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let current = true;
    void listCustomWorkflows().then(
      (items) => { if (current) setSavedWorkflows(items); },
      (error: unknown) => {
        if (current) useStudioStore.getState().showToast(`读取自定义工作流失败：${String(error)}`, 'warn');
      },
    );
    return () => { current = false; };
  }, [workflowRefresh, creationOpen]);

  useEffect(() => {
    if (!isTauriRuntime() || !comfyConnected) return;
    let current = true;
    void listComfyWorkflows(comfyEndpoint).then(
      (paths) => {
        if (!current) return;
        setWorkflows(paths);
        setWorkflowsEndpoint(comfyEndpoint);
      },
      (error: unknown) => {
        if (current) useStudioStore.getState().showToast(`读取 ComfyUI 工作流失败：${String(error)}`, 'warn');
      },
    );
    return () => { current = false; };
  }, [comfyConnected, comfyEndpoint, workflowRefresh]);

  const availableWorkflows = workflowsEndpoint === comfyEndpoint ? workflows : [];
  const selectedSavedWorkflow = savedWorkflows.find((workflow) => workflow.id === selectedComfyWorkflow);
  const plan = compositionOverride === undefined ? selectedSavedWorkflow?.template?.composition : compositionOverride ?? undefined;
  const customWorkflowSelected = isCustomWorkflow(selectedComfyWorkflow);
  useEffect(() => {
    if (!customWorkflowSelected || !isTauriRuntime()) return;
    let active = true;
    void prepareCustomWorkflow(selectedComfyWorkflow, {}, { endpoint: comfyEndpoint }).then((recipe) => {
      if (active) setWorkflowFields({ id: selectedComfyWorkflow, bindings: recipe.customWorkflow?.bindings ?? {},
        pipeline: recipe.pipelineMode, editable: recipe.canChangePipeline, editableLoras: recipe.canEditLoras,
        width: recipe.width || undefined, height: recipe.height || undefined });
    }, (error: unknown) => {
      if (active) setWorkflowFields({ id: selectedComfyWorkflow, bindings: {}, error: String(error) });
    });
    return () => { active = false; };
  }, [creationOpen, customWorkflowSelected, selectedComfyWorkflow, comfyEndpoint, workflowRefresh]);
  const checkpoints = comfyEnv?.checkpoints ?? [];
  const diffusionModels = comfyEnv?.diffusion_models ?? [];
  const workflowName = selectedSavedWorkflow?.name || selectedComfyWorkflow;
  const localSummary = workflowName.split(/[\\/]/).pop()?.replace(/\.json$/i, '').replace(/^内置：/, '') || '自动匹配';
  const modeLabel = direct ? '原词直出' : '设置';
  const activeFields = customWorkflowSelected && workflowFields?.id === selectedComfyWorkflow ? workflowFields : undefined;
  const canTune = !customWorkflowSelected || !!activeFields && !activeFields.error;
  const pipelineEditable = !customWorkflowSelected || !!activeFields?.editable;
  const twoStage = (pipelineEditable ? pipelineMode ?? activeFields?.pipeline : activeFields?.pipeline) === 'two_stage_hires';
  const fixedSize = customWorkflowSelected && !(activeFields?.bindings.width && activeFields.bindings.height);
  const fixedSizeLabel = activeFields?.width && activeFields.height
    ? `固定 ${activeFields.width}×${activeFields.height}`
    : '固定尺寸';
  const editableDraft = { ...dimensions, ...generationDraft };
  if (fixedSize) {
    delete editableDraft.width;
    delete editableDraft.height;
  }
  delete editableDraft.pipelineMode;
  if (automatic) delete editableDraft.batchCount;
  const supportsNegative = customWorkflowSelected
    ? !!activeFields?.bindings.negative
    : !/krea[ _-]?2/i.test(selectedComfyWorkflow || selectedCheckpoint);
  if (!supportsNegative) delete editableDraft.negative;
  if (activeFields) {
    for (const field of Object.keys(editableDraft) as Array<keyof GenerationDraft>) {
      if (field === 'batchCount' || field === 'pipelineMode' || !activeFields.bindings[field]) delete editableDraft[field];
    }
  }
  const tuning = readGenerationDraft(editableDraft, customWorkflowSelected);
  const hasTuningError = Object.values(tuning.errors).some(Boolean);
  const hasTuning = canTune && Object.values(editableDraft).some((value) => value?.trim());
  const tuningTag = [
    tuning.values.width && tuning.values.height ? `${tuning.values.width}×${tuning.values.height}` : null,
    tuning.values.batchCount && tuning.values.batchCount > 1 ? `${tuning.values.batchCount}张` : null,
  ].filter(Boolean).join('·');

  const displayedSize = tuning.values.width && tuning.values.height ? `${tuning.values.width}×${tuning.values.height}` : '';
  const sizeTitle = fixedSize
    ? '当前工作流未开放宽高字段，请前往「底模方言与工作流」开放 width/height 绑定'
    : selectedComfyWorkflow && !displayedSize
      ? '当前使用工作流默认尺寸；可直接选择预设尺寸覆盖，或前往「底模方言与工作流」一键导入并开放参数'
      : '最终成图尺寸';
  const handleSend = (intent?: 'plan' | 'generate', text = draft) => {
    if (isAgentRunning && agentMode) {
      abortAgentTurn();
      return;
    }
    const commandOnly = /^\/(gen|plan)$/i.exec(text.trim());
    const imageOnly = agentMode && !draftDocuments.length && (!text.trim() || commandOnly);
    const promptText = imageOnly ? includedImages.map((image, index) =>
      `图 ${index + 1}：${referenceActions[image.role]}`).join('。') : text.trim();
    if (!promptText && !(agentMode && draftDocuments.length > 0)) return;
    if (/^\/search(?:\s|$)/i.test(promptText)) {
      if (sendChatPrompt(promptText) !== false) setDraft('');
      return;
    }
    const usesTuning = (automatic || !!intent || direct || !draft.trimStart().startsWith('/') || /^\/(?:gen|plan)(?:\s|$)/i.test(draft.trimStart()));
    if (usesTuning && !canTune) {
      useStudioStore.getState().showToast(activeFields?.error || '正在读取工作流参数，请稍后发送。', 'warn');
      return;
    }
    if (usesTuning && hasTuningError) {
      setCreationOpen(true);
      setTuningOpen(true);
      return;
    }
    const { positive, negative, steps, cfg, width, height, batchCount } = tuning.values;
    if (automatic) {
      const state = useStudioStore.getState();
      if (!comfyConnected) return state.showToast('请先连接本机 ComfyUI。', 'warn');
      if (invalidCount) return state.showToast('请输入 1 到 50 之间的整数。', 'warn');
      if (includedImages.some((item) => !item.shotId && !item.dataBase64)) {
        return state.showToast('参考图还在编码中，请稍候再开始。', 'info');
      }
      if (positive || negative) return state.showToast('请将提示词要求写入对话，清空本轮固定提示词后开始自动创作。', 'warn');
      void state.createAutoCreation(promptText, count, {
        mode: autoMode, width, height, steps, cfg,
        pipelineMode: (plan ? plan.second : twoStage) ? 'two_stage_hires' : 'single_pass',
        composition: plan ?? null,
        checklistFile: mergeChecklistDocuments(draftDocuments),
        attachments: includedImages.length ? includedImages : undefined,
      });
      return;
    }
    if (sendChatPrompt(promptText, {
      intent: /^\/plan(?:\s|$)/i.test(text.trim()) ? 'plan' : imageOnly ? 'generate' : intent, direct,
      generationOverrides: usesTuning ? {
        pipelineMode: twoStage && !plan ? 'two_stage_hires' : 'single_pass',
        ...(positive ? { positive } : {}),
        ...(negative ? { negative } : {}),
        ...(steps === undefined ? {} : { steps }),
        ...(cfg === undefined ? {} : { cfg }),
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(batchCount === undefined ? {} : { batchCount }),
      } : undefined,
    }) === false) return;
    if (usesTuning) {
      if (!fixedSize && (generationDraft.width !== undefined || generationDraft.height !== undefined)) {
        updateProjectSettings({ dimensions: width && height ? { width: String(width), height: String(height) } : undefined });
      }
      setGenerationDraft({});
    }
    setDraft('');
    setCommandsOpen(false);
    setCreationOpen(false);
    setLoraOpen(false);
    setCardsOpen(false);
    setMentionTrigger(null);
  };

  const addReferences = (files: FileList | File[] | null) => {
    if (!files) return;
    for (const file of Array.from(files)) {
      if (file.type.startsWith('image/')) addDraftAttachment(file);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!agentMode) return;
    const clipboard = event.clipboardData;
    const fromFiles = Array.from(clipboard.files).filter((file) => file.type.startsWith('image/'));
    const images = fromFiles.length > 0
      ? fromFiles
      : Array.from(clipboard.items)
        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
    if (images.length === 0) return;
    addReferences(images);
    if (!clipboard.getData('text/plain').trim()) event.preventDefault();
  };

  return (
    <div className="relative z-20 flex-none px-3 pt-1.5 pb-3 sm:px-5">
      <div className="@container mx-auto max-w-[740px]">
        <input ref={fileInput} type="file" accept="image/*" multiple hidden onChange={(event) => {
          addReferences(event.target.files);
          event.target.value = '';
        }} />
        <input ref={docInput} type="file" accept={SUPPORTED_DOC_ACCEPT} multiple hidden onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          void (async () => {
            for (const file of files) {
              if (!isSupportedDocumentFile(file, automatic)) {
                useStudioStore.getState().showToast(`暂不支持该文件格式：${file.name}`, 'warn');
                continue;
              }
              const doc = await addDraftDocument(file, automatic ? { replace: true } : undefined);
              if (doc && automatic) setAutoMode('checklist');
            }
          })();
        }} />
        <div
          onDragOver={(event) => { event.preventDefault(); if (agentMode) setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            const files = Array.from(event.dataTransfer.files);
            if (!automatic && files.length === 1 && files[0].name.toLowerCase().endsWith('.json')) {
              setDragOver(false);
              return;
            }
            event.preventDefault();
            setDragOver(false);
            if (!agentMode) return;
            void (async () => {
              for (const file of files) {
                if (file.type.startsWith('image/')) {
                  addDraftAttachment(file);
                } else if (isSupportedDocumentFile(file, automatic)) {
                  const doc = await addDraftDocument(file, automatic ? { replace: true } : undefined);
                  if (doc && automatic) setAutoMode('checklist');
                }
              }
            })();
          }}
          className={`rounded-[24px] border bg-composer px-4 pt-3.5 pb-2.5 shadow-composer transition-all duration-150 focus-within:border-border-strong/90 focus-within:shadow-composer-focus ${dragOver ? 'border-primary ring-2 ring-primary/15' : 'border-border-subtle/75'}`}
        >
          {agentMode && <ConversationContextChips />}
          {agentMode && draftAttachments.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {draftAttachments.map((attachment) => (
                <div key={attachment.id} className="flex min-w-0 items-center gap-2 rounded-card border border-border-subtle/80 bg-canvas/85 p-1.5 shadow-subtle">
                  {excluded.includes(imageSource(attachment)) && <span className="text-xs text-warn-text">本轮不用</span>}
                  <img src={attachment.previewUrl} alt={attachment.name} className="size-8 rounded-chip object-cover" />
                  <div className="min-w-0">
                    <span className="flex max-w-28 items-center gap-1 truncate text-[11px] text-ink">
                      <span className="truncate">{attachment.name}</span>
                      {!attachment.shotId && !attachment.dataBase64 && <Loader2 className="size-2.5 shrink-0 animate-spin text-primary" aria-label="编码中" />}
                    </span>
                    <select aria-label={`参考用途：${attachment.name}`} value={attachment.role}
                      onChange={(event) => {
                        const role = event.target.value;
                        if (role === 'input' || role === 'composition' || role === 'character' || role === 'style') setDraftAttachmentRole(attachment.id, role);
                      }}
                      className="block h-6 cursor-pointer bg-transparent text-[12px] font-semibold text-primary-text">
                      <option value="input">仅输入</option>
                      <option value="composition">沿用构图</option>
                      <option value="character">保留角色</option>
                      <option value="style">参考画风</option>
                    </select>
                  </div>
                  <button type="button" onClick={() => removeDraftAttachment(attachment.id)} aria-label="移除参考图" className={toolButton}>
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))}
              {!automatic && includedImages.some((item) => item.role === 'style') && (<button
                type="button"
                disabled={!includedImages.length || isAgentRunning || includedImages.some((item) => !item.shotId && !item.dataBase64)}
                onClick={() => {
                  const stylePlanPrompt = [
                    '反推画风参考图的线条、色彩和光影，其他图片按各自用途参考。给出 3 版可试跑方案。',
                    draft.trim(),
                  ].filter(Boolean).join('\n\n');
                  handleSend('plan', stylePlanPrompt);
                }}
                className="inline-flex h-6 items-center gap-1 rounded-chip bg-iris-soft px-2 text-[11px] font-semibold text-iris-text transition-colors hover:bg-iris hover:text-ink-on-dark disabled:opacity-50"
              >
                <Sparkles className="size-3" aria-hidden="true" />
                <span>反推 3 版画风方案</span>
              </button>)}

            </div>
          )}

          {agentMode && draftDocuments.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {draftDocuments.map((doc) => (
                <div
                  key={doc.id}
                  data-document-card={doc.name}
                  className="flex min-w-0 max-w-full items-center gap-2 rounded-card border border-border-subtle/80 bg-canvas/85 p-1.5 shadow-subtle"
                >
                  <div className="grid size-8 shrink-0 place-items-center rounded-chip bg-primary-soft text-primary-text">
                    <FileText className="size-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="max-w-48 truncate text-[12px] font-medium text-ink" title={doc.localPath || doc.name}>
                        {doc.name}
                      </span>
                      {doc.localPath && (
                        <span className="shrink-0 rounded-chip bg-surface-subtle px-1.5 py-0.5 text-[10px] font-medium text-ink-secondary">
                          本机路径
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 font-mono text-[10.5px] text-ink-muted tabular-nums">
                      <span>{doc.lineCount} 行 · {formatFileSize(doc.sizeBytes)}</span>
                      <Popover.Root>
                        <Popover.Trigger asChild>
                          <button type="button" className="font-sans text-[11px] font-semibold text-primary-text hover:underline">
                            预览
                          </button>
                        </Popover.Trigger>
                        <Popover.Portal>
                          <Popover.Content
                            side="top"
                            align="start"
                            sideOffset={8}
                            collisionPadding={10}
                            className="z-50 w-[min(28rem,calc(100vw-20px))] rounded-card border border-border-subtle bg-surface p-3 shadow-float"
                          >
                            <div className="mb-1.5 flex items-center justify-between gap-2">
                              <span className="truncate text-[12px] font-semibold text-ink">{doc.name}</span>
                              <span className="shrink-0 font-mono text-[10.5px] text-ink-muted tabular-nums">
                                {doc.lineCount} 行 · {formatFileSize(doc.sizeBytes)}
                              </span>
                            </div>
                            {doc.localPath && (
                              <p className="mb-1.5 truncate font-mono text-[10.5px] text-ink-muted" title={doc.localPath}>
                                {doc.localPath}
                              </p>
                            )}
                            <pre className="max-h-60 overflow-auto rounded-control border border-border-subtle/70 bg-canvas p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-ink-secondary">
                              {doc.content.split(/\r?\n/).slice(0, 40).join('\n')}
                            </pre>
                            {(doc.truncated || doc.lineCount > 40) && (
                              <p className="mt-1 text-[10.5px] text-ink-muted">仅预览前 40 行，发送后模型可读取完整内容。</p>
                            )}
                          </Popover.Content>
                        </Popover.Portal>
                      </Popover.Root>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeDraftDocument(doc.id)}
                    aria-label={`移除文件：${doc.name}`}
                    className={toolButton}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={prompt}
            value={draft}
            rows={2}
            onChange={(event) => {
              const value = event.target.value;
              const cursor = event.target.selectionStart ?? value.length;
              setDraft(value);
              const trigger = findActiveMention(value, cursor);
              if (trigger) {
                setMentionTrigger(trigger);
                setActiveCardIndex(0);
                setCardsOpen(true);
                setCommandsOpen(false);
                return;
              }
              if (mentionTrigger !== null) {
                setMentionTrigger(null);
                setCardsOpen(false);
              }
              setCommandsOpen(agentMode && (value === '/' || value.endsWith(' /')));
            }}
            onClick={(event) => {
              if (mentionTrigger !== null) {
                const trigger = findActiveMention(draft, event.currentTarget.selectionStart ?? draft.length);
                if (trigger) {
                  setMentionTrigger(trigger);
                  setActiveCardIndex(0);
                } else {
                  setMentionTrigger(null);
                  setCardsOpen(false);
                }
              }
            }}
            onKeyDown={(event) => {
              if (cardsOpen && mentionTrigger !== null && !event.nativeEvent.isComposing) {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setCardsOpen(false);
                  setMentionTrigger(null);
                  return;
                }
                if (filteredCards.length > 0) {
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    setActiveCardIndex((prev) => (prev + 1) % filteredCards.length);
                    return;
                  }
                  if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    setActiveCardIndex((prev) => (prev - 1 + filteredCards.length) % filteredCards.length);
                    return;
                  }
                  if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
                    event.preventDefault();
                    selectCard(filteredCards[highlightedCardIndex]);
                    return;
                  }
                }
              }
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (!isAgentRunning || !agentMode) handleSend();
              }
            }}
            onPaste={handlePaste}
            placeholder={
              automatic && draftDocuments.length > 0
                ? '可选：补充风格、页数范围或特殊要求，也可留空直接开始…'
                : automatic
                  ? '描述创作目标，或拖入 / 导入 .md、.txt 清单文件…'
                  : direct
                    ? '输入完整提示词，直接提交 ComfyUI…'
                    : includedImages.some((item) => item.revision)
                      ? '想保留什么，改动哪里？'
                      : '描述画面，或拖入参考图 / 文档文件…'
            }
            aria-label={direct ? '本机 ComfyUI 提示词' : 'Ekaki 对话输入框'}
            className="block max-h-36 min-h-12 [field-sizing:content] w-full resize-none bg-transparent px-1 text-[14.5px] leading-[1.6] text-ink placeholder:text-ink-muted/85 focus:shadow-none focus:outline-none"
          />

          <div className="mt-1.5 flex min-w-0 items-center gap-1">
            <div className="flex shrink-0 items-center" aria-label="创作素材">
              {agentMode && (
                <>
                  <button type="button" className={toolButton} title="添加参考图（供对话模型识图）" aria-label="添加参考图" onClick={() => fileInput.current?.click()}>
                    <ImagePlus className="size-4" aria-hidden="true" />
                  </button>
                  <button type="button" className={toolButton} title="添加文档、代码或清单文件" aria-label="添加文档或清单文件" onClick={() => docInput.current?.click()}>
                    <FileText className="size-4" aria-hidden="true" />
                  </button>
                </>
              )}

              <Popover.Root
                open={cardsOpen}
                onOpenChange={(open) => {
                  setCardsOpen(open);
                  if (!open) setMentionTrigger(null);
                  else setActiveCardIndex(0);
                }}
              >
                <Popover.Trigger asChild>
                  <button type="button" className={toolButton} title="选择角色或画风" aria-label="选择角色或画风">
                    <AtSign className="size-4" aria-hidden="true" />
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content
                    side="top"
                    align="start"
                    sideOffset={12}
                    collisionPadding={10}
                    onOpenAutoFocus={(event) => {
                      if (document.activeElement === prompt.current) event.preventDefault();
                    }}
                    onCloseAutoFocus={(event) => {
                      event.preventDefault();
                      prompt.current?.focus();
                    }}
                    className="z-50 max-h-[min(24rem,var(--radix-popover-content-available-height))] w-[min(18rem,calc(100vw-20px))] overflow-y-auto rounded-card border border-border-subtle bg-surface p-1.5 shadow-float"
                    aria-label="选择角色卡或画风卡"
                  >
                    {characters.length === 0 ? (
                      <div className="space-y-2 p-2 text-[12px] text-ink-secondary">
                        <p>尚未保存角色卡或画风卡。</p>
                        <button type="button" onClick={() => { setCardsOpen(false); setMentionTrigger(null); setNavSection('cards'); }} className="font-semibold text-primary-text hover:underline">
                          前往卡片库导入或从成图创建
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-0.5">
                        {mentionTrigger !== null && (
                          <div className="px-2 py-1 text-[11px] text-ink-muted">
                            选择角色卡或画风卡 · ↑↓ 切换 · Enter 确认
                          </div>
                        )}
                        {filteredCards.length === 0 ? (
                          <p className="px-2 py-2 text-[12px] text-ink-muted">
                            没有匹配「{mentionTrigger?.query}」的角色卡或画风卡
                          </p>
                        ) : (
                          filteredCards.map((card, index) => (
                            <button
                              key={card.id}
                              type="button"
                              onMouseEnter={() => setActiveCardIndex(index)}
                              onClick={() => selectCard(card)}
                              className={cn(
                                'flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-[12px] hover:bg-app',
                                mentionTrigger !== null && index === highlightedCardIndex && 'bg-app',
                              )}
                            >
                              <img src={card.avatarUrl} alt="" className="size-7 shrink-0 rounded-chip object-cover" />
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-semibold text-ink">{card.name}</div>
                                <div className="truncate font-mono text-[10.5px] text-ink-muted">{card.kind === 'style' ? `@画风卡/${card.name}` : card.triggerWord}</div>
                              </div>
                              <span className={`shrink-0 rounded-chip px-1.5 py-0.5 text-[10px] font-semibold ${card.kind === 'style' ? 'bg-primary-soft text-primary-text' : 'bg-iris-soft text-iris-text'}`}>
                                {card.kind === 'style' ? '画风' : '角色'}
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>

              {agentMode && (
                <Popover.Root open={commandsOpen} onOpenChange={setCommandsOpen}>
                  <Popover.Trigger asChild>
                    <button type="button" className={toolButton} title="创作指令" aria-label="创作指令">
                      <Terminal className="size-4" aria-hidden="true" />
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Content side="top" align="start" sideOffset={12} collisionPadding={10} onOpenAutoFocus={(event) => {
                      if (document.activeElement === prompt.current) event.preventDefault();
                    }} onCloseAutoFocus={(event) => {
                      event.preventDefault();
                      prompt.current?.focus();
                    }} className="z-50 w-[min(19rem,calc(100vw-20px))] rounded-card border border-border-subtle bg-surface p-1.5 shadow-float" aria-label="创作指令">
                      {SLASH_HINTS.map(({ cmd, desc }) => (
                        <button key={cmd} type="button" className="flex w-full items-center justify-between gap-2 rounded-control px-2 py-2 text-left text-[12px] hover:bg-app" onClick={() => {
                          if (cmd === '/gen' || cmd === '/plan' || cmd === '/search') {
                            const body = draft
                              .replace(/^\s*\/(?:gen|plan|search)(?=\s|$)\s*/i, '')
                              .replace(/(?:^|\s+)\/$/, '');
                            setDraft(`${cmd} ${body}`);
                          } else {
                            setDraft(`${cmd} `);
                          }
                          setCommandsOpen(false);
                        }}>
                          <span className="font-mono font-semibold whitespace-nowrap text-primary-text">{cmd}</span>
                          <span className="text-ink-secondary">{desc}</span>
                        </button>
                      ))}
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              )}
            </div>

            <Popover.Root open={creationOpen} onOpenChange={setCreationOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  aria-label="创作设置"
                  title={`${modeLabel} · ${localSummary}${hasTuning ? ` · ${tuningTag || '已微调'}` : ''}`}
                  className={`flex h-7.5 min-w-7 max-w-72 items-center gap-1.5 rounded-full px-2.5 text-[12px] transition-colors hover:bg-app hover:text-ink ${hasTuning ? 'bg-primary-soft font-medium text-primary-text' : 'text-ink-secondary'}`}
                >
                  <SlidersHorizontal className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="hidden min-w-0 truncate @min-[370px]:inline">
                    {modeLabel}
                  </span>
                  <ChevronDown className="hidden size-3 shrink-0 @min-[370px]:inline" aria-hidden="true" />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content side="top" align="start" sideOffset={12} collisionPadding={10} aria-label="创作设置" className="z-50 max-h-[min(30rem,var(--radix-popover-content-available-height))] w-[min(24rem,calc(100vw-20px))] overflow-y-auto rounded-card border border-border-subtle bg-surface p-3 shadow-float">
                  <div className="grid gap-2.5">
                    <label className="grid gap-1 text-[12px] font-medium text-ink-secondary">
                      发送模式
                      <select value={mode} onChange={(event) => setMode(event.target.value === 'comfy' ? 'comfy' : 'agent')} className={selectClass}>
                        <option value="agent">Ekaki 自动 · 判断回答、方案或生图</option>
                        <option value="comfy">高级 · 提示词原样直出</option>
                      </select>
                    </label>
                    <button type="button" className="flex items-center gap-1.5 justify-self-start text-xs text-primary-text" onClick={() => setWorkflowRefresh((value) => value + 1)}>
                      <RefreshCw className="size-3.5" />刷新工作流
                    </button>

                    {!customWorkflowSelected && (checkpoints.length > 0 || diffusionModels.length > 0) && (
                      <label className="grid gap-1 text-[12px] font-medium text-ink-secondary">
                        本机底模
                        <select
                          className={selectClass}
                          value={selectedCheckpoint ? `${selectedModelKind}::${selectedCheckpoint}` : ''}
                          onChange={(event) => {
                            const [kind, ...filename] = event.target.value.split('::');
                            setSelectedModel(filename.join('::'), kind === 'unet' ? 'unet' : 'checkpoint');
                          }}
                        >
                          <option value="">自动选择</option>
                          {checkpoints.length > 0 && <optgroup label="一体底模">
                            {checkpoints.map((name) => <option key={name} value={`checkpoint::${name}`}>{name}</option>)}
                          </optgroup>}
                          {diffusionModels.length > 0 && <optgroup label="分体底模">
                            {diffusionModels.map((name) => <option key={name} value={`unet::${name}`}>{name}</option>)}
                          </optgroup>}
                        </select>
                      </label>
                    )}

                    <label className="grid gap-1 text-[12px] font-medium text-ink-secondary">
                      底模方言
                      <select className={selectClass} value={activeProfileId} onChange={(event) => setActiveProfileId(event.target.value)}>
                        {BUILTIN_PROFILES.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
                      </select>
                    </label>

                    {activeFields?.error && <p role="alert" className="text-[12px] text-danger-text">{activeFields.error}</p>}
                    {canTune && (
                      <details open={tuningOpen} onToggle={(event) => setTuningOpen(event.currentTarget.open)} className="border-t border-border-subtle pt-2">
                        <summary className="cursor-pointer text-[12px] font-medium text-primary-text">本轮生图参数</summary>
                        <div className="mt-2 grid gap-2">
                          <GenerationFields draft={editableDraft} errors={tuning.errors} showPipeline={false}
                            supportsNegative={supportsNegative} bindings={activeFields?.bindings} onChange={(field, value) => {
                            setGenerationDraft({ ...useStudioStore.getState().composerOverridesDraft, [field]: value });
                          }} />
                          {hasTuning && <button type="button" onClick={() => { setGenerationDraft({}); updateProjectSettings({ dimensions: undefined }); }}
                            className="justify-self-end rounded-chip px-1 text-[12px] text-primary-text hover:bg-surface-subtle">恢复自动</button>}
                        </div>
                      </details>
                    )}

                    <div className="grid gap-1.5 border-t border-border-subtle pt-2">
                      <div className="text-[12px] font-medium text-ink-secondary">扩展工具包（会话内按需加载）</div>
                      <div className="flex flex-wrap gap-1.5">
                        {TOOLKIT_OPTIONS.map((item) => {
                          const loaded = loadedToolkits.includes(item.id);
                          return (
                            <button
                              key={item.id}
                              type="button"
                              aria-pressed={loaded}
                              disabled={loaded || !activeSessionId}
                              onClick={() => {
                                if (activeSessionId) markSessionToolkitLoaded(activeSessionId, item.id);
                              }}
                              className={`inline-flex h-7 items-center rounded-full px-2.5 text-[12px] transition-colors disabled:cursor-default ${loaded ? 'bg-primary-soft font-medium text-primary-text' : 'bg-app text-ink-secondary hover:bg-surface-subtle hover:text-ink'}`}
                            >
                              {`${item.label}${loaded ? ' · 已加载' : ''}`}
                            </button>
                          );
                        })}
                      </div>
                      <p className="text-[11px] text-ink-muted">AI 需要时也会自动加载；加载后本会话持续保留以稳定缓存。</p>
                    </div>
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            <Popover.Root open={loraOpen} onOpenChange={setLoraOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  aria-label="LoRA 组合"
                  title="LoRA 组合"
                  className={`flex h-7.5 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-colors hover:bg-app hover:text-ink ${selectedLoraCount ? 'bg-primary-soft text-primary-text' : 'text-ink-secondary'}`}
                >
                  <Layers className="size-3.5" aria-hidden="true" />
                  <span className="hidden @min-[370px]:inline">LoRA</span>
                  <span className="hidden @min-[500px]:inline">{activeFields?.editableLoras === false ? '固定' : autoLoras && agentMode ? '自动' : '手动'}</span>
                  {!!selectedLoraCount && <span className="font-mono tabular-nums">{selectedLoraCount}</span>}
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content side="top" align="start" sideOffset={12} collisionPadding={10} aria-label="LoRA 组合" className="z-50 w-[min(25rem,calc(100vw-20px))] rounded-card border border-border-subtle bg-surface shadow-float">
                  <LoraSelectionMenu />
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            <div className="ml-auto flex min-w-0 items-center gap-1">
              {agentMode && (
                <DropdownMenu modal={false} open={webModeOpen} onOpenChange={setWebModeOpen}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={`联网模式：${WEB_SEARCH_MODE_OPTIONS[webSearchMode].label}`}
                      title={`联网模式：${WEB_SEARCH_MODE_OPTIONS[webSearchMode].label} · ${WEB_SEARCH_MODE_OPTIONS[webSearchMode].description}`}
                      className={cn(
                        'grid size-7.5 shrink-0 place-items-center rounded-full transition-colors hover:bg-app hover:text-ink',
                        webSearchMode === 'off'
                          ? 'text-ink-muted'
                          : 'text-ink-secondary',
                      )}
                    >
                      <Globe className="size-3.5" aria-hidden="true" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="end" collisionPadding={8} className="w-[min(17.5rem,calc(100vw-1.5rem))]">
                    <Menu.Label className="px-2.5 py-1 text-[11px] font-semibold text-ink-muted">联网搜索模式</Menu.Label>
                    <Menu.RadioGroup value={webSearchMode} aria-label="联网搜索模式">
                      {webSearchModes.map((value) => {
                        const option = WEB_SEARCH_MODE_OPTIONS[value];
                        return (
                          <Menu.RadioItem
                            key={value}
                            value={value}
                            onSelect={() => setWebSearchMode(value)}
                            className="grid cursor-pointer grid-cols-[minmax(0,1fr)_1rem] items-start gap-2 rounded-chip px-2.5 py-2 text-[12.5px] text-ink outline-none select-none data-[highlighted]:bg-surface-hover data-[state=checked]:bg-surface-subtle data-[state=checked]:text-primary-text"
                          >
                            <span>
                              <span className="block font-semibold">{option.label}</span>
                              <span className="mt-0.5 block text-[11.5px] leading-relaxed text-ink-secondary">{option.description}</span>
                            </span>
                            <Menu.ItemIndicator className="mt-0.5 text-primary-text">
                              <Check className="size-3.5" aria-hidden="true" />
                            </Menu.ItemIndicator>
                          </Menu.RadioItem>
                        );
                      })}
                    </Menu.RadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {agentMode && <ConversationModelMenu />}
              {isAgentRunning && agentMode ? (
                <button
                  type="button"
                  onClick={abortAgentTurn}
                  aria-label="停止回复"
                  title="停止当前 Agent 回复"
                  className="grid size-8 shrink-0 place-items-center rounded-full bg-danger text-ink-on-dark transition-all hover:opacity-90 active:scale-[0.96]"
                >
                  <Square className="size-3.5 fill-current" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => handleSend()}
                  disabled={automatic ? (!draft.trim() && !draftDocuments.length) || invalidCount : !draft.trim() && (!agentMode || (!includedImages.length && !draftDocuments.length))}
                  aria-label={automatic ? '开始自动创作' : agentMode ? '发送创作需求' : '生成图片'}
                  title={automatic ? '开始自动创作' : agentMode ? '发送 (Enter)' : '生成图片'}
                  className={cn(
                    'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full bg-primary text-ink-on-dark shadow-btn-primary transition-all duration-150 hover:bg-primary-hover active:scale-[0.96] disabled:cursor-default disabled:bg-app disabled:text-ink-muted/70 disabled:shadow-none',
                    automatic ? 'px-3.5' : 'w-8',
                  )}
                >
                  {automatic && <span className="text-xs font-semibold">开始创作</span>}
                  <ArrowUp className="size-4" strokeWidth={2.2} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>

        <fieldset disabled={agentMode && isAgentRunning} className="mt-2 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1 px-1.5 text-[11.5px] text-ink-muted">
              {agentMode && <ConversationContext inline />}
              <select aria-label="本机工作流" title={localSummary} value={selectedComfyWorkflow}
                onChange={(event) => {
                  const id = event.target.value;
                  setSelectedComfyWorkflow(id, savedWorkflows.find((item) => item.id === id)?.template);
                }}
                className="h-7 max-w-48 truncate rounded-full border border-transparent bg-transparent px-2 font-medium text-ink-secondary transition-colors hover:bg-app hover:text-ink">
                <option value="">自动匹配工作流</option>
                {selectedComfyWorkflow && !selectedSavedWorkflow && !availableWorkflows.includes(selectedComfyWorkflow) && (
                  <option value={selectedComfyWorkflow}>{customWorkflowSelected ? '已选自定义工作流' : selectedComfyWorkflow}</option>
                )}
                {savedWorkflows.some((workflow) => workflow.template) && (
                  <optgroup label="我的模板">
                    {savedWorkflows.filter((workflow) => workflow.template).map((workflow) => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}
                  </optgroup>
                )}
                {savedWorkflows.some((workflow) => !workflow.template) && (
                  <optgroup label="已绑定自定义工作流">
                    {savedWorkflows.filter((workflow) => !workflow.template).map((workflow) => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}
                  </optgroup>
                )}
                {availableWorkflows.length > 0 && (
                  <optgroup label="本机 ComfyUI 工作流">
                    {availableWorkflows.map((path) => <option key={path} value={path}>{path}</option>)}
                  </optgroup>
                )}
              </select>
              <select aria-label="画幅尺寸" title={sizeTitle} disabled={fixedSize}
                value={displayedSize} className="h-7 max-w-36 rounded-full border border-transparent bg-transparent px-2 font-mono tabular-nums transition-colors hover:bg-app hover:text-ink disabled:text-ink-muted/60"
                onChange={(event) => {
                  if (event.target.value === 'custom') { setTuningOpen(true); setCreationOpen(true); return; }
                  const [width, height] = event.target.value.split('×');
                  updateProjectSettings({ dimensions: width && height ? { width, height } : undefined });
                  const { width: _width, height: _height, ...rest } = generationDraft;
                  setGenerationDraft(rest);
                }}>
                <option value="">{fixedSize ? fixedSizeLabel : '工作流尺寸'}</option>
                {SIZE_OPTIONS.map((pixels) => <option key={pixels} value={pixels}>{pixels}</option>)}
                {displayedSize && !SIZE_OPTIONS.includes(displayedSize) && <option value={displayedSize}>{displayedSize}</option>}
                <option value="custom">自定义尺寸…</option>
              </select>
              {!plan && <button type="button" role="switch" aria-label="二采" aria-checked={twoStage}
                disabled={!pipelineEditable} title={pipelineEditable ? '二次采样，保持指定的成图尺寸' : '采样由工作流决定'}
                onClick={() => setPipelineMode(twoStage ? 'single_pass' : 'two_stage_hires')}
                className="flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2 transition-colors hover:bg-app hover:text-ink aria-checked:text-primary-text disabled:text-ink-muted/60">
                二采<span className={`flex h-3.5 w-6 items-center rounded-full px-0.5 ${twoStage ? 'justify-end bg-primary' : 'bg-border-strong'}`}><span className="size-2.5 rounded-full bg-ink-on-dark" /></span>
              </button>}
              <CompositionMenu key={selectedComfyWorkflow} disabled={!canTune} plan={plan} quick={twoStage && !customWorkflowSelected} />
              {!automatic && !customWorkflowSelected && <select aria-label="生成数量" className="h-7 rounded-full border border-transparent bg-transparent px-2 transition-colors hover:bg-app hover:text-ink" value={editableDraft.batchCount || '1'}
                onChange={(event) => setGenerationDraft({ ...generationDraft, batchCount: event.target.value })}>
                {[1, 2, 3, 4].map((count) => <option key={count} value={count}>{count} 张</option>)}
              </select>}
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {agentMode && <button type="button" aria-pressed={automatic} onClick={() => setAutomatic(!automatic)}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 transition-colors hover:bg-app hover:text-ink aria-pressed:bg-primary-soft aria-pressed:font-semibold aria-pressed:text-primary-text">
                  <Sparkles className="size-3.5" aria-hidden="true" />自动创作
                </button>}
                {vramTotalGb !== null && vramUsedGb !== null && (
                  <span className="hidden font-mono text-[10.5px] text-ink-muted tabular-nums @min-[540px]:inline">
                    显存 {vramUsedGb.toFixed(1)}/{vramTotalGb.toFixed(1)}G
                  </span>
                )}
              </div>
              {automatic && <div className="mt-1.5 flex w-full flex-wrap items-center gap-2 rounded-control border border-primary/25 bg-primary-soft/50 px-2.5 py-1.5">
                <select aria-label="自动创作方式" className="h-7 rounded-control bg-app px-1 text-ink" value={autoMode}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === 'explore' || value === 'series' || value === 'checklist') setAutoMode(value);
                  }}>
                  <option value="explore">灵感抽卡</option><option value="series">主题系列</option><option value="checklist">素材清单</option>
                </select>
                <span className="text-[11px] text-ink-muted">
                  {autoMode === 'explore'
                    ? '自由导演宽谱系构图，避重防偏科'
                    : autoMode === 'series'
                      ? '先定系列总设与锚点，再按幕次推进'
                      : '先拆解可编辑清单，确认后按依赖执行'}
                </span>
                {autoMode === 'checklist' ? <span>按清单完成</span> : <>
                  <select aria-label="自动创作数量" className="h-7 rounded-control bg-app px-1 text-ink" value={countChoice}
                    onChange={(event) => setCountChoice(event.target.value)}>
                    <option value="10">10 张</option><option value="50">50 张</option>
                    <option value="custom">自定义</option><option value="continuous">持续生成</option>
                  </select>
                  {countChoice === 'custom' && <label className="inline-flex items-center gap-1">
                    <input type="number" min={1} max={50} aria-label="自定义生成数量" aria-invalid={invalidCount} value={customCount}
                      onChange={(event) => setCustomCount(event.target.value)} className="h-7 w-16 rounded-control border border-border-subtle px-1 font-mono text-ink" />
                    {invalidCount ? '请输入 1–50 的整数' : '张'}
                  </label>}
                </>}
                <label className="relative ml-auto inline-flex h-7 cursor-pointer items-center gap-1 rounded-control px-2 text-primary-text hover:bg-app focus-within:ring-1">
                  <FileUp className="size-3.5" aria-hidden="true" />导入清单
                  <input type="file" className="sr-only" aria-label="导入创作清单文件" accept=".txt,.md,.markdown,.csv,.tsv,.json,text/plain,text/markdown,text/csv,application/json"
                    onChange={async (event) => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      if (!file) return;
                      const session = useStudioStore.getState().activeSessionId;
                      const doc = await addDraftDocument(file, { replace: true });
                      const state = useStudioStore.getState();
                      if (doc && session === state.activeSessionId && state.autoCreationOpen) {
                        setAutoMode('checklist');
                      }
                    }} />
                </label>
              </div>}
        </fieldset>

        {leftSidebarCollapsed && (
          <div className="mt-1 flex items-center px-2.5 text-[10.5px] text-ink-muted">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className={`size-1.5 rounded-full ${comfyConnected ? 'bg-keep' : 'bg-ink-muted'}`} />
              ComfyUI {comfyConnected ? '在线' : '未连接'}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
