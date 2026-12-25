'use client';

import { Check, Copy } from 'lucide-react';
import { isValidElement, type ReactNode, useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

type CopyPromptProps = {
  children: ReactNode;
};

function flattenText(node: ReactNode): string {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join('');
  if (isValidElement(node)) {
    return flattenText((node.props as { children?: ReactNode }).children);
  }
  return '';
}

export function CopyPrompt({ children }: CopyPromptProps) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number>(undefined);
  const text = flattenText(children).trim();

  useEffect(() => () => window.clearTimeout(resetTimer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(resetTimer.current);
      resetTimer.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  return (
    <button
      type="button"
      onClick={copy}
      data-copied={copied}
      className="not-prose group my-2.5 flex w-full cursor-pointer items-start gap-3 rounded-lg border border-fd-border bg-fd-card px-4 py-3 text-start text-[0.9375rem] leading-relaxed text-fd-foreground shadow-sm transition hover:border-fd-primary hover:bg-fd-accent/40"
    >
      <span className="flex-1 whitespace-pre-wrap italic">“{text}”</span>
      <span
        className={cn(
          'mt-px inline-flex shrink-0 items-center gap-1.5 text-[12.5px] font-medium transition-colors group-hover:text-fd-primary',
          copied ? 'text-fd-primary' : 'text-fd-muted-foreground',
        )}
      >
        {copied ? (
          <Check className="size-3.5" aria-hidden="true" />
        ) : (
          <Copy className="size-3.5" aria-hidden="true" />
        )}
        <span aria-live="polite" data-mdast="ignore">
          {copied ? 'Copied' : 'Copy'}
        </span>
      </span>
    </button>
  );
}
