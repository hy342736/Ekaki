import * as React from 'react';
import { cn } from '@/lib/utils';

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, type, ...props }, ref) => (
  <input
    ref={ref}
    type={type}
    className={cn(
      'flex h-9 w-full rounded-control border border-border-subtle/75 bg-surface px-3 text-[12.5px] text-ink shadow-none transition-all placeholder:text-ink-muted hover:border-border-strong/80 focus:border-primary/80 focus:ring-[3px] focus:ring-primary/12 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:border-danger aria-[invalid=true]:focus:ring-danger/15',
      className,
    )}
    {...props}
  />
));
Input.displayName = 'Input';
