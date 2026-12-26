import { compositionLabel } from '@/lib/generationOverrides';
import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ChevronDown, ChevronRight, Layers3, MessageSquarePlus, NotebookPen, Palette, Sparkles, UserRound, X } from 'lucide-react';
import { estimateMessageTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import {
  BLANK_SLATE_EXCLUDED,
  imageSource,
  KEEP_SETTINGS_EXCLUDED,
  memorySections,
  NEW_CREATION_EXCLUDED,
  sessionHasPriorActivity,
  type ContextSource,
} from '@/lib/creativeMemory';
import { conversationHistory, historyText, previousImages } from '@/lib/conversationHistory';
import { resolveMentions } from '@/lib/mentions';
import { useStudioStore } from '@/stores/studioStore';
import type { ReferenceAttachment } from '@/types/studio';

const modes: { name: string; hint: string; icon: typeof Layers3; inheritCards?: boolean; excluded: ContextSource[] }[] = [
  { name: '延续创作', hint: '接着当前对话上下文继续', icon: Layers3, excluded: [] },
  { name: '新创作', hint: '保留工作流与设定，开新主题', icon: MessageSquarePlus, excluded: NEW_CREATION_EXCLUDED },
  { name: '仅保留设定', hint: '沿用角色/画风与记忆，重新构图', icon: NotebookPen, inheritCards: true, excluded: KEEP_SETTINGS_EXCLUDED },
  { name: '全新创作', hint: '不带项目记忆、旧图和 LoRA', icon: Sparkles, excluded: BLANK_SLATE_EXCLUDED },
];

type References = ReturnType<typeof resolveMentions>['references'];

export function ConversationContextChips() {
  const excluded = useStudioStore((s) => s.excludedContext);
  const setExcluded = useStudioStore((s) => s.setExcludedContext);
  const draft = useStudioStore((s) => s.composerDraft);
  const characters = useStudioStore((s) => s.characters);
  const inherited = useStudioStore((s) => s.inheritedCardIds);
  const references = useMemo(() => draft.includes('@') || inherited.length
    ? resolveMentions(draft, characters, inherited).references : [], [draft, characters, inherited]);
  const visible = references.filter((item) => !excluded.includes(item.id));
  if (visible.length === 0) return null;
  return (
    <div className="mb-2 flex min-w-0 flex-wrap gap-1.5">
      {visible.map(({ id, name, label, inherited }) => (
        <button key={id} type="button" title={inherited ? `本轮不沿用「${name}」` : `本轮不附加${label}「${name}」的资料，保留正文`}
          aria-label={`本轮不附加${label}「${name}」的资料`} onClick={() => setExcluded([...excluded, id])}
          className={`flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] hover:underline ${label === '角色卡' ? 'bg-iris-soft text-iris-text' : 'bg-primary-soft text-primary-text'}`}>
          {label === '角色卡' ? <UserRound className="size-3" /> : <Palette className="size-3" />}
          <span className="max-w-36 truncate">{name}</span><X className="size-3" />
        </button>
      ))}
    </div>
  );
}

export function ConversationContext({ inline = false }: { inline?: boolean } = {}) {
  const excluded = useStudioStore((s) => s.excludedContext);
  const draft = useStudioStore((s) => s.composerDraft);
  const characters = useStudioStore((s) => s.characters);
  const inherited = useStudioStore((s) => s.inheritedCardIds);
  const activeSessionId = useStudioStore((s) => s.activeSessionId);
  const sessions = useStudioStore((s) => s.sessions);
  const messages = useStudioStore((s) => s.messages);
  const shots = useStudioStore((s) => s.shots);
  const activeSession = sessions.find((item) => item.id === activeSessionId);
  const hasPriorContext = Boolean(activeSession?.carryOver) || sessionHasPriorActivity(activeSessionId, messages, shots);
  const references = useMemo(() => draft.includes('@') || inherited.length
    ? resolveMentions(draft, characters, inherited).references : [], [draft, characters, inherited]);
  const [open, setOpen] = useState(false);
  const mode = modes.find((item) => (item.inheritCards || !inherited.length) &&
    item.excluded.length === excluded.length && item.excluded.every((id) => excluded.includes(id)));
  const Icon = mode?.icon ?? Layers3;
  const trigger = (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <button type="button" aria-label={`本轮上下文，当前${mode?.name ?? '自定义'}`}
            title={`上下文 · ${mode?.name ?? '自定义'}`}
            className="flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-[11.5px] font-medium text-ink-muted transition-colors hover:bg-app hover:text-ink data-[state=open]:bg-primary-soft data-[state=open]:text-primary-text">
            <Icon className="size-3.5" aria-hidden />
            上下文<ChevronDown className="size-3" aria-hidden />
          </button>
        </DialogTrigger>
        {open && <ContextDetails mode={mode} hasPriorContext={hasPriorContext} references={references} close={() => setOpen(false)} />}
      </Dialog>
      {excluded.length > 0 && (hasPriorContext || mode?.name !== '新创作') && (
        <span className="shrink-0 px-0.5 text-[11px] text-ink-muted">仅本轮</span>
      )}
    </>
  );
  if (inline) return trigger;
  return (
    <div className="mb-1.5 flex min-w-0 items-center gap-2 px-2 text-xs">
      {trigger}
      <ConversationContextChips />
    </div>
  );
}

const roleLabel = { input: '仅输入', composition: '构图', style: '画风', character: '角色' };
const number = new Intl.NumberFormat('zh-CN');

function ContextDetails({ mode, hasPriorContext, references, close }: {
  mode: typeof modes[number] | undefined;
  hasPriorContext: boolean;
  references: References;
  close: () => void;
}) {
  const state = useStudioStore(useShallow((s) => ({
    activeSessionId: s.activeSessionId, sessions: s.sessions, projects: s.projects, messages: s.messages,
    userPreferences: s.userPreferences, visualProfile: s.visualProfile, avoidRules: s.avoidRules, activeWorkflowTopology: s.activeWorkflowTopology,
    selectedComfyWorkflow: s.selectedComfyWorkflow, composition: s.composition, pipelineMode: s.pipelineMode, composerOverridesDraft: s.composerOverridesDraft,
    autoLoras: (s.freshMix ?? s).autoLoras, selectedLoras: (s.freshMix ?? s).selectedLoras, removedLoras: s.removedLoras,
    draftAttachments: s.draftAttachments, shots: s.shots,
    excludedContext: s.excludedContext, setExcludedContext: s.setExcludedContext,
    setProjectMemory: s.setProjectMemory, openSettingsAt: s.openSettingsAt,
  })));
  const session = state.sessions.find((item) => item.id === state.activeSessionId)!;
  const project = state.projects.find((item) => item.id === session.projectId)!;
  const [editing, setEditing] = useState(false);
  const [memory, setMemory] = useState(project.memory ?? '');
  const messages = state.messages.filter((message) => message.sessionId === session.id);
  const newestFirst = [...messages].reverse();
  const lastCards = newestFirst.find((message) => message.agentRun && !message.isError &&
    !message.toolSteps?.some((step) => step.id === 'step_agent' && step.status === 'running'))?.agentRun?.cardIds;
  const last = newestFirst.find((message) => message.agentRun?.contextUsage)?.agentRun;
  const { history, contextSummary, taskUpdate } = conversationHistory(messages, last?.modelId ?? '');
  const replay = history.flatMap((entry) => entry.messages);
  const turns = history.filter((entry) => entry.messages[0].role === 'user').length;
  const sections = memorySections(state, project.id, session.id);
  const tuning = Object.entries({ ...project.pinnedContext?.dimensions, ...state.composerOverridesDraft }).filter(([key, value]) => key !== 'pipelineMode' && value.trim());
  const excluded = state.excludedContext;
  const previous = !state.draftAttachments.length && !references.length && !excluded.includes('history')
    ? previousImages(messages, session.id) : [];
  const sources: {
    id: ContextSource;
    label: string;
    name?: string;
    detail: string;
    tokens?: number;
    images?: ReferenceAttachment[];
    advanced?: boolean;
  }[] = [
    ...references.map((item) => ({ ...item, name: item.inherited ? `${item.name} · 上一轮` : item.name })),
    ...(['images', 'projectImages'] as const).map((id) => {
      const images = (previous.length ? previous : state.draftAttachments).filter((item) => imageSource(item) === id);
      return {
        id, images, label: previous.length ? (id === 'images' ? '上轮参考图' : '上轮项目保留图') : (id === 'images' ? '参考图' : '项目保留图'), name: `${images.length} 张`,
        detail: images.map((item) => `${roleLabel[item.role]} · ${item.name}`).join('\n'),
        tokens: images.length * estimateMessageTokens({ role: 'user', timestamp: 0, content: [{ type: 'image', data: '', mimeType: 'image/png' }] }),
      };
    }),
    {
      id: 'outputs', label: '按需查看成图',
      detail: !excluded.includes('history') && state.shots.some((shot) => shot.sessionId === session.id && shot.output && shot.recipe)
        ? '评价或对比时，可将本会话的成图缩略图发给对话模型。' : '',
      tokens: 0,
    },
    { id: 'project', label: '项目记忆', name: project.memory || session.carryOver?.workflowLabel || project.pinnedContext?.workflowLabel, detail: sections.project },
    { id: 'summary', label: '旧画面的提示词', name: session.carryOver?.autoSummary, detail: sections.summary },
    { id: 'preferences', label: '常用画风与喜好', name: state.userPreferences.preferred_style || state.userPreferences.liked_elements, detail: sections.preferences },
    {
      id: 'history', label: '会话历史', name: `${turns} 轮${contextSummary ? ' + 摘要' : ''}`,
      detail: [
        contextSummary && `[压缩摘要]\n${contextSummary.text}`,
        taskUpdate,
        ...replay.map((message) => {
          const label = message.role === 'user' ? '你' : message.role === 'toolResult' ? message.toolName : 'Ekaki';
          return `${label} · ${historyText(message)}`;
        }),
      ].filter(Boolean).join('\n\n'),
      tokens: replay.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
        + estimateTextTokens(contextSummary?.text ?? '') + estimateTextTokens(taskUpdate),
    },
    { id: 'workflow', label: '当前工作流透视', detail: sections.workflow, advanced: true },
    { id: 'avoid', label: '对话雷区', detail: sections.avoid, advanced: true },
    { id: 'system', label: '自定义系统提示词', detail: sections.system, advanced: true },
  ];
  const available = sources.filter((source) => source.detail)
    .map((source) => ({ ...source, tokens: source.tokens ?? estimateTextTokens(source.detail) }));
  const total = available.reduce((sum, source) => excluded.includes(source.id)
    ? sum : sum + source.tokens, 0);
  const rows = (advanced: boolean) => available.filter((source) => !!source.advanced === advanced)
    .map(({ id, label, name, detail, tokens, images }) => {
      const enabled = !excluded.includes(id);
      return (
        <div key={id} className="relative">
          <details className="group">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 pr-13 hover:text-primary-text">
              <ChevronRight aria-hidden className="size-3.5 shrink-0 text-ink-muted group-open:rotate-90" />
              <span className={`shrink-0 font-medium ${enabled ? '' : 'text-ink-muted'}`}>{label}</span>
              <span className="ml-auto flex min-w-0 items-center gap-1.5 text-xs text-ink-secondary">
                {images?.map((item) => (
                  <img key={item.id} src={item.previewUrl} alt={item.name} className="size-6 rounded-chip object-cover" />
                ))}
                <span className="truncate">{advanced ? `约 ${number.format(tokens)} tokens` : name}</span>
              </span>
            </summary>
            <div className="mb-3 max-h-48 overflow-y-auto border-l-2 border-border-strong pl-3 text-xs leading-5 whitespace-pre-wrap text-ink-secondary">
              {detail}
              {!advanced && <div className="mt-1 font-mono text-[11px] text-ink-muted">约 {number.format(tokens)} tokens</div>}
            </div>
          </details>
          <Switch aria-label={`使用${label}${id.startsWith('card:') ? name : ''}`}
            className="absolute top-3 right-0" checked={enabled}
            onCheckedChange={(checked) => state.setExcludedContext(checked ? excluded.filter((key) => key !== id) : [...excluded, id])} />
        </div>
      );
    });
  const mainRows = rows(false);
  return (
    <DialogContent data-conversation-context aria-describedby={undefined} className="flex max-h-[88vh] max-w-[560px] flex-col gap-0 overflow-hidden p-0">
      <DialogHeader className="px-6 pt-5 pb-4">
        <DialogTitle>这次想沿用什么？</DialogTitle>
        <div className="mt-2.5 grid grid-cols-2 gap-2" role="group" aria-label="创作方式">
          {modes.map(({ name, icon: Icon, excluded: preset, hint, inheritCards }) => (
            <button type="button" key={name} aria-label={name} aria-pressed={mode?.name === name}
              onClick={() => state.setExcludedContext([...preset], inheritCards ? lastCards ?? [] : [])}
              className="flex flex-col items-start gap-1 rounded-card border border-border-subtle/80 bg-canvas/55 px-3 py-2.5 text-left text-ink-secondary transition-all hover:border-border-strong hover:bg-surface aria-pressed:border-primary/50 aria-pressed:bg-primary-soft/65 aria-pressed:text-primary-text aria-pressed:shadow-subtle">
              <span className="flex items-center gap-1.5 text-[13px] font-semibold"><Icon className="size-4" />{name}</span>
              <span className="text-[11px] leading-snug opacity-85">{hint}</span>
            </button>
          ))}
        </div>
      </DialogHeader>
      <div className="min-h-0 overflow-y-auto px-6 pb-4 text-[13px] [overflow-wrap:anywhere]">
        <div className="flex items-center justify-between gap-2 border-b border-border-subtle pb-2">
          <span className="truncate font-semibold">
            {project.name} <span className="font-normal text-ink-secondary">/ {session.title}</span>
            {session.carryOver ? (
              <span className="ml-1.5 font-normal text-ink-muted">· 承接「{session.carryOver.sourceSessionTitle}」</span>
            ) : null}
          </span>
          <button type="button" onClick={() => setEditing(!editing)} className="flex shrink-0 items-center gap-1 text-xs font-semibold text-primary-text hover:underline">
            <NotebookPen className="size-3.5" />{editing ? '收起编辑' : '编辑项目记忆'}
          </button>
        </div>
        {editing && <div className="my-3 grid gap-2">
          <Textarea aria-label="项目记忆" placeholder="例如，主角留着银色短发，常戴一条红围巾。" autoFocus rows={3} value={memory} onChange={(event) => setMemory(event.target.value)} />
          <Button className="justify-self-end" size="sm" onClick={() => {
            state.setProjectMemory(project.id, memory);
            setEditing(false);
          }}>保存到当前项目</Button>
        </div>}
        <div className="divide-y divide-border-subtle border-b border-border-subtle">
          {mainRows.length ? mainRows : <p className="py-4 text-xs text-ink-secondary">添加参考图、@ 角色或画风后，可以在这里选择本轮要用的素材。</p>}
        </div>
        {references.some((item) => !item.inherited && excluded.includes(item.id)) && <p className="mt-2 text-xs text-ink-secondary">关闭的卡片只保留正文中的 @ 名称。</p>}
        <details className="mt-2">
          <summary className="cursor-pointer py-2 text-xs font-semibold text-ink-secondary hover:text-primary-text">高级设置</summary>
          <div className="divide-y divide-border-subtle">{rows(true)}</div>
          <p className="mt-2 text-xs text-ink-secondary">已选内容约 {number.format(total)} tokens，不含正文、工具和内置指令。</p>
          <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs leading-5 text-ink-secondary">
            <dt>工作流</dt><dd>{state.selectedComfyWorkflow || '自动匹配'}</dd>
            <dt>出图档位</dt><dd>{state.composition ? compositionLabel(state.composition) : state.pipelineMode ? (state.pipelineMode === 'two_stage_hires' ? '双采直出' : '单采快验') : '自动'}</dd>
            <dt>LoRA</dt><dd>{state.autoLoras ? 'AI 自动补充' : '手动搭配'}
              {state.selectedLoras.filter((item) => item.locked || !state.autoLoras).map((item) => (
                <div key={item.filename}>{item.filename} · {item.enabled ? item.weight : '已停用'}</div>
              ))}
              {!!state.removedLoras.length && <div>本轮排除 {state.removedLoras.join('、')}</div>}
            </dd>
            {tuning.length > 0 && <><dt>手调草稿</dt><dd>{tuning.map(([key, value]) => `${key} = ${value}`).join(' · ')}</dd></>}
            {last?.contextUsage && <><dt>上次请求</dt><dd>{last.modelId} · 预计输入 {number.format(last.contextUsage.estimatedTokens)} / {number.format(last.contextUsage.inputBudget)} tokens · 压缩阈值 {number.format(last.contextUsage.threshold)}</dd></>}
          </dl>
          <button type="button" onClick={() => { close(); state.openSettingsAt('memory'); }} className="mt-3 text-xs font-semibold text-primary-text hover:underline">管理偏好与雷区</button>
        </details>
      </div>
      <div className="flex items-center justify-between gap-4 border-t border-border-subtle/80 bg-canvas/75 px-6 py-3">
        <span className="text-xs leading-5 text-ink-secondary">
          {hasPriorContext
            ? '回复成功后恢复「延续创作」。出图设置和配方避让规则不变。'
            : '发送首轮后，本对话将自动切为「延续创作」。出图设置和配方避让规则不变。'}
        </span>
        <Button variant="primary" className="shrink-0" onClick={close}>完成</Button>
      </div>
    </DialogContent>
  );
}
