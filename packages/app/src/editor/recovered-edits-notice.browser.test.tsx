import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SyncStatusIndicator } from '@/components/SyncStatusDot';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { resolveStorageNamespace } from '@/lib/brain-capabilities';
import {
  beginPageAccountSignOut,
  bindPageAccount,
  cancelPageAccountSignOut,
  endPageAccountSession,
  notePageAccountChanged,
  resetPageAccountForTests,
  takeBackPageAccountChange,
} from '@/lib/page-account';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { readRecoveredEdits, removeRecoveredEdit, saveRecoveredEdit } from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import { saveRecoveredEditAsDocument } from './recovered-edits-save';
import { clearRecoveryFailure } from './recovery-failure';
import { cloudBrainScope, localBrainScope } from './stored-names.test-helper';

vi.mock('./recovered-edits-save', () => ({
  saveRecoveredEditAsDocument: vi.fn(),
  ownsRecoveryBrain: vi.fn(() => true),
  recoveryDocumentCreation: vi.fn(() => ({ editorOpenByteLimit: null })),
  subscribeRecoveryDocumentCreation: vi.fn(() => () => {}),
  RecoveryDestinationChangedError: class extends Error {},
}));

const scope = { namespace: '/projects/recovery-notice', storageScope: localBrainScope() };

afterEach(async () => {
  cleanup();
  toast.clearAll();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.mocked(saveRecoveredEditAsDocument).mockReset();
  for (const edit of await readRecoveredEdits(scope)) await removeRecoveredEdit(scope, edit.id);
});

const BRAIN = '5b0c7f9e-2d41-4c8a-9e3f-6a1b2c3d4e5f';
const cloudScope = {
  namespace: BRAIN,
  accountId: 'member-a',
  storageScope: cloudBrainScope('member-a', BRAIN),
};

async function showKeptCopy(from: typeof scope | typeof cloudScope) {
  const edit = await saveRecoveredEdit(from, {
    documentPath: 'field-notes.md',
    branch: 'main',
    markdown: 'Typed last\n',
    reason: 'document-deleted',
    editorKind: undefined,
  });
  onTestFinished(async () => {
    endPageAccountSession();
    resetPageAccountForTests();
    toast.clearAll();
    await removeRecoveredEdit(from, edit.id);
  });
  bindPageAccount('member-a');
  renderWithI18n(<BaseToaster />);
  showRecoveredEdit(from, edit);
  const card = page.getByRole('dialog', { name: /^Unsent edits to field-notes/ });
  await expect.element(card).toBeVisible();
  return { edit, card };
}

test('a kept copy leaves the screen with its account and is offered again when that account is back', async () => {
  const { edit, card } = await showKeptCopy(cloudScope);
  beginPageAccountSignOut();
  await expect.element(card).not.toBeInTheDocument();
  cancelPageAccountSignOut();
  await expect.element(card).toBeVisible();
  endPageAccountSession();
  await expect.element(card).not.toBeInTheDocument();
  resetPageAccountForTests();
  bindPageAccount('member-a');
  showRecoveredEdit(cloudScope, edit);
  await expect.element(card).toBeVisible();
  expect(await readRecoveredEdits(cloudScope)).toEqual([edit]);
});

test('a kept copy is gone while another account answers, and back when that was a mistake', async () => {
  const { card } = await showKeptCopy(cloudScope);
  notePageAccountChanged();
  await expect.element(card).not.toBeInTheDocument();
  expect(takeBackPageAccountChange()).toBe(true);
  await expect.element(card).toBeVisible();
});

const WAYS_TO_LEAVE = {
  'is signing out': beginPageAccountSignOut,
  'is not the one that answers': notePageAccountChanged,
  'has signed out': endPageAccountSession,
};

test.each(
  ['Download recovery copy', 'Save as new document', 'Discard copy'].flatMap((name) =>
    Object.entries(WAYS_TO_LEAVE).map(([when, leave]) => ({ name, when, leave })),
  ),
)('a click on "$name" that comes when the account $when does nothing', async ({ name, leave }) => {
  const saved = captureDownloads();
  const { edit, card } = await showKeptCopy(cloudScope);
  if (name === 'Discard copy')
    await card.getByRole('button', { name: 'Discard recovery copy' }).click();
  const button = page.getByRole('button', { name, exact: true }).element();
  leave();
  if (!(button instanceof HTMLElement)) throw new Error('Expected a button');
  button.click();
  await expect.element(card).not.toBeInTheDocument();
  expect(saved).toEqual([]);
  expect(saveRecoveredEditAsDocument).not.toHaveBeenCalled();
  expect(await readRecoveredEdits(cloudScope)).toEqual([edit]);
});

async function beginSavingKeptCopy(from: typeof scope | typeof cloudScope = cloudScope) {
  const pending = Promise.withResolvers<never>();
  vi.mocked(saveRecoveredEditAsDocument).mockReturnValueOnce(pending.promise);
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { card } = await showKeptCopy(from);
  await card.getByRole('button', { name: 'Save as new document' }).click();
  await vi.waitFor(() => expect(saveRecoveredEditAsDocument).toHaveBeenCalledOnce());
  return { card, pending, warned };
}

test('a save that fails while its account is signing out says so until the account has left', async () => {
  const { pending } = await beginSavingKeptCopy();
  beginPageAccountSignOut();
  pending.reject(new TypeError('offline'));
  const failure = page.getByRole('dialog', { name: /^Could not save a new document/ });
  await expect.element(failure).toBeVisible();
  endPageAccountSession();
  await expect.element(failure).not.toBeInTheDocument();
});

test('a save that fails after its account has left says nothing', async () => {
  const { card, pending, warned } = await beginSavingKeptCopy();
  endPageAccountSession();
  pending.reject(new TypeError('offline'));
  await vi.waitFor(() => expect(warned).toHaveBeenCalled());
  await expect.element(card).not.toBeInTheDocument();
  expect(visibleToastTitles()).toEqual([]);
});

test("a save for a folder's brain that fails once the account has signed out still says so", async () => {
  const { card, pending } = await beginSavingKeptCopy(scope);
  endPageAccountSession();
  pending.reject(new TypeError('offline'));
  await expect
    .element(page.getByRole('dialog', { name: /^Could not save a new document/ }))
    .toBeVisible();
  await card.getByRole('button', { name: 'Discard recovery copy' }).click();
  await confirmDiscard();
  await expect.element(card).not.toBeInTheDocument();
});

test("a kept copy of a folder's brain can still be discarded once the account has signed out", async () => {
  const { card } = await showKeptCopy(scope);
  beginPageAccountSignOut();
  endPageAccountSession();
  await card.getByRole('button', { name: 'Discard recovery copy' }).click();
  await confirmDiscard();
  await expect.element(card).not.toBeInTheDocument();
  expect(await readRecoveredEdits(scope)).toEqual([]);
});

function visibleToastTitles() {
  return shownNotices().map(({ title }) => title);
}

function confirmDiscard() {
  return page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Discard copy', exact: true })
    .click();
}

function captureDownloads() {
  const saved: { name: string; blob: Blob }[] = [];
  let pending: Blob | undefined;
  vi.spyOn(URL, 'createObjectURL').mockImplementation((value: Blob | MediaSource) => {
    if (!(value instanceof Blob)) throw new Error('Expected a Blob');
    pending = value;
    return 'blob:recovered';
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    if (pending !== undefined) saved.push({ name: this.download, blob: pending });
  });
  return saved;
}

test('the protected recovery notice downloads its stored bytes and discards only that copy', async () => {
  const markdown = 'Preserved 😀 draft\n';
  const edit = await saveRecoveredEdit(scope, {
    documentPath: 'draft.md',
    branch: 'main',
    markdown,
    reason: 'document-deleted',
    editorKind: undefined,
  });
  const other = await saveRecoveredEdit(scope, {
    documentPath: 'other.md',
    branch: 'main',
    markdown: 'Different bytes',
    editorKind: undefined,
  });
  const stored = (await readRecoveredEdits(scope)).find(({ id }) => id === edit.id);
  if (!stored) throw new Error('Expected persisted draft');
  const saved = captureDownloads();
  renderWithI18n(<BaseToaster />);
  showRecoveredEdit(scope, stored);
  const card = page.getByRole('dialog', {
    name: 'Unsent edits to draft were saved on this device because the document was deleted elsewhere.',
  });
  await expect.element(card).toBeVisible();
  await expect.element(card.getByRole('button', { name: 'Close toast' })).not.toBeInTheDocument();
  await expect.element(card.getByRole('button', { name: 'Copy message' })).not.toBeInTheDocument();
  const originalCard = card.element();
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  const translated = page.getByRole('dialog', {
    name: 'Los cambios sin enviar de draft se guardaron en este dispositivo porque el documento se eliminó en otro lugar.',
  });
  await expect.element(translated).toBeVisible();
  expect(translated.element()).toBe(originalCard);
  await expect
    .element(translated.getByRole('button', { name: 'Guardar como documento nuevo' }))
    .toBeEnabled();
  await expect
    .element(translated.getByRole('button', { name: 'Descartar copia de recuperación' }))
    .toBeEnabled();
  await translated.getByRole('button', { name: 'Descargar copia de recuperación' }).click();
  await dynamicActivate('en');
  expect(saved.map(({ name }) => name)).toEqual(['draft-unsaved.md']);
  expect(await saved[0]?.blob.text()).toBe(markdown);
  expect(await readRecoveredEdits(scope)).toEqual(expect.arrayContaining([edit, other]));
  await expect.element(card).toBeVisible();
  const discard = card.getByRole('button', { name: 'Discard recovery copy' });
  const invoker = discard.element();
  await discard.click();
  expect(await readRecoveredEdits(scope)).toEqual(expect.arrayContaining([edit, other]));
  const question = page.getByRole('alertdialog', { name: 'Discard the recovery copy of draft?' });
  const keep = question.getByRole('button', { name: 'Keep copy' });
  await expect.element(keep).toHaveFocus();
  await keep.click();
  await expect.element(page.elementLocator(invoker)).toHaveFocus();
  expect(await readRecoveredEdits(scope)).toEqual(expect.arrayContaining([edit, other]));
  await discard.click();
  await question.getByRole('button', { name: 'Discard copy', exact: true }).click();
  await expect.element(card).not.toBeInTheDocument();
  expect(await readRecoveredEdits(scope)).toEqual([other]);
});

test('the standalone recovery failure reports a pending retry and keeps the notice when that retry fails', async ({
  onTestFinished,
}) => {
  const edits = 'one unsent draft';
  const { signal } = new AbortController();
  const pending = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  let attempts = 0;
  onTestFinished(() => {
    clearRecoveryFailure(edits, signal);
    pending.resolve();
    next.resolve();
  });
  renderWithI18n(<BaseToaster />);
  showRecoveryFailure(edits, signal, () => {
    attempts += 1;
    return attempts === 1 ? pending.promise : next.promise;
  });
  const card = page.getByRole('dialog', { name: "Couldn't save a recovery copy" });
  await card.getByRole('button', { name: 'Try again' }).click();
  const busy = card.getByRole('button', { name: 'Trying again' });
  await expect.element(busy).toBeDisabled();
  await userEvent.keyboard('{Enter}{Space}');
  expect(attempts).toBe(1);
  pending.resolve();
  await expect
    .element(card)
    .toHaveAccessibleDescription(
      "Your unsent edits are still in this window, but no copy of them could be kept on this device. Keep this window open. Still couldn't keep a copy.",
    );
  await expect.element(card.getByRole('button', { name: 'Try again' })).toBeEnabled();
  await card.getByRole('button', { name: 'Try again' }).click();
  await expect.element(busy).toBeDisabled();
  expect(card.element()).toHaveAccessibleDescription(/Still couldn't keep a copy/);
});

test('kept copies are read, downloaded and discarded from the sync status after their editors are gone, with no notice of their own', async () => {
  const originalViewport = { width: innerWidth, height: innerHeight };
  onTestFinished(() => page.viewport(originalViewport.width, originalViewport.height));
  await page.viewport(320, 800);
  const markdown = 'Preserved 😀 source';
  const shownScope = { namespace: resolveStorageNamespace(), storageScope: localBrainScope() };
  const edit = await saveRecoveredEdit(shownScope, {
    documentPath: 'Fieldwork/refused.md',
    branch: 'main',
    markdown,
    reason: 'edit-refused',
    editorKind: undefined,
  });
  onTestFinished(() => removeRecoveredEdit(shownScope, edit.id));
  const other = await saveRecoveredEdit(shownScope, {
    documentPath: 'Planning/refused.md',
    branch: 'main',
    markdown: 'Different field notes',
    reason: 'document-changed',
    editorKind: undefined,
  });
  onTestFinished(() => removeRecoveredEdit(shownScope, other.id));
  const saved = captureDownloads();
  const restored = (await readRecoveredEdits(shownScope)).find(
    (candidate) => candidate.id === edit.id,
  );
  if (!restored) throw new Error('Expected persisted copy');
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusIndicator
        issues={[{ kind: 'save-refused', documentPaths: [edit.documentPath, other.documentPath] }]}
        brain="local"
      />
    </>,
  );
  await waitFor(() => expect(visibleToastTitles()).toEqual(["Couldn't save 2 pages"]));
  showRecoveredEdit(shownScope, restored);
  showRecoveredEdit(shownScope, other);
  await userEvent.click(screen.getByRole('button', { name: 'Show' }));
  const popover = await screen.findByTestId('sync-status-popover');
  expect(popover.textContent).toContain(
    'Unsent edits to Planning/refused were saved on this device because the document was changed elsewhere.',
  );
  await page
    .elementLocator(popover)
    .getByRole('button', { name: 'Download recovery copy of Fieldwork/refused' })
    .click();

  expect(saved.map(({ name }) => name)).toEqual(['refused-recovery.md']);
  expect(await saved[0]?.blob.text()).toBe(markdown);
  expect(await readRecoveredEdits(shownScope)).toContainEqual(edit);
  expect(visibleToastTitles()).toEqual(["Couldn't save 2 pages"]);
  const discard = page.getByRole('button', { name: 'Discard recovery copy of Fieldwork/refused' });
  const invoker = discard.element();
  await discard.click();
  const question = page.getByRole('alertdialog', { name: 'Discard the recovery copy of refused?' });
  await expect.element(question).toHaveAccessibleDescription(/Fieldwork\/refused/);
  await expect.element(question.getByRole('button', { name: 'Keep copy' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.elementLocator(invoker)).toHaveFocus();
  expect(await readRecoveredEdits(shownScope)).toEqual(expect.arrayContaining([edit, other]));
  await discard.click();
  await question.getByRole('button', { name: 'Discard copy', exact: true }).click();
  await expect.element(discard).not.toBeInTheDocument();
  expect(await readRecoveredEdits(shownScope)).toEqual([other]);
  await page.getByRole('button', { name: 'Download recovery copy of refused' }).click();
  expect(saved[1]?.name).toBe('refused-unsaved.md');
  expect(await saved[1]?.blob.text()).toBe(other.markdown);
  const lastDiscard = page.getByRole('button', { name: 'Discard recovery copy of refused' });
  await lastDiscard.click();
  await question.getByRole('button', { name: 'Discard copy', exact: true }).click();
  await expect.element(lastDiscard).not.toBeInTheDocument();
  expect(await readRecoveredEdits(shownScope)).toEqual([]);
});

test('two stored versions of one page show which text is which, and a hidden control in its name, before either is discarded', async () => {
  const shownScope = { namespace: resolveStorageNamespace(), storageScope: localBrainScope() };
  const documentPath = 'Fieldwork/Plan (final) \u202egnp.md';
  const create = (markdown: string) =>
    saveRecoveredEdit(shownScope, {
      documentPath,
      branch: 'main',
      reason: 'edit-refused',
      editorKind: undefined,
      markdown,
    });
  const shared = '# Survey notes\n'.repeat(12);
  const first = await create(`${shared}Meet at the north entrance.`);
  const second = await create(`${shared}Meet at the south entrance.`);
  onTestFinished(async () => {
    await removeRecoveredEdit(shownScope, first.id);
    await removeRecoveredEdit(shownScope, second.id);
  });
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusIndicator
        issues={[{ kind: 'save-refused', documentPaths: [documentPath] }]}
        brain="local"
      />
    </>,
  );
  for (const copy of await readRecoveredEdits(shownScope)) showRecoveredEdit(shownScope, copy);
  await page.getByTestId('sync-status-dot').click();
  const rows = page.getByTestId('sync-status-recovery-copies').getByRole('listitem');
  await expect.element(rows).toHaveLength(2);
  const north = rows.filter({ hasText: 'north entrance' });
  const south = rows.filter({ hasText: 'south entrance' });
  expect(
    rows
      .elements()
      .map((row) => row.textContent)
      .join(' '),
  ).toContain('north entrance');
  const discard = south.getByRole('button', {
    name: /Discard recovery copy of Plan \(final\) \\u202egnp/,
  });
  await expect.element(discard).toBeVisible();
  expect(document.body.textContent).not.toContain('\u202e');
  expect(discard.element().ariaLabel).not.toBe(
    north.getByRole('button', { name: /Discard recovery/ }).element().ariaLabel,
  );
  await discard.click();
  const question = page.getByRole('alertdialog');
  await expect.element(question).toHaveAccessibleDescription(/south entrance/);
  expect(document.body.textContent).not.toContain('\u202e');
  await expect.element(question.getByRole('button', { name: 'Keep copy' })).toHaveFocus();
  expect(await readRecoveredEdits(shownScope)).toEqual(expect.arrayContaining([first, second]));
  await confirmDiscard();
  await expect.element(rows).toHaveLength(1);
  expect(await readRecoveredEdits(shownScope)).toEqual([first]);
  const saved = captureDownloads();
  await rows.getByRole('button', { name: /Download recovery copy/ }).click();
  expect(await saved[0]?.blob.text()).toBe(first.markdown);
  await rows.getByRole('button', { name: /Discard recovery/ }).click();
  await confirmDiscard();
  await expect.element(rows).toHaveLength(0);
});
