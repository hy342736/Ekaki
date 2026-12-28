import { Star } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import { SHOT_ISSUES, SHOT_LIKES, type ShotItem } from '@/types/studio';

export function ShotLikes({ shot }: { shot: ShotItem }) {
  const toggleShotFeedback = useStudioStore((s) => s.toggleShotFeedback);
  const rateShot = useStudioStore((s) => s.rateShot);
  if (shot.status === 'generating') return null;
  const low = !!shot.rating && shot.rating <= 2;
  const selected = new Set(low ? shot.issues : shot.likedAs);

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <div role="group" aria-label="成图评分" className="flex items-center">
        {([1, 2, 3, 4, 5] as const).map((score) => (
          <button key={score} type="button" aria-label={`${score} 分`} aria-pressed={shot.rating === score}
            title={shot.rating === score ? '再次点击清除评分' : `${score} 分`}
            className="group/star grid size-6 place-items-center rounded-chip text-ink-muted hover:text-primary"
            onClick={(event) => {
              event.stopPropagation();
              rateShot(shot.id, shot.rating === score ? undefined : score);
            }}>
            <Star aria-hidden="true" className={cn('size-4 transition-transform duration-150 group-hover/star:scale-110 group-hover/star:fill-primary-soft group-active/star:scale-95', score <= (shot.rating ?? 0) && 'fill-primary text-primary')} />
          </button>
        ))}
      </div>
      {(low || (shot.rating ?? 0) >= 4 || shot.status === 'kept') && (
        <div role="group" aria-label={low ? '不满意的地方' : '喜欢的地方'} className="flex flex-wrap items-center gap-1">
          <span className="text-[11.5px] text-ink-secondary">{low ? '不满意' : '喜欢'}</span>
          {(low ? SHOT_ISSUES : SHOT_LIKES).map((option) => {
            const active = selected.has(option);

            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                title={option === '局部瑕疵' ? '如手指或五官画错。不会因此降低画风和 LoRA 的推荐。' : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleShotFeedback(shot.id, option);
                }}
                className={cn(
                  'rounded-full border px-2.5 py-0.5 text-[11.5px] leading-tight transition-all duration-150',
                  active
                    ? low ? 'border-danger bg-danger-soft text-danger-text' : 'border-keep bg-keep-soft text-keep-text'
                    : 'border-border-subtle bg-surface text-ink-secondary hover:bg-surface-subtle',
                )}
              >
                {option}
              </button>
            );
          })}
        </div>
      )}
      {shot.note && (
        <span className="max-w-44 truncate rounded-chip bg-primary-soft px-1.5 py-0.5 text-[10.5px] text-primary-text" title={shot.note}>
          {shot.note}
        </span>
      )}
    </div>
  );
}
