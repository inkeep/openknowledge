import type {
  CommentMention,
  CommentMentionCandidate,
} from '@inkeep/openknowledge-core/comments-api';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { fetchPages } from '@/editor/extensions/wiki-link-suggestion';
import {
  __resetMentionDirectoryForTests,
  cachedMentionPeopleFresh,
  currentMentionScope,
  getCachedMentionPeople,
  getCachedMentionPerson,
  loadMentionPeople,
} from '@/editor/mentions/mention-discovery';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import {
  documentItem,
  filePageAnswer,
  isFileListRequest,
} from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentMentionInput } from './CommentMentionInput';
import { commentContentFromClipboardHtml } from './comment-clipboard-paste';
import { setCommentsAvailable } from './provider';
import type { CommentsResult } from './v1-client';

vi.mock('@/editor/extensions/wiki-link-suggestion', { spy: true });

const shelby = {
  userId: 'usr_7km2xp9qa4ls',
  displayName: 'Shelby',
  email: 'shelby@example.com',
  mentionToken: '<@usr_7km2xp9qa4ls>',
};
const listCandidates = vi.fn<() => Promise<CommentsResult<readonly CommentMentionCandidate[]>>>();

function named(candidates: readonly CommentMentionCandidate[]) {
  return candidates.map(({ userId, displayName }) => ({ userId, displayName, removed: false }));
}

function answerPeopleRequests(): void {
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method !== 'GET') return beneath(input, init);
    if (isFileListRequest(input)) return fileRequests();
    const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
    if (pathname !== '/v1/local/comments/mention-candidates') return beneath(input, init);
    const result = await listCandidates();
    if (result.ok)
      return Response.json({
        candidates: result.value,
        people: named(result.value),
        peopleComplete: false,
      });
    return Response.json(
      { code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' },
      {
        status: result.status ?? 503,
        headers:
          result.retryAfterMs === undefined
            ? {}
            : { 'Retry-After': String(result.retryAfterMs / 1000) },
      },
    );
  });
}

const fileRequests = vi.fn(() =>
  filePageAnswer([documentItem('notes/plan.md', { title: 'Plan' })]),
);

beforeEach(() => {
  localStorage.clear();
  listCandidates.mockImplementation(async () => ({ ok: true, value: [shelby] }));
  answerPeopleRequests();
  setBrowserBrainId('project-a');
  setCommentsAvailable(true);
});
afterEach(async () => {
  cleanup();
  const pendingPages = vi.mocked(fetchPages).mock.results.map(({ value }) => value);
  vi.mocked(fetchPages).mockClear();
  await Promise.allSettled(pendingPages);
  __resetMentionDirectoryForTests();
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  listCandidates.mockReset();
  fileRequests.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  localStorage.clear();
});

function paragraph(field: HTMLElement): HTMLParagraphElement {
  const node = field.querySelector('p');
  if (!(node instanceof HTMLParagraphElement)) throw new Error('Missing editor paragraph');
  return node;
}

test('selecting a person records their ID, which an IME Enter does not do, and editing the tag removes its link', async () => {
  let current: { body: string; mentions: readonly CommentMention[] } = { body: '', mentions: [] };
  const submit = vi.fn();
  function Harness() {
    const [draft, setDraft] = useState(current);
    return (
      <CommentMentionInput
        value={draft.body}
        mentions={draft.mentions}
        onChange={(next) => {
          current = next;
          setDraft(next);
        }}
        onSubmit={submit}
        ariaLabel="Comment"
        placeholder="Comment"
      />
    );
  }
  renderWithI18n(<Harness />);
  const field = screen.getByRole('textbox', { name: 'Comment' });
  await typeQuery('Hi @She');
  const option = await screen.findByRole('option', { name: /^Shelby/ });
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
  expect(field.textContent).toBe('Hi @She');
  fireEvent.click(option);
  expect(submit).not.toHaveBeenCalled();

  expect(field.textContent).toBe('Hi Shelby');
  expect(field.querySelector('[data-comment-person]')?.textContent).toBe('Shelby');
  expect(current.mentions).toEqual([{ userId: 'usr_7km2xp9qa4ls', start: 3, end: 9 }]);

  paragraph(field).textContent = 'Hi Shelbxy';
  fireEvent.input(field);
  await waitFor(() => expect(current.mentions).toEqual([]));
});

test('selecting a file keeps a typed reference through edits around its label', async () => {
  let current: { body: string; mentions: readonly CommentMention[] } = { body: '', mentions: [] };
  function Harness() {
    const [draft, setDraft] = useState(current);
    return (
      <CommentMentionInput
        value={draft.body}
        mentions={draft.mentions}
        onChange={(next) => {
          current = next;
          setDraft(next);
        }}
        onSubmit={() => {}}
        audience="private"
        ariaLabel="Private comment"
        placeholder="Private comment"
      />
    );
  }
  renderWithI18n(<Harness />);
  const field = screen.getByRole('textbox', { name: 'Private comment' });
  await userEvent.type(field, 'See @notes/');
  fireEvent.click(await screen.findByRole('option', { name: /^Plan.*notes\/plan\.md/ }));

  expect(current).toEqual({
    body: 'See Plan',
    mentions: [{ kind: 'file', target: 'notes/plan.md', anchor: null, start: 4, end: 8 }],
  });
  expect(field.querySelector('[data-comment-file]')?.textContent).toBe('Plan');
  paragraph(field).insertBefore(document.createTextNode('Please '), paragraph(field).firstChild);
  fireEvent.input(field);
  await waitFor(() =>
    expect(current.mentions).toEqual([
      { kind: 'file', target: 'notes/plan.md', anchor: null, start: 11, end: 15 },
    ]),
  );
  paragraph(field).appendChild(document.createTextNode('s'));
  fireEvent.input(field);
  await waitFor(() =>
    expect(current.mentions).toEqual([
      { kind: 'file', target: 'notes/plan.md', anchor: null, start: 11, end: 15 },
    ]),
  );
  paragraph(field).textContent = 'Please See Plon';
  fireEvent.input(field);
  await waitFor(() => expect(current.mentions).toEqual([]));
});

function pasteHtml(field: HTMLElement, html: string, plain: string): void {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/html', html);
  clipboardData.setData('text/plain', plain);
  fireEvent(field, new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}

const COPIED_MENTION_HTML =
  '<p>ask <span data-user-id="usr_7km2xp9qa4ls" data-user-mention="">Shelby Woods</span> about it</p>';

async function renderCommentInput(onSubmit: () => void = () => {}) {
  const drafts: { body: string; mentions: readonly CommentMention[] }[] = [];
  function Harness({ audience }: { audience: 'shared' | 'private' }) {
    const [draft, setDraft] = useState<{ body: string; mentions: readonly CommentMention[] }>({
      body: '',
      mentions: [],
    });
    return (
      <CommentMentionInput
        value={draft.body}
        mentions={draft.mentions}
        onChange={(next) => {
          drafts.push(next);
          setDraft(next);
        }}
        onSubmit={onSubmit}
        audience={audience}
        ariaLabel="Comment"
        placeholder="Comment"
      />
    );
  }
  const view = renderWithI18n(<Harness audience="shared" />);
  await waitFor(() => expect(getCachedMentionPerson(shelby.userId)?.displayName).toBe('Shelby'));
  return {
    field: screen.getByRole('textbox', { name: 'Comment' }),
    drafts,
    makePrivate: () => view.rerender(<Harness audience="private" />),
  };
}

test('pasting a copied mention of a member, or its token in plain text, creates a comment mention', async () => {
  const { field, drafts } = await renderCommentInput();

  pasteHtml(field, COPIED_MENTION_HTML, 'ask Shelby Woods about it');

  await waitFor(() =>
    expect(drafts.at(-1)).toEqual({
      body: 'ask Shelby about it',
      mentions: [{ userId: 'usr_7km2xp9qa4ls', start: 4, end: 10 }],
    }),
  );
  expect(field.querySelector('[data-comment-person="usr_7km2xp9qa4ls"]')?.textContent).toBe(
    'Shelby',
  );

  pasteHtml(field, '', ', <@usr_7km2xp9qa4ls>');
  await waitFor(() =>
    expect(drafts.at(-1)).toEqual({
      body: 'ask Shelby about it, Shelby',
      mentions: [
        { userId: 'usr_7km2xp9qa4ls', start: 4, end: 10 },
        { userId: 'usr_7km2xp9qa4ls', start: 21, end: 27 },
      ],
    }),
  );
});

test('a comment switched to private keeps only the name of a pasted mention, and @ offers files but no people', async () => {
  const { field, drafts, makePrivate } = await renderCommentInput();
  makePrivate();

  pasteHtml(field, COPIED_MENTION_HTML, 'ask Shelby Woods about it');

  await waitFor(() =>
    expect(drafts.at(-1)).toEqual({ body: 'ask Shelby Woods about it', mentions: [] }),
  );
  expect(field.querySelector('[data-comment-person]')).toBeNull();

  await typeQuery('ask Shelby Woods about it @');
  await expect.element(page.getByRole('option', { name: /^Plan/ })).toBeInTheDocument();
  expect(page.getByRole('option', { name: /^Shelby/ }).elements()).toEqual([]);
});

const person = (text: string) => ({
  type: 'text',
  text,
  marks: [{ type: 'commentPerson', attrs: { userId: shelby.userId } }],
});
const MEMBERS = new Map([[shelby.userId, 'Shelby Woods']]);

test('copied HTML pastes as text on its own lines, with a member as a mention and anyone else as their name', () => {
  const twoParagraphs = `<p>An LLM generates <strong>likely</strong> text. <span data-user-id="${shelby.userId}" data-user-mention="">Shelby</span></p>\n<p>It can be wrong.</p>`;
  expect(commentContentFromClipboardHtml(twoParagraphs, MEMBERS)).toEqual([
    { type: 'text', text: 'An LLM generates ' },
    { type: 'text', text: 'likely' },
    { type: 'text', text: ' text. ' },
    person('Shelby Woods'),
    { type: 'hardBreak' },
    { type: 'text', text: 'It can be wrong.' },
  ]);
  expect(
    commentContentFromClipboardHtml(twoParagraphs, new Map()),
    'someone who is not a member',
  ).toContainEqual({ type: 'text', text: 'Shelby' });
});

test('a mention is told from other HTML by where it was copied', () => {
  expect(
    commentContentFromClipboardHtml(
      `<p>ping <span data-comment-person="${shelby.userId}">Shelby</span></p>`,
      MEMBERS,
    ),
    'from another comment',
  ).toEqual([{ type: 'text', text: 'ping ' }, person('Shelby Woods')]);
  expect(
    commentContentFromClipboardHtml(
      `<p data-pm-slice="1 1 []"><span data-user-id="${shelby.userId}">Shelby</span> can</p>`,
      MEMBERS,
    ),
    'unmarked, from an OpenKnowledge editor',
  ).toEqual([person('Shelby Woods'), { type: 'text', text: ' can' }]);
  expect(
    commentContentFromClipboardHtml(
      '<p>ask <span data-user-id="U05ABCDEFGH">@bob</span></p>',
      new Map([['U05ABCDEFGH', 'Bob']]),
    ),
    'an id another app put on its own span',
  ).toBeNull();
  expect(
    commentContentFromClipboardHtml('<p>No mentions <b>here</b></p>', MEMBERS),
    'no mention, left to the plain-text paste',
  ).toBeNull();
});

const LOAD_FAILED = "Couldn't load every mention. Type @ again to retry.";

function PeopleHarness() {
  const [draft, setDraft] = useState<{ body: string; mentions: readonly CommentMention[] }>({
    body: '',
    mentions: [],
  });
  return (
    <CommentMentionInput
      value={draft.body}
      mentions={draft.mentions}
      onChange={setDraft}
      onSubmit={() => {}}
      ariaLabel="Comment"
      placeholder="Comment"
    />
  );
}

async function typeQuery(text: string) {
  const field = page.getByRole('textbox', { name: 'Comment' });
  const previous = field.element().textContent;
  if (!text.startsWith(previous)) throw new Error('Query must extend the previous input');
  await userEvent.type(field, text.slice(previous.length));
  await expect.element(field).toHaveTextContent(text);
}

function watchPopupHistory(): () => { loading: boolean; shelbyOffered: boolean } {
  const history = { loading: false, shelbyOffered: false };
  const note = (element: Element, text: string) => {
    if (element.getAttribute('role') === 'status' && text.includes('Loading...')) {
      history.loading = true;
    }
    if (element.getAttribute('role') === 'option' && text.startsWith('Shelby')) {
      history.shelbyOffered = true;
    }
  };
  const visitElement = (element: Element) => {
    note(element, element.textContent ?? '');
    for (const child of element.querySelectorAll('*')) note(child, child.textContent ?? '');
  };
  const visitNode = (node: Node, container: Node) => {
    if (node instanceof Element) visitElement(node);
    else if (container instanceof Element) note(container, node.textContent ?? '');
  };
  const record = (records: readonly MutationRecord[]) => {
    for (const change of records) {
      if (change.type === 'characterData') {
        const container = change.target.parentElement;
        if (container === null) continue;
        note(container, change.target.textContent ?? '');
        if (change.oldValue !== null) note(container, change.oldValue);
        continue;
      }
      if (change.target instanceof Element) visitElement(change.target);
      for (const added of change.addedNodes) visitNode(added, change.target);
      for (const removed of change.removedNodes) visitNode(removed, change.target);
    }
  };
  const observer = new MutationObserver(record);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
    attributes: true,
    attributeFilter: ['role', 'aria-label'],
  });
  onTestFinished(() => observer.disconnect());
  return () => {
    record(observer.takeRecords());
    return { ...history };
  };
}

test('explains missing people after a failed load and loads them when @ is typed again', async () => {
  const unavailable = {
    ok: false,
    reason: 'unavailable',
    status: 503,
    source: 'api',
    retryAfterMs: 0,
  } as const;
  listCandidates.mockResolvedValue(unavailable);
  renderWithI18n(<PeopleHarness />);
  await typeQuery('Hi @She');

  expect(await screen.findByText(LOAD_FAILED)).toBeTruthy();
  expect(screen.queryByRole('option', { name: /^Shelby/ })).toBeNull();
  listCandidates.mockResolvedValue({ ok: true, value: [shelby] });
  await userEvent.keyboard(' @She');

  expect(await screen.findByRole('option', { name: /^Shelby/ })).toBeTruthy();
  expect(screen.queryByText(LOAD_FAILED)).toBeNull();
});

function knowTheProjectFiles() {
  setPageListCache({
    scope: currentMentionScope(),
    pages: new Set(['notes/plan.md']),
    folderPaths: new Set(['notes']),
    pagesBySlug: new Map(),
    pageTitles: new Map([['notes/plan.md', 'Plan']]),
    pageExtensions: new Map([['notes/plan.md', '.md']]),
  });
}

test('without a cached file list, one @ session loads files once', async () => {
  renderWithI18n(<PeopleHarness />);
  for (const text of ['See @', 'See @n', 'See @no', 'See @notes/']) await typeQuery(text);

  expect(await screen.findByRole('option', { name: /^Plan.*notes\/plan\.md/ })).toBeTruthy();
  expect(fetchPages).toHaveBeenCalledTimes(1);
  expect(fileRequests).toHaveBeenCalledTimes(1);
});

const DAY_MS = 24 * 60 * 60 * 1000;
const priya = {
  userId: 'usr_3rt8vn1wb6yq',
  displayName: 'Priya',
  email: null,
  mentionToken: '<@usr_3rt8vn1wb6yq>',
};

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';

function signInAs(principalId: string): string {
  setBrowserBrainId(null);
  setBrowserBrainId(LOCAL_BRAIN);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', principalId));
  return `ok@local/${LOCAL_BRAIN}:cache-v1:mention-people:4`;
}

function persistedPeople(savedAt: number, candidates: unknown, people: unknown = []): string {
  return JSON.stringify({
    savedAt,
    expiresAt: savedAt + 7 * DAY_MS,
    value: { candidates, people },
  });
}

function reloadPage() {
  cleanup();
  __resetMentionDirectoryForTests();
}

test('after a reload the composer shows the persisted people at once beside the files it already knows, and then revalidates the people', async () => {
  const key = signInAs('ada');
  await loadMentionPeople();
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({
    savedAt: expect.any(Number),
    expiresAt: expect.any(Number),
    value: { candidates: [shelby], people: named([shelby]), peopleComplete: false },
  });

  reloadPage();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000);
  const pending = Promise.withResolvers<CommentsResult<readonly CommentMentionCandidate[]>>();
  listCandidates.mockReturnValue(pending.promise);
  knowTheProjectFiles();
  renderWithI18n(<PeopleHarness />);
  const popupHistory = watchPopupHistory();
  await typeQuery('Hi @');

  await expect.element(page.getByRole('option', { name: /^Shelby/ })).toBeInTheDocument();
  expect(popupHistory()).toEqual({ loading: false, shelbyOffered: true });
  expect(listCandidates).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('option', { name: /^Plan.*notes\/plan\.md/ })).toBeTruthy();
  expect(fetchPages, 'known files are not read again').not.toHaveBeenCalled();
  expect(fileRequests, 'known files are not read again').not.toHaveBeenCalled();

  await act(async () => pending.resolve({ ok: true, value: [priya] }));
  expect(await screen.findByRole('option', { name: /^Priya/ })).toBeTruthy();
  expect(screen.queryByRole('option', { name: /^Shelby/ }), 'no longer a member').toBeNull();
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual({
    savedAt: now + 10 * 60_000,
    expiresAt: now + 10 * 60_000 + 7 * DAY_MS,
    value: { candidates: [priya], people: named([priya]), peopleComplete: false },
  });
});

test('a reload during an outage still offers the persisted people', async () => {
  signInAs('ada');
  await loadMentionPeople();
  reloadPage();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
  listCandidates.mockResolvedValue({
    ok: false,
    reason: 'unavailable',
    status: 503,
    source: 'api',
    retryAfterMs: 0,
  });
  renderWithI18n(<PeopleHarness />);
  await typeQuery('Hi @She');

  expect(await screen.findByText(LOAD_FAILED)).toBeTruthy();
  expect(screen.getByRole('option', { name: /^Shelby/ })).toBeTruthy();
});

test('stored people are read back without a people request, and people too old or unreadable are removed instead', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const key = signInAs('ada');
  localStorage.setItem(key, persistedPeople(Date.now() - 60_000, [shelby], named([shelby])));

  expect(getCachedMentionPeople()).toEqual([shelby]);
  expect(getCachedMentionPerson(shelby.userId)).toEqual({
    userId: shelby.userId,
    displayName: 'Shelby',
    removed: false,
  });
  expect(cachedMentionPeopleFresh()).toBe(false);

  for (const [what, raw] of [
    ['a list older than seven days', persistedPeople(Date.now() - 8 * DAY_MS, [shelby])],
    ['text that is not JSON', 'not json'],
    ['a person without a name', persistedPeople(Date.now(), [{ userId: 'x' }])],
    ['a list in place of the record', JSON.stringify([shelby])],
  ] as const) {
    localStorage.setItem(key, raw);
    expect(getCachedMentionPeople(), what).toEqual([]);
    expect(localStorage.getItem(key), what).toBeNull();
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(listCandidates).not.toHaveBeenCalled();
});

test('people are not persisted without a project or a signed-in account', async () => {
  await loadMentionPeople();
  expect(localStorage.length).toBe(0);

  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  await loadMentionPeople();
  expect(localStorage.length).toBe(0);
});

test('a private composer starts no people request when a list is persisted', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const key = signInAs('ada');
  localStorage.setItem(key, persistedPeople(Date.now() - 60_000, [shelby]));

  renderWithI18n(
    <CommentMentionInput
      value=""
      mentions={[]}
      onChange={() => {}}
      onSubmit={() => {}}
      audience="private"
      ariaLabel="Private comment"
      placeholder="Private comment"
    />,
  );
  await expect.element(page.getByRole('textbox', { name: 'Private comment' })).toBeInTheDocument();
  await vi.advanceTimersByTimeAsync(0);

  expect(listCandidates).not.toHaveBeenCalled();
});

test('plain pastes join the paragraph with every character and space they had, and open no menu', async () => {
  const { field } = await renderCommentInput();
  const paste = (plain: string) => pasteHtml(field, '', plain);

  paste('Hello ');
  paste('2 * 3 * 4');
  expect(field.textContent).toBe('Hello 2 * 3 * 4');
  paste('   ');
  expect(field.textContent, 'only spaces, once').toBe('Hello 2 * 3 * 4   ');
  paste('@She');
  expect(field.textContent).toBe('Hello 2 * 3 * 4   @She');
  expect(field.querySelectorAll('p')).toHaveLength(1);
  expect(field.hasAttribute('aria-controls')).toBe(false);
  expect(screen.queryByRole('option')).toBeNull();
});

test('a triple-clicked web paragraph joins the words of a comment', async () => {
  const { field, drafts } = await renderCommentInput();

  pasteHtml(field, '', 'We saw ');
  pasteHtml(field, '<p>red roses</p><br class="Apple-interchange-newline">', 'red roses\n\n');
  pasteHtml(field, '', ' today.');

  expect(drafts.at(-1)?.body).toBe('We saw red roses today.');
});

test.each([
  ['the first marked words', 'We saw today.', { from: 1, to: 7 }, 'red roses today.'],
  ['a whole marked comment', 'We saw', { from: 1, to: 7 }, 'red roses'],
  ['the start of a filled line', 'We saw', { from: 1, to: 1 }, 'red roses\n\n\nWe saw'],
  ['a line marked up to the next one', 'We saw\n\nNext', { from: 1, to: 9 }, 'red roses\n\n\nNext'],
])('a triple-clicked web paragraph at %s of a comment', async (_where, draft, marked, body) => {
  const { field, drafts } = await renderCommentInput();
  const { editor } = field as unknown as { editor: Editor };

  pasteHtml(field, '', draft);
  editor.commands.setTextSelection(marked);
  pasteHtml(field, '<p>red roses</p><br class="Apple-interchange-newline">', 'red roses\n\n');

  expect(drafts.at(-1)?.body).toBe(body);
});

test('an address pasted over a bare one is its destination in the saved comment', async () => {
  const { field, drafts } = await renderCommentInput();
  const { editor } = field as unknown as { editor: Editor };

  pasteHtml(field, '', 'https://old.example');
  editor.commands.selectAll();
  pasteHtml(field, '', 'https://new.example');

  expect(drafts.at(-1)?.body).toBe('[https://old.example](https://new.example)');
});

test('Enter picks a person from the moment one is highlighted, and the closed menu names nobody', async () => {
  const submit = vi.fn();
  const { field } = await renderCommentInput(submit);
  const { editor } = field as unknown as { editor: Editor };

  editor.commands.insertContent('@She');
  expect(field.hasAttribute('aria-controls')).toBe(true);
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(submit).not.toHaveBeenCalled();
  expect(field.textContent).toBe('Shelby');

  await new Promise(requestAnimationFrame);
  expect(field.hasAttribute('aria-activedescendant')).toBe(false);
});

test('Mod+Enter submits from a list without inserting another item', async () => {
  const submit = vi.fn();
  renderWithI18n(
    <CommentMentionInput
      value="- item"
      mentions={[]}
      onChange={() => {}}
      onSubmit={submit}
      focusOnMount="end"
      ariaLabel="List comment"
      placeholder="Comment"
    />,
  );
  const field = screen.getByRole('textbox', { name: 'List comment' });
  fireEvent.keyDown(field, { key: 'Enter', metaKey: true });
  expect(submit).toHaveBeenCalledOnce();
  expect(field.querySelectorAll('li')).toHaveLength(1);
});
