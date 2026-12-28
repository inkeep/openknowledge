'use client';

import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { cva, type VariantProps } from 'class-variance-authority';
import type { MouseEvent } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

function createButtonVariants(interactive: boolean) {
  const outline = [
    'border-border bg-background',
    interactive && 'hover:bg-muted hover:text-foreground',
    'aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30',
    interactive && 'dark:hover:bg-input/50',
  ];
  const ghost = [
    interactive && 'hover:bg-muted hover:text-foreground',
    'text-muted-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground aria-[haspopup]:aria-expanded:bg-muted aria-[haspopup]:aria-expanded:text-foreground',
    interactive && 'dark:hover:bg-muted/50',
  ];
  return cva(
    [
      'group/button inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50',
      interactive ? 'active:not-aria-[haspopup]:translate-y-px' : 'cursor-default',
      "disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
    ],
    {
      variants: {
        variant: {
          default: [
            'bg-primary text-primary-foreground',
            interactive &&
              'hover:bg-[color-mix(in_oklab,var(--primary),black_15%)] dark:hover:bg-primary/80',
            'font-mono uppercase',
          ],
          outline,
          'outline-mono': [outline, 'font-mono uppercase'],
          secondary: [
            'bg-secondary text-secondary-foreground',
            interactive && 'hover:bg-secondary/80',
            'aria-expanded:bg-secondary aria-expanded:text-secondary-foreground',
          ],
          ghost,
          warning: [
            'bg-warning/10 text-warning',
            interactive && 'hover:border-warning/40 hover:bg-transparent',
            'data-[state=open]:border-warning/40 data-[state=open]:bg-transparent aria-[haspopup]:aria-expanded:border-warning/40 aria-[haspopup]:aria-expanded:bg-transparent focus-visible:border-warning focus-visible:ring-warning/40',
          ],
          'ghost-mono': [ghost, 'font-mono uppercase'],
          destructive: [
            'bg-destructive/10 text-[color-mix(in_oklab,var(--destructive),var(--foreground)_20%)]',
            interactive && 'hover:bg-destructive/20',
            'focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:text-[color-mix(in_oklab,var(--destructive),white_12%)]',
            interactive && 'dark:hover:bg-destructive/30',
            'dark:focus-visible:ring-destructive/40 font-mono uppercase',
          ],
          link: ['text-primary underline-offset-4', interactive && 'hover:underline'],
          'link-muted': [
            'text-muted-foreground',
            interactive && 'hover:text-foreground',
            'font-normal',
          ],
        },
        size: {
          default:
            'h-(--btn-h) [--btn-h:--spacing(8)] pointer-coarse:[--btn-h:--spacing(10)] gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
          xs: "h-(--btn-h) [--btn-h:--spacing(6)] pointer-coarse:[--btn-h:--spacing(9)] gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
          sm: "h-(--btn-h) [--btn-h:--spacing(7)] pointer-coarse:[--btn-h:--spacing(10)] gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
          lg: 'h-(--btn-h) [--btn-h:--spacing(9)] pointer-coarse:[--btn-h:--spacing(11)] gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
          icon: 'size-(--btn-size) [--btn-size:--spacing(8)] pointer-coarse:[--btn-size:--spacing(10)]',
          'icon-xs':
            "size-(--btn-size) [--btn-size:--spacing(6)] pointer-coarse:[--btn-size:--spacing(9)] rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3.5",
          'icon-sm':
            'size-(--btn-size) [--btn-size:--spacing(7)] pointer-coarse:[--btn-size:--spacing(10)] rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg',
          'icon-lg':
            'size-(--btn-size) [--btn-size:--spacing(9)] pointer-coarse:[--btn-size:--spacing(11)]',
        },
      },
      defaultVariants: {
        variant: 'default',
        size: 'default',
      },
    },
  );
}

const buttonVariants = createButtonVariants(true);
const unavailableButtonVariants = createButtonVariants(false);

function stopPress(event: MouseEvent) {
  event.stopPropagation();
}

const UNAVAILABLE_YET_FOCUSABLE = {
  'aria-disabled': true,
  'data-disabled': '',
  onClick: (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  },
  onDoubleClick: stopPress,
  onMouseDown: stopPress,
  onPointerDown: stopPress,
  onKeyDown: undefined,
  onKeyUp: undefined,
} as const;

type ButtonStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function Button({
  className,
  variant = 'default',
  size = 'default',
  pending = false,
  disabled: unavailable,
  focusableWhenDisabled,
  children,
  ...props
}: ButtonStyleProps<ButtonPrimitive.Props> &
  VariantProps<typeof buttonVariants> & { pending?: boolean }) {
  const disabled = pending || unavailable;
  const focusable = pending || focusableWhenDisabled;
  const keepsFocus = disabled === true && focusable === true;
  const styles = keepsFocus ? unavailableButtonVariants : buttonVariants;
  const outOfTabOrder =
    disabled === true &&
    !keepsFocus &&
    props.nativeButton !== false &&
    props.tabIndex === undefined;
  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      data-size={size}
      disabled={disabled && !keepsFocus}
      focusableWhenDisabled={focusable}
      aria-busy={pending || undefined}
      className={cn(
        styles({ variant, size }),
        !keepsFocus && 'data-disabled:pointer-events-none',
        'data-disabled:opacity-50',
        pending && '[&>img]:hidden [&>svg:not([data-slot=spinner])]:hidden',
        className,
      )}
      {...props}
      {...(outOfTabOrder ? { tabIndex: undefined } : {})}
      {...(keepsFocus ? UNAVAILABLE_YET_FOCUSABLE : {})}
    >
      {children}
      {pending ? <Spinner data-icon="inline-start" className="order-first" /> : null}
    </ButtonPrimitive>
  );
}

export { Button, buttonVariants };
