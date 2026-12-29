import type { ServedCommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { isMacOS } from '@tiptap/core';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openPaneWindow } from '@/components/pane-window.test-helper';
import {
  codeIsDrawn,
  commentThreadsOn,
  fencedCode,
  matchAsRead,
  onWords,
  panelAtRest,
  panelScroller,
  shownCommentMatch,
} from './comment-match.test-helper';
import { isTinted, markedElements } from './highlight-tint.test-helper';

const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et073';
const commentThread = commentThreadsOn({ documentId: DOC_ID, path: 'note.md' });
const TEXT = 'Ship the pricing page first. The pricing review is on Friday.';

const backToEditor = page.getByRole('button', { name: 'Back to editor', exact: true });
const cover = page.getByRole('region', { name: 'Document panel' }).filter({ has: backToEditor });
const bar = page.getByTestId('find-replace-bar');
const findInput = bar.getByRole('textbox', { name: 'Find', exact: true });
const status = bar.getByRole('status');

async function openCommentedPage(
  text: string,
  threads: readonly ServedCommentThread[],
  viewport?: { width: number; height: number },
) {
  await openPaneWindow({
    viewport,
    documentText: () => text,
    answerRequest: (url) =>
      /^\/v1\/brains\/[^/]+\/comments$/.test(url.pathname)
        ? Response.json({ items: threads, nextCursor: null })
        : undefined,
  });
  window.location.hash = '#/note.md';
  await expect.element(page.getByRole('textbox', { name: 'Page content' })).toBeVisible();
  const provider = window.__activeProvider;
  if (!provider) throw new Error('The window shows no page');
  provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, DOC_ID);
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
  await openCommentedPage(TEXT, [commentThread('tiers', 1, ['Confirm the pricing tiers.'])]);
  await expect.element(page.getByText(TEXT, { exact: true })).toBeVisible();
  await page.viewport(600, 760);
  await page.getByRole('button', { name: /^Show panel/ }).click();
  await expect.element(cover).toBeVisible();

  await openFind();
  await userEvent.fill(findInput, 'pricing');
  await expect.element(status).toHaveTextContent('1 / 3');
  await expect.element(cover, { message: 'typing leaves the cover open' }).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await expect
    .element(cover, { message: 'a page match closes the cover the panel button opened' })
    .not.toBeInTheDocument();
  await expect
    .element(status, { message: 'the first match, which the cover hid, is not passed over' })
    .toHaveTextContent('1 / 3');
  await focusReturnHasRun();
  await expect.element(findInput).toHaveFocus();

  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('2 / 3');
  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('3 / 3 in a comment');
  await expect.element(cover.getByTestId('comment-thread-tiers')).toBeVisible();
  await expect.element(cover.getByTestId('find-replace-bar')).toBeVisible();
  await expect.poll(() => markedText('ok-find-comment-match-active')).toEqual(['pricing']);
  for (const mark of markedElements('ok-find-comment-match-active'))
    expect(isTinted(mark, 'ok-find-comment-match-active')).toBe(true);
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

const next = bar.getByRole('button', { name: 'Next match' });
const previous = bar.getByRole('button', { name: 'Previous match' });
const DETAIL = 'The sample records a folded sheet and a numbered square. ';
const LONG_NOTE = DETAIL.repeat(12);
const NOTES = Array.from({ length: 9 }, (_, index) => `Passage ${index}.`);

async function expectMatchAtRest(threadId: string, before: string, text = 'needle') {
  await expect
    .poll(shownCommentMatch)
    .toMatchObject({ thread: `comment-thread-${threadId}`, text, before });
  await expect.poll(matchAsRead).toEqual({ text, inView: true, inCode: null });
  await panelAtRest();
  expect(matchAsRead(), `${before}${text}, at rest`).toEqual({
    text,
    inView: true,
    inCode: null,
  });
}

test('Next opens the closed panel on a phrase among lost comments and keeps it in view as code above it is drawn, does so again after it was closed, and Previous leads back to the page', async () => {
  const replies = Array.from({ length: 9 }, () => DETAIL.repeat(6));
  const tallCode = fencedCode(Array.from({ length: 60 }, (_, index) => `line ${index + 1}`));
  const phrase = 'indigo needle';
  const lostComments = [
    commentThread('older', 1, [`Short control ${phrase}.`, ...replies], onWords('Earlier note')),
    commentThread(
      'target',
      2,
      [tallCode, `Review ${phrase} and ${phrase}.`, ...replies],
      onWords('Review here'),
    ),
    ...NOTES.map((note, index) =>
      commentThread(`note-${index}`, 3 + index, [LONG_NOTE], onWords(note)),
    ),
  ];
  await openCommentedPage(`Search for an ${phrase} here.\n\n${NOTES.join('\n\n')}`, lostComments, {
    width: 1280,
    height: 500,
  });
  const toggle = document.querySelector('[data-doc-panel-toggle]');
  if (!(toggle instanceof HTMLElement)) throw new Error('the window has no panel button');
  const panelIs = (open: boolean) =>
    expect.element(toggle).toHaveAttribute('aria-expanded', String(open));
  if (toggle.getAttribute('aria-expanded') === 'true') await userEvent.click(toggle);
  await panelIs(false);
  await openFind();
  await userEvent.fill(findInput, phrase);
  await expect.element(status).toHaveTextContent('1 / 4');

  for (const opening of ['first', 'second']) {
    await next.click();
    await expect
      .element(status, { message: `${opening} opening` })
      .toHaveTextContent('2 / 4 in a comment');
    await panelIs(true);
    await expect
      .element(
        page.getByRole('region', { name: 'Context lost' }).getByTestId('comment-thread-target'),
      )
      .toBeInTheDocument();
    await codeIsDrawn();
    await expectMatchAtRest('target', 'Review ', phrase);
    if (opening === 'second') break;

    await next.click();
    await expect.element(status).toHaveTextContent('3 / 4 in a comment');
    await expectMatchAtRest('target', `Review ${phrase} and `, phrase);
    await next.click();
    await expect.element(status).toHaveTextContent('4 / 4 in a comment');
    await expectMatchAtRest('older', 'Short control ', phrase);
    for (const at of ['3 / 4 in a comment', '2 / 4 in a comment', '1 / 4']) {
      await previous.click();
      await expect.element(status).toHaveTextContent(at);
    }
    await expect.poll(shownCommentMatch).toBeNull();
    await userEvent.click(toggle);
    await panelIs(false);
  }

  await userEvent.click(toggle);
  await panelIs(false);
  await userEvent.fill(findInput, 'folded sheet');
  const first = /^1 \/ \d+ in a comment$/;
  for (const search of ['first', 'again']) {
    await expect.element(status, { message: search }).toMatchTextContent(first);
    await panelIs(false);
    await next.click();
    await panelIs(true);
    await expectMatchAtRest('note-8', 'The sample records a ', 'folded sheet');
    await expect.element(status, { message: search }).toMatchTextContent(first);
    if (search === 'again') break;
    await userEvent.click(toggle);
    await panelIs(false);
    await userEvent.fill(findInput, phrase);
    await expect.element(status).toHaveTextContent('1 / 4');
    await userEvent.fill(findInput, 'folded sheet');
  }

  await userEvent.click(toggle);
  await panelIs(false);
  await userEvent.fill(findInput, phrase);
  await expect.element(status).toHaveTextContent('1 / 4');
  await bar.getByRole('button', { name: 'Show replace', exact: true }).click();
  await bar.getByRole('button', { name: 'Replace all matches', exact: true }).click();
  await expect.element(status).toHaveTextContent('1 / 3 in a comment');
  await panelIs(false);
  await next.click();
  await panelIs(true);
  await expectMatchAtRest('target', 'Review ', phrase);
  await expect.element(status).toHaveTextContent('1 / 3 in a comment');
});

test('in a window that was always narrow Next shows another comment match each time the cover opens again', async () => {
  await openCommentedPage(
    `A needle here.\n\n${NOTES.join('\n\n')}`,
    [
      commentThread('oldest', 1, ['The oldest needle.']),
      ...NOTES.map((_, index) => commentThread(`note-${index}`, 2 + index, [LONG_NOTE])),
      commentThread('newest', 20, ['The newest needle.']),
    ],
    { width: 600, height: 760 },
  );
  await openFind();
  await userEvent.fill(findInput, 'needle');
  await expect.element(status).toHaveTextContent('1 / 3');

  const nextInCover = async (at: string, threadId: string, before: string) => {
    await userEvent.keyboard('{Enter}');
    await expect.element(status).toHaveTextContent(at);
    await expect.element(cover.getByTestId(`comment-thread-${threadId}`)).toBeVisible();
    await expectMatchAtRest(threadId, before);
    return panelScroller().scrollTop;
  };
  const newestAt = await nextInCover('2 / 3 in a comment', 'newest', 'The newest ');
  const oldestAt = await nextInCover('3 / 3 in a comment', 'oldest', 'The oldest ');
  expect(oldestAt - newestAt).toBeGreaterThan(760);
  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('1 / 3');
  await expect.element(cover).not.toBeInTheDocument();

  await nextInCover('2 / 3 in a comment', 'newest', 'The newest ');
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  await expect.element(status).toHaveTextContent('1 / 3');
  await expect.element(cover).not.toBeInTheDocument();
  await bar.getByRole('button', { name: 'Show replace', exact: true }).click();
  await bar.getByRole('button', { name: 'Replace current match', exact: true }).click();
  await expect.element(status).toHaveTextContent('1 / 2 in a comment');
  await expect.element(cover).not.toBeInTheDocument();
  await findInput.click();
  await nextInCover('1 / 2 in a comment', 'newest', 'The newest ');
});
