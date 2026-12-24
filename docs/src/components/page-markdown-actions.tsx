'use client';

import { Check, ChevronDown, Copy, FileText } from 'lucide-react';
import { useLayoutEffect, useState } from 'react';
import { ClaudeIcon } from '@/components/icons/claude';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { type CopyStatus, copyLabels, createMarkdownCopy } from './markdown-copy';

interface PageMarkdownActionsProps {
  markdownPath: string;
  markdownUrl: string;
  className?: string;
}

const actionClass =
  'inline-flex min-h-7 cursor-pointer items-center transition-colors hover:bg-fd-accent hover:text-fd-foreground focus-visible:ring-2 focus-visible:ring-fd-ring focus-visible:ring-inset outline-transparent focus-visible:outline-2 focus-visible:-outline-offset-2 forced-colors:focus-visible:outline-[Highlight]';
const menuContentClass =
  'w-auto border border-fd-border bg-fd-popover text-fd-popover-foreground ring-0';
const menuItemClass =
  'gap-2 outline-none focus:bg-fd-accent focus:text-fd-accent-foreground focus:outline-hidden';

export function PageMarkdownActions({
  markdownPath,
  markdownUrl,
  className,
}: PageMarkdownActionsProps) {
  const [status, setStatus] = useState<CopyStatus>('idle');
  const [action] = useState(() => createMarkdownCopy(setStatus));
  useLayoutEffect(() => action.dispose, [action]);
  const copied = status === 'copied';

  const prompt = `Read ${markdownUrl} so I can ask questions about it.`;
  const chatGptUrl = `https://chatgpt.com/?hints=search&q=${encodeURIComponent(prompt)}`;
  const claudeUrl = `https://claude.ai/new?q=${encodeURIComponent(prompt)}`;

  return (
    <div
      data-mdast="ignore"
      className={cn(
        'not-prose inline-flex w-fit items-stretch overflow-hidden rounded-md border border-fd-border text-fd-muted-foreground text-xs',
        className,
      )}
    >
      <button
        type="button"
        onClick={() => action.copy(markdownPath)}
        aria-label={status === 'idle' ? 'Copy page as Markdown' : copyLabels[status]}
        data-copied={copied}
        className={cn(actionClass, 'gap-1.5 px-2.5 py-1 font-medium')}
      >
        {copied ? (
          <Check className="size-3 text-fd-primary" aria-hidden="true" />
        ) : (
          <Copy className="size-3" aria-hidden="true" />
        )}
        <span className="grid">
          {Object.entries(copyLabels).map(([key, label]) => (
            <span
              key={key}
              aria-hidden={key !== status || undefined}
              className={cn('col-start-1 row-start-1', key !== status && 'invisible')}
            >
              {label}
            </span>
          ))}
        </span>
      </button>
      <span role="status" className="sr-only">
        {status === 'idle' ? '' : copyLabels[status]}
      </span>

      <DropdownMenu loopFocus={false}>
        <DropdownMenuTrigger
          aria-label="More Markdown options"
          className={cn(
            actionClass,
            'min-w-7 justify-center border-fd-border border-l px-1.5 focus-visible:text-fd-foreground',
          )}
        >
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={menuContentClass}>
          <DropdownMenuItem
            className={menuItemClass}
            render={
              <a href={markdownPath} target="_blank" rel="noreferrer">
                <FileText className="size-4" aria-hidden="true" />
                View as Markdown
              </a>
            }
          />
          <DropdownMenuItem
            className={menuItemClass}
            render={
              <a href={chatGptUrl} target="_blank" rel="noreferrer">
                <span
                  aria-hidden="true"
                  className={cn(
                    'flex size-4 items-center justify-center rounded-full',
                    'bg-fd-foreground font-bold text-[10px] text-fd-background',
                  )}
                >
                  AI
                </span>
                Open in ChatGPT
              </a>
            }
          />
          <DropdownMenuItem
            className={menuItemClass}
            render={
              <a href={claudeUrl} target="_blank" rel="noreferrer">
                <ClaudeIcon aria-hidden="true" className="size-4 text-[#d97757]" />
                Open in Claude
              </a>
            }
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
