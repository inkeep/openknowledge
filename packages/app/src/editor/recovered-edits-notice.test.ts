import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { getBrainScopeSignal } from '../lib/brain-scope';
import { navigateToHash } from '../lib/doc-hash';
import { emitDocumentsChanged } from '../lib/documents-events';
import { downloadMarkdown, downloadRecoveredFile } from '../lib/download-markdown';
import { toast as noticeToast, toastId } from '../lib/toast';
import {
  lastRecoveredEditToast,
  shownRecoveredEditToast,
} from './recovered-edit-toast.test-helper';
import * as store from './recovered-edits';
import { type RecoveredEdit, readRecoveredEdits, saveRecoveredEdit } from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import {
  ownsRecoveryBrain,
  RecoveryDestinationChangedError,
  recoveryDocumentCreation,
  type SavedRecoveredDocument,
  saveRecoveredEditAsDocument,
} from './recovered-edits-save';
import { hostSyncStatus, recoveryCopyOffers } from './recovery-copy-offers';
import { clearRecoveryFailure } from './recovery-failure';
import { cloudBrainScope } from './stored-names.test-helper';

vi.mock('../lib/toast', { spy: true });
vi.mock('./recovered-edits', { spy: true });
vi.mock('./recovered-edits-save', () => ({
  saveRecoveredEditAsDocument: vi.fn(),
  ownsRecoveryBrain: vi.fn(() => true),
  recoveryDocumentCreation: vi.fn(() => ({ editorOpenByteLimit: null })),
  subscribeRecoveryDocumentCreation: vi.fn(() => () => {}),
  RecoveryDestinationChangedError: class extends Error {},
}));
vi.mock('../lib/documents-events', () => ({ emitDocumentsChanged: vi.fn() }));
vi.mock('../lib/download-markdown', () => ({
  downloadMarkdown: vi.fn(),
  downloadRecoveredFile: vi.fn(),
}));
vi.mock('../lib/doc-hash', () => ({
  hashFromDocPath: (path: string) => `#/${path}`,
  navigateToHash: vi.fn(),
}));

let scope: ReturnType<typeof freshScope>;

function freshScope() {
  const brainId = crypto.randomUUID();
  return {
    namespace: `/projects/${brainId}`,
    accountId: 'account-a',
    storageScope: cloudBrainScope('account-a', brainId),
  };
}

beforeEach(() => {
  scope = freshScope();
});

afterEach(() => {
  noticeToast.clearAll();
  vi.resetAllMocks();
});

function kept(
  documentPath: string,
  markdown: string,
  reason?: RecoveredEdit['reason'],
): Promise<RecoveredEdit> {
  return saveRecoveredEdit(scope, {
    documentPath,
    branch: 'main',
    markdown,
    reason,
    editorKind: undefined,
  });
}

function shownMessages() {
  return vi.mocked(noticeToast.show).mock.calls.map(([notice]) => ({
    ...notice,
    title: renderedMessageText(notice.title),
  }));
}

function toastsAbout(...edits: RecoveredEdit[]) {
  const ids = edits.map(({ id }) => toastId(`recovered-edit:${id}`));
  return shownMessages().filter(({ id }) => id !== undefined && ids.includes(id));
}

function pressSave() {
  const { saveLabel, onSave } = lastRecoveredEditToast();
  expect(saveLabel).toBe('Save as new document');
  onSave?.();
}

async function showOnNextStart(): Promise<void> {
  vi.mocked(noticeToast.show).mockClear();
  vi.resetModules();
  const nextStart = await import('./recovered-edits-notice');
  for (const copy of await readRecoveredEdits(scope)) nextStart.showRecoveredEdit(scope, copy);
}

const BECAUSE = (why: string) =>
  `Unsent edits to src/evil\\u202etxt.exe were saved on this device because ${why}.`;

test.each([
  ['document-changed', BECAUSE('the document was changed elsewhere')],
  ['document-deleted', BECAUSE('the document was deleted elsewhere')],
  ['document-converted', BECAUSE('it was converted from a document to a file')],
  ['merge-unavailable', BECAUSE('they could not be merged')],
  ['page-not-created', BECAUSE("the page wasn't created")],
  ['created-page-not-saved', BECAUSE("they didn't reach the page after it was created")],
  [
    'document-deleted-here',
    'You deleted src/evil\\u202etxt.exe while it had unsent edits. They were saved on this device.',
  ],
  [
    'edit-refused',
    'A recovery copy of src/evil\\u202etxt.exe is saved on this device after an edit was refused.',
  ],
  [undefined, BECAUSE('they could not be merged')],
] as const)(
  'a copy kept because of %s stays up saying so, with a hidden control in its name spelled out',
  (reason, message) => {
    showRecoveredEdit(scope, {
      id: crypto.randomUUID(),
      documentPath: 'src/evil‮txt.exe',
      branch: 'main',
      markdown: 'draft',
      savedAt: 1,
      reason,
    });

    expect(shownMessages()).toEqual([
      expect.objectContaining({ title: message, lifetime: { kind: 'until-cleared' } }),
    ]);
  },
);

test('a stored copy whose reason this version no longer has is one that could not be merged', async () => {
  const { reason } = JSON.parse('{"reason":"branch-changed"}') as Pick<RecoveredEdit, 'reason'>;
  await kept('notes.md', 'draft', reason);
  const [stored] = await readRecoveredEdits(scope);
  if (stored === undefined) throw new Error('the stored copy was not read back');
  expect(stored.reason).toBe('branch-changed');

  showRecoveredEdit(scope, stored);

  expect(lastRecoveredEditToast().message).toBe(
    'Unsent edits to notes were saved on this device because they could not be merged.',
  );
});

test.each([
  ['a file by its extension', 'config.json', 'document-deleted', undefined, 'file', 'unsaved'],
  ['a page turned into a file', 'Makefile', 'document-converted', undefined, 'file', 'unsaved'],
  ['a page', 'notes.md', 'document-changed', undefined, 'page', 'unsaved'],
  ['a page whose edit was refused', 'notes.md', 'edit-refused', undefined, 'page', 'recovery'],
  [
    'a name read as a page here, whatever kind was recorded',
    'notes/Makefile',
    'document-deleted',
    'text',
    'page',
    'unsaved',
  ],
] as const)(
  'on this computer the copy of %s downloads as one, and can be saved',
  (_, documentPath, reason, editorKind, downloadedAs, suffix) => {
    showRecoveredEdit(scope, {
      id: crypto.randomUUID(),
      documentPath,
      branch: 'main',
      markdown: 'kept text\n',
      savedAt: 1,
      reason,
      ...(editorKind === undefined ? {} : { editorKind }),
    });

    lastRecoveredEditToast().onDownload();

    const [used, unused] =
      downloadedAs === 'file'
        ? [downloadRecoveredFile, downloadMarkdown]
        : [downloadMarkdown, downloadRecoveredFile];
    expect(used).toHaveBeenCalledExactlyOnceWith(documentPath, 'kept text\n', suffix);
    expect(unused).not.toHaveBeenCalled();
    expect(lastRecoveredEditToast().onSave).toBeTypeOf('function');
  },
);

test('while its brain shows a sync status, a copy is offered there with its reason instead of as a toast, and goes once it is saved', async () => {
  onTestFinished(hostSyncStatus(scope.namespace));
  const refused = await kept('notes/plan.md', 'x'.repeat(524_289), 'edit-refused');
  const changed = await kept('notes/ideas.md', 'late text', 'document-changed');
  showRecoveredEdit(scope, refused);
  showRecoveredEdit(scope, changed);

  expect(toastsAbout(refused, changed)).toEqual([]);
  const [first, second] = recoveryCopyOffers();
  expect(first).toMatchObject({
    id: refused.id,
    documentPath: 'notes/plan.md',
    namespace: scope.namespace,
    refused: true,
  });
  expect(second).toMatchObject({ id: changed.id, refused: false });
  expect(renderedMessageText(second?.detail)).toBe(
    'Unsent edits to notes/ideas were saved on this device because the document was changed elsewhere.',
  );

  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValueOnce({
    path: storedDocumentPath('notes/plan (recovered).md'),
  });
  first?.onSave?.();

  await vi.waitFor(() => expect(recoveryCopyOffers().map(({ id }) => id)).toEqual([changed.id]));
  expect(navigateToHash).toHaveBeenCalledWith('#/notes/plan (recovered).md');
  expect(await readRecoveredEdits(scope)).toEqual([changed]);
  expect(toastsAbout(refused, changed)).toEqual([]);
});

test('a copy moves from its toast to the sync status once one is shown for its brain, and back when it goes', async () => {
  const edit = await kept('notes/plan.md', 'refused text', 'edit-refused');
  showRecoveredEdit(scope, edit);
  expect(shownRecoveredEditToast(edit.id).message).toMatch(/^A recovery copy of notes\/plan /);
  expect(recoveryCopyOffers()).toEqual([]);

  const leave = hostSyncStatus(scope.namespace);
  expect(noticeToast.clear).toHaveBeenCalledWith(toastId(`recovered-edit:${edit.id}`));
  expect(recoveryCopyOffers().map((offered) => offered.id)).toEqual([edit.id]);

  vi.mocked(noticeToast.show).mockClear();
  leave();
  expect(recoveryCopyOffers()).toEqual([]);
  expect(shownRecoveredEditToast(edit.id).message).toMatch(/^A recovery copy of notes\/plan /);
});

test('save keeps the copy until the server has the document, then opens it and shows nothing on the next start', async () => {
  const edit = await kept('folder/draft.md', '# Offline\n');
  const answer = Promise.withResolvers<SavedRecoveredDocument>();
  vi.mocked(saveRecoveredEditAsDocument).mockReturnValue(answer.promise);
  showRecoveredEdit(scope, edit);

  pressSave();
  pressSave();

  expect(saveRecoveredEditAsDocument).toHaveBeenCalledExactlyOnceWith(scope, edit);
  expect(await readRecoveredEdits(scope)).toEqual([edit]);

  answer.resolve({ path: storedDocumentPath('folder/draft (recovered).md') });

  await vi.waitFor(async () => expect(await readRecoveredEdits(scope)).toEqual([]));
  expect(navigateToHash).toHaveBeenCalledWith('#/folder/draft (recovered).md');
  await showOnNextStart();
  expect(noticeToast.show).not.toHaveBeenCalled();
});

test('a failed save keeps the copy, gives its buttons back and lets the person retry', async () => {
  const edit = await kept('notes.md', 'offline');
  vi.mocked(saveRecoveredEditAsDocument).mockRejectedValueOnce(new TypeError('Failed to fetch'));
  showRecoveredEdit(scope, edit);
  pressSave();
  await vi.waitFor(() =>
    expect(shownMessages()).toContainEqual({
      scope: 'account',
      title:
        'Could not save a new document. Your recovery copy is still on this device. Try again when connected.',
      tone: 'error',
    }),
  );
  expect(await readRecoveredEdits(scope)).toEqual([edit]);
  const save = msg`Save as new document`;
  expect(toastsAbout(edit)).toMatchObject([
    { actions: { main: { label: save, busy: false } } },
    { actions: { main: { label: save, busy: true } } },
    { actions: { main: { label: save, busy: false } } },
  ]);

  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValueOnce({
    path: storedDocumentPath('notes (recovered).md'),
  });
  pressSave();

  await vi.waitFor(async () => expect(await readRecoveredEdits(scope)).toEqual([]));
});

test('discard deletes only the copy it was pressed on, and the next start shows the other', async () => {
  const first = await kept('notes.md', 'first');
  const second = await kept('notes.md', 'second');
  showRecoveredEdit(scope, first);

  lastRecoveredEditToast().onDiscard();

  await vi.waitFor(async () => expect(await readRecoveredEdits(scope)).toEqual([second]));
  expect(noticeToast.clear).toHaveBeenCalledWith(toastId(`recovered-edit:${first.id}`));
  await showOnNextStart();
  expect(shownMessages().map(({ id }) => id)).toEqual([toastId(`recovered-edit:${second.id}`)]);
});

test('a copy is shown once, however often its page is opened again', async () => {
  const edit = await kept('notes.md', 'draft');
  showRecoveredEdit(scope, edit);
  showRecoveredEdit(scope, edit);

  expect(noticeToast.show).toHaveBeenCalledOnce();
});

test('edits that could not be kept tell the person to leave the window open', () => {
  const signal = getBrainScopeSignal();
  onTestFinished(() => clearRecoveryFailure('roadmap', signal));

  showRecoveryFailure('roadmap', signal);

  const shown = vi.mocked(noticeToast.show).mock.calls.at(-1)?.[0];
  expect({
    ...shown,
    title: renderedMessageText(shown?.title),
    description: renderedMessageText(shown?.description),
  }).toEqual({
    title: "Couldn't save a recovery copy",
    tone: 'error',
    id: toastId('recovery-failure'),
    description:
      'Your unsent edits are still in this window, but no copy of them could be kept on this device. Keep this window open.',
    lifetime: { kind: 'until-closed' },
    actions: undefined,
  });
});

test.each([
  [
    400,
    'BAD_REQUEST',
    'too_large',
    'Source exceeds the destination 4 MiB limit',
    'It is too large to save here. Download the recovery copy instead.',
  ],
  [
    413,
    'PAYLOAD_TOO_LARGE',
    null,
    'Request exceeds the destination 1 MiB request limit',
    'It is too large to save here. Download the recovery copy instead.',
  ],
  [503, 'SERVICE_UNAVAILABLE', 'busy', 'Project editing capacity is full', 'Try again.'],
] as const)(
  'a server refusal %s says what to do in place of the server message, and the copy can still be saved',
  async (status, code, reason, message, detail) => {
    const edit = await kept('limit.md', 'retained');
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://recovery.example',
      validation: 'except-outputs',
      fetch: async () =>
        Response.json(
          { code, message, ...(reason === null ? {} : { data: { reason } }) },
          { status },
        ),
    });
    const error = await client.brains.documents
      .create({ brainId: 'local', path: 'limit.md', content: edit.markdown })
      .catch((cause: unknown) => cause);
    vi.mocked(saveRecoveredEditAsDocument).mockRejectedValue(error);
    showRecoveredEdit(scope, edit);
    pressSave();

    await vi.waitFor(() =>
      expect(shownMessages()).toContainEqual({
        scope: 'account',
        title: `Could not save a new document. Your recovery copy is still on this device. ${detail}`,
        tone: 'error',
      }),
    );
    expect(await readRecoveredEdits(scope)).toEqual([edit]);
    expect(lastRecoveredEditToast().onSave).toBeTypeOf('function');
  },
);

test('a save whose brain changed says so, and the copy can still be saved', async () => {
  const edit = await kept('destination.md', 'retained');
  vi.mocked(saveRecoveredEditAsDocument).mockRejectedValue(new RecoveryDestinationChangedError());
  showRecoveredEdit(scope, edit);
  pressSave();

  await vi.waitFor(() =>
    expect(shownMessages()).toContainEqual({
      scope: 'account',
      title: 'The destination changed. Your recovery copy is still on this device.',
      tone: 'error',
    }),
  );
  expect(await readRecoveredEdits(scope)).toEqual([edit]);
  expect(lastRecoveredEditToast().onSave).toBeTypeOf('function');
});

test('a save that finishes after its brain was left does not open the document, and keeps the copy', async () => {
  const edit = await kept('left.md', 'retained');
  vi.mocked(saveRecoveredEditAsDocument).mockImplementation(async () => {
    vi.mocked(ownsRecoveryBrain).mockReturnValue(false);
    return { path: storedDocumentPath('left (recovered).md') };
  });
  showRecoveredEdit(scope, edit);
  pressSave();

  await vi.waitFor(() =>
    expect(lastRecoveredEditToast().message).toBe(
      'A new document was saved. Your recovery copy is still on this device.',
    ),
  );
  expect(await readRecoveredEdits(scope)).toEqual([{ ...edit, savedPath: 'left (recovered).md' }]);
  expect(navigateToHash).not.toHaveBeenCalled();
  expect(shownMessages().map(({ tone }) => tone)).not.toContain('error');
});

test('a copy that cannot be removed after its save says the document was saved, and cannot be saved twice', async () => {
  const edit = await kept('cleanup.md', 'retained');
  vi.mocked(store.removeRecoveredEdit).mockRejectedValueOnce(new Error('quota'));
  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValue({
    path: storedDocumentPath('cleanup (recovered).md'),
  });
  showRecoveredEdit(scope, edit);
  pressSave();

  await vi.waitFor(() =>
    expect(shownMessages()).toContainEqual({
      scope: 'account',
      title: 'A new document was saved. Your recovery copy is still on this device.',
      tone: 'error',
    }),
  );
  expect(await readRecoveredEdits(scope)).toEqual([
    { ...edit, savedPath: 'cleanup (recovered).md' },
  ]);
  expect(lastRecoveredEditToast().onSave).toBeUndefined();
});

test('a copy too large to open here can still be saved, and stays on this device across a restart', async () => {
  vi.mocked(recoveryDocumentCreation).mockReturnValue({ editorOpenByteLimit: 7 });
  const edit = await kept('large.md', '😀😀');
  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValue({
    path: storedDocumentPath('large (recovered).md'),
  });
  const saved =
    'A new document was saved, but it cannot be opened here. Your recovery copy is still on this device.';
  showRecoveredEdit(scope, edit);
  pressSave();

  await vi.waitFor(() => expect(lastRecoveredEditToast().message).toBe(saved));
  expect(await readRecoveredEdits(scope)).toEqual([{ ...edit, savedPath: 'large (recovered).md' }]);
  expect(lastRecoveredEditToast().onSave).toBeUndefined();
  expect(navigateToHash).not.toHaveBeenCalled();

  await showOnNextStart();
  expect(lastRecoveredEditToast().message).toBe(saved);
  expect(lastRecoveredEditToast().onSave).toBeUndefined();
});

test('a save that could not be marked on this device warns that saving again can make a second document', async () => {
  const edit = await kept('receipt.md', 'kept');
  vi.mocked(store.recordRecoveredEditSaved).mockRejectedValueOnce(new Error('quota'));
  vi.mocked(saveRecoveredEditAsDocument).mockResolvedValue({
    path: storedDocumentPath('receipt (recovered).md'),
  });
  showRecoveredEdit(scope, edit);
  pressSave();

  await vi.waitFor(() =>
    expect(shownMessages()).toContainEqual({
      scope: 'account',
      title:
        'A new document was saved, but its recovery copy could not be marked as saved. Download it before leaving. Saving again after a reload can create another document.',
      tone: 'error',
    }),
  );
  expect(await readRecoveredEdits(scope)).toEqual([edit]);
  expect(emitDocumentsChanged).toHaveBeenCalledWith(['files', 'backlinks', 'graph']);
  expect(lastRecoveredEditToast().onSave).toBeUndefined();
});

test.each([null, 3])(
  'a copy discarded while it was being saved lists the new document and only says it was saved (open limit %s)',
  async (editorOpenByteLimit) => {
    vi.mocked(recoveryDocumentCreation).mockReturnValue({ editorOpenByteLimit });
    const edit = await kept('discarded.md', 'kept');
    const answer = Promise.withResolvers<SavedRecoveredDocument>();
    vi.mocked(saveRecoveredEditAsDocument).mockReturnValue(answer.promise);
    showRecoveredEdit(scope, edit);
    pressSave();
    await store.removeRecoveredEdit(scope, edit.id);

    answer.resolve({ path: storedDocumentPath('discarded (recovered).md') });

    const id = toastId(`recovered-edit:${edit.id}`);
    await vi.waitFor(() =>
      expect(shownMessages().slice(2)).toEqual([
        { scope: 'account', title: 'Saved', tone: 'success' },
      ]),
    );
    expect(shownMessages().map((notice) => notice.id)).toEqual([id, id, undefined]);
    expect(noticeToast.clear).toHaveBeenCalledWith(id);
    expect(emitDocumentsChanged).toHaveBeenCalledWith(['files', 'backlinks', 'graph']);
    expect(navigateToHash).not.toHaveBeenCalled();
    expect(await readRecoveredEdits(scope)).toEqual([]);
  },
);
