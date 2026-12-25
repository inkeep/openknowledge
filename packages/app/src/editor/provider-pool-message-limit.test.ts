import { LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { CLOUD_REQUEST_MAX_BYTES } from '@inkeep/openknowledge-core/cloud-constants';
import { MESSAGE_TOO_BIG_CLOSE_CODE } from '@inkeep/openknowledge-core/collaboration-liveness';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { isCloudHost } from '../lib/brain-capabilities';
import { switchBrainScope } from '../lib/brain-scope';
import * as clientPersistence from './client-persistence';
import {
  localCopyOf,
  type OpenPage,
  openLoadingPage,
  openSavedCopy,
  openSavedPage,
  openTab,
  recoveredCopies,
  reopened,
  type Tab,
  textKeptOnDevice,
  textOf,
  type,
} from './provider-pool-tab.test-helper';
import * as recoveredEdits from './recovered-edits';
import { currentRecoveryFailure } from './recovery-failure';
import * as replayOutbox from './replay-outbox';
import { receivePageFromServer, serverPage } from './server-frames.test-helper';

const LIMIT = LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT;

function showCloudBrain(): void {
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { pathname: '/acme/notes' },
      CustomEvent,
      Event,
    }),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  expect(isCloudHost()).toBe(true);
}

function pasteFittingWithoutItsFrame(page: OpenPage): void {
  const { document } = page.provider;
  const saved = Y.encodeStateVector(document);
  const probe = new Y.Doc();
  probe.clientID = document.clientID;
  Y.applyUpdate(probe, Y.encodeStateAsUpdate(document));
  probe.getText('source').insert(0, 'x'.repeat(LIMIT));
  const overhead = Y.encodeStateAsUpdate(probe, saved).byteLength - LIMIT;
  type(page, 'x'.repeat(LIMIT - overhead));
  expect(Y.encodeStateAsUpdate(document, saved).byteLength).toBe(LIMIT);
}

const paste = (bytes: number) => (page: OpenPage) => type(page, 'x'.repeat(bytes));

const openUnsynced = async () => {
  const tab = openTab();
  return { tab, page: await openLoadingPage(tab) };
};
const openSaved = (text?: string) => async () => {
  const tab = openTab();
  return { tab, page: await openSavedPage(tab, { text }) };
};
const openSavedInCloud = () => {
  showCloudBrain();
  return openSaved()();
};

test.each([
  ['a paste over the limit', openSaved(), paste(LIMIT + 1)],
  ['a paste that fits only without its frame', openSaved(), pasteFittingWithoutItsFrame],
  ['a paste before the page first synced', openUnsynced, paste(LIMIT + 1)],
  ['a paste into the copy kept on this device', openSavedCopy, paste(LIMIT + 1)],
  ['a paste over the Cloud limit', openSavedInCloud, paste(CLOUD_REQUEST_MAX_BYTES + 1)],
])(
  '%s, which closes the connection, is kept as a recovered copy and not sent again',
  async (_, open, edit) => {
    const { tab, page } = await open();
    edit(page);
    const words = textOf(page);

    tab.socket().closeFromServer(MESSAGE_TOO_BIG_CLOSE_CODE, '');

    expect(page.provider.isAttached).toBe(false);
    const again = await reopened(tab, page);
    expect(tab.pool.getActive()).toBe(again);
    expect(textOf(again)).toBe('');
    const [copy, ...others] = await recoveredCopies(tab, page);
    expect(copy?.markdown === words).toBe(true);
    expect(copy?.reason).toBe('edit-refused');
    expect(others).toEqual([]);
  },
);

test.each([
  ['a line typed beside saved text over the limit', openSaved('s'.repeat(LIMIT + 1)), 20, 1009],
  ['a paste over the local limit in a Cloud brain', openSavedInCloud, LIMIT + 1, 1009],
  ['a large paste when the connection only dropped', openSaved(), LIMIT + 1, 1006],
])('%s: the words stay in the page to be sent again', async (_, open, bytes, code) => {
  const { tab, page } = await open();
  paste(bytes)(page);
  const text = textOf(page);

  tab.socket().closeFromServer(code, '');

  expect(page.provider.isAttached).toBe(true);
  expect(await recoveredCopies(tab, page)).toEqual([]);
  expect(tab.pool.getActive()).toBe(page);
  expect(textOf(page) === text).toBe(true);
});

describe('a page whose paste was refused, when this device cannot clear what it stored', () => {
  const storageFails = () => new DOMException('storage failed', 'UnknownError');
  const refusePaste = (tab: Tab) => tab.socket().closeFromServer(MESSAGE_TOO_BIG_CLOSE_CODE, '');

  const closeProvider = ({ provider }: OpenPage) =>
    emitProviderEvent(provider, 'close', {
      event: { code: MESSAGE_TOO_BIG_CLOSE_CODE, reason: '' },
    });

  function pasteInto(page: OpenPage, letter = 'x'): string {
    type(page, letter.repeat(LIMIT + 1));
    return textOf(page);
  }

  async function backAsSaved(tab: Tab, page: OpenPage): Promise<OpenPage> {
    const again = await reopened(tab, page);
    expect(tab.pool.getActive() === again, 'the page is shown again').toBe(true);
    expect(textOf(again)).toBe('');
    return again;
  }

  async function pasteStoredOnDevice(server = serverPage('Saved text.')) {
    const tab = openTab();
    const page = await openSavedPage(tab, { server });
    const words = pasteInto(page);
    const copy = await localCopyOf(page);
    await copy.flushFullState();
    return { tab, page, words, copy };
  }

  function onDeletion(...answers: (() => Promise<void>)[]) {
    const deleting = vi.spyOn(clientPersistence, 'deleteCopyDatabase');
    for (const answer of answers.slice(0, -1)) deleting.mockImplementationOnce(answer);
    for (const answer of answers.slice(-1)) deleting.mockImplementation(answer);
    onTestFinished(() => deleting.mockRestore());
    return deleting;
  }

  test.each([
    ['its copy cannot be deleted', () => Promise.reject(storageFails())],
    ['nothing says whether its copy was deleted', () => new Promise<void>(() => {})],
  ])('comes back as saved, with the paste in a recovered copy, when %s', async (_, answer) => {
    const tab = openTab({ server: null, clearDataTimeoutMs: 500 });
    const page = await openSavedPage(tab);
    const deleting = onDeletion(answer);
    const words = pasteInto(page);

    refusePaste(tab);

    await backAsSaved(tab, page);
    expect(deleting).toHaveBeenCalled();
    expect(currentRecoveryFailure()).toBeNull();
    const copies = await recoveredCopies(tab, page);
    expect(copies.map(({ markdown }) => markdown === words)).toEqual([true]);
  });

  test('does not take the paste back from a copy that can be neither deleted nor read', async () => {
    const withoutLineage = new Y.Doc();
    withoutLineage.getText('source').insert(0, 'Saved text.');
    const { tab, page, words, copy } = await pasteStoredOnDevice(withoutLineage);
    const read = vi.spyOn(recoveredEdits, 'readStoredDocument');
    onTestFinished(() => read.mockRestore());
    copy.clearData = () => {
      read.mockClear().mockRejectedValue(storageFails());
      return Promise.reject(storageFails());
    };

    refusePaste(tab);

    const again = await backAsSaved(tab, page);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    expect((await textKeptOnDevice(tab, page)) === words, 'the copy still has the paste').toBe(
      true,
    );
    expect(textOf(again)).toBe('');
  });

  test('comes back as saved when another window wrote to its copy and that text cannot be kept at first', async () => {
    const { tab, page, copy } = await pasteStoredOnDevice();
    const queued = vi.spyOn(replayOutbox, 'readReplayOutboxEntry');
    onTestFinished(() => queued.mockRestore());
    copy.clearData = () => {
      queued.mockRejectedValueOnce(storageFails());
      return Promise.reject(new clientPersistence.StoredCopyChangedError('the copy'));
    };

    refusePaste(tab);

    const again = await backAsSaved(tab, page);
    await localCopyOf(again);
    expect(textOf(again)).toBe('');
  });

  test('stays closed when its tab was closed while the paste was being saved and that failed', async () => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const tab = openTab({ server: null });
    const page = await openSavedPage(tab);
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<never>();
    const save = vi.spyOn(recoveredEdits, 'saveRecoveredEdit').mockImplementation(() => {
      asked.resolve();
      return answer.promise;
    });
    onTestFinished(() => save.mockRestore());
    pasteInto(page);
    refusePaste(tab);
    await asked.promise;

    tab.pool.closeTab(page.documentPath);
    answer.reject(new DOMException('full', 'QuotaExceededError'));
    await vi.waitFor(() => expect(currentRecoveryFailure()).not.toBeNull());
    await new Promise((turn) => setImmediate(turn));

    expect(tab.pool.has(page.documentPath)).toBe(false);
  });

  test.each([
    ['then works', () => Promise.resolve()],
    ['then fails too', () => Promise.reject(storageFails())],
  ])(
    'comes back once more after a second refused paste, which is kept too, made while the deletion tried again %s',
    async (_, second) => {
      const tab = openTab({ server: null });
      const page = await openSavedPage(tab);
      const asked = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      onDeletion(
        () => Promise.reject(storageFails()),
        () => {
          asked.resolve();
          return go.promise.then(second);
        },
        () => Promise.resolve(),
      );
      const words = pasteInto(page);
      refusePaste(tab);
      const again = await backAsSaved(tab, page);
      await asked.promise;
      receivePageFromServer(again.provider, serverPage(''));
      const more = pasteInto(again, 'y');
      closeProvider(again);
      go.resolve();

      await backAsSaved(tab, again);

      const copies = await recoveredCopies(tab, page);
      expect(copies).toHaveLength(2);
      for (const kept of [words, more])
        expect(copies.some(({ markdown }) => markdown === kept)).toBe(true);
    },
  );

  test.each([
    ['was deleted', () => Promise.resolve()],
    ['could not be deleted', () => Promise.reject(storageFails())],
  ])('is not opened again when the app closed before its copy %s', async (_, outcome) => {
    const tab = openTab({ server: null });
    const page = await openSavedPage(tab);
    const asked = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    onDeletion(() => {
      asked.resolve();
      return go.promise.then(outcome);
    });
    pasteInto(page);
    refusePaste(tab);
    await asked.promise;
    const opened = vi.spyOn(tab.pool, 'open');

    tab.pool.dispose();
    go.resolve();
    await new Promise((turn) => setImmediate(turn));

    expect(opened).not.toHaveBeenCalled();
  });
});
