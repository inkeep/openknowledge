import { forceCloseDatabase } from 'fake-indexeddb';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { noteDeviceHomeNavigation } from '../lib/brain-session-ended';
import { writeRowsAsAnotherTab } from './another-tab-copy.test-helper';
import { currentRecoveryFailure } from './recovery-failure';
import { type BrainPlace, openServedPage, ServedPage, soon } from './served-page.test-helper';
import { serverPage } from './server-frames.test-helper';

vi.mock('./recovered-edits-notice', { spy: true });

afterEach(() => void vi.restoreAllMocks());

const holds = (page: Y.Doc) => page.getText('source').insert(0, 'Saved.\n');

function copiesFailToOpen(copyName: string): () => void {
  const open = indexedDB.open.bind(indexedDB);
  const opens = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    if (name !== copyName) return open(name, version);
    const request = {
      error: new DOMException('Internal error opening backing store.', 'UnknownError'),
      onerror: null as ((event: { target: unknown }) => void) | null,
    };
    queueMicrotask(() => request.onerror?.({ target: request }));
    return request as unknown as IDBOpenDBRequest;
  });
  return () => opens.mockRestore();
}

async function notAttachedYet() {
  const page = new ServedPage('cloud', holds);
  const attach = page.holdStoredCopyLookup();
  await page.opens();
  await page.connects();
  expect(page.entry.persistence).toBeNull();
  return { page, attach };
}

async function cannotBeOpened(brain: BrainPlace = 'cloud') {
  const page = new ServedPage(brain, holds);
  const opensAgain = copiesFailToOpen(page.copyName);
  await page.opens();
  await page.connects();
  await expect(page.storedHere()).rejects.toThrow('Internal error opening backing store');
  return { page, opensAgain };
}

async function closedByTheBrowser(openPage = () => openServedPage({ holds })) {
  const connections: IDBDatabase[] = [];
  const open = indexedDB.open.bind(indexedDB);
  const opens = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    const request = open(name, version);
    request.addEventListener('success', () => connections.push(request.result));
    return request;
  });
  const page = await openPage();
  opens.mockRestore();
  for (const connection of connections) {
    if (connection.name !== page.copyName) continue;
    const closed = new Promise((resolve) => connection.addEventListener('close', resolve));
    // @ts-expect-error fake-indexeddb 6.2.5 types the parameter as the IDBDatabase constructor, not a connection
    forceCloseDatabase(connection);
    await closed;
  }
  return { page };
}

async function notAnsweredYet() {
  const page = new ServedPage('cloud', holds);
  page.holdStoredCopyLookup();
  await page.opens();
  expect(page.entry.hasSynced).toBe(false);
  return { page };
}

describe.each([
  { state: 'has no answer from the server and no copy on this device yet', open: notAnsweredYet },
  { state: 'has no copy on this device yet', open: notAttachedYet },
  { state: 'has a copy on this device that cannot be opened', open: () => cannotBeOpened() },
  {
    state: 'is on this computer and has a copy that cannot be opened',
    open: () => cannotBeOpened('this computer'),
  },
  { state: 'had its copy on this device closed by the browser', open: () => closedByTheBrowser() },
])('a page that $state', ({ open }) => {
  test('can be left when nothing was typed, and closes without a word', async () => {
    const { page } = await open();
    await expect(page.pool.prepareForNavigation()).resolves.toBeUndefined();
    await page.closes();
    expect(await page.offered()).toEqual([]);
    expect(currentRecoveryFailure()).toBeNull();
  });

  test('cannot be left with words typed in it', async () => {
    const { page } = await open();
    page.types('Typed.\n');
    const words = page.source.toString();
    await expect(page.pool.prepareForNavigation()).rejects.toThrow();
    expect(page.source.toString()).toBe(words);
  });

  test('offers what was typed after it was let go', async () => {
    const { page } = await open();
    await page.pool.prepareForNavigation();
    page.types('Typed.\n');
    const words = page.source.toString();
    await page.closes();
    expect(await page.offered()).toEqual([words]);
    expect(currentRecoveryFailure()).toBeNull();
  });
});

describe('a page whose copy on this device is not attached yet', () => {
  const losesItsPlace: Record<string, (page: ServedPage) => void> = {
    'other pages need its room': (page) => {
      for (let other = 0; other < 3; other += 1) page.pool.setActive(openAnother(page));
    },
    'its connection is tried again': (page) => page.pool.recycle(page.name),
  };

  function openAnother({ pool }: ServedPage): string {
    const name = `${crypto.randomUUID()}.md`;
    pool.open(name);
    return name;
  }

  test.each(
    Object.entries(losesItsPlace).flatMap(([when, happens]) => [
      { when, happens, words: 'are not sent', brain: 'cloud' as const, typed: true, stays: true },
      {
        when,
        happens,
        words: 'are not in its file',
        brain: 'this computer' as const,
        typed: true,
        stays: true,
      },
      { when, happens, words: 'are all sent', brain: 'cloud' as const, typed: false, stays: false },
    ]),
  )('stays open when $when only while its words $words', async (row) => {
    const page = new ServedPage(row.brain, holds);
    page.holdStoredCopyLookup();
    if (row.brain === 'this computer') page.server.saves(page);
    await page.opens();
    await page.connects();
    page.server.takes();
    if (row.typed) page.types('Typed.\n');
    if (row.brain === 'this computer') page.server.takes();
    const { entry } = page;
    row.happens(page);
    expect(page.pool.peek(page.name) === entry).toBe(row.stays);
    expect(await page.offered()).toEqual([]);
  });

  test('cannot be left with a deletion the server lacks', async () => {
    const { page } = await notAttachedYet();
    page.source.delete(0, 'Sav'.length);
    await expect(page.pool.prepareForNavigation()).rejects.toThrow();
  });

  test('cannot be left on this computer with words the server took and has not written to the file', async () => {
    const page = new ServedPage('this computer', holds);
    page.holdStoredCopyLookup();
    page.server.saves(page);
    await page.opens();
    await page.connects();
    page.types('Typed.\n');
    page.server.takes();
    await expect(page.pool.prepareForNavigation()).rejects.toThrow();
  });

  test('offers its unsent words when its tab closes, though the count of unanswered edits reads zero', async () => {
    const { page } = await notAttachedYet();
    page.server.takes();
    page.types('First. ');
    page.types('Second.\n');
    page.entry.provider.forceSync();
    page.server.takes(1);
    expect(page.entry.provider.unsyncedChanges).toBe(0);
    await page.closes();
    expect(await page.offered()).toEqual(['Saved.\nFirst. Second.\n']);
  });

  test.each([
    { words: 'the server lacks', brain: 'cloud' as const },
    { words: 'the server has not written to its file', brain: 'this computer' as const },
  ])('offers the words $words when its tab closes', async ({ brain }) => {
    const page = new ServedPage(brain, holds);
    page.holdStoredCopyLookup();
    if (brain === 'this computer') page.server.saves(page);
    await page.opens();
    await page.connects();
    page.server.takes();
    page.types('Typed.\n');
    if (brain === 'this computer') page.server.takes();
    await page.closes();
    expect(await page.offered()).toEqual(['Saved.\nTyped.\n']);
  });
});

describe('a page whose copy on this device cannot be opened', () => {
  test('says so when its tab closes with typed words, and keeps them once the copy opens again', async () => {
    const { page, opensAgain } = await cannotBeOpened();
    page.types('Typed.\n');
    await page.closes();
    const failure = currentRecoveryFailure();
    expect(failure).not.toBeNull();
    opensAgain();
    failure?.keepAgain?.();
    await soon(() => expect(currentRecoveryFailure()).toBeNull());
    expect(await page.copyOnDevice()).toBe('Saved.\nTyped.\n');
  });

  test('keeps what was typed after it was let go in the copy, if that opens again', async () => {
    const { page, opensAgain } = await cannotBeOpened();
    await page.pool.prepareForNavigation();
    opensAgain();
    page.types('Typed.\n');
    await page.closes();
    expect(await page.offered()).toEqual([]);
    expect(await page.copyOnDevice()).toBe('Saved.\nTyped.\n');
  });

  test('offers what was typed while its window went to the Home of this computer', async () => {
    const { page } = await cannotBeOpened('this computer');
    const departure = new AbortController().signal;
    await page.pool.prepareForNavigation(departure);
    noteDeviceHomeNavigation(departure, () => true);
    page.types('Typed.\n');
    page.pool.dispose();
    await page.kept();
    expect(await page.offered()).toEqual(['Saved.\nTyped.\n']);
    expect(currentRecoveryFailure()).toBeNull();
  });

  test('can be moved when nothing was typed in it', async () => {
    const { page, opensAgain } = await cannotBeOpened();
    opensAgain();
    await expect(
      page.pool.renameAndClearPersistence(page.name, `Archive/${page.name}`),
    ).resolves.toBeUndefined();
    expect(page.pool.has(page.name)).toBe(false);
    expect(await page.offered()).toEqual([]);
    expect(currentRecoveryFailure()).toBeNull();
  });

  test('keeps that copy when it is deleted elsewhere, saying so once words of its own are unsent and until the copy can be read', async () => {
    const earlier = await openServedPage({ holds });
    earlier.loses();
    earlier.types('Typed earlier.\n');
    await earlier.closes();
    for (const { typed, told } of [
      { typed: '', told: false },
      { typed: 'Typed.\n', told: true },
      { typed: '', told: true },
    ]) {
      const opensAgain = copiesFailToOpen(earlier.copyName);
      const page = new ServedPage('cloud', holds, earlier.name);
      await page.opens().catch(() => {});
      await page.connects();
      page.server.takes();
      page.types(typed);
      const deletion = page.isDeletedElsewhere();
      if (typed === '') await expect(deletion).resolves.toBeUndefined();
      else await expect(deletion).rejects.toThrow('Cannot preserve pending edits');
      expect(page.pool.has(page.name)).toBe(typed !== '');
      expect(currentRecoveryFailure() !== null).toBe(told);
      opensAgain();
      expect(await page.copyOnDevice()).toBe('Saved.\nTyped earlier.\n');
    }
  });
});

test('a page let go before its copy was attached keeps what is typed later in that copy', async () => {
  const { page, attach } = await notAttachedYet();
  await page.pool.prepareForNavigation();
  attach();
  await page.storedHere();
  page.types('Typed.\n');
  await page.closes();
  expect(await page.offered()).toEqual([]);
  expect(await page.copyOnDevice()).toBe('Saved.\nTyped.\n');
});

test('a page let go before its copy was attached closes without a word when that copy cannot be opened', async () => {
  const { page, attach } = await notAttachedYet();
  await page.pool.prepareForNavigation();
  copiesFailToOpen(page.copyName);
  attach();
  await expect(page.storedHere()).rejects.toThrow('Internal error opening backing store');
  await page.closes();
  expect(await page.offered()).toEqual([]);
  expect(currentRecoveryFailure()).toBeNull();
});

test('a page opened offline with words typed earlier cannot be left once the browser closed its copy', async () => {
  const earlier = await openServedPage({ holds });
  earlier.loses();
  earlier.types('Typed earlier.\n');
  await earlier.closes();
  const { page } = await closedByTheBrowser(async () => {
    const offline = new ServedPage('cloud', holds, earlier.name);
    await offline.opens();
    return offline;
  });
  expect(page.source.toString()).toBe('Saved.\nTyped earlier.\n');
  await expect(page.pool.prepareForNavigation()).rejects.toThrow('closed by the browser');
});

test('a page emptied after it was let go stays until its words are kept, when the browser closed its copy', async () => {
  const { page } = await closedByTheBrowser();
  await page.pool.prepareForNavigation();
  const { entry, source } = page;
  const destroyed = vi.fn();
  entry.provider.on('destroy', destroyed);
  source.delete(0, source.length);
  await page.closes();
  expect(currentRecoveryFailure()).not.toBeNull();
  expect(destroyed).not.toHaveBeenCalled();

  source.insert(0, 'Typed instead.\n');
  currentRecoveryFailure()?.keepAgain?.();
  await soon(() => expect(currentRecoveryFailure()).toBeNull());
  expect(destroyed).toHaveBeenCalled();
  expect(await page.offered()).toEqual(['Typed instead.\n']);
});

describe('a page whose copy on this device is still loading', () => {
  async function openedAgain() {
    const page = await openServedPage({ holds });
    await page.closes();
    page.pool.open(page.name);
    expect(page.entry.persistence?.synced).toBe(false);
    return page;
  }

  test('keeps what was typed when its tab closes', async () => {
    const page = await openedAgain();
    page.types('Typed.\n');
    await page.closes();
    expect((await page.copyOnDevice()).split('\n').sort()).toEqual(['', 'Saved.', 'Typed.']);
    expect(currentRecoveryFailure()).toBeNull();
  });

  test.each([
    { offers: 'nothing', typed: '', offered: [] },
    { offers: 'its typed words', typed: 'Typed.\n', offered: ['Saved.\nTyped.\n'] },
  ])(
    'is kept when its tab closes the first time it is opened here, and offers $offers once it is deleted',
    async ({ typed, offered }) => {
      const { page, attach } = await notAttachedYet();
      page.server.takes();
      await new Promise<void>((closed) => {
        page.whileNextCopyLoads = () => {
          page.types(typed);
          page.pool.close(page.name);
          closed();
        };
        attach();
      });
      await page.kept();
      expect(await page.copyOnDevice()).toBe(`Saved.\n${typed}`);
      await page.isDeletedElsewhere();
      expect(await page.offered()).toEqual(offered);
    },
  );

  test('can be left while its tab closes', async () => {
    const page = await openedAgain();
    const leaving = page.pool.prepareForNavigation();
    page.pool.close(page.name);
    await expect(leaving).resolves.toBeUndefined();
  });
});

describe('a page whose copy on this device another window cleared', () => {
  const clear = async ({ copyName }: ServedPage) => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(copyName);
      request.onsuccess = resolve;
      request.onerror = reject;
    });
    expect((await indexedDB.databases()).map(({ name }) => name)).not.toContain(copyName);
  };
  const leave = (page: ServedPage) => page.pool.prepareForNavigation();
  const close = (page: ServedPage) => page.closes();

  test.each([
    { does: 'closes with typed words', act: close, typed: 'Typed.\n' },
    { does: 'is left with typed words', act: leave, typed: 'Typed.\n' },
    { does: 'is left untouched', act: leave, typed: '' },
  ])('writes the copy again when it $does', async ({ act, typed }) => {
    const page = await openServedPage({ holds });
    await clear(page);
    page.types(typed);
    await act(page);
    expect(await page.copyOnDevice()).toBe(`Saved.\n${typed}`);
    expect(await page.offered()).toEqual([]);
    expect(currentRecoveryFailure()).toBeNull();
  });

  test.each([
    { does: 'closes with typed words', act: close, typed: 'Typed.\n' },
    { does: 'is left with typed words', act: leave, typed: 'Typed.\n' },
    { does: 'is left untouched', act: leave, typed: '' },
  ])(
    'leaves alone the copy of another page kept there since, and offers only its own unsent words, when it $does',
    async ({ act, typed }) => {
      const page = await openServedPage({ holds });
      await clear(page);
      const other = serverPage('Another page.\n', 'lineage-two');
      await writeRowsAsAnotherTab(page.copyName, [Y.encodeStateAsUpdate(other)]);
      page.types(typed);
      await act(page);
      expect(await page.copyOnDevice()).toBe('Another page.\n');
      expect((await page.copies()).map(({ markdown, reason }) => ({ markdown, reason }))).toEqual(
        typed === '' ? [] : [{ markdown: 'Saved.\nTyped.\n', reason: 'document-changed' }],
      );
    },
  );
});

describe('a window still on an old page', () => {
  async function twoWindows() {
    const old = await openServedPage({ holds });
    const other = await openServedPage({ holds, name: old.name });
    old.loses();
    other.loses();
    return { old, other };
  }

  async function movesOn(page: ServedPage) {
    const { entry } = page;
    page.server.replacesPage('Another page.');
    await page.connects();
    await page.opensAgain(entry);
  }

  test('cannot write its words into a copy that the page after it is waiting to fill', async () => {
    const { old, other } = await twoWindows();
    await movesOn(other);
    await other.storedHere();
    old.types('Typed.\n');
    await old.closes();
    const { entry } = other;
    await other.connects();
    await other.comesBack(entry);
    expect(other.source.toString()).toBe('Another page.\n');
    expect((await other.offered()).join()).toContain('Typed.\n');
  });

  test('cannot write its words into the copy that a later window opens the page after it from', async () => {
    const { old, other } = await twoWindows();
    await movesOn(other);
    await other.connects();
    other.server.takes();
    await other.storedHere();
    await other.isDeletedElsewhere();
    const later = new ServedPage('cloud', holds, old.name);
    later.server.replacesPage('Another page.');
    await later.opens();
    expect(later.entry.persistence).not.toBeNull();
    old.types('Typed.\n');
    await old.closes();
    const { entry } = later;
    await later.connects();
    await later.comesBack(entry);
    expect(later.source.toString()).toBe('Another page.\n');
    expect((await later.offered()).join()).toContain('Typed.\n');
  });
});
