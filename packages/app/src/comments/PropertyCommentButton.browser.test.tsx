import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import {
  type BrainKey,
  type DeviceBrainId,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { Messages } from '@lingui/core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import french from '@/locales/fr/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

import { storedDraftsForAccount, storeUnreadableDraft } from './stored-comment-draft.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({
    principal: { id: 'property-author', displayName: 'Me', displayImage: null },
  }),
}));
vi.mock('./provider', () => ({ useCommentsAvailable: () => true }));
vi.mock('./CommentedDocContext', () => ({
  useCommentedPath: () => 'document',
  useCommentedDocId: () => 'doc_01m7p56r9wf3jtg6dpvx1et013',
}));
vi.mock('./v1-store', () => ({
  currentCommentsScope: () => ({}),
  refreshCommentThreads: async () => {},
}));

const { flushCommentDrafts } = await import('./comment-draft-lifecycle');
const {
  listCommentDrafts,
  listCommentOutbox,
  loadCommentDraft,
  openCommentDraftSession,
  saveCommentDraft,
  setAsideUnreadableCommentDraft,
} = await import('./comment-draft-repository');
const { PropertyCommentButton } = await import('./PropertyCommentButton');
const { subscribeCommentScopeRequests } = await import('./reveal-queue');

let brainId: DeviceBrainId;

beforeEach(() => {
  const issued = parseDeviceBrainId(crypto.randomUUID());
  if (issued === undefined) throw new Error('the fixture brain id was refused');
  brainId = issued;
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: null,
  });
});

afterEach(() => {
  act(() => setBrainOpenState(BRAIN_OPEN));
  cleanup();
  i18n.activate('en');
  switchBrainScope({ brainPath: null });
});

function openPropertyDraftSession() {
  return openCommentDraftSession({
    backendId: `local/${brainId}`,
    brainKey: `local/${brainId}` as BrainKey,
    principalId: 'property-author',
  });
}

async function queuedOperations() {
  return (await listCommentOutbox(await openPropertyDraftSession())).map(
    (record) => record.operation,
  );
}

function pretendCloudWeb(): void {
  const mark = document.createElement('meta');
  mark.name = LAUNCHER_SHELL_META_NAME;
  mark.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.prepend(mark);
  onTestFinished(() => mark.remove());
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  onTestFinished(() => setBrowserBrainEntryAccess(null));
}

async function openTitleComposer() {
  await userEvent.click(screen.getByRole('button', { name: 'Comment on title' }));
  return screen.findByRole<HTMLTextAreaElement>('textbox');
}

async function holdCommentStorage(): Promise<() => void> {
  const stored = (await indexedDB.databases()).find(({ name }) =>
    name?.includes('ok-comment-drafts'),
  );
  if (stored?.name === undefined) throw new Error('The comment drafts have no database yet.');
  const opening = indexedDB.open(stored.name);
  await new Promise<void>((resolve, reject) => {
    opening.onsuccess = () => resolve();
    opening.onerror = () => reject(opening.error);
  });
  const database = opening.result;
  const names = [...database.objectStoreNames];
  const transaction = database.transaction(names, 'readwrite');
  let held = true;
  const keepOpen = () => {
    if (held) transaction.objectStore(names[0]).count().onsuccess = keepOpen;
    else database.close();
  };
  keepOpen();
  return () => {
    held = false;
  };
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

test('Add Comment keeps the keyboard while the comment is being saved', async () => {
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  await userEvent.fill(await openTitleComposer(), 'Rename this');
  const add = screen.getByRole('button', { name: 'Add Comment' });
  await expect.element(add).toBeEnabled();
  await openPropertyDraftSession();
  const release = await holdCommentStorage();
  try {
    add.focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(add).toHaveAttribute('aria-disabled', 'true');
    await nextFrame();
    await nextFrame();
    expect(document.activeElement).toBe(add);
  } finally {
    release();
  }
  await expect
    .poll(queuedOperations)
    .toMatchObject([{ kind: 'create', payload: { body: 'Rename this' } }]);
});

test('a Cloud property comment stays open until its text is saved, comes back with its audience after a remount, and is posted to whom its writer chose', async () => {
  pretendCloudWeb();
  const first = renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
    throw new DOMException('Storage is full', 'QuotaExceededError');
  });
  onTestFinished(() => put.mockRestore());
  const written = await openTitleComposer();
  await userEvent.fill(written, 'unfinished property feedback');
  await userEvent.click(screen.getByRole('radio', { name: 'Only me' }));
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await screen.findByText(/Retry or close without recovery/);
  expect(written.value).toBe('unfinished property feedback');

  put.mockRestore();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());

  first.unmount();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const restored = await openTitleComposer();
  await waitFor(() => expect(restored.value).toBe('unfinished property feedback'));
  expect(screen.getByRole('radio', { name: 'Only me', checked: true })).toBeTruthy();
  expect(await queuedOperations()).toEqual([]);

  await userEvent.fill(restored, 'finished property feedback');
  await userEvent.click(screen.getByRole('button', { name: 'Add Comment' }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  await userEvent.fill(await openTitleComposer(), 'for the team');
  await userEvent.click(screen.getByRole('radio', { name: 'Everyone' }));
  await userEvent.click(screen.getByRole('button', { name: 'Add Comment' }));
  const posted = async () =>
    Object.fromEntries((await queuedOperations()).map(({ payload }) => [payload.body, payload]));
  await waitFor(async () =>
    expect(await posted()).toMatchObject({
      'finished property feedback': { visibility: 'private' },
      'for the team': { visibility: 'shared' },
    }),
  );
});

async function seedUnreadableDraft() {
  const session = await openPropertyDraftSession();
  const docId = 'doc_01m7p56r9wf3jtg6dpvx1et013';
  const id = JSON.stringify(['property', docId, 'title', []]);
  await storeUnreadableDraft(session, { id, docId, kind: 'property' });
  return { session, id, docId };
}

test('setting a draft aside leaves focus where the user moved it during recovery', async () => {
  await seedUnreadableDraft();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  await openTitleComposer();
  const action = await screen.findByRole('button', { name: 'Set draft aside' });
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  await userEvent.tab();
  expect(document.activeElement).toBe(action);
  act(() => {
    action.click();
    cancel.focus();
  });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(document.activeElement).toBe(cancel);
});

test('setting aside a draft keeps both edits when another window already repaired it', async () => {
  const { session, id, docId } = await seedUnreadableDraft();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const input = await openTitleComposer();
  const action = await screen.findByRole('button', { name: 'Set draft aside' });
  await userEvent.fill(input, 'Local text');
  const other = await openPropertyDraftSession();
  const revision = await setAsideUnreadableCommentDraft(other, id);
  const saved = await saveCommentDraft(
    other,
    { id, docId, kind: 'property', value: { body: 'Newer text', mentions: [] } },
    revision,
  );
  await userEvent.tab();
  expect(document.activeElement).toBe(action);
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(document.activeElement).toBe(input);
  await act(async () => flushCommentDrafts());
  expect(await loadCommentDraft(session, id)).toEqual(saved.record);
  expect(await listCommentDrafts(session)).toEqual(
    expect.arrayContaining([
      saved.record,
      expect.objectContaining({
        conflictOf: id,
        value: expect.objectContaining({ body: 'Local text' }),
      }),
    ]),
  );
  expect(input.value).toBe('Local text');
});

test('setting aside an unreadable draft saves the text already typed in the composer', async () => {
  const { session } = await seedUnreadableDraft();
  const first = renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const input = await openTitleComposer();
  const action = await screen.findByRole('button', { name: 'Set draft aside' });
  expect(screen.getByRole('alert').textContent).toContain('This version can’t read a saved draft.');
  await userEvent.fill(input, 'New feedback');
  const before = await storedDraftsForAccount(session.scope);
  const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
    throw new DOMException('Storage is full', 'QuotaExceededError');
  });
  try {
    await userEvent.tab();
    expect(document.activeElement).toBe(action);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(put).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'Couldn’t set the draft aside. Try again.',
      ),
    );
    expect(await storedDraftsForAccount(session.scope)).toEqual(before);
    expect(input.value).toBe('New feedback');
  } finally {
    put.mockRestore();
  }
  expect(document.activeElement).toBe(action);
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('New feedback');
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  first.unmount();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const restored = await openTitleComposer();
  await waitFor(() => expect(restored.value).toBe('New feedback'));
  expect(await queuedOperations()).toEqual([]);
});

test('posting a restored shared property draft in a local brain queues it privately, with token-shaped text kept as text', async () => {
  const body = 'Show <@usr_7km2xp9qa4ls> and <@broken';
  await saveCommentDraft(
    await openPropertyDraftSession(),
    {
      id: JSON.stringify(['property', 'doc_01m7p56r9wf3jtg6dpvx1et013', 'title', []]),
      kind: 'property',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      value: { body, mentions: [], visibility: 'shared' },
      targetContext: { key: 'title', path: [] },
    },
    null,
  );
  const revealed: string[] = [];
  onTestFinished(subscribeCommentScopeRequests((scope) => revealed.push(scope)));
  const first = renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const input = await openTitleComposer();
  expect(screen.queryByRole('radio', { name: 'Everyone' })).toBeNull();
  expect(screen.queryByRole('radio', { name: 'Only me' })).toBeNull();
  await waitFor(() => expect(input.value).toBe(body));
  await userEvent.click(screen.getByRole('button', { name: 'Add Comment' }));

  await waitFor(async () =>
    expect(await listCommentOutbox(await openPropertyDraftSession())).toMatchObject([
      {
        operation: {
          kind: 'create',
          payload: {
            target: { kind: 'property', key: 'title' },
            body: 'Show \\<@usr_7km2xp9qa4ls> and \\<@broken',
            visibility: 'private',
          },
        },
        displayDraft: { body, visibility: 'private' },
      },
    ]),
  );
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  expect(revealed).toEqual(['doc']);

  first.unmount();
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  expect((await openTitleComposer()).value).toBe('');
});

test('while the project opens, and after it failed to, Add Comment is held with the reason and the draft kept, then posts at the open', async () => {
  act(() => setBrainOpenState({ phase: 'checking', done: 1, total: 10 }));
  renderWithI18n(<PropertyCommentButton propertyKey="title" />);
  const input = await openTitleComposer();
  await userEvent.fill(input, 'title needs a date');
  await act(async () => flushCommentDrafts());
  const add = screen.getByRole('button', { name: 'Add Comment' });
  const heldBecause = async (reason: string) => {
    await waitFor(() => expect(add).toHaveAccessibleDescription(reason));
    expect(screen.getByText(reason)).toBeTruthy();
    expect(add.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(add, { force: true });
    expect(await queuedOperations()).toEqual([]);
    expect(input.value).toBe('title needs a date');
  };
  await heldBecause('You can comment once this brain has opened.');

  act(() =>
    setBrainOpenState({
      phase: 'failed',
      failures: [{ file: 'document.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    }),
  );
  await heldBecause("This brain couldn't finish opening, so commenting is off.");

  act(() => setBrainOpenState(BRAIN_OPEN));
  await waitFor(() => expect(add.getAttribute('aria-disabled')).toBeNull());
  await userEvent.click(add);
  await waitFor(async () =>
    expect(await queuedOperations()).toMatchObject([{ payload: { body: 'title needs a date' } }]),
  );
});

test('the property composer keeps every control inside its popover in a longer translation', async () => {
  pretendCloudWeb();
  i18n.load('fr', french.messages as unknown as Messages);
  i18n.activate('fr');
  renderWithI18n(
    <div style={{ display: 'flex', justifyContent: 'flex-end', width: '100%' }}>
      <PropertyCommentButton propertyKey="tags" />
    </div>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Commenter tags' }));
  const popover = (await screen.findByRole('textbox')).closest<HTMLElement>(
    '[data-slot="popover-content"]',
  );
  if (popover === null) throw new Error('composer popover did not open');
  const box = popover.getBoundingClientRect();
  for (const control of [
    screen.getByRole('radio', { name: 'Tout le monde' }),
    screen.getByRole('radio', { name: 'Moi uniquement' }),
    screen.getByRole('button', { name: 'Annuler' }),
    screen.getByRole('button', { name: 'Ajouter un commentaire' }),
  ]) {
    const rect = control.getBoundingClientRect();
    expect(rect.left, control.textContent ?? '').toBeGreaterThanOrEqual(box.left);
    expect(rect.right, control.textContent ?? '').toBeLessThanOrEqual(box.right);
    expect(rect.bottom, control.textContent ?? '').toBeLessThanOrEqual(box.bottom);
  }
});
