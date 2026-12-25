import type { ServedCommentThread } from '@inkeep/openknowledge-core/comments-api';
import { waitFor } from '@testing-library/react';
import { expect } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { fadeLengths } from '../../../tests/foundation/scroll-fade.test-helper';

export function commentThreadsOn(place: { readonly documentId: string; readonly path: string }) {
  return (
    id: string,
    minute: number,
    bodies: readonly string[],
    overrides: Partial<Pick<ServedCommentThread, 'status' | 'target'>> = {},
  ): ServedCommentThread => {
    const createdBy = { id: 'principal-other', name: 'Pip', image: null, email: '' };
    const createdAt = new Date(minute * 60_000).toISOString();
    return {
      brainId: FIXTURE_BRAIN_ID,
      id,
      ...place,
      target: { kind: 'document' },
      visibility: 'shared',
      createdBy,
      actor: null,
      status: 'open',
      createdAt,
      updatedAt: null,
      passage: null,
      messages: bodies.map((body, index) => ({
        brainId: FIXTURE_BRAIN_ID,
        documentId: place.documentId,
        id: `${id}-message-${index}`,
        threadId: id,
        createdBy,
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body,
        createdAt,
        updatedAt: null,
      })),
      ...overrides,
    };
  };
}

export const onWords = (quote: string) => ({
  target: { kind: 'text', quote, prefix: null, suffix: null } as const,
});

export const fencedCode = (lines: readonly string[]) => ['```', ...lines, '```'].join('\n');

export function panelScroller(): Element {
  const body = document.querySelector('[data-comments-state] [data-slot="panel-body"]');
  if (body === null) throw new Error('The Comments panel is not on screen');
  return body;
}

export function codeBox(): Element {
  const box = document.querySelector('[data-streamdown="code-block-body"]');
  if (box === null) throw new Error('The comment shows no code');
  return box;
}

export const codeIsDrawn = () => waitFor(codeBox);

export const shownMatchHighlight = () => CSS.highlights.get('ok-find-comment-match-active');

export function shownCommentMatch() {
  const [range] = shownMatchHighlight() ?? [];
  const host = range?.startContainer.parentElement;
  const message = host?.closest('[data-comment-message-id]');
  if (range === undefined || !host || !message) return null;
  const before = document.createRange();
  before.setStart(message, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const text = document.createRange();
  text.setStart(range.startContainer, range.startOffset);
  text.setEnd(range.endContainer, range.endOffset);
  return {
    thread: host.closest('[data-comment-thread-card]')?.getAttribute('data-testid'),
    message: message.textContent,
    before: before.toString(),
    text: text.toString(),
  };
}

function boxInside(element: Element): DOMRect {
  const { left, top } = element.getBoundingClientRect();
  return new DOMRect(
    left + element.clientLeft,
    top + element.clientTop,
    element.clientWidth,
    element.clientHeight,
  );
}

function holds(outer: DOMRect, inner: DOMRect): boolean {
  return (
    inner.top >= outer.top &&
    inner.bottom <= outer.bottom &&
    inner.left >= outer.left &&
    inner.right <= outer.right
  );
}

export function matchAsRead() {
  const [match] = shownMatchHighlight() ?? [];
  if (match === undefined) return null;
  const range = document.createRange();
  range.setStart(match.startContainer, match.startOffset);
  range.setEnd(match.endContainer, match.endOffset);
  const words = range.getBoundingClientRect();
  const scroller = panelScroller();
  const clear = boxInside(scroller);
  const { top = 0, bottom = 0 } = fadeLengths(getComputedStyle(scroller).maskImage);
  clear.y += top;
  clear.height -= top + bottom;
  const inWindow = holds(new DOMRect(0, 0, innerWidth, innerHeight), words);
  const code = match.startContainer.parentElement?.closest('[data-streamdown="code-block-body"]');
  return {
    text: range.toString(),
    inView: words.width > 0 && words.height > 0 && inWindow && holds(clear, words),
    inCode: code ? holds(boxInside(code), words) : null,
  };
}

export const matchIsInView = () => matchAsRead()?.inView === true;

export async function panelAtRest(): Promise<void> {
  await document.fonts.ready;
  let before = '';
  await expect
    .poll(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const { scrollTop, scrollHeight } = panelScroller();
      const now = `${scrollTop} of ${scrollHeight}`;
      const still = now === before;
      before = now;
      return still;
    })
    .toBe(true);
}
