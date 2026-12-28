import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { SyncStatusDot } from '@/components/SyncStatusDot';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards, shownNotices } from '@/components/ui/base-toast.test-helper';
import { resolveStorageNamespace } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { navigateAfterBrainSave } from '@/lib/brain-session-ended';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  type RecoveredEditReason,
  readRecoveredEdits,
  recordRecoveredEditAnnounced,
  recordRecoveredEditSaved,
  removeRecoveredEdit,
  saveRecoveredEdit,
} from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import { recoveryCopyOffers } from './recovery-copy-offers';
import { localBrainScope } from './stored-names.test-helper';

vi.mock('./DocumentContext', () => ({ useDocumentContext: () => ({}) }));

const scope = {
  namespace: resolveStorageNamespace(),
  storageScope: localBrainScope(crypto.randomUUID()),
};

function openWindow() {
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
}

function closeWindow() {
  cleanup();
  switchBrainScope({ brainPath: null });
  toast.clearAll();
}

afterEach(async () => {
  for (const copy of recoveryCopyOffers())
    await act(async () => {
      await copy.onDiscard();
    });
  closeWindow();
  for (const copy of await readRecoveredEdits(scope)) await removeRecoveredEdit(scope, copy.id);
});

function keep(
  markdown: string,
  documentPath = 'Plan.md',
  reason: RecoveredEditReason = 'document-changed',
) {
  return saveRecoveredEdit(scope, {
    documentPath,
    branch: 'main',
    markdown,
    reason,
    editorKind: 'markdown',
  });
}

test.each(['Plan.md', 'Budget.md'])(
  'resolving a new copy of %s leaves the dismissed copy under the dot',
  async (documentPath) => {
    openWindow();
    const first = await keep('East');
    act(() => showRecoveredEdit(scope, first));
    await page.getByRole('button', { name: 'Close toast' }).click();
    await waitFor(() => expect(shownNotices()).toEqual([]));
    const second = await keep('West', documentPath);
    act(() => showRecoveredEdit(scope, second));
    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual([
        documentPath === 'Plan.md' ? 'Kept unsent edits to Plan' : 'Kept unsent edits to 2 pages',
      ]),
    );
    const [notice] = shownNoticeCards();
    await page.elementLocator(notice).getByRole('button', { name: 'Show' }).click();
    const items = page.getByTestId('sync-status-recovery-copies').getByRole('listitem');
    await expect.element(items).toHaveLength(2);
    await items
      .filter({ hasText: documentPath === 'Plan.md' ? 'West' : 'Budget' })
      .getByRole('button', { name: /Discard/ })
      .click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Discard copy' }).click();
    await expect.element(items).toHaveLength(1);
    await waitFor(() => expect(shownNotices()).toEqual([]));
    expect((await readRecoveredEdits(scope)).map(({ markdown }) => markdown)).toEqual(['East']);
  },
);

async function storedAnnouncements() {
  const later = await keep('Later', 'Later.md');
  await removeRecoveredEdit(scope, later.id);
  return (await readRecoveredEdits(scope)).map(({ markdown, announced }) => [markdown, announced]);
}

function hidePage() {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  onTestFinished(() => hidden.mockRestore());
  return async () => {
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
  };
}

function startLeaving() {
  const stopped = Promise.withResolvers<false>();
  const left = navigateAfterBrainSave(() => stopped.promise);
  const stay = async () => {
    stopped.resolve(false);
    await act(() => left);
  };
  onTestFinished(stay);
  return stay;
}

test.each([
  { page: 'hidden', begin: hidePage },
  { page: 'being left', begin: startLeaving },
])('a notice counts as shown only once the page is no longer $page', async ({ begin }) => {
  const end = begin();
  openWindow();
  const copy = await keep('North');
  act(() => showRecoveredEdit(scope, copy));
  await waitFor(() => expect(shownNotices()).toHaveLength(1));
  expect(await storedAnnouncements()).toEqual([['North', undefined]]);
  await end();
  await expect.poll(storedAnnouncements).toEqual([['North', true]]);
  expect(shownNotices()).toHaveLength(1);
});

test('a notice closed while the page is being left stays closed when an edit is refused', async () => {
  startLeaving();
  openWindow();
  const copy = await keep('North');
  act(() => showRecoveredEdit(scope, copy));
  await page.getByRole('button', { name: 'Close toast' }).click();
  await waitFor(() => expect(shownNotices()).toEqual([]));
  const refused = await keep('South', 'Budget.md', 'edit-refused');
  act(() => showRecoveredEdit(scope, refused));
  await waitFor(() =>
    expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't save Budget"]),
  );
});

test('a version discarded while the page is being left does not come back when the page stays', async () => {
  const stay = startLeaving();
  openWindow();
  const first = await keep('East');
  const second = await keep('West');
  act(() => {
    showRecoveredEdit(scope, first);
    showRecoveredEdit(scope, second);
  });
  await waitFor(() => expect(shownNotices()).toHaveLength(1));
  await act(async () => {
    await recoveryCopyOffers()
      .find(({ id }) => id === first.id)
      ?.onDiscard();
  });
  await stay();
  await expect.poll(storedAnnouncements).toEqual([['West', true]]);
  expect(recoveryCopyOffers().map(({ id }) => id)).toEqual([second.id]);
});

test('a second version that arrives under an open notice counts as announced too', async () => {
  openWindow();
  const first = await keep('East');
  act(() => showRecoveredEdit(scope, first));
  await expect.poll(storedAnnouncements).toEqual([['East', true]]);
  const second = await keep('West');
  act(() => showRecoveredEdit(scope, second));
  await expect
    .poll(async () => (await storedAnnouncements()).toSorted())
    .toEqual([
      ['East', true],
      ['West', true],
    ]);
  expect(shownNotices().map(({ title }) => title)).toEqual(['Kept unsent edits to Plan']);
});

test('an announced copy retained after a save still has its own notice in a window without a dot', async () => {
  const copy = await keep('South');
  await recordRecoveredEditSaved(scope, copy.id, 'Plan (recovered).md');
  await recordRecoveredEditAnnounced(scope, copy.id);
  renderWithI18n(<BaseToaster />);
  for (const stored of await readRecoveredEdits(scope)) act(() => showRecoveredEdit(scope, stored));
  await screen.findByRole('button', { name: 'Download recovery copy' });
  expect(shownNotices()).toHaveLength(1);

  renderWithI18n(<SyncStatusDot />);
  await page.getByTestId('sync-status-dot').click();
  await screen.findByRole('button', { name: 'Download recovery copy of Plan' });
  expect(shownNotices()).toEqual([]);
});
