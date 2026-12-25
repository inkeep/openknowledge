import { expect, test, vi } from 'vitest';
import {
  leave,
  localCopyOf,
  openLoadingPage,
  openSavedCopy,
  openSavedPage,
  openTab,
  recoveredCopies,
  showPage,
  textKeptOnDevice,
  textOf,
  type,
} from './provider-pool-tab.test-helper';
import { receivePageFromServer, serverPage } from './server-frames.test-helper';

test.each(['open', 'closed'])(
  'a removed page that was %s leaves nothing of its text on this device',
  async (state) => {
    const { tab: earlier, page } = await openSavedCopy();
    if (state === 'closed') await leave(earlier);
    const tab = state === 'open' ? earlier : openTab({ brain: earlier.brain, server: null });

    await tab.pool.closeAndClearPersistence(page.documentPath);

    expect(tab.pool.has(page.documentPath)).toBe(false);
    expect(await textKeptOnDevice(tab, page)).toBe('');
  },
);

test('a page opened again while its old copy is still being removed shows none of it and gets a copy of its own', async () => {
  const tab = openTab();
  const removed = await openSavedPage(tab);
  const copy = await localCopyOf(removed);
  const remove = copy.clearData.bind(copy);
  const storage = Promise.withResolvers<void>();
  const removals = vi.spyOn(copy, 'clearData').mockImplementation(async () => {
    await storage.promise;
    await remove();
  });
  const removing = tab.pool.closeAndClearPersistence(removed.documentPath);
  await vi.waitFor(() => expect(removals).toHaveBeenCalled());

  const page = showPage(tab, removed.documentPath);
  receivePageFromServer(page.provider, serverPage('New page.', 'version-two'));
  expect(page.persistence).toBeNull();
  storage.resolve();
  await removing;

  await localCopyOf(page);
  expect(textOf(page)).toBe('New page.');
  await leave(tab);
  expect(await textKeptOnDevice(tab, removed)).toBe('New page.');
});

test('an old copy that could not be removed at first is removed before its page opens again', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const tab = openTab();
  const removed = await openSavedPage(tab);
  const copy = await localCopyOf(removed);
  vi.spyOn(copy, 'clearData').mockRejectedValueOnce(new Error('storage blocked'));
  await tab.pool.closeAndClearPersistence(removed.documentPath);

  const page = showPage(tab, removed.documentPath);
  receivePageFromServer(page.provider, serverPage('New page.', 'version-two'));

  await localCopyOf(page);
  expect(textOf(page)).toBe('New page.');
  await leave(tab);
  expect(await textKeptOnDevice(tab, removed)).toBe('New page.');
});

test("a page opens without a copy when this device's storage refuses to open, and its unsent words are offered as it closes", async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const refused = vi.fn(() => Promise.reject(new Error('storage blocked')));
  const tab = openTab({ peekStoredLineageEpoch: refused });
  const page = await openLoadingPage(tab);
  receivePageFromServer(page.provider, serverPage('Saved text.'));
  await expect(refused.mock.results[0]?.value).rejects.toThrow('storage blocked');
  type(page, 'Typed. ');

  tab.pool.close(page.documentPath);

  expect(await recoveredCopies(tab, page)).toMatchObject([{ markdown: 'Typed. Saved text.' }]);
});
