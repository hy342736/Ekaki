import type { AutoCreationPlanItem, AutoCreationRun } from '@/types/autoCreation';

export interface PlannedItemDraft {
  title: string;
  promptDraft: string;
  dependsOnIndex?: number;
  fixedConstraints: string;
  variableNotes: string;
}

export interface RequestedSize {
  width: number;
  height: number;
}

export function requestedImageSizes(text: string): RequestedSize[] {
  const matches = text.matchAll(/(?<!\d)(\d{3,5})\s*[x×*]\s*(\d{3,5})(?!\d)/gi);
  const seen = new Set<string>();
  return [...matches].flatMap((match) => {
    const width = Number(match[1]);
    const height = Number(match[2]);
    const key = `${width}x${height}`;
    if (width < 256 || width > 16384 || height < 256 || height > 16384 || seen.has(key)) return [];
    seen.add(key);
    return [{ width, height }];
  });
}

export function needsPlanConfirmation(request: string): boolean {
  const lines = request.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const listedLines = lines.filter((line) => /^(?:[-*•]|\d+[.)、]|\|)/.test(line));
  return listedLines.length >= 3 || /素材表|素材清单|清单|Galgame|差分|分镜表|角色表|依赖项|前置条目|按顺序|先画.+再画/is.test(request);
}

export function nextStablePlanItemId(items: readonly AutoCreationPlanItem[]): string {
  const nums = items.map((item) => {
    const match = /^item-(\d+)$/.exec(item.id);
    return match ? Number(match[1]) : 0;
  });
  return `item-${Math.max(0, ...nums) + 1}`;
}

export function normalizePlanItems(drafts: PlannedItemDraft[]): AutoCreationPlanItem[] {
  return drafts.map((draft, index) => {
    const dependsOnIndex = draft.dependsOnIndex;
    return {
      id: `item-${index + 1}`,
      title: draft.title.trim(),
      promptDraft: draft.promptDraft.trim(),
      dependsOnId: Number.isInteger(dependsOnIndex) && dependsOnIndex !== undefined && dependsOnIndex >= 0 && dependsOnIndex < index
        ? `item-${dependsOnIndex + 1}` : undefined,
      fixedConstraints: draft.fixedConstraints.trim(),
      variableNotes: draft.variableNotes.trim(),
      status: 'pending',
    };
  });
}

export function validatePlanForConfirm(items: AutoCreationPlanItem[]): string | undefined {
  if (items.length === 0) return '计划至少需要一个条目。';
  if (items.some((item) => !item.title.trim())) return '请补全每条计划的名称。';
  if (items.some((item) => !item.promptDraft.trim())) return '请补全每条计划的提示词草稿。';
  const preceding = new Set<string>();
  for (const item of items) {
    if (item.dependsOnId && !preceding.has(item.dependsOnId)) return '前置条目必须排在依赖条目前，请调整计划顺序。';
    preceding.add(item.id);
  }
  return undefined;
}

export type NextPlanItem = { kind: 'item'; item: AutoCreationPlanItem } | { kind: 'blocked' | 'completed' };

export function selectNextPlanItem(items: AutoCreationPlanItem[]): NextPlanItem {
  const next = items.find((item) => {
    if (item.status !== 'pending') return false;
    if (!item.dependsOnId) return true;
    return items.find((candidate) => candidate.id === item.dependsOnId)?.status === 'completed';
  });
  if (next) return { kind: 'item', item: next };
  return items.every((item) => item.status === 'completed' || item.status === 'skipped')
    ? { kind: 'completed' }
    : { kind: 'blocked' };
}

export function reconcilePlanAfterRestart(run: AutoCreationRun): AutoCreationRun {
  if (run.status === 'superseded') return run;
  if (run.status === 'planning') {
    return { ...run, status: 'failed', error: '应用重启时计划拆解尚未完成，请重新创建任务。' };
  }
  if (run.status !== 'running' && run.status !== 'stopping' && run.status !== 'paused') return run;
  const restarting = run.status === 'running' || run.status === 'stopping';
  return {
    ...run,
    status: 'paused',
    ...(restarting && { pausedByRestart: true }),
    plan: run.currentShotId ? run.plan : run.plan?.map((item) => item.status === 'running' ? { ...item, status: 'pending' } : item),
    currentPlanItemId: run.currentShotId ? run.currentPlanItemId : undefined,
  };
}
