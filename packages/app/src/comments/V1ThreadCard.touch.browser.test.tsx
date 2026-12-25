import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { MIN_DOC_PANEL_WIDTH } from '@/lib/doc-panel-width-store';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));

import { CommentOutboxProvider } from './CommentOutboxStatus';
import { V1ThreadCard } from './V1ThreadCard';

const DOCUMENT_ID = 'doc_01m7p56r9wf3jtg6dpvx1et023';
const ME = { id: 'principal-me', name: '', image: null, email: '' };

function message(id: string, body: string, at: number) {
  return {
    brainId: FIXTURE_BRAIN_ID,
    documentId: DOCUMENT_ID,
    id,
    threadId: 'thread-1',
    createdBy: ME,
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body,
    createdAt: new Date(at).toISOString(),
    updatedAt: null,
  };
}

function renderCard(
  target: CommentThread['target'],
  active: boolean,
  anchorText = 'Selected passage',
) {
  const onStatus = vi.fn(async () => ({ kind: 'applied' as const }));
  const onAnchorSelect = vi.fn();
  const { container } = renderWithI18n(
    <CommentOutboxProvider>
      <V1ThreadCard
        thread={{
          brainId: FIXTURE_BRAIN_ID,
          id: 'thread-1',
          documentId: DOCUMENT_ID,
          target,
          visibility: 'private',
          createdBy: ME,
          actor: null,
          status: 'open',
          createdAt: new Date(1000).toISOString(),
          updatedAt: null,
          path: null,
          passage: null,
          messages: [
            message('message-root', 'Root message', 1000),
            message('message-reply', 'My reply', 2000),
          ],
        }}
        anchorState="attached"
        anchorText={target.kind === 'text' ? anchorText : null}
        principalId={ME.id}
        active={active}
        focused={false}
        cardRef={() => {}}
        onDeleteMessage={async () => ({ kind: 'applied' as const })}
        onStatus={onStatus}
        onAnchorSelect={onAnchorSelect}
        onDeleteThread={async () => ({ kind: 'applied' as const })}
      />
    </CommentOutboxProvider>,
  );
  container.style.width = `${MIN_DOC_PANEL_WIDTH}px`;
  return { onStatus, onAnchorSelect };
}

const PASSAGE: CommentThread['target'] = { kind: 'text', quote: null, prefix: null, suffix: null };

function shownAndTappable(element: Element): boolean {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (Number(getComputedStyle(node).opacity) < 1) return false;
  }
  const box = element.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return hit !== null && element.contains(hit);
}

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

beforeEach(() => {
  expect(matchMedia('(any-pointer: coarse)').matches).toBe(true);
});

afterEach(() => {
  cleanup();
});

test('on a touch screen the selected card shows its actions beside its quote, clear of the text', () => {
  renderCard(PASSAGE, true);

  const resolveButton = screen.getByRole('button', { name: 'Resolve' });
  const resolve = resolveButton.getBoundingClientRect();
  const quote = screen.getByText('“Selected passage”').getBoundingClientRect();
  expect(shownAndTappable(resolveButton)).toBe(true);
  expect(overlaps(resolve, quote)).toBe(false);
  expect(Math.abs(resolve.top - quote.top)).toBeLessThan(resolve.height);

  const [, replyEdit] = screen.getAllByRole('button', { name: 'Edit message' });
  const replyText = screen.getByText('My reply').getBoundingClientRect();
  expect(shownAndTappable(replyEdit)).toBe(true);
  expect(replyEdit.getBoundingClientRect().bottom).toBeLessThanOrEqual(replyText.top);
});

test('on a touch screen a selected page comment shows its actions above its message', () => {
  renderCard({ kind: 'document' }, true);

  const resolve = screen.getByRole('button', { name: 'Resolve' });
  const text = screen.getByText('Root message').getBoundingClientRect();
  expect(shownAndTappable(resolve)).toBe(true);
  expect(resolve.getBoundingClientRect().bottom).toBeLessThanOrEqual(text.top);
});

test('on a touch screen a card that is not selected keeps its actions out of sight until one takes keyboard focus', async () => {
  renderCard(PASSAGE, false);

  const resolve = screen.getByRole('button', { name: 'Resolve' });
  expect(shownAndTappable(resolve)).toBe(false);

  act(() => resolve.focus());

  await expect.poll(() => shownAndTappable(resolve)).toBe(true);
});

test('on a touch screen a tap on the end of a quote opens the passage and leaves the thread open', async () => {
  const { onStatus, onAnchorSelect } = renderCard(PASSAGE, false, 'Trim the long hedge '.repeat(8));
  const quote = screen.getByRole('button', { name: /Trim the long hedge/ }).getBoundingClientRect();
  const endOfFirstLine = browserPoint(quote.right - 12, quote.top + 12);

  await cdp().send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [endOfFirstLine],
  });
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  await expect.poll(() => onAnchorSelect.mock.calls.length).toBe(1);
  expect(onStatus).not.toHaveBeenCalled();
});
