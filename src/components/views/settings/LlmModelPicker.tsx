import { useState } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export function LlmModelPicker({ models, onAdd, disabled }: {
  models: string[];
  onAdd: (model: string) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const filtered = models.filter((id) => id.toLowerCase().includes(query));

  return (
    <Popover open={open} onOpenChange={(next) => {
      setOpen(next);
      if (!next) setSearch('');
    }}>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm" disabled={disabled}>
          从目录添加 <ChevronDown className="size-3.5" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={8}
        aria-label="从目录添加模型"
        className="grid w-72 max-w-[var(--radix-popover-content-available-width)] gap-1.5"
      >
        <Input
          aria-label="搜索模型"
          className="focus-visible:ring-1 focus-visible:ring-primary/30"
          placeholder="搜索模型 ID"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <ul className="max-h-[min(14rem,calc(var(--radix-popover-content-available-height)-3.75rem))] overflow-y-auto [scrollbar-width:thin]">
          {filtered.map((id) => (
            <li key={id}>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-2 rounded-chip px-2 py-1.5 text-left text-[12.5px] text-ink-secondary outline-none hover:bg-primary-soft focus-visible:bg-primary-soft focus-visible:text-primary-text"
                onClick={() => {
                  onAdd(id);
                  setOpen(false);
                  setSearch('');
                }}
              >
                <span className="min-w-0 break-all">{id}</span>
                <Plus className="size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
              </button>
            </li>
          ))}
          {!filtered.length && (
            <li className="px-2 py-2 text-[12.5px] text-ink-muted">
              {models.length ? '没有匹配的模型' : '目录中的模型均已添加'}
            </li>
          )}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
