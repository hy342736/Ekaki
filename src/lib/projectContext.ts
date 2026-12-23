import { compositionLabel } from '@/lib/generationOverrides';
import type {
  ChatMessage,
  Composition,
  LoraSelection,
  PipelineMode,
  ProjectPinnedContext,
  ReferenceAttachment,
  SessionCarryOverContext,
  ShotItem,
  WorkflowTopology,
} from '@/types/studio';

export interface DistillContextParams {
  shots: ShotItem[];
  sessionId: string;
  workflowId?: string;
  workflowLabel?: string;
  topology?: WorkflowTopology | null;
  checkpoint?: string;
  modelKind?: 'checkpoint' | 'unet';
  loras?: LoraSelection[];
  pipelineMode?: PipelineMode;
  existingPinned?: ProjectPinnedContext;
}

const MAX_AUTO_SUMMARY_LENGTH = 500;
const KEPT_SHOT_LIMIT = 3;
const RECENT_SHOT_LIMIT = 2;

const PIPELINE_MODE_LABEL: Record<PipelineMode, string> = {
  single_pass: '单采快验（一次采样直接出图）',
  two_stage_hires: '双采直出（底图采样 + 高清二采精修）',
};

function pickDistillShots(shots: ShotItem[], sessionId: string): ShotItem[] {
  const finished = shots.filter((shot) => shot.sessionId === sessionId && shot.status !== 'generating');
  const kept = finished.filter((shot) => shot.status === 'kept').slice(0, KEPT_SHOT_LIMIT);
  if (kept.length > 0) return kept;
  return finished.filter((shot) => shot.status !== 'dropped').slice(0, RECENT_SHOT_LIMIT);
}

function distillAutoSummary(shots: ShotItem[]): string | undefined {
  const segments: string[] = [];
  const seen = new Set<string>();
  for (const shot of shots) {
    const positive = shot.recipe?.positive;
    if (!positive) continue;
    for (const raw of positive.split(/[,\n]+/)) {
      const segment = raw.trim();
      if (!segment) continue;
      const key = segment.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      segments.push(segment);
    }
  }
  if (segments.length === 0) return undefined;

  let summary = '';
  for (const segment of segments) {
    const next = summary ? `${summary}, ${segment}` : segment;
    if (next.length > MAX_AUTO_SUMMARY_LENGTH) break;
    summary = next;
  }
  return summary || segments[0].slice(0, MAX_AUTO_SUMMARY_LENGTH);
}

function enabledLoras(loras?: LoraSelection[]): LoraSelection[] | undefined {
  const enabled = loras?.filter((lora) => lora.enabled);
  return enabled && enabled.length > 0 ? enabled : undefined;
}

export interface DistillCarryOverParams {
  sourceSessionId: string;
  sourceSessionTitle: string;
  shots: ShotItem[];
  messages: ChatMessage[];
  workflowId?: string;
  workflowLabel?: string;
  topology?: WorkflowTopology | null;
  checkpoint?: string;
  modelKind?: 'checkpoint' | 'unet';
  loras?: LoraSelection[];
  autoLoras?: boolean;
  composition?: Composition | null;
  pipelineMode?: PipelineMode;
  fallbackPinned?: ProjectPinnedContext;
}

function distillTextFallbackSummary(messages: ChatMessage[], sessionId: string): string | undefined {
  const sessionMessages = messages.filter(
    (message) => message.sessionId === sessionId && !message.id.startsWith('msg_carry_') && !message.isError,
  );
  const reverse = [...sessionMessages].reverse();
  const contextSummary = reverse.find((message) => message.agentRun?.contextSummary?.text)?.agentRun?.contextSummary?.text?.trim();
  if (contextSummary) return contextSummary.slice(0, MAX_AUTO_SUMMARY_LENGTH);

  const proposalPositive = reverse
    .map((message) => message.proposals?.[0]?.positive ?? message.recipe?.positive)
    .find((text) => Boolean(text?.trim()))
    ?.trim();
  if (proposalPositive) return proposalPositive.slice(0, MAX_AUTO_SUMMARY_LENGTH);

  const recentUserPrompts = sessionMessages
    .filter((message) => message.role === 'user')
    .slice(-2)
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join('；');
  return recentUserPrompts ? recentUserPrompts.slice(0, MAX_AUTO_SUMMARY_LENGTH) : undefined;
}

export function distillSessionToCarryOver(params: DistillCarryOverParams): SessionCarryOverContext {
  const { sourceSessionId, sourceSessionTitle, shots, messages, fallbackPinned } = params;
  const picked = pickDistillShots(shots, sourceSessionId);
  const latestShot = picked[0];
  const referenceShotIds = picked
    .filter((shot) => shot.status === 'kept' && shot.output && !shot.output.source)
    .map((shot) => shot.id);
  const autoSummary = distillAutoSummary(picked) ?? distillTextFallbackSummary(messages, sourceSessionId);
  const loras =
    params.loras && params.loras.length > 0
      ? params.loras
      : enabledLoras(latestShot?.recipe?.loras) ?? enabledLoras(fallbackPinned?.loras);

  return {
    sourceSessionId,
    sourceSessionTitle,
    distilledAt: new Date().toISOString(),
    workflowId: params.workflowId ?? fallbackPinned?.workflowId,
    workflowLabel: params.workflowLabel ?? latestShot?.recipe?.workflowName ?? fallbackPinned?.workflowLabel,
    workflowTopologyDigest: params.topology?.markdownDigest ?? fallbackPinned?.workflowTopologyDigest,
    checkpoint: params.checkpoint ?? latestShot?.recipe?.checkpoint ?? fallbackPinned?.checkpoint,
    modelKind: params.modelKind ?? latestShot?.recipe?.modelKind ?? fallbackPinned?.modelKind,
    loras,
    autoLoras: params.autoLoras ?? fallbackPinned?.autoLoras,
    composition: params.composition !== undefined ? params.composition : (latestShot?.recipe?.composition ?? fallbackPinned?.composition),
    pipelineMode: params.pipelineMode ?? latestShot?.recipe?.pipelineMode ?? fallbackPinned?.pipelineMode,
    autoSummary,
    referenceShotIds: referenceShotIds.length > 0 ? referenceShotIds : undefined,
  };
}

export function distillSessionToProjectContext(params: DistillContextParams): ProjectPinnedContext {
  const { shots, sessionId, existingPinned } = params;
  const picked = pickDistillShots(shots, sessionId);
  const latestShot = picked[0];
  const referenceShotIds = picked
    .filter((shot) => shot.status === 'kept' && shot.output && !shot.output.source)
    .map((shot) => shot.id);
  const autoSummary = distillAutoSummary(picked) ?? existingPinned?.autoSummary;
  const loras =
    params.loras ??
    enabledLoras(latestShot?.recipe?.loras) ??
    existingPinned?.loras;

  return {
    ...existingPinned,
    workflowId: params.workflowId ?? existingPinned?.workflowId,
    workflowLabel: params.workflowLabel ?? existingPinned?.workflowLabel,
    workflowTopologyDigest: params.topology?.markdownDigest ?? existingPinned?.workflowTopologyDigest,
    checkpoint: params.checkpoint ?? existingPinned?.checkpoint,
    modelKind: params.modelKind ?? existingPinned?.modelKind,
    loras,
    pipelineMode: params.pipelineMode ?? existingPinned?.pipelineMode,
    autoSummary,
    referenceShotIds: referenceShotIds.length ? referenceShotIds : existingPinned?.referenceShotIds,
  };
}

export function projectReferenceAttachments(
  shots: ShotItem[],
  pinned?: Pick<ProjectPinnedContext, 'referenceShotIds'>,
): ReferenceAttachment[] {
  return (pinned?.referenceShotIds ?? []).flatMap((id) => {
    const shot = shots.find((item) => item.id === id);
    if (shot?.status !== 'kept' || !shot.output || shot.output.source) return [];
    return [{
      id: `att_project_${id}`,
      shotId: id,
      name: shot.title,
      role: shot.likedAs?.[0] === '角色' ? 'character' : shot.likedAs?.[0] === '构图' ? 'composition' : 'style',
      previewUrl: shot.imageUrl,
    }];
  });
}

export function sessionCarryOverAttachments(
  shots: ShotItem[],
  carryOver?: Pick<SessionCarryOverContext, 'referenceShotIds'>,
): ReferenceAttachment[] {
  return projectReferenceAttachments(shots, carryOver);
}

export function formatPinnedProjectInstructions(
  pinned?: ProjectPinnedContext,
): string[] {
  if (!pinned) return [];

  const sections: string[] = [];

  const workflowLines: string[] = [];
  if (pinned?.workflowLabel) workflowLines.push(`工作流：${pinned.workflowLabel}`);
  if (pinned?.checkpoint) {
    workflowLines.push(`底模：${pinned.checkpoint}${pinned.modelKind === 'unet' ? '（分体 UNet）' : '（一体 Checkpoint）'}`);
  }
  if (workflowLines.length > 0) {
    sections.push(`[项目常驻工作流上下文]\n${workflowLines.join('\n')}`);
  }

  const tierLines: string[] = [];
  if (pinned?.composition) tierLines.push('工作流后续步骤：' + compositionLabel(pinned.composition));
  else if (pinned?.pipelineMode) tierLines.push(`默认出图档位：${PIPELINE_MODE_LABEL[pinned.pipelineMode]}`);
  if (tierLines.length > 0) {
    sections.push(`[项目默认生图档位]\n${tierLines.join('\n')}`);
  }

  return sections;
}
