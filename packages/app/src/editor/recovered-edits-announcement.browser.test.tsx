import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { SyncStatusDot } from '@/components/SyncStatusDot';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards, shownNotices } from '@/components/ui/base-toast.test-helper';
import { resolveStorageNamespace } from '@/lib/brain-capabilities';
import { enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { navigateAfterBrainSave } from '@/lib/brain-session-ended';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { refreshServerInfo } from '@/lib/server-info-refresh';
import { __resetStoresWrittenByServerInfoForTests } from '@/lib/server-info-refresh.test-helper';
import { brainStorageScope } from '@/lib/storage-scope';
import { toast } from '@/lib/toast';
import { serveBrainServerReads } from '@/test-utils/brain-server-reads.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { createBrainProviderPool } from './brain-provider-pool';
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

test.each(['document-changed', 'merge-unavailable'] as const)(
  'reopening a file on its own explains where its unsaved edits are kept (%s)',
  async (reason) => {
    const path = '/notes/Orchard.md';
    installDesktopBridgeStandIn({ windowKind: 'lone-file' });
    enterLoneFile(
      { path, documentName: 'Orchard.md', fileName: 'Orchard.md', origin: 'http://127.0.0.1:4310' },
      await loneFileDigest(path),
    );
    const file = { namespace: resolveStorageNamespace(), storageScope: brainStorageScope() };
    const copy = await saveRecoveredEdit(file, {
      documentPath: 'Orchard.md',
      branch: 'main',
      markdown: 'Apples',
      reason,
      editorKind: 'markdown',
    });
    serveBrainServerReads();
    openWindow();
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
    );
    const pool = createBrainProviderPool(session);
    onTestFinished(async () => {
      pool.dispose();
      session.dispose();
      vi.unstubAllGlobals();
      __resetStoresWrittenByServerInfoForTests();
      await removeRecoveredEdit(file, copy.id);
    });
    expect(await refreshServerInfo(pool)).toBe('answered');
    await page.getByRole('button', { name: 'Show' }).click();
    const item = page.getByTestId('sync-status-recovery-copies').getByRole('listitem');
    await expect.element(item).toBeVisible();
    expect(item.element().textContent).toContain(
      'Your edits could not be saved to Orchard. A recovery copy is on this device.',
    );
    expect(item.getByRole('button', { name: /Download recovery copy/ }).element()).toBeVisible();
    expect(item.getByRole('button', { name: /Save as new document/ }).query()).toBeNull();
  },
);

test('the notice quotes the missing words from the offline copy', async () => {
  openWindow();
  const copy = await keep('Take the ferry. Saved.', 'Plan.md', 'missing-words');
  act(() => showRecoveredEdit(scope, copy, 'Take the ferry.'));
  await waitFor(() =>
    expect(shownNotices().map(({ title }) => title)).toEqual(['Kept offline edits to Plan']),
  );
  await expect.element(page.getByText(/Take the ferry/)).toBeVisible();
  await page.getByRole('button', { name: 'Show' }).click();
  const copies = page.getByTestId('sync-status-recovery-copies');
  await expect.element(copies).toBeVisible();
  expect(copies.element().textContent).toContain(
    'When Plan synced, some words you wrote offline were missing. This copy has them.',
  );
});

test.each([true, false])(
  'a generic recovery never quotes the previous copy (dismissed %s)',
  async (dismissed) => {
    openWindow();
    const first = await keep('South', 'Plan.md', 'missing-words');
    act(() => showRecoveredEdit(scope, first, 'South'));
    await expect.element(page.getByText('South')).toBeVisible();
    if (dismissed) {
      await page.getByRole('button', { name: 'Close toast' }).click();
      await waitFor(() => expect(shownNotices()).toEqual([]));
    }
    const next = await keep('West', 'Budget.md');
    act(() => showRecoveredEdit(scope, next));
    await expect
      .poll(async () => (await storedAnnouncements()).toSorted())
      .toEqual([
        ['South', true],
        ['West', true],
      ]);
    expect(shownNoticeCards()[0]?.textContent).not.toContain('South');
  },
);

test('the notice quotes the missing words when another copy arrives with them', async () => {
  openWindow();
  const lost = await keep('South', 'Plan.md', 'missing-words');
  const other = await keep('West', 'Budget.md');
  act(() => {
    showRecoveredEdit(scope, lost, 'South');
    showRecoveredEdit(scope, other);
  });
  await expect
    .poll(async () => (await storedAnnouncements()).toSorted())
    .toEqual([
      ['South', true],
      ['West', true],
    ]);
  expect(shownNotices().map(({ title }) => title)).toEqual(['Kept recovery copies']);
  expect(shownNoticeCards()[0]?.textContent).toContain('South');
});

test('discarding the quoted version updates the quote on the open notice', async () => {
  openWindow();
  const first = await keep('South', 'Plan.md', 'missing-words');
  act(() => showRecoveredEdit(scope, first, 'South'));
  await expect.element(page.getByText('South')).toBeVisible();
  const next = await keep('West', 'Plan.md', 'missing-words');
  act(() => showRecoveredEdit(scope, next, 'West'));
  await expect.element(page.getByText('West')).toBeVisible();
  await act(async () => {
    await recoveryCopyOffers()
      .find((copy) => copy.id === next.id)
      ?.onDiscard();
  });
  await waitFor(() => expect(shownNoticeCards()[0]?.textContent).toContain('South'));
});

test('the quote does not cut through a combining mark', async () => {
  openWindow();
  const prefix = 'a'.repeat(79);
  const words = `${prefix}e\u0301nd`;
  const copy = await keep(words, 'Plan.md', 'missing-words');
  act(() => showRecoveredEdit(scope, copy, words));
  await waitFor(() => expect(shownNotices()).toHaveLength(1));
  expect(shownNoticeCards()[0]?.textContent).toContain(`${prefix}…`);
});
