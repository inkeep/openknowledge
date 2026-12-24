import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export const CHROME_BUTTON_CLASS =
  "inline-flex h-6 min-w-6 shrink-0 items-center justify-center gap-1 rounded-md text-xs text-muted-foreground transition-colors pointer-coarse:h-9 pointer-coarse:min-w-9 hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground data-active:bg-muted data-active:text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-60 [&_svg:not([class*='size-'])]:size-3.5";

export function ChromeButton({ className, ...props }: ComponentProps<'button'>) {
  return (
    <button
      type="button"
      data-slot="chrome-button"
      {...props}
      className={cn(CHROME_BUTTON_CLASS, className)}
    />
  );
}
