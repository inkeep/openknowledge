import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent } from '@testing-library/react';
import { Editor, type EditorOptions, isMacOS } from '@tiptap/core';
import { useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { setCommentsAvailable } from '@/comments/provider';
import { emitOpenThread, requestThreadCardFocus } from '@/comments/thread-bus';
import { V1CommentsPanel } from '@/comments/V1CommentsPanel';
import { listCommentThreads } from '@/comments/v1-client';
import { ListWidget } from '@/components/PropertyWidgets';
import { registerDiagramFind, registerEditor, unregisterEditor } from '@/editor/active-editor';
import { setEditorDocument } from '@/editor/extensions/doc-context';
import { sharedExtensions } from '@/editor/extensions/shared';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  applyRemoteChange,
  buildSeededPatternDProvider,
  fakeClipboard,
} from '@/editor/pattern-d-provider.test-helper';
import { buildPatternDConstructorOptions } from '@/editor/TiptapEditor';
import { switchBrainScope } from '@/lib/brain-scope';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { replaceRawBody } from '../../../../server/src/bridge-intake.ts';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  codeBox,
  codeIsDrawn,
  commentThreadsOn,
  fencedCode,
  matchAsRead,
  matchIsInView,
  onWords,
  panelAtRest,
  panelScroller,
  shownCommentMatch,
  shownMatchHighlight,
} from './comment-match.test-helper';
import { FindReplaceController } from './FindReplaceController';

vi.mock(import('@/comments/v1-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  listCommentThreads: vi.fn(),
}));

const DOC_NAME = 'notes/find-composition';
const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et073';
const commentThread = commentThreadsOn({ documentId: DOC_ID, path: `${DOC_NAME}.md` });
const FIND_SHORTCUT = isMacOS() ? '{Meta>}f{/Meta}' : '{Control>}f{/Control}';

function openPage(page: string | Partial<EditorOptions>): Editor {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor(
    typeof page === 'string'
      ? { element: null, extensions: sharedExtensions, content: page }
      : page,
  );
  editor.mount(host);
  registerEditor(DOC_NAME, editor);
  onTestFinished(() => {
    cleanup();
    unregisterEditor(DOC_NAME, editor);
    editor.destroy();
    host.remove();
  });
  return editor;
}

test('Find waits for the standalone canvas instead of retaining a Markdown bar', async () => {
  openPage('<p>Map</p>');
  const view = renderWithI18n(<FindReplaceController activePath={DOC_NAME} isSourceMode={false} />);
  const bar = page.getByTestId('find-replace-bar');
  await userEvent.keyboard(FIND_SHORTCUT);
  await expect.element(bar).toBeVisible();
  view.rerender(<FindReplaceController activePath="routes.mmd" isSourceMode={false} />);
  await expect.element(bar).not.toBeInTheDocument();
  await userEvent.keyboard(FIND_SHORTCUT);
  expect(bar.query()).toBeNull();
  const open = vi.fn();
  const off = registerDiagramFind('routes.mmd', open);
  onTestFinished(off);
  await expect.poll(() => open.mock.calls.length).toBe(1);
  expect(bar.query()).toBeNull();
  await userEvent.keyboard(isMacOS() ? '{Meta>}{Alt>}f{/Alt}{/Meta}' : '{Control>}h{/Control}');
  expect(open).toHaveBeenCalledTimes(1);
});

test('a Markdown page named routes.mmd.md keeps page Find while the editor loads', async () => {
  setPageListCache({
    pages: new Set(['routes.mmd']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    pageTitles: new Map(),
    pageExtensions: new Map([['routes.mmd', '.md']]),
  });
  onTestFinished(__resetPageListCacheForTests);
  renderWithI18n(<FindReplaceController activePath="routes.mmd" isSourceMode={false} />);
  onTestFinished(cleanup);
  await userEvent.keyboard(FIND_SHORTCUT);
  await expect.element(page.getByTestId('find-replace-bar')).toBeVisible();
});

test('Escape cancels Find even if the standalone diagram is still loading', async () => {
  renderWithI18n(<FindReplaceController activePath="routes.mmd" isSourceMode={false} />);
  onTestFinished(cleanup);
  await userEvent.keyboard(FIND_SHORTCUT);
  await userEvent.keyboard('{Escape}');
  const open = vi.fn();
  act(() => {
    onTestFinished(registerDiagramFind('routes.mmd', open));
  });
  expect(open).not.toHaveBeenCalled();
  await userEvent.keyboard(FIND_SHORTCUT);
  expect(open).toHaveBeenCalledOnce();
});

test('Find uncovers a standalone diagram before moving focus', async () => {
  const open = vi.fn();
  const off = registerDiagramFind('routes.mmd', open);
  onTestFinished(off);
  const cover = { host: document.createElement('div'), onPageMatch: vi.fn(), onFindClose: vi.fn() };
  const view = renderWithI18n(
    <FindReplaceController activePath="routes.mmd" isSourceMode={false} cover={cover} />,
  );
  onTestFinished(cleanup);
  await userEvent.keyboard(FIND_SHORTCUT);
  expect(cover.onPageMatch).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  view.rerender(<FindReplaceController activePath="routes.mmd" isSourceMode={false} />);
  expect(open).toHaveBeenCalledOnce();
});

function openPageWithListProperty() {
  openPage('<p>Body</p>');
  const commits: string[][] = [];
  renderWithI18n(
    <>
      <FindReplaceController activePath={DOC_NAME} isSourceMode={false} />
      <ListWidget keyName="aliases" value={[]} onCommit={(next) => commits.push(next)} />
    </>,
  );
  return {
    commits,
    find: page.getByTestId('find-replace-bar'),
    findInput: page.getByRole('textbox', { name: 'Find', exact: true }),
    listInput: page.getByRole('textbox', { name: 'aliases value' }),
  };
}

test('Escape that belongs to an input method leaves Find open and the property draft unsaved', async () => {
  const { commits, find, findInput, listInput } = openPageWithListProperty();
  await userEvent.click(listInput);
  await userEvent.keyboard(FIND_SHORTCUT);
  await expect.element(findInput).toHaveFocus();
  await userEvent.fill(listInput, 'メモ');
  await expect.element(listInput).toHaveFocus();

  fireEvent.keyDown(listInput.element(), { key: 'Escape', isComposing: true });

  expect(find.query()).not.toBeNull();
  await expect.element(listInput).toHaveValue('メモ');
  expect(listInput.element()).toHaveFocus();

  await userEvent.keyboard('{Escape}');
  await expect.element(listInput).toHaveValue('');
  await expect.element(find).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(find).not.toBeInTheDocument();
  expect(commits).toEqual([]);
});

async function findInCommentedPage(
  content: string | Partial<EditorOptions>,
  threads: readonly CommentThread[],
  query: string,
  panel: { width?: number; height: number } = { height: 120 },
) {
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3302');
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  vi.mocked(listCommentThreads).mockResolvedValue({ ok: true, value: threads });
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:10001',
    name: 'Notes',
    folder: null,
  });
  setCommentsAvailable(true);
  onTestFinished(() => {
    setCommentsAvailable(false);
    switchBrainScope({ brainPath: null });
  });
  const pageDocument = new Y.Doc();
  pageDocument.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, DOC_ID);
  const editor = openPage(content);
  setEditorDocument(editor, pageDocument);
  renderWithI18n(
    <>
      <FindReplaceController activePath={DOC_NAME} isSourceMode={false} />
      <div style={panel}>
        <V1CommentsPanel
          docId={DOC_ID}
          documentPath={DOC_NAME}
          editor={editor}
          principalId="principal-me"
        />
      </div>
    </>,
  );
  await userEvent.keyboard(FIND_SHORTCUT);
  const bar = page.getByTestId('find-replace-bar');
  const findInput = bar.getByRole('textbox', { name: 'Find', exact: true });
  await expect.element(findInput).toHaveFocus();
  await userEvent.fill(findInput, query);
  return {
    editor,
    bar,
    findInput,
    status: bar.getByRole('status'),
    next: bar.getByRole('button', { name: 'Next match' }),
    previous: bar.getByRole('button', { name: 'Previous match' }),
    listThreads(now: readonly CommentThread[]) {
      vi.mocked(listCommentThreads).mockResolvedValue({ ok: true, value: now });
      act(() => emitDocumentsChanged(['comments']));
    },
  };
}

const activePageMatches = () =>
  [...document.querySelectorAll('.ok-find-match-active')].map((match) => match.textContent);

test('Find walks the comments in the order the panel lists them, past resolved ones, and marks each match', async () => {
  const { bar, findInput, status } = await findInCommentedPage(
    '<p>Two needles sit here.</p>',
    [
      commentThread('older', 1, ['Check the needle\n\nhaystack next']),
      commentThread('newer', 2, ['İstanbul Needle!', 'İki needle, one more needle']),
      commentThread('closed', 3, ['A resolved needle.'], { status: 'resolved' }),
    ],
    'needle',
  );
  await expect.element(status).toHaveTextContent('1 / 5');
  expect(
    [...panelScroller().querySelectorAll('[data-comment-thread-card]')].map((card) =>
      card.getAttribute('data-testid'),
    ),
  ).toEqual(['comment-thread-newer', 'comment-thread-older']);
  expect(activePageMatches()).toEqual(['needle']);

  const newer = 'comment-thread-newer';
  const reply = 'İki needle, one more needle';
  const inOlder = {
    thread: 'comment-thread-older',
    message: 'Check the needlehaystack next',
    before: 'Check the ',
    text: 'needle',
  };
  for (const [index, match] of [
    { thread: newer, message: 'İstanbul Needle!', before: 'İstanbul ', text: 'Needle' },
    { thread: newer, message: reply, before: 'İki ', text: 'needle' },
    { thread: newer, message: reply, before: 'İki needle, one more ', text: 'needle' },
    inOlder,
  ].entries()) {
    await userEvent.keyboard('{Enter}');
    await expect.element(status).toHaveTextContent(`${index + 2} / 5 in a comment`);
    await expect.poll(shownCommentMatch).toEqual(match);
    await expect.poll(matchIsInView).toBe(true);
    expect(activePageMatches()).toEqual([]);
  }

  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('1 / 5');
  await expect.poll(shownCommentMatch).toBeNull();
  expect(activePageMatches()).toEqual(['needle']);
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  await expect.element(status).toHaveTextContent('5 / 5 in a comment');

  await bar.getByRole('button', { name: 'Whole word' }).click();
  await expect.element(status).toHaveTextContent('4 / 4 in a comment');
  await expect
    .poll(shownCommentMatch, { message: 'a word that ends a paragraph is a whole word' })
    .toEqual(inOlder);
  await findInput.click();
  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('1 / 4 in a comment');
});

const TWO_COMMENTS = [
  commentThread('target', 1, ['The needle is in the oldest comment.']),
  commentThread('filler', 2, ['Another comment.']),
];

async function readerScrollsToTheTop(how: string): Promise<void> {
  const panel = panelScroller();
  if (how === 'wheel') {
    await userEvent.wheel(panel, { delta: { y: -100_000 } });
  } else {
    if (how === 'click') await page.getByRole('heading', { name: 'Comments' }).click();
    else await userEvent.keyboard('{Shift}');
    panel.scrollTop = 0;
  }
  await expect.poll(() => panel.scrollTop).toBe(0);
  expect(matchIsInView()).toBe(false);
}

const twoFrames = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

async function untilPaintedAgain(change: () => unknown): Promise<void> {
  const before = shownMatchHighlight();
  await change();
  await expect
    .poll(() => {
      const now = shownMatchHighlight();
      return now !== undefined && now !== before;
    })
    .toBe(true);
  await twoFrames();
}

async function untilFindHasReadTheReply(): Promise<void> {
  await expect
    .poll(() => CSS.highlights.get('ok-find-comment-match')?.size, {
      message: 'the match in the reply is marked too',
    })
    .toBe(1);
  await twoFrames();
}

test.each(['wheel', 'click', 'key press'])(
  'once the reader moved the Comments panel by %s, a page edit and a reply that also matches leave it there, and Enter goes on to the next match',
  async (how) => {
    const { editor, findInput, status, listThreads } = await findInCommentedPage(
      '<p>Body</p>',
      TWO_COMMENTS,
      'needle',
    );
    const [target, filler] = TWO_COMMENTS;
    await expect.element(status).toHaveTextContent('1 / 1 in a comment');
    await expect.poll(matchIsInView).toBe(true);
    await readerScrollsToTheTop(how);

    await untilPaintedAgain(() => editor.commands.insertContentAt(1, 'Edited '));
    expect(panelScroller().scrollTop, 'after the edit').toBe(0);

    await untilPaintedAgain(() =>
      listThreads([
        commentThread('target', 1, [target.messages[0].body, 'A late needle.']),
        filler,
      ]),
    );
    expect(panelScroller().scrollTop, 'as the reply is drawn').toBe(0);
    await untilFindHasReadTheReply();
    await expect.element(status).toHaveTextContent('1 / 2 in a comment');
    expect(panelScroller().scrollTop, 'once Find has read the reply').toBe(0);

    if (how === 'click') await findInput.click();
    await userEvent.keyboard('{Enter}');
    await expect.element(status).toHaveTextContent('2 / 2 in a comment');
    await expect.poll(shownCommentMatch).toMatchObject({ before: 'A late ', text: 'needle' });
    await expect.poll(matchIsInView).toBe(true);
  },
);

test('the page stays where the reader scrolled it when a reply arrives after Find has shown a match, and Enter goes on to the next', async () => {
  const lines = Array.from(
    { length: 160 },
    (_, index) => `<p>Line ${index}${index === 40 || index === 60 ? ' needle' : ''}</p>`,
  );
  const { status, listThreads } = await findInCommentedPage(lines.join(''), TWO_COMMENTS, 'needle');
  await expect.element(status).toHaveTextContent('1 / 3');
  await expect.element(page.getByText('Line 40 needle')).toBeInViewport({ ratio: 1 });
  window.scrollTo(0, 0);

  const [target, filler] = TWO_COMMENTS;
  listThreads([commentThread('target', 1, [target.messages[0].body, 'A late needle.']), filler]);
  await expect.element(status).toHaveTextContent('1 / 4');
  expect(window.scrollY).toBe(0);

  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('2 / 4');
  await expect.element(page.getByText('Line 60 needle')).toBeInViewport({ ratio: 1 });
});

test('the comment a link asks for stays in view when a reply arrives while Find shows another match', async () => {
  const { listThreads } = await findInCommentedPage('<p>Body</p>', TWO_COMMENTS, 'needle');
  await expect.poll(matchIsInView).toBe(true);
  const linked = page.getByTestId('comment-thread-filler');
  await expect.element(linked).not.toBeInViewport();
  onTestFinished(() => act(() => emitOpenThread(null)));

  act(() => {
    requestThreadCardFocus('filler');
    emitOpenThread('filler');
  });
  await expect.element(linked).toHaveFocus();
  await expect.element(linked).toBeInViewport();
  const [target, filler] = TWO_COMMENTS;
  await untilPaintedAgain(() =>
    listThreads([commentThread('target', 1, [target.messages[0].body, 'A late needle.']), filler]),
  );
  await expect.element(page.getByText('A late needle.')).toBeInTheDocument();
  await expect.element(linked, { message: 'as the reply is drawn' }).toBeInViewport();

  await untilFindHasReadTheReply();
  await expect.element(linked, { message: 'once Find has read the reply' }).toBeInViewport();
});

const TALL_CODE = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`);
const SIDE_PANEL = { width: 340, height: 500 };
const LONG_TEXT = 'A folded sheet and a numbered square. '.repeat(100);

test.each([
  {
    where: 'at both ends of a wide line of code',
    bodies: [fencedCode([`needle ${'a'.repeat(170)} Needle`])],
    matches: ['needle', 'Needle'],
    inCode: true,
    cannotShowAllAtOnce: () => codeBox().scrollWidth > codeBox().clientWidth,
  },
  {
    where: 'in the last line of tall code',
    bodies: [fencedCode([...TALL_CODE, 'Needle'])],
    matches: ['Needle'],
    inCode: true,
    cannotShowAllAtOnce: () => codeBox().scrollHeight > codeBox().clientHeight,
  },
  {
    where: 'at both ends of a long paragraph and beside it',
    bodies: [`needle ${LONG_TEXT}needle`, 'Short needle.'],
    matches: ['needle', 'needle', 'needle'],
    inCode: null,
    cannotShowAllAtOnce: () => panelScroller().scrollHeight > 2 * panelScroller().clientHeight,
  },
])(
  'Next and Previous bring a match into clear view $where',
  async ({ bodies, matches, inCode, cannotShowAllAtOnce }) => {
    const { status, next, previous } = await findInCommentedPage(
      '<p>One needle on the page.</p>',
      [commentThread('talk', 1, bodies)],
      'needle',
      SIDE_PANEL,
    );
    if (inCode) await codeIsDrawn();
    const total = matches.length + 1;
    await expect.element(status).toHaveTextContent(`1 / ${total}`);
    const forward = matches.map((text, index) => ({ button: next, at: index + 2, text }));
    const back = forward.slice(0, -1).map((step) => ({ ...step, button: previous }));
    for (const { button, at, text } of [...forward, ...back.reverse()]) {
      await button.click();
      await expect.element(status).toHaveTextContent(`${at} / ${total} in a comment`);
      await expect.poll(matchAsRead).toEqual({ text, inView: true, inCode });
      await panelAtRest();
      expect(matchAsRead(), `result ${at}`).toEqual({ text, inView: true, inCode });
    }
    expect(cannotShowAllAtOnce()).toBe(true);
  },
);

test.each([
  {
    scrolled: 'the panel',
    scroller: panelScroller,
    body: 'The needle is in the oldest comment.',
    panel: { height: 120 },
  },
  {
    scrolled: 'tall code',
    scroller: codeBox,
    body: fencedCode([...TALL_CODE, 'Needle']),
    panel: SIDE_PANEL,
  },
])(
  "somebody else's edit that takes the commented words away moves the matched comment to Context lost, still marked, and leaves $scrolled where the reader scrolled it",
  async ({ scroller, body, panel }) => {
    const shared = buildSeededPatternDProvider('find', (doc) =>
      replaceRawBody(doc, 'Target passage.\n\nFiller line.\n'),
    );
    onTestFinished(shared.cleanup);
    const { findInput, status } = await findInCommentedPage(
      buildPatternDConstructorOptions({
        provider: shared.provider,
        clipboard: fakeClipboard,
        ctorStart: 0,
      }),
      [
        commentThread('target', 1, [body], onWords('Target passage')),
        commentThread('filler', 2, ['Another comment.'], onWords('Filler line')),
      ],
      'needle',
      panel,
    );
    await expect.element(status).toHaveTextContent('1 / 1 in a comment');
    if (scroller === codeBox) await codeIsDrawn();
    const shown = async () => {
      await expect.poll(() => matchAsRead()?.inView).toBe(true);
      await expect.poll(() => matchAsRead()?.inCode).not.toBe(false);
      await panelAtRest();
    };
    await shown();
    const lost = page.getByRole('region', { name: 'Context lost' });
    expect(lost.query()).toBeNull();
    await userEvent.wheel(scroller(), { delta: { y: -100_000 } });
    await expect.poll(() => scroller().scrollTop).toBe(0);
    const outOfView = () => !matchAsRead()?.inView || matchAsRead()?.inCode === false;
    expect(outOfView()).toBe(true);

    applyRemoteChange(shared.ydoc, (theirs) =>
      replaceRawBody(theirs, 'Removed.\n\nFiller line.\n'),
    );
    await expect.element(lost.getByTestId('comment-thread-target')).toBeInTheDocument();
    await expect
      .poll(shownCommentMatch)
      .toMatchObject({ thread: 'comment-thread-target', text: expect.stringMatching(/^needle$/i) });
    await panelAtRest();
    expect(scroller().scrollTop).toBe(0);
    expect(outOfView()).toBe(true);

    await expect.element(findInput).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(status).toHaveTextContent('1 / 1 in a comment');
    await shown();
  },
);

function FindOverAPanel() {
  const [covered, setCovered] = useState(true);
  const [host, setHost] = useState<HTMLElement | null>(null);
  return (
    <>
      <FindReplaceController
        activePath={DOC_NAME}
        isSourceMode={false}
        cover={
          covered && host !== null
            ? { host, onPageMatch: () => setCovered(false), onFindClose: () => {} }
            : null
        }
      />
      {covered && <section aria-label="Panel over the page" ref={setHost} />}
    </>
  );
}

async function openReplace(query: string) {
  const bar = page.getByTestId('find-replace-bar');
  const find = bar.getByRole('textbox', { name: 'Find', exact: true });
  await userEvent.keyboard(FIND_SHORTCUT);
  await expect.element(find).toHaveFocus();
  await userEvent.fill(find, query);
  await userEvent.click(bar.getByRole('button', { name: 'Show replace', exact: true }));
  await userEvent.fill(bar.getByRole('textbox', { name: 'Replace', exact: true }), 'pin');
  return { bar, find, status: bar.getByRole('status') };
}

async function openReplaceOverAPanel(query: string) {
  renderWithI18n(<FindOverAPanel />);
  const panel = page.getByRole('region', { name: 'Panel over the page' });
  const { bar, find } = await openReplace(query);
  await expect.element(panel).toContainElement(bar.element() as HTMLElement);
  return { panel, bar, find };
}

test.each(['Replace current match', 'Replace all matches'])(
  '%s on the last match hands focus to the Find box',
  async (name) => {
    openPage('<p>One needle here.</p>');
    renderWithI18n(<FindReplaceController activePath={DOC_NAME} isSourceMode={false} />);
    const { bar, find, status } = await openReplace('needle');
    await expect.element(status).toHaveTextContent('1 / 1');

    await userEvent.click(bar.getByRole('button', { name, exact: true }));

    await expect.element(status).toHaveTextContent('No results');
    await expect.element(find).toHaveFocus();
  },
);

test('words copied on the page are found and put in as the page shows them', async () => {
  const editor = openPage('<p>One needle, <strong>noon</strong> and <mark>June</mark>.</p>');
  renderWithI18n(<FindReplaceController activePath={DOC_NAME} isSourceMode={false} />);
  const { bar, find, status } = await openReplace('needle');
  const paste = (field: Locator, written: string, shown: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', written);
    clipboardData.setData('text/html', `<p data-pm-slice="1 1 []">${shown}</p>`);
    const options = { clipboardData, bubbles: true, cancelable: true };
    return field.element().dispatchEvent(new ClipboardEvent('paste', options));
  };

  const replacement = bar.getByRole('textbox', { name: 'Replace', exact: true });
  await userEvent.tripleClick(replacement);
  const isLeftToBrowser = paste(replacement, '==June==', '<mark>June</mark>');
  expect(isLeftToBrowser).toBe(false);
  await userEvent.keyboard('{Enter}');
  expect(editor.getText()).toBe('One June, noon and June.');

  await userEvent.tripleClick(find);
  paste(find, '**noon**', '<strong>noon</strong>');
  await expect.element(find).toHaveValue('noon');
  await expect.element(status).toHaveTextContent('1 / 1');

  expect(paste(find, 'alpha\\\nbeta', 'alpha<br>beta')).toBe(true);
  expect(paste(find, 'Red\tBlue', '<table><tr><td>Red</td><td>Blue</td></tr></table>')).toBe(true);
  await expect.element(find).toHaveValue('noon');
});

test('Enter in the Replace box on the last match leaves focus there', async () => {
  const editor = openPage('<p>One needle here.</p>');
  renderWithI18n(<FindReplaceController activePath={DOC_NAME} isSourceMode={false} />);
  const { bar, status } = await openReplace('needle');
  await expect.element(status).toHaveTextContent('1 / 1');

  await userEvent.keyboard('{Enter}');

  await expect.element(status).toHaveTextContent('No results');
  expect(editor.getText()).toBe('One pin here.');
  await expect.element(bar.getByRole('textbox', { name: 'Replace', exact: true })).toHaveFocus();
});

test('writing over the last match on the page keeps focus on the page', async () => {
  const editor = openPage('<p>One needle here.</p>');
  renderWithI18n(<FindReplaceController activePath={DOC_NAME} isSourceMode={false} />);
  const { bar, status } = await openReplace('needle');
  await expect.element(status).toHaveTextContent('1 / 1');

  await userEvent.click(bar.getByRole('button', { name: 'Next match', exact: true }));
  await userEvent.dblClick(page.getByText('needle', { exact: true }));
  await userEvent.keyboard('thread');

  await expect.element(status).toHaveTextContent('No results');
  expect(editor.getText()).toBe('One thread here.');
  expect(editor.view.dom).toHaveFocus();
});

test.each(['Enter in the Replace box', 'the Replace current match button'])(
  '%s goes on replacing after the first match uncovers the page and the bar moves with it',
  async (from) => {
    const editor = openPage('<p>One needle, a second needle and a third needle.</p>');
    const { panel, bar } = await openReplaceOverAPanel('needle');
    await expect.element(bar.getByRole('status')).toHaveTextContent('1 / 3');
    if (from === 'the Replace current match button') {
      await userEvent.tab();
      await expect
        .element(bar.getByRole('button', { name: 'Replace current match', exact: true }))
        .toHaveFocus();
    }

    await userEvent.keyboard('{Enter}');
    await expect.element(panel).not.toBeInTheDocument();
    expect(editor.getText()).toBe('One pin, a second needle and a third needle.');

    await userEvent.keyboard('{Enter}');
    await expect.poll(() => editor.getText()).toBe('One pin, a second pin and a third needle.');
  },
);

test('Replace all matches leaves focus in the Find box when no match is left and the bar moves', async () => {
  const editor = openPage('<p>One needle and a second needle.</p>');
  const { panel, bar, find } = await openReplaceOverAPanel('needle');
  await expect.element(bar.getByRole('status')).toHaveTextContent('1 / 2');

  await userEvent.click(bar.getByRole('button', { name: 'Replace all matches', exact: true }));

  await expect.element(panel).not.toBeInTheDocument();
  expect(editor.getText()).toBe('One pin and a second pin.');
  await expect
    .element(bar.getByRole('button', { name: 'Replace all matches', exact: true }))
    .toBeDisabled();
  await expect.element(find).toHaveFocus();
});

test('Find and Replace keep both words and controls in a narrow page in a wide window', async () => {
  await page.viewport(1280, 800);
  openPage('<p>Summerwind</p>');
  renderWithI18n(
    <section
      aria-label="Page"
      data-editor-pane-id="page"
      style={{ width: 390, overflow: 'hidden' }}
    >
      <FindReplaceController activePath={DOC_NAME} isSourceMode={false} />
    </section>,
  );
  await userEvent.keyboard(FIND_SHORTCUT);
  const bar = page.getByTestId('find-replace-bar');
  const query = bar.getByRole('textbox', { name: 'Find', exact: true });
  await query.fill('Summerwind');
  await expect.element(bar.getByRole('status')).toHaveTextContent('1 / 1');

  function expectFit() {
    const bounds = page.getByRole('region', { name: 'Page' }).element().getBoundingClientRect();
    for (const control of bar.element().querySelectorAll('input, button')) {
      const box = control.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(bounds.left);
      expect(box.right).toBeLessThanOrEqual(bounds.right);
      if (control instanceof HTMLInputElement) {
        expect(control.scrollWidth).toBe(control.clientWidth);
      }
    }
  }

  expectFit();
  await bar.getByRole('button', { name: 'Show replace' }).click();
  await bar.getByRole('textbox', { name: 'Replace', exact: true }).fill('Wildflower');
  expectFit();

  await bar.getByRole('button', { name: 'Next match' }).hover();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await bar.getByRole('button', { name: 'Replace all matches' }).hover({ force: true });
  await expect.element(page.getByText('Next match', { exact: true })).not.toBeInTheDocument();
  for (const name of ['Replace current match', 'Replace all matches', 'Close find']) {
    const button = bar.getByRole('button', { name }).element();
    const { x, y, width, height } = button.getBoundingClientRect();
    expect(button.contains(document.elementFromPoint(x + width / 2, y + height / 2)), name).toBe(
      true,
    );
  }
});
