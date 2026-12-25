import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core';
import { documentSavesRefusedNotice } from '@inkeep/openknowledge-core/document-save-notices';
import { expect, onTestFinished, test, vi } from 'vitest';
import { isDocRefusedForStorage } from '../lib/brain-storage-store';
import { AUTH_FRAME } from '../lib/fake-collab-socket.test-helper';
import { dismissDocumentSaveNotice, showDocumentSaveNotice } from './document-save-notices';
import {
  closeFromServer,
  openSavedPage,
  openTab,
  refuse,
  saveOnServer,
  type,
} from './provider-pool-tab.test-helper';

vi.mock('./document-save-notices', { spy: true });

async function openPage() {
  const tab = openTab();
  const page = await openSavedPage(tab);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(Math, 'random').mockReturnValue(1);
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const asked = () =>
    tab
      .socket()
      .sentKinds()
      .filter((kind) => kind === AUTH_FRAME).length;
  const asksDuring = async (event: () => unknown) => {
    const before = asked();
    await event();
    await vi.advanceTimersByTimeAsync(0);
    return asked() - before;
  };
  return {
    tab,
    page,
    asksDuring,
    asksAfter: (ms: number) => asksDuring(() => vi.advanceTimersByTimeAsync(ms)),
    saveTypedWords() {
      type(page, 'Typed. ');
      saveOnServer(tab, page);
    },
  };
}

test('a page the server closes, however often in a row, asks once to be let in again', async () => {
  const { page, asksDuring } = await openPage();
  const close = () => closeFromServer(page, 'Reset Connection');

  expect(await asksDuring(() => [close(), close(), close()])).toBe(1);
});

test('a page closed because the brain is busy asks again once, after a pause', async () => {
  const { page, asksDuring, asksAfter } = await openPage();
  const { residentLimit } = COLLABORATION_REJECTION;

  const asks = await asksDuring(() => {
    refuse(page, residentLimit);
    closeFromServer(page, residentLimit);
  });

  expect(asks).toBe(0);
  expect(await asksAfter(30_000)).toBe(1);
});

test.each(['project-storage-full', 'brain-storage-full'])(
  'a page closed for %s says so and asks again every minute until it is saved',
  async (reason) => {
    const { tab, page, asksDuring, asksAfter, saveTypedWords } = await openPage();
    const close = () => closeFromServer(page, reason);
    expect(await asksDuring(() => [close(), close()])).toBe(0);
    expect(isDocRefusedForStorage(page.documentPath)).toBe(true);
    expect(await asksAfter(59_999)).toBe(0);
    expect(await asksAfter(1)).toBe(1);

    saveTypedWords();

    expect(isDocRefusedForStorage(page.documentPath)).toBe(false);
    close();
    tab.pool.close(page.documentPath);
    expect(isDocRefusedForStorage(page.documentPath)).toBe(false);
  },
);

test('a page whose saves are refused for full storage says so and asks again ever more slowly until it is saved', async () => {
  const { tab, page, asksDuring, asksAfter, saveTypedWords } = await openPage();
  const close = () => closeFromServer(page, 'saves-refused-storage-full');
  for (const seconds of [5, 10, 20, 40, 60, 60]) {
    expect(await asksDuring(() => [close(), close()])).toBe(0);
    expect(await asksAfter(seconds * 1_000 - 1)).toBe(0);
    expect(await asksAfter(1)).toBe(1);
  }
  expect(showDocumentSaveNotice).toHaveBeenCalledWith(
    page.documentPath,
    documentSavesRefusedNotice('storage-full'),
  );
  expect(dismissDocumentSaveNotice).not.toHaveBeenCalledWith(page.documentPath);

  saveTypedWords();

  expect(dismissDocumentSaveNotice).toHaveBeenCalledWith(page.documentPath);
  close();
  expect(await asksAfter(5_000)).toBe(1);
  vi.mocked(dismissDocumentSaveNotice).mockClear();
  tab.pool.close(page.documentPath);
  expect(dismissDocumentSaveNotice).toHaveBeenCalledWith(page.documentPath);
});
