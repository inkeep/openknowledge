import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { invalidatePageListCache, setPageListCache } from './page-list-cache';
import { readStoredDocument, saveRecoveredEdit } from './recovered-edits';
import { currentRecoveryFailure } from './recovery-failure';
import { writeReplayOutboxEntry } from './replay-outbox';
import { type BrainPlace, openServedPage, ServedPage, soon } from './served-page.test-helper';

vi.mock('./recovered-edits-notice', { spy: true });
vi.mock('./recovered-edits', { spy: true });

const { readStoredDocument: readNow, saveRecoveredEdit: saveNow } =
  await vi.importActual<typeof import('./recovered-edits')>('./recovered-edits');

afterEach(() => void vi.resetAllMocks());

const inBothEditors = (page: ServedPage) => {
  page.types('Unsent.\n');
  page.paragraph.delete(0, 'Sav'.length);
};
const UNSENT_IN_BOTH = ['Saved.\nUnsent.\n', 'ed.\n'];
const nothing = () => {};

async function openedFromItsCopy(
  page: ServedPage,
  edits: () => void,
  other = 'Another page.',
): Promise<void> {
  if (page.brain === 'this computer') page.server.saves(page);
  page.loses();
  edits();
  await page.closes();
  page.server.replacesPage(other);
  await page.opens();
  const { entry } = page;
  await page.connects();
  await page.comesBack(entry);
}

describe('a page whose name another page has taken', () => {
  const waysToFindOut: Record<
    string,
    { brain: BrainPlace; finds: (page: ServedPage, edits: () => void) => Promise<void> }
  > = {
    'the server turns the open page away': {
      brain: 'cloud',
      finds: async (page, edits) => {
        const { entry } = page;
        page.loses();
        edits();
        page.server.replacesPage('Another page.');
        await page.connects();
        await page.comesBack(entry);
      },
    },
    'the other page arrives before the server turns this one away': {
      brain: 'this computer',
      finds: async (page, edits) => {
        const { entry } = page;
        page.loses();
        edits();
        page.server.replacesPage('Another page.');
        await page.connects();
        expect(page.source.toString()).toContain('Another page.');
        page.server.turnsAway('doc-lineage-mismatch');
        await page.comesBack(entry);
      },
    },
    'the server turns away the copy a Cloud page opened from': {
      brain: 'cloud',
      finds: openedFromItsCopy,
    },
    'the server turns away the copy a page on this computer opened from': {
      brain: 'this computer',
      finds: openedFromItsCopy,
    },
  };

  test.each(
    Object.entries(waysToFindOut).flatMap(([when, way]) => [
      { when, ...way, words: 'every unsent edit', edits: inBothEditors, offered: UNSENT_IN_BOTH },
      { when, ...way, words: 'nothing when nothing was unsent', edits: nothing, offered: [] },
    ]),
  )('offers $words, and shows the other page, when $when', async (row) => {
    const page = await openServedPage({ brain: row.brain });
    await row.finds(page, () => row.edits(page));
    await soon(async () => expect(await page.offered()).toHaveLength(row.offered.length));
    expect(new Set(await page.offered())).toEqual(new Set(row.offered));
    expect(new Set((await page.copies()).map(({ reason }) => reason))).toEqual(
      new Set(row.offered.length === 0 ? [] : ['document-changed']),
    );
    expect(page.source.toString()).toBe('Another page.\n');
  });
});

const UNDER_WAY = 'Saved.\nUnder way and unsent.\n';

test.each([
  { tab: 'stays open', closes: false, offered: [UNDER_WAY] },
  { tab: 'closes as they are kept', closes: true, offered: expect.arrayContaining([UNDER_WAY]) },
])(
  'words typed in an old page after the page that took its name arrived are offered with the earlier ones, without the other page (its tab $tab)',
  async ({ closes, offered }) => {
    const page = await openServedPage({
      brain: 'this computer',
      holds: (doc) => doc.getText('source').insert(0, 'Saved.\n'),
    });
    const { entry } = page;
    page.loses();
    page.types('Unsent.\n');
    page.server.replacesPage('Another page.');
    await page.connects();
    page.source.insert(page.source.toString().indexOf('sent.'), 'der way and un');
    if (closes)
      vi.mocked(readStoredDocument).mockImplementationOnce((...args) => {
        page.pool.close(page.name);
        return readNow(...args);
      });
    page.server.turnsAway('doc-lineage-mismatch');
    await page.comesBack(entry);
    await soon(async () => {
      const copies = await page.offered();
      expect(copies).toEqual(offered);
      expect(copies.join()).not.toContain('Another page.');
    });
  },
);

test('unsent words that the page after it already shows are not offered on this computer', async () => {
  const page = await openServedPage({
    brain: 'this computer',
    holds: (doc) => doc.getText('source').insert(0, 'Saved.\n'),
  });
  await openedFromItsCopy(page, () => page.types('Unsent.\n'), 'Saved.\nUnsent.');
  expect(page.source.toString()).toBe('Saved.\nUnsent.\n');
  await soon(async () => expect(await page.copies()).toEqual([]));
  expect(await page.offered()).toEqual([]);
});

function list(documentPath: string, extension?: '' | '.md') {
  setPageListCache({
    pages: new Set(extension === undefined ? [] : [documentPath]),
    pageExtensions: new Map(extension === undefined ? [] : [[documentPath, extension]]),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
  });
}

test('a copy of the page before, found on this device once the other page is open, is offered without the kind of that page, and never shown', async () => {
  onTestFinished(invalidatePageListCache);
  const name = `${crypto.randomUUID()}/Makefile`;
  const page = new ServedPage('cloud', (doc) => doc.getText('source').insert(0, 'Saved.\n'), name);
  list(name, '');
  await page.anotherWindowKeeps((doc) => doc.getText('source').insert(0, 'Unsent. '));
  page.server.replacesPage('Another page.');
  await page.opens();
  const { entry } = page;
  await page.connects();
  await page.comesBack(entry);
  expect(await page.offered()).toEqual(['Unsent. Saved.\n']);
  expect((await page.copies()).map(({ editorKind }) => editorKind)).toEqual([undefined]);
  expect(page.source.toString()).toBe('Another page.\n');
});

describe('words typed while a deleted page is being put away', () => {
  function onceARecoveryCopyIsSaved(act: () => void) {
    const done = vi.fn(act);
    vi.mocked(saveRecoveredEdit).mockImplementationOnce(async (...args) => {
      const saved = await saveNow(...args);
      done();
      return saved;
    });
    return done;
  }

  const edits = {
    typing: {
      make: (page: ServedPage) => page.types(' Late.\n'),
      last: ['Saved.\nUnsent. Late.\n'],
    },
    'a deletion in the visual editor': {
      make: (page: ServedPage) => page.paragraph.delete(0, 'Sav'.length),
      last: ['Saved.\nUnsent.', 'ed.\n'],
    },
  };

  test.each(
    Object.entries(edits).flatMap(([edit, { make, last }]) =>
      ['with', 'without'].flatMap((copy) => [
        { edit, make, last, copy, tab: 'stays open', closes: false },
        { edit, make, last, copy, tab: 'closes', closes: true },
      ]),
    ),
  )(
    'are offered too: $edit in a page $copy a copy on this device, while earlier words are saved and the tab $tab',
    async ({ copy, closes, make, last }) => {
      const page = new ServedPage('cloud');
      if (copy === 'without') page.holdStoredCopyLookup();
      await page.opens();
      await page.connects();
      page.server.takes();
      if (copy === 'with') await page.storedHere();
      page.types('Unsent.');
      const acted = onceARecoveryCopyIsSaved(() => {
        make(page);
        if (closes) page.pool.close(page.name);
      });
      await page.isDeletedElsewhere();
      await page.kept();
      expect(acted).toHaveBeenCalledOnce();
      expect(await page.offered()).toEqual(expect.arrayContaining(last));
    },
  );
});

describe('a deleted page somebody goes on typing in while its words are saved', () => {
  function atEachSaveAndRead(name: string, keystrokes: (() => void)[]) {
    vi.mocked(saveRecoveredEdit).mockImplementation(async (scope, edit, ...rest) => {
      if (edit.documentPath === name) keystrokes.shift()?.();
      return saveNow(scope, edit, ...rest);
    });
    vi.mocked(readStoredDocument).mockImplementation(async (key) => {
      const stored = await readNow(key);
      if (key.documentPath === name) keystrokes.shift()?.();
      return stored;
    });
  }

  const inSource = (page: ServedPage) => (letter: string) => () => page.types(letter);
  const inVisual = (page: ServedPage) => (letter: string) => () =>
    page.paragraph.insert(page.paragraph.length, letter);

  test.each<{
    leaves: string;
    before: (page: ServedPage) => Promise<void> | void;
    keystrokes: (page: ServedPage) => (() => void)[];
    offered: readonly string[];
  }>([
    {
      leaves: 'one copy with all words typed in its source',
      before: (page) => page.types('!'),
      keystrokes: (page) => [...'abcdefgh'].map(inSource(page)),
      offered: ['Saved.\n!abcdefgh'],
    },
    {
      leaves: 'one copy with all words typed in the visual editor',
      before: (page) => inVisual(page)('!')(),
      keystrokes: (page) => [...'abcdefgh'].map(inVisual(page)),
      offered: ['Saved.!abcdefgh\n'],
    },
    {
      leaves: 'a copy for each editor, though one text holds the other',
      before: (page) => {
        page.types('!');
        inVisual(page)('!a')();
      },
      keystrokes: (page) =>
        ['ab', 'bc'].map(([source = '', visual = '']) => () => {
          inSource(page)(source)();
          inVisual(page)(visual)();
        }),
      offered: ['Saved.!abc\n', 'Saved.\n!ab'],
    },
    {
      leaves: 'the earlier copy too, when it has words the last one lacks',
      before: (page) => page.types('of words!'),
      keystrokes: (page) => [
        () => {},
        () => page.source.delete('Saved.\n'.length, 'of words'.length),
        inSource(page)('?'),
      ],
      offered: ['Saved.\nof words!', 'Saved.\n!?'],
    },
    {
      leaves: 'one copy with the words another window stored as well',
      before: async (page) => {
        page.types('!');
        const doc = new Y.Doc();
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(page.document));
        doc.getText('source').insert(0, 'Their ');
        await page.entry.persistence?.storeUpdate(Y.encodeStateAsUpdate(doc));
        doc.destroy();
      },
      keystrokes: (page) => [...'abcd'].map(inSource(page)),
      offered: ['Their Saved.\n!abcd'],
    },
    {
      leaves:
        'the last copy, and none that is gone again, beside the text an edit waiting for the page has',
      before: async (page) => {
        page.types('!');
        const queued = Y.encodeStateAsUpdate(page.document);
        await writeReplayOutboxEntry(page.outboxKey, { delta: queued, fullState: queued });
      },
      keystrokes: (page) => [() => {}, () => {}, ...[...'abcd'].map(inSource(page))],
      offered: ['Saved.\n', 'Saved.\n!abcd'],
    },
  ])('leaves $leaves', async ({ before, keystrokes, offered }) => {
    const page = await openServedPage({ brain: 'this computer' });
    page.server.saves(page);
    await before(page);
    const left = keystrokes(page);
    atEachSaveAndRead(page.name, left);

    await page.isDeletedElsewhere();

    expect(left).toEqual([]);
    expect((await page.offered()).sort()).toEqual([...offered].sort());
  });

  test('leaves the text without the words deleted here beside that of another window, when only that one could store the page', async () => {
    const page = new ServedPage('this computer', (doc) =>
      doc.getText('source').insert(0, 'Saved words'),
    );
    page.holdStoredCopyLookup();
    await page.opens();
    await page.connects();
    page.server.takes();
    page.server.saves(page);
    page.source.delete('Saved'.length, ' words'.length);
    await page.anotherWindowKeeps((doc) => doc.getText('source').insert('Saved words'.length, '!'));

    await page.isDeletedElsewhere();

    expect((await page.offered()).sort()).toEqual(['Saved', 'Saved words!']);
  });
});

test('words typed in a page on this computer while they are kept for the page that takes its name are offered in one copy', async () => {
  const page = await openServedPage({
    brain: 'this computer',
    holds: (doc) => doc.getText('source').insert(0, 'Saved.\n'),
  });
  let saves = 0;
  vi.mocked(saveRecoveredEdit).mockImplementation(async (...args) => {
    const saved = await saveNow(...args);
    if (++saves === 2) page.types('late');
    return saved;
  });
  page.server.saves(page);
  page.loses();
  await page.closes();
  page.server.replacesPage('Another page.');
  await page.opens();
  page.types('Unsent, ');
  const { entry } = page;
  await entry.persistence?.flushFullState();
  await page.connects();
  await page.comesBack(entry);
  expect(saves).toBeGreaterThan(1);
  expect(await page.offered()).toEqual(['Saved.\nUnsent, late']);
});

test('a page whose words cannot be kept stays open with them, says so, and keeps them on the next try', async () => {
  const page = await openServedPage();
  page.types('Unsent.\n');
  const { entry } = page;
  vi.mocked(saveRecoveredEdit).mockRejectedValueOnce(new DOMException('', 'QuotaExceededError'));

  await expect(page.isDeletedElsewhere()).rejects.toThrow('Cannot preserve pending edits');

  expect(page.entry).toBe(entry);
  expect(page.source.toString()).toBe('Saved.\nUnsent.\n');
  const failure = currentRecoveryFailure();
  expect(failure).not.toBeNull();
  failure?.keepAgain?.();
  await soon(() => expect(currentRecoveryFailure()).toBeNull());
  expect(await page.offered()).toEqual(['Saved.\nUnsent.\n']);
});

describe('words saved for a moved page that no window has opened under its new name', () => {
  async function movedWithUnsentWords(): Promise<ServedPage> {
    const page = await openServedPage({
      holds: (doc) => doc.getText('source').insert(0, 'Saved.\n'),
    });
    page.loses();
    page.types('Unsent.\n');
    const moved = new ServedPage('cloud');
    await page.pool.renameAndClearPersistence(page.name, moved.name);
    page.pool.dispose();
    await page.kept();
    return moved;
  }

  test('are offered, once, when the page is deleted', async () => {
    const moved = await movedWithUnsentWords();
    await moved.isDeletedElsewhere();
    expect(await moved.offered()).toEqual(['Saved.\nUnsent.\n']);
    expect(await moved.copies()).toMatchObject([{ reason: 'document-deleted' }]);
    await moved.discardsCopies();
    await moved.isDeletedElsewhere();
    expect(await moved.copies()).toEqual([]);
  });

  test('are offered, and stay out of the page, when another page has taken the name', async () => {
    const moved = await movedWithUnsentWords();
    moved.server.replacesPage('Another page.');
    await moved.opens();
    await moved.connects();
    moved.server.takes();
    await soon(async () => expect(await moved.offered()).toEqual(['Saved.\nUnsent.\n']));
    expect(moved.source.toString()).toBe('Another page.\n');
  });
});

describe('the kind of file a recovery copy of a deleted page is for', () => {
  const lists = [
    { listed: 'when it opened', before: '', since: undefined },
    { listed: 'only after it opened', before: undefined, since: '' },
    { listed: 'as a text file when it opened and as a page since', before: '', since: '.md' },
  ] as const;
  const windows: { typed: string; types: (page: ServedPage) => Promise<void> | void }[] = [
    { typed: 'here', types: (page) => page.types('Unsent.\n') },
    {
      typed: 'in another window',
      types: (page) =>
        page.anotherWindowKeeps((doc) => doc.getText('source').insert(0, 'Unsent.\n')),
    },
  ];

  test.each([
    { since: '', kind: 'text' },
    { since: '.md', kind: 'markdown' },
  ] as const)(
    'is the one the file list gives the page that took its name, once the list is read again (listed as "$since")',
    async ({ since, kind }) => {
      onTestFinished(invalidatePageListCache);
      const name = `${crypto.randomUUID()}/Makefile`;
      list(name, '');
      const page = await openServedPage({ name });
      const { entry } = page;
      page.loses();
      page.server.replacesPage('Another page.');
      await page.connects();
      await page.comesBack(entry);
      list(name, since);
      page.types('Unsent.\n');
      list(name);
      await page.isDeletedElsewhere();
      expect(await page.copies()).toMatchObject([{ editorKind: kind, reason: 'document-deleted' }]);
    },
  );

  test.each(lists.flatMap((list) => windows.map((window) => ({ ...list, ...window }))))(
    'is the one the file list gave the page (listed $listed, typed $typed)',
    async ({ before, since, types }) => {
      onTestFinished(invalidatePageListCache);
      const name = `${crypto.randomUUID()}/Makefile`;
      list(name, before);
      const page = await openServedPage({ name });
      list(name, since);
      await types(page);
      list(name);
      await page.isDeletedElsewhere();
      expect(await page.copies()).toMatchObject([
        { editorKind: 'text', reason: 'document-deleted' },
      ]);
    },
  );
});

describe('a page on this computer when its server is replaced', () => {
  const TOO_LARGE = 'x'.repeat(1024 * 1024 + 1);
  const replaceServer = async (page: ServedPage) => {
    page.pool.setExpectedServerInstanceId('server-two');
    await page.pool.awaitMismatchSettled();
  };

  test('offers the words typed before the first server ever answered', async () => {
    const page = new ServedPage('this computer');
    await page.opens();
    page.types('First words.\n');
    await replaceServer(page);
    expect(await page.offered()).toEqual(['First words.\n']);
  });

  test('brings back words its last server took and never wrote, though it had reconnected since and no copy was attached yet', async () => {
    const page = new ServedPage('this computer', (doc) =>
      doc.getText('source').insert(0, 'Saved.\n'),
    );
    page.holdStoredCopyLookup();
    await page.opens();
    await page.connects();
    page.server.takes();
    page.server.saves(page);
    const written = new Y.Doc();
    Y.applyUpdate(written, Y.encodeStateAsUpdate(page.server.page));
    page.types('Taken.\n');
    page.server.takes();
    page.loses();
    await page.connects();
    page.server.takes();
    await replaceServer(page);
    page.server.page = written;
    await page.connects();
    page.server.takes();
    await soon(() => expect(page.source.toString()).toBe('Saved.\nTaken.\n'));
  });

  test('offers what is too large to be saved for the next server, when no copy was attached yet', async () => {
    const page = new ServedPage('this computer', (doc) =>
      doc.getText('source').insert(0, 'Saved.\n'),
    );
    page.holdStoredCopyLookup();
    await page.opens();
    await page.connects();
    page.types(TOO_LARGE);
    await replaceServer(page);
    expect(await page.offered()).toEqual([`Saved.\n${TOO_LARGE}`]);
  });

  test('keeps what is typed, however large, while the page is being saved, and in a page opened meanwhile', async () => {
    const page = await openServedPage({ brain: 'this computer' });
    page.loses();
    page.types(TOO_LARGE);
    const { persistence } = page.entry;
    if (persistence === null) throw new Error('Expected a copy on this device');
    const save = persistence.flushFullState.bind(persistence);
    const late = new ServedPage('this computer');
    vi.spyOn(persistence, 'flushFullState').mockImplementationOnce(async () => {
      const saved = await save();
      page.types('During.\n');
      const opened = page.pool.open(late.name);
      opened?.provider.document.getText('source').insert(0, 'Late.\n');
      return saved;
    });
    await replaceServer(page);
    await page.storedHere();
    expect(page.source.toString()).toBe(`Saved.\n${TOO_LARGE}During.\n`);
    expect(await page.offered()).toEqual([]);
    expect(await late.offered()).toEqual(['Late.\n']);
  });
});
