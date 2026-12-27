import { combinedTasteShots } from '@/lib/aestheticMemory';
import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import { canInpaintShot } from '@/stores/gallery';
import type { StudioState } from '@/stores/types';
import type { ShotItem, StudioSession, TasteMemoryEntry } from '@/types/studio';

const PAGE_SIZE = 12;

export interface ImagePageOptions {
  scope?: 'session' | 'five_star' | 'gallery';
  minRating?: number;
  maxRating?: number;
  sessions?: Pick<StudioSession, 'id' | 'title'>[];
  tasteMemories?: TasteMemoryEntry[];
  allowSession?: boolean;
  allowGallery?: boolean;
}

export function sessionImagePage(
  shots: ShotItem[],
  state: Pick<StudioState, 'draftAttachments' | 'heroShotId' | 'excludedContext'>,
  sessionId: string,
  offset = 0,
  options?: ImagePageOptions,
) {
  const scope = options?.scope ?? 'session';
  if (scope === 'session') {
    if (options?.allowSession === false) {
      throw new Error('本轮已停用会话历史；如需跨会话查看 5 星作品，请传入 scope="five_star"。');
    }
    const eligible = shots.filter(
      (shot) => shot.sessionId === sessionId && shot.status !== 'generating' && shot.output && shot.recipe,
    );
    const attachmentIndex = (shotId: string) =>
      state.draftAttachments.findIndex((item) => item.shotId === shotId);
    if (eligible.length > PAGE_SIZE) {
      const priority = (shot: ShotItem) => attachmentIndex(shot.id) >= 0 ? 2 : Number(shot.id === state.heroShotId);
      eligible.sort((a, b) => priority(b) - priority(a));
    }
    const page = eligible.slice(offset, offset + PAGE_SIZE);
    const nextOffset = offset + page.length < eligible.length ? offset + page.length : undefined;
    const includePreferences = !state.excludedContext.includes('preferences');

    return page.map((shot, pageIndex) => {
      const index = attachmentIndex(shot.id);
      return {
        artifactId: shot.id,
        title: shot.title,
        model: shot.modelShort,
        ...(includePreferences && {
          rating: shot.rating,
          liked_as: shot.likedAs,
          issues: shot.issues,
        }),
        sourceArtifactId: shot.sourceShotId,
        round: shot.round,
        selected: shot.id === state.heroShotId,
        canInpaint: canInpaintShot(shot),
        attached: index >= 0,
        ...(index >= 0 && {
          imageNumber: index + 1,
          revision: state.draftAttachments[index].revision,
        }),
        ...(nextOffset !== undefined && pageIndex === page.length - 1 && { nextOffset }),
      };
    });
  }

  if (options?.allowGallery === false || state.excludedContext.includes('preferences')) {
    throw new Error('本轮已停用个人偏好上下文，无法跨会话查阅评分图库。');
  }

  const hasRatingFilter = scope === 'five_star' || options?.minRating !== undefined || options?.maxRating !== undefined;
  const min = scope === 'five_star' ? 5 : (options?.minRating ?? 1);
  const max = scope === 'five_star' ? 5 : (options?.maxRating ?? 5);

  const liveIds = new Set(shots.map((shot) => shot.id));
  const liveEligible = shots.filter(
    (shot) => shot.status !== 'generating' && shot.output && shot.recipe,
  );
  const archivedEligible = combinedTasteShots([], options?.tasteMemories ?? []).filter(
    (shot) => !liveIds.has(shot.id),
  );
  const matchesFilter = (shot: ShotItem) => {
    if (scope === 'five_star') {
      return shot.rating === 5 && shot.status !== 'dropped';
    }
    if (shot.rating === undefined) return false;
    if (!hasRatingFilter) return true;
    return shot.rating >= min && shot.rating <= max;
  };
  const lowFirst = hasRatingFilter && max <= 3;
  const eligible = [...liveEligible, ...archivedEligible].filter(matchesFilter).sort((a, b) => {
    const aArchived = Number(a.sessionId === '__taste_memory__');
    const bArchived = Number(b.sessionId === '__taste_memory__');
    if (aArchived !== bArchived) return aArchived - bArchived;
    if (lowFirst) return (a.rating ?? 5) - (b.rating ?? 5) || b.round - a.round;
    return (b.rating ?? 0) - (a.rating ?? 0) || b.round - a.round;
  });

  const page = eligible.slice(offset, offset + PAGE_SIZE);
  const nextOffset = offset + page.length < eligible.length ? offset + page.length : undefined;
  const sessionMap = new Map((options?.sessions ?? []).map((item) => [item.id, item.title]));

  return page.map((shot, pageIndex) => {
    const isArchived = shot.sessionId === '__taste_memory__';
    const styleLoras = (shot.recipe?.loras ?? [])
      .filter((lora) => lora.enabled && lora.weight !== 0 && lora.category !== 'character')
      .map((lora) => {
        const short = (lora.filename.split(/[\\/]/).pop() ?? lora.filename).replace(/\.safetensors$|\.ckpt$/i, '');
        return `${short}:${lora.weight}`;
      });
    const hasImage = !isArchived && Boolean(
      shot.output && !shot.output.source && shot.comfyEndpoint && isLoopbackEndpoint(shot.comfyEndpoint),
    );
    return {
      artifactId: shot.id,
      title: shot.title || (isArchived ? '已归档评分记录' : ''),
      round: shot.round,
      sessionTitle: isArchived ? '已删图长期记忆' : sessionMap.get(shot.sessionId) ?? '其他会话',
      model: shot.modelShort || shot.recipe?.checkpoint || '',
      ...(shot.width > 0 && shot.height > 0 && { aspect: `${shot.width}x${shot.height}` }),
      rating: shot.rating,
      liked_as: shot.likedAs,
      issues: shot.issues,
      ...(styleLoras.length > 0 && { styleLoras }),
      hasImage,
      ...(isArchived && { archived: true }),
      ...(pageIndex === 0 && { total: eligible.length }),
      ...(nextOffset !== undefined && pageIndex === page.length - 1 && { nextOffset }),
    };
  });
}
