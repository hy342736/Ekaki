import type { ShotItem } from '@/types/studio';

export function ShotSplitCompare({
  sourceShot,
  derivedShot,
  split,
  onSplitChange,
}: {
  sourceShot: ShotItem;
  derivedShot: ShotItem;
  split: number;
  onSplitChange: (next: number) => void;
}) {
  return (
    <div className="relative flex size-full items-center justify-center overflow-hidden select-none">
      <div className="relative max-h-full max-w-full overflow-hidden rounded-control shadow-card">
        <img
          src={derivedShot.imageUrl}
          alt={derivedShot.title}
          draggable={false}
          className="block max-h-[calc(90vh-5rem)] max-w-full object-contain"
        />
        <div
          className="pointer-events-none absolute inset-0 overflow-hidden"
          style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
        >
          <img
            src={sourceShot.imageUrl}
            alt={sourceShot.title}
            draggable={false}
            className="size-full object-contain"
          />
        </div>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 w-0.5 bg-surface shadow-float"
          style={{ left: `${split}%` }}
        />
        <span className="pointer-events-none absolute top-3 left-3 rounded-chip bg-island-dark/75 px-2 py-0.5 font-mono text-[11px] font-semibold text-ink-on-dark">
          原图
        </span>
        <span className="pointer-events-none absolute top-3 right-3 rounded-chip bg-primary/90 px-2 py-0.5 font-mono text-[11px] font-semibold text-ink-on-dark">
          当前成图
        </span>
        <input
          type="range"
          min={0}
          max={100}
          value={split}
          aria-label="原图与当前成图对比滑块"
          onChange={(e) => onSplitChange(Number(e.target.value))}
          className="absolute inset-0 size-full cursor-ew-resize opacity-0"
        />
      </div>
    </div>
  );
}
