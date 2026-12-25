import type { ServedCommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { isMacOS } from '@tiptap/core';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openPaneWindow } from '@/components/pane-window.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';

const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et073';
const TEXT = 'Ship the pricing page first. The pricing review is on Friday.';

const backToEditor = page.getByRole('button', { name: 'Back to editor', exact: true });
const cover = page.getByRole('region', { name: 'Document panel' }).filter({ has: backToEditor });
const bar = page.getByTestId('find-replace-bar');
const findInput = bar.getByRole('textbox', { name: 'Find', exact: true });
const status = bar.getByRole('status');

function commentThread(): ServedCommentThread {
  const createdBy = { id: 'principal-other', name: 'Pip', image: null, email: '' };
  const createdAt = new Date(1000).toISOString();
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'tiers',
    documentId: DOC_ID,
    path: 'note.md',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy,
    actor: null,
    status: 'open',
    createdAt,
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: DOC_ID,
        id: 'tiers-message',
        threadId: 'tiers',
        createdBy,
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Confirm the pricing tiers.',
        createdAt,
        updatedAt: null,
      },
    ],
  };
}

async function openCommentedPageInNarrowWindow() {
  await openPaneWindow({
    documentText: () => TEXT,
    answerRequest: (url) =>
      /^\/v1\/brains\/[^/]+\/comments$/.test(url.pathname)
        ? Response.json({ items: [commentThread()], nextCursor: null })
        : undefined,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(page.getByText(TEXT, { exact: true })).toBeVisible();
  const provider = window.__activeProvider;
  if (!provider) throw new Error('The window shows no page');
  provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, DOC_ID);
  await page.viewport(600, 760);
}

async function openFind() {
  await userEvent.keyboard(isMacOS() ? '{Meta>}f{/Meta}' : '{Control>}f{/Control}');
  await expect.element(findInput).toHaveFocus();
}

function markedText(highlight: string): string[] {
  return [...(CSS.highlights.get(highlight) ?? [])].map(
    ({ startContainer, startOffset, endOffset }) =>
      (startContainer.textContent ?? '').slice(startOffset, endOffset),
  );
}

async function expectPageMatchInView() {
  await expect
    .poll(() => document.querySelector('.ok-find-match-active'))
    .toHaveTextContent('pricing');
  await expect.poll(() => document.querySelector('.ok-find-match-active')).toBeInViewport();
}

async function focusReturnHasRun() {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

test('in a narrow window Find covers the page only for a comment match, and focus stays where it can be used', async () => {
  await openCommentedPageInNarrowWindow();
  await page.getByRole('button', { name: /^Show panel/ }).click();
  await expect.element(cover).toBeVisible();

  await openFind();
  await userEvent.fill(findInput, 'pricing');
  await expect.element(status).toHaveTextContent('1 / 3');
  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('2 / 3');
  await expect
    .element(cover, { message: 'a page match closes the cover the panel button opened' })
    .not.toBeInTheDocument();
  await focusReturnHasRun();
  await expect.element(findInput).toHaveFocus();

  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('3 / 3 in a comment');
  await expect.element(cover.getByTestId('comment-thread-tiers')).toBeVisible();
  await expect.element(cover.getByTestId('find-replace-bar')).toBeVisible();
  await expect.poll(() => markedText('ok-find-comment-match-active')).toEqual(['pricing']);
  await focusReturnHasRun();
  await expect.element(findInput).toHaveFocus();

  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('1 / 3');
  await expect
    .element(cover, { message: 'a page match closes the cover that Find opened' })
    .not.toBeInTheDocument();
  await expectPageMatchInView();
  await focusReturnHasRun();
  await expect.element(findInput).toHaveFocus();

  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  await expect.element(status).toHaveTextContent('3 / 3 in a comment');
  await expect.element(cover).toBeVisible();
  await bar.getByRole('button', { name: 'Show replace', exact: true }).click();
  await userEvent.fill(bar.getByRole('textbox', { name: 'Replace', exact: true }), 'cost');
  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('1 / 3');
  await expect
    .element(cover, { message: 'Replace moved on to a page match, so the page is uncovered' })
    .not.toBeInTheDocument();
  await expectPageMatchInView();
  await expect.element(page.getByText(TEXT, { exact: true })).toBeVisible();
  await bar.getByRole('button', { name: 'Replace current match', exact: true }).click();
  await expect.element(status).toHaveTextContent('1 / 2');
  await expect
    .element(page.getByText('Ship the cost page first. The pricing review is on Friday.'))
    .toBeVisible();

  await bar.getByRole('button', { name: 'Replace all matches', exact: true }).click();
  await expect.element(status).toHaveTextContent('1 / 1 in a comment');
  await expect
    .element(page.getByText('Ship the cost page first. The cost review is on Friday.'))
    .toBeVisible();
  await focusReturnHasRun();
  expect(cover.query(), 'Replace all opened the cover for a comment nobody stepped to').toBeNull();

  await findInput.click();
  await userEvent.keyboard('{Enter}');
  await expect.element(cover).toBeVisible();
  const search = page
    .getByRole('banner')
    .getByRole('button', { name: 'Search brain', exact: true });
  search.element().focus();
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await focusReturnHasRun();
  await expect
    .element(search, { message: 'Escape outside the find box leaves focus where it was' })
    .toHaveFocus();

  await openFind();
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  await expect
    .element(backToEditor, { message: 'Escape in the find box moves focus to the way back' })
    .toHaveFocus();
});
