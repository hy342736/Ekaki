import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-chip px-1.5 py-0.5 font-mono text-[10.5px] font-semibold whitespace-nowrap',
  {
    variants: {
      variant: {
        default: 'bg-surface-subtle text-ink-secondary',
        primary: 'bg-primary-soft text-primary-text',
        iris: 'bg-iris-soft text-iris-text',
        keep: 'bg-keep-soft text-keep-text',
        warn: 'bg-warn-soft text-warn-text',
        danger: 'bg-danger-soft text-danger-text',
        outline: 'border border-border-subtle bg-app text-ink-muted',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant, className }))} {...props} />;
}
