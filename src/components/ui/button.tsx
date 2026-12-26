import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap font-semibold transition-all duration-150 active:scale-[0.985] disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary:
          'rounded-control bg-primary text-ink-on-dark shadow-btn-primary hover:bg-primary-hover',
        secondary:
          'rounded-control border border-border-subtle bg-surface text-ink-secondary shadow-subtle hover:border-border-strong hover:bg-canvas hover:text-ink',
        ghost:
          'rounded-control text-ink-secondary hover:bg-surface-subtle/80 hover:text-ink',
        danger:
          'rounded-control bg-danger text-ink-on-dark shadow-subtle hover:opacity-90',
        soft:
          'rounded-control border border-primary/25 bg-primary-soft/85 text-primary-text hover:border-primary/45 hover:bg-primary-soft',
      },
      size: {
        sm: 'h-7 px-2.5 text-[12px]',
        md: 'h-8 px-3.5 text-[12.5px]',
        lg: 'h-9 px-4 text-[13px]',
        icon: 'size-7 rounded-chip',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type = 'button', ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        ref={ref}
        type={asChild ? undefined : type}
        className={cn(buttonVariants({ variant, size, className }))}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';

export { buttonVariants };
