import * as React from 'react';
import { cn } from '@/lib/utils';

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      'flex min-h-[60px] w-full rounded-control border border-border-subtle/75 bg-surface px-3 py-2 text-[12.5px] text-ink shadow-none transition-all placeholder:text-ink-muted hover:border-border-strong/80 focus:border-primary/80 focus:ring-[3px] focus:ring-primary/12 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50',
      className,
    )}
    {...props}
  />
));
Textarea.displayName = 'Textarea';
