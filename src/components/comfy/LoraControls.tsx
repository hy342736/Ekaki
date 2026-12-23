import type { LoraSelection } from '@/types/studio';

export function LoraControls({ lora, onChange }: {
  lora: LoraSelection;
  onChange: (lora: LoraSelection) => void;
}) {
  const name = lora.filename.split(/[\\/]/).pop() ?? lora.filename;

  return (
    <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_3rem] items-center gap-x-2 gap-y-1 py-1.5 text-[12px]">
      <input
        type="checkbox"
        checked={lora.enabled}
        aria-label={`启用 ${name}`}
        onChange={(event) => onChange({ ...lora, enabled: event.target.checked })}
        className="size-3.5 accent-primary"
      />
      <span title={lora.filename} className="truncate font-mono text-ink">{name}</span>
      <span className="text-right font-mono text-ink-secondary tabular-nums">{lora.weight.toFixed(2)}</span>
      <input
        type="range"
        min={0}
        max={2}
        step={0.05}
        value={lora.weight}
        aria-label={`${name} 权重`}
        onChange={(event) => onChange({ ...lora, weight: event.target.valueAsNumber })}
        className="col-start-2 col-end-4 h-4 w-full cursor-pointer accent-primary"
      />
    </div>
  );
}
