import { useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import { type ClipboardEvent, Fragment, type ReactNode, Suspense, useId } from 'react';
import { ChunkFailureFallback } from '@/components/ChunkFailureFallback';
import { CloudPagePreview } from '@/editor/link-preview/CloudPagePreview';
import { isSafeNavigationUrl } from '@/editor/safe-navigation-url';
import { openExternalUrl } from '@/lib/external-link';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { asksForNewWindow } from '@/lib/link-hand-off';
import { cn } from '@/lib/utils';
import { commentTextContent } from './comment-rich-text';

const ChatCodeBlock = lazyWithPreload(async () => ({
  default: (await import('@/components/acp/AgentMarkdown')).AgentMarkdown,
}));

export function fencedCommentCode(code: string, language: unknown): string {
  const longestBacktickRun = Math.max(0, ...[...code.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
  const info = typeof language === 'string' && /^[\w#+.-]+$/.test(language) ? language : '';
  return `${fence}${info}\n${code}\n${fence}`;
}

function CommentCodeBlock({ code, language }: { code: string; language: unknown }) {
  const plain = (
    <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-1sm">
      <code>{code}</code>
    </pre>
  );
  return (
    <ChunkFailureFallback fallback={plain}>
      <Suspense fallback={plain}>
        <ChatCodeBlock text={fencedCommentCode(code, language)} />
      </Suspense>
    </ChunkFailureFallback>
  );
}

const isTask = (node: JSONContent) => typeof node.attrs?.checked === 'boolean';

function typedNumber(item: JSONContent, list?: JSONContent): number | undefined {
  const number = item.attrs?.sourceOrdinal ?? undefined;
  const others = list?.content?.map(({ attrs }) => attrs?.sourceOrdinal ?? undefined);
  return others?.some((other) => other !== number) ? number : undefined;
}

function TaskWords({ task, children }: { task: JSONContent; children: ReactNode }) {
  const { t } = useLingui();
  const wordsId = useId();
  const hasWords = Boolean(commentTextContent(task.content?.[0] ?? {}).trim());
  return (
    <p className="whitespace-pre-wrap">
      <input // oxlint-disable-line ok/no-raw-html-interactive-element -- shows a state and is no control; a copied list is a checklist in a page only with a native box in its line.
        type="checkbox"
        checked={task.attrs?.checked}
        readOnly
        aria-readonly
        tabIndex={-1}
        aria-label={hasWords ? undefined : t`Checkbox`}
        aria-labelledby={hasWords ? wordsId : undefined}
        className="pointer-events-none -ms-6 me-2.5 size-3.5 align-[-0.15em] accent-primary"
      />
      <span id={wordsId}>{children}</span>
    </p>
  );
}

function copyBoxOnlyWithItsTask({ currentTarget: task }: ClipboardEvent<HTMLLIElement>) {
  const selection = getSelection();
  const box = task.querySelector(':scope > p > input');
  if (selection?.rangeCount !== 1 || !box) return;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (!anchorNode || !focusNode) return;
  const marked = selection.getRangeAt(0).cloneRange();
  if (!task.contains(marked.commonAncestorContainer) || !marked.intersectsNode(box)) return;
  if (marked.toString() === task.textContent) marked.setStartBefore(task);
  else marked.setStartAfter(box);
  selection.removeAllRanges();
  selection.addRange(marked);
  setTimeout(() => selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset));
}

type ContentMark = NonNullable<JSONContent['marks']>[number];

function nonClickableHref(node: JSONContent): string | undefined {
  const href = node.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
  return typeof href === 'string' && !isSafeNavigationUrl(href) ? href : undefined;
}

export function CommentMarkdown({
  content,
  renderMention,
  previewPageLinks = false,
}: {
  previewPageLinks?: boolean;
  content: JSONContent;
  renderMention: (mark: ContentMark, label: string) => ReactNode;
}) {
  function render(node: JSONContent, parent?: JSONContent): ReactNode {
    if (node.type === 'text') {
      const text = node.text ?? '';
      const mention = node.marks?.find((mark) => mark.type.startsWith('comment'));
      let value: ReactNode = mention ? renderMention(mention, text) : text;
      for (const mark of node.marks ?? []) {
        if (mark.type === 'strong') value = <strong>{value}</strong>;
        else if (mark.type === 'emphasis') value = <em>{value}</em>;
        else if (mark.type === 'strike') value = <s>{value}</s>;
        else if (mark.type === 'code')
          value = (
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-1sm">{value}</code>
          );
        else if (
          mark.type === 'link' &&
          typeof mark.attrs?.href === 'string' &&
          isSafeNavigationUrl(mark.attrs.href)
        ) {
          const href = mark.attrs.href;
          const link = (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="wrap-anywhere font-medium text-primary underline underline-offset-2"
              onClick={(event) => {
                event.stopPropagation();
                event.preventDefault();
                openExternalUrl(href, { newWindow: asksForNewWindow(event) });
              }}
            >
              {value}
            </a>
          );
          value = previewPageLinks ? <CloudPagePreview href={href}>{link}</CloudPagePreview> : link;
        }
      }
      return value;
    }
    const occurrences = new Map<string, number>();
    const children = node.content?.map((child, index, siblings) => {
      const identity = JSON.stringify(child);
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      const href = nonClickableHref(child);
      let destination = '';
      if (href !== undefined && nonClickableHref(siblings[index + 1] ?? {}) !== href) {
        let start = index;
        while (start > 0 && nonClickableHref(siblings[start - 1]) === href) start -= 1;
        const label = siblings
          .slice(start, index + 1)
          .map(commentTextContent)
          .join('');
        if (label !== href) destination = ` (${href})`;
      }
      return (
        <Fragment key={`${identity}:${occurrence}`}>
          {render(child, node)}
          {destination}
        </Fragment>
      );
    });
    switch (node.type) {
      case 'doc':
        return <>{children}</>;
      case 'paragraph':
        return parent && isTask(parent) && parent.content?.[0] === node ? (
          <TaskWords task={parent}>{children}</TaskWords>
        ) : (
          <p className="whitespace-pre-wrap">{children}</p>
        );
      case 'hardBreak':
        return <br />;
      case 'blockquote':
        return (
          <blockquote className="border-muted-foreground/30 border-s-2 ps-3 text-muted-foreground">
            {children}
          </blockquote>
        );
      case 'list':
        return node.attrs?.ordered ? (
          <ol start={node.attrs.start} className="list-outside list-decimal space-y-1 ps-5">
            {children}
          </ol>
        ) : (
          <ul
            className={cn(
              'list-outside list-disc space-y-1',
              !node.content?.every(isTask) && 'ps-5',
            )}
          >
            {children}
          </ul>
        );
      case 'listItem':
        return (
          <li
            value={typedNumber(node, parent)}
            className={cn(isTask(node) && 'ps-6 [ul>&]:list-none')}
            onCopy={isTask(node) ? copyBoxOnlyWithItsTask : undefined}
          >
            {children}
          </li>
        );
      case 'codeBlock':
        return <CommentCodeBlock code={commentTextContent(node)} language={node.attrs?.language} />;
      default:
        return <>{children}</>;
    }
  }
  return render(content);
}
