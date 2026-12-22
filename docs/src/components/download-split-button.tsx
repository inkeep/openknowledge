'use client';

import { ChevronDown, Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  type DownloadPlatform,
  downloadAction,
  downloadHrefForTarget,
  orderTargetsForOs,
  readArchitectureHint,
  readPlatformInput,
  WEB_APP_HREF,
  WEB_APP_LABEL,
} from '@/lib/download-targets';
import type { DownloadCta } from '@/lib/site';
import { cn } from '@/lib/utils';

interface DownloadSplitButtonProps {
  cta: DownloadCta;
  variant?: 'pill' | 'compact';
  className?: string;
}

export function DownloadSplitButton({
  cta,
  variant = 'pill',
  className,
}: DownloadSplitButtonProps) {
  const group = useRef<HTMLDivElement>(null);
  const [detected, setDetected] = useState<DownloadPlatform>();
  const [frozen, setFrozen] = useState<DownloadPlatform>();
  const platform = frozen ?? detected ?? 'unknown';
  const freeze = () => setFrozen(platform);

  useEffect(() => {
    if (group.current?.matches(':focus-within, :hover')) {
      setDetected('unknown');
      return;
    }
    const initial = readPlatformInput(navigator);
    setDetected(initial);
    if (variant === 'compact' || initial !== 'macos') return;

    let active = true;
    void readArchitectureHint(navigator).then((hint) => {
      if (active && hint) setDetected(readPlatformInput(navigator, hint));
    });
    return () => {
      active = false;
    };
  }, [variant]);

  const chrome = variant === 'compact' ? COMPACT : PILL;
  const { os, label, href } = downloadAction(cta, platform, variant);

  return (
    // biome-ignore lint/a11y/useSemanticElements: a split button groups two controls, not form fields — role="group" is the correct ARIA pattern (fieldset is wrong here).
    <div
      ref={group}
      role="group"
      onFocus={freeze}
      onPointerEnter={freeze}
      onPointerDown={freeze}
      aria-label="Download OpenKnowledge"
      data-testid="download-split"
      className={cn('not-prose inline-flex items-stretch', chrome.group, className)}
    >
      <a
        href={href}
        rel="noopener"
        aria-label={label}
        data-testid="download-split-primary"
        className={cn(chrome.base, chrome.primary)}
      >
        {variant === 'compact' ? null : <Download className="size-4 shrink-0" aria-hidden="true" />}
        {variant === 'compact' ? (
          <span>Download</span>
        ) : (
          <span className="text-center text-balance">{label}</span>
        )}
      </a>

      {variant === 'compact' && !detected && (
        <span aria-hidden="true" className={cn(COMPACT.base, COMPACT.caret, 'pointer-events-none')}>
          <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
        </span>
      )}
      {detected && (
        <DropdownMenu loopFocus={false}>
          <DropdownMenuTrigger
            aria-label="Choose a different platform"
            data-testid="download-split-caret"
            className={cn(chrome.base, chrome.caret)}
          >
            <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            sideOffset={8}
            collisionAvoidance={{ align: 'shift', fallbackAxisSide: 'none' }}
            collisionPadding={16}
            className={DOWNLOAD_MENU.content}
          >
            {orderTargetsForOs(os).map((target) => (
              <DropdownMenuItem
                key={target.id}
                className={DOWNLOAD_MENU.item}
                render={
                  <a href={downloadHrefForTarget(cta, target)} rel="noopener">
                    {target.label}
                  </a>
                }
              />
            ))}
            <DropdownMenuSeparator className={DOWNLOAD_MENU.separator} />
            <DropdownMenuItem
              className={DOWNLOAD_MENU.item}
              render={<a href={WEB_APP_HREF}>{WEB_APP_LABEL}</a>}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

const FOCUS_RING =
  'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-slide-accent has-[:focus-visible]:ring-offset-2';

const DOWNLOAD_MENU = {
  content: cn(
    'w-auto min-w-64 rounded-[10px] border border-fd-border bg-fd-popover p-1.5 text-fd-popover-foreground ring-0',
    'shadow-[0_18px_48px_rgba(35,31,32,0.12)] dark:shadow-[0_18px_48px_rgba(0,0,0,0.45)]',
  ),
  item: cn(
    'cursor-pointer rounded-md px-3 py-2 text-sm text-fd-popover-foreground whitespace-nowrap',
    'outline-none focus:bg-fd-accent focus:text-fd-accent-foreground focus:outline-hidden',
  ),
  separator: '-mx-1.5 my-1.5 bg-fd-border',
} as const;

const PILL = {
  group: cn(
    'max-w-full rounded-full transition-opacity hover:opacity-90 has-data-popup-open:opacity-90',
    FOCUS_RING,
  ),
  base: cn(
    'inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium focus-visible:outline-hidden',
    'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900',
    'cursor-pointer',
  ),
  primary: 'min-w-0 rounded-l-full only:rounded-full',
  caret: 'shrink-0 rounded-r-full border-l border-white/25 px-3 dark:border-neutral-900/25',
} as const;

const COMPACT = {
  group: cn('group relative rounded-lg [--caret-width:calc(1.75rem+1px)]', FOCUS_RING),
  base: cn(
    'inline-flex h-8 items-center justify-center gap-2 overflow-hidden whitespace-nowrap text-sm font-medium focus-visible:outline-hidden',
    'bg-primary text-primary-foreground group-hover:bg-blue-dark dark:group-hover:bg-azure-300',
    'group-has-data-popup-open:bg-blue-dark dark:group-has-data-popup-open:bg-azure-300',
    'transition duration-200 ease-in-out cursor-pointer',
  ),
  primary: 'min-w-0 flex-1 rounded-l-lg px-1 after:absolute after:inset-0 active:after:z-10',
  caret: 'relative w-(--caret-width) shrink-0 rounded-r-lg border-l border-primary-foreground/25',
} as const;
