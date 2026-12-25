import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, fireEvent } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import { useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { setCommentsAvailable } from '@/comments/provider';
import { V1CommentsPanel } from '@/comments/V1CommentsPanel';
import { listCommentThreads } from '@/comments/v1-client';
import { ListWidget } from '@/components/PropertyWidgets';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { setEditorDocument } from '@/editor/extensions/doc-context';
import { sharedExtensions } from '@/editor/extensions/shared';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FindReplaceController } from './FindReplaceController';

vi.mock(import('@/comments/v1-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  listCommentThreads: vi.fn(),
}));

const DOC_NAME = 'notes/find-composition';
const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et073';
const FIND_SHORTCUT = isMacOS() ? '{Meta>}f{/Meta}' : '{Control>}f{/Control}';

function openPage(content: string): Editor {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({ element: host, extensions: sharedExtensions, content });
  registerEditor(DOC_NAME, editor);
  onTestFinished(() => {
    cleanup();
    unregisterEditor(DOC_NAME, editor);
    editor.destroy();
    host.remove();
  });
  return editor;
}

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

function commentThread(
  id: string,
  minute: number,
  bodies: readonly string[],
  status: CommentThread['status'] = 'open',
): CommentThread {
  const createdBy = { id: 'principal-other', name: 'Pip', image: null, email: '' };
  const createdAt = new Date(minute * 60_000).toISOString();
  return {
    brainId: FIXTURE_BRAIN_ID,
    id,
    documentId: DOC_ID,
    path: `${DOC_NAME}.md`,
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy,
    actor: null,
    status,
    createdAt,
    updatedAt: null,
    passage: null,
    messages: bodies.map((body, index) => ({
      brainId: FIXTURE_BRAIN_ID,
      documentId: DOC_ID,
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
  };
}

async function findInCommentedPage(
  content: string,
  threads: readonly CommentThread[],
  query: string,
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
      <div style={{ height: 120 }}>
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
  };
}

function matchIsInView(): boolean {
  const [range] = shownMatchHighlight() ?? [];
  const match = range?.startContainer.parentElement?.getBoundingClientRect();
  if (match === undefined) return false;
  const view = panelScroller().getBoundingClientRect();
  return match.top >= view.top && match.bottom <= view.bottom;
}

function panelScroller(): Element {
  const body = document.querySelector('[data-comments-state] [data-slot="panel-body"]');
  if (body === null) throw new Error('The Comments panel is not on screen');
  return body;
}

const shownMatchHighlight = () => CSS.highlights.get('ok-find-comment-match-active');

function shownCommentMatch() {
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

const activePageMatches = () =>
  [...document.querySelectorAll('.ok-find-match-active')].map((match) => match.textContent);

test('Find walks the comments in the order the panel lists them, past resolved ones, and marks each match', async () => {
  const { bar, findInput, status } = await findInCommentedPage(
    '<p>Two needles sit here.</p>',
    [
      commentThread('older', 1, ['Check the needle\n\nhaystack next']),
      commentThread('newer', 2, ['A newer needle.', 'One needle and a second needle.']),
      commentThread('closed', 3, ['A resolved needle.'], 'resolved'),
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
  const reply = 'One needle and a second needle.';
  const inOlder = {
    thread: 'comment-thread-older',
    message: 'Check the needlehaystack next',
    before: 'Check the ',
  };
  for (const [index, match] of [
    { thread: newer, message: 'A newer needle.', before: 'A newer ' },
    { thread: newer, message: reply, before: 'One ' },
    { thread: newer, message: reply, before: 'One needle and a second ' },
    inOlder,
  ].entries()) {
    await userEvent.keyboard('{Enter}');
    await expect.element(status).toHaveTextContent(`${index + 2} / 5 in a comment`);
    await expect.poll(shownCommentMatch).toEqual({ ...match, text: 'needle' });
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
    .toEqual({ ...inOlder, text: 'needle' });
  await findInput.click();
  await userEvent.keyboard('{Enter}');
  await expect.element(status).toHaveTextContent('1 / 4 in a comment');
});

test('a page edit leaves the Comments panel where the reader scrolled it, and Enter brings the match back', async () => {
  const { editor, findInput, status } = await findInCommentedPage(
    '<p>Body</p>',
    [
      commentThread('target', 1, ['The needle is in the oldest comment.']),
      commentThread('filler', 2, ['Another comment.']),
    ],
    'needle',
  );
  await expect.element(status).toHaveTextContent('1 / 1 in a comment');
  await expect.poll(matchIsInView).toBe(true);
  await userEvent.wheel(panelScroller(), { delta: { y: -100_000 } });
  await expect.poll(() => panelScroller().scrollTop).toBe(0);
  expect(matchIsInView()).toBe(false);

  const highlightBeforeEdit = shownMatchHighlight();
  editor.commands.insertContentAt(1, 'Edited ');
  await expect
    .poll(() => {
      const highlight = shownMatchHighlight();
      return highlight !== undefined && highlight !== highlightBeforeEdit;
    })
    .toBe(true);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(panelScroller().scrollTop).toBe(0);

  await expect.element(findInput).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.poll(matchIsInView).toBe(true);
  await expect.element(status).toHaveTextContent('1 / 1 in a comment');
});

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
