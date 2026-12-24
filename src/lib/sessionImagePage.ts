import { canInpaintShot } from '@/stores/gallery';
import type { StudioState } from '@/stores/types';
import type { ShotItem } from '@/types/studio';

const PAGE_SIZE = 12;

export function sessionImagePage(
  shots: ShotItem[],
  state: Pick<StudioState, 'draftAttachments' | 'heroShotId' | 'excludedContext'>,
  sessionId: string,
  offset = 0,
) {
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
