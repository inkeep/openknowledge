import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  type BrainPlace,
  openServedPage,
  paragraphOf,
  ServedPage,
  writeInBothViews,
} from './served-page.test-helper';

vi.mock('./recovered-edits-notice', { spy: true });

const PAGE = 'Saved words.';
const savedInBothViews = (page: Y.Doc) => writeInBothViews(page, PAGE);

interface Happening {
  readonly when: string;
  readonly brain?: BrainPlace;
  readonly holds?: (page: Y.Doc) => void;
  readonly happens: (page: ServedPage) => Promise<void> | void;
}

interface Scene extends Happening {
  readonly offered: readonly string[];
}

const serverHasEverything: Happening[] = [
  {
    when: 'only someone else wrote',
    happens: ({ server }) => server.page.getText('source').insert(0, 'Theirs. '),
  },
  {
    when: 'the server took what was typed and deleted, and a resync has since been asked for',
    happens: (page) => {
      page.types('Typed.\n');
      page.paragraph.delete(0, 'Saved '.length);
      page.server.takes();
      page.entry.provider.forceSync();
    },
  },
  {
    when: 'the server took it, but the connection dropped before it could say so',
    happens: async (page) => {
      page.types('Typed.\n');
      page.source.delete(0, 'Saved '.length);
      page.server.takesWithoutAnswering();
      page.loses();
      await page.connects();
      page.server.takes();
    },
  },
  {
    when: 'the server closed the page before taking it, then let the page back in',
    happens: async (page) => {
      page.types('One.\n');
      page.types('Two.\n');
      page.server.closesPage('Brain authorization unavailable');
      await page.connects();
      page.server.takes();
    },
  },
  {
    when: 'the server of this computer took what was typed and wrote it to the file',
    brain: 'this computer',
    happens: (page) => {
      page.types('Typed.\n');
      page.server.takes();
      page.server.saves(page);
    },
  },
  {
    when: 'it took what was typed before its first answer reached the page',
    happens: async (page) => {
      await page.closes();
      await page.opens();
      page.types('Typed.\n');
      await page.connects();
      page.server.takes();
    },
  },
  {
    when: 'it was typed offline in a tab that closed, and reached the server when the page was opened again',
    happens: async (page) => {
      page.loses();
      page.types('Offline.\n');
      page.source.delete(0, 'Saved '.length);
      await page.closes();
      await page.opens();
      await page.connects();
      page.server.takes();
    },
  },
  {
    when: 'the page was opened again from a copy that remembers old deletions, someone else wrote, and the server has not answered yet',
    holds: (page) => {
      writeInBothViews(page, `Old. ${PAGE}`);
      page.getText('source').delete(0, 'Old. '.length);
      paragraphOf(page).delete(0, 'Old. '.length);
    },
    happens: async (page) => {
      await page.closes();
      await page.opens();
      await page.connects();
      page.server.page.getText('source').insert(0, 'Theirs. ');
    },
  },
];

const serverLacksSomething: Scene[] = [
  {
    when: 'typing in the source editor',
    happens: (page) => page.types('Typed.\n'),
    offered: ['Saved words.\nTyped.\n'],
  },
  {
    when: 'a deletion in the source editor',
    happens: (page) => page.source.delete(0, 'Saved '.length),
    offered: ['words.\n'],
  },
  {
    when: 'typing in the visual editor',
    happens: (page) => page.paragraph.insert(PAGE.length, ' Typed.'),
    offered: ['Saved words. Typed.\n'],
  },
  {
    when: 'a deletion in the visual editor',
    happens: (page) => page.paragraph.delete(0, 'Saved '.length),
    offered: ['words.\n'],
  },
  {
    when: 'typing in one editor and a deletion in the other',
    happens: (page) => {
      page.types('Typed.\n');
      page.paragraph.delete(0, 'Saved '.length);
    },
    offered: ['Saved words.\nTyped.\n', 'words.\n'],
  },
  {
    when: 'typing in the visual editor after typing the server had carried over to the source',
    happens: (page) => {
      page.paragraph.insert(PAGE.length, ' Online.');
      page.server.takes();
      page.server.page.getText('source').insert(PAGE.length, ' Online.');
      page.paragraph.insert(`${PAGE} Online.`.length, ' Offline.');
    },
    offered: ['Saved words. Online. Offline.\n'],
  },
  {
    when: 'the second of two edits, when a resync in between made the count of unanswered edits read zero',
    happens: (page) => {
      page.types('First. ');
      page.types('Second.\n');
      page.entry.provider.forceSync();
      page.server.takes(1);
      expect(page.entry.provider.unsyncedChanges).toBe(0);
    },
    offered: ['Saved words.\nFirst. Second.\n'],
  },
  {
    when: 'typing it refused, though it accepted the typing after that',
    happens: (page) => {
      page.types('Refused. ');
      page.server.refuses();
      page.types('Accepted.\n');
      page.server.takes();
    },
    offered: ['Saved words.\nRefused. Accepted.\n'],
  },
  {
    when: 'a deletion lost when it closed the page, though it took typing from the page it let back in',
    happens: async (page) => {
      page.source.delete(0, 'Saved '.length);
      page.server.closesPage('Brain authorization unavailable');
      page.types('Live.\n');
      await page.server.whenAsked(page.entry.provider.effectiveName);
      page.server.takes(1);
      expect(page.server.page.getText('source').toString()).toBe('Saved words.\nLive.\n');
    },
    offered: ['words.\nLive.\n'],
  },
  {
    when: 'a deletion lost with the connection, though it took what was typed until the connection was back',
    happens: async (page) => {
      page.paragraph.delete(0, 'Saved '.length);
      page.loses();
      page.types('Typed.\n');
      await page.connects();
      page.server.takes(1);
      expect(page.server.page.getText('source').toString()).toBe('Saved words.\nTyped.\n');
    },
    offered: ['words.\n'],
  },
  {
    when: 'typing lost with the connection, and what was typed until it was back, which the server cannot place yet',
    happens: async (page) => {
      page.paragraph.insert(PAGE.length, ' Lost.');
      page.loses();
      page.types('Typed.\n');
      await page.connects();
      page.server.takes(1);
      expect(page.server.page.getText('source').toString()).toBe('Saved words.\n');
    },
    offered: ['Saved words. Lost.\n', 'Saved words.\nTyped.\n'],
  },
  {
    when: 'typing lost when it closed the page, and what was typed since in the other editor',
    happens: (page) => {
      page.paragraph.insert(PAGE.length, ' Lost.');
      page.server.closesPage('Brain authorization unavailable');
      page.types('Unsent.\n');
    },
    offered: ['Saved words. Lost.\n', 'Saved words.\nUnsent.\n'],
  },
  {
    when: 'a deletion that came after more edits than receipts are kept for',
    happens: (page) => {
      for (let edit = 0; edit < 1025; edit += 1) page.types('x');
      page.paragraph.delete(0, 'Saved '.length);
      page.server.takes(1);
    },
    offered: [`Saved words.\n${'x'.repeat(1025)}`, 'words.\n'],
  },
  {
    when: 'typing in a tab that closed, though it took what was typed since the page was opened again',
    happens: async (page) => {
      page.loses();
      page.types('Offline.\n');
      await page.closes();
      await page.opens();
      await page.connects();
      page.server.refuses();
      page.source.insert(0, 'Live. ');
      page.server.takes();
      expect(page.server.page.getText('source').toString()).toBe('Live. Saved words.\n');
    },
    offered: ['Live. Saved words.\nOffline.\n'],
  },
  {
    when: 'a deletion in a tab that closed, though it took what was typed since the page was opened again',
    happens: async (page) => {
      page.loses();
      page.source.delete(0, 'Saved '.length);
      await page.closes();
      await page.opens();
      await page.connects();
      page.server.refuses();
      page.types('Live.\n');
      page.server.takes();
      expect(page.server.page.getText('source').toString()).toBe('Saved words.\nLive.\n');
    },
    offered: ['words.\nLive.\n'],
  },
  {
    when: 'typing in one editor in a tab that closed, and in the other editor since',
    happens: async (page) => {
      page.loses();
      page.types('Offline.\n');
      await page.closes();
      await page.opens();
      await page.connects();
      page.paragraph.insert(PAGE.length, ' Live.');
    },
    offered: ['Saved words.\nOffline.\n', 'Saved words. Live.\n'],
  },
  {
    when: 'typing another window left in the copy on this device',
    happens: (page) =>
      page.anotherWindowKeeps((other) => other.getText('source').insert(0, 'Other window. ')),
    offered: ['Other window. Saved words.\n'],
  },
  {
    when: 'the rest of a deletion someone else had made a part of',
    happens: async (page) => {
      page.loses();
      page.source.delete(0, 'Saved '.length);
      page.server.page.getText('source').delete(0, 'Sa'.length);
      await page.connects();
    },
    offered: ['words.\n'],
  },
];

async function slowOpening(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await new Promise((next) => setImmediate(next));
}

function nextOpeningOfTheCopyIsSlow(copyName: string): void {
  const open = indexedDB.open.bind(indexedDB);
  const opens = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    const opening = open(name, version);
    if (name !== copyName) return opening;
    opens.mockRestore();
    const slow: Pick<IDBOpenDBRequest, 'onsuccess'> & { result?: IDBDatabase } = {
      onsuccess: null,
    };
    opening.addEventListener('success', async (event) => {
      await slowOpening();
      slow.result = opening.result;
      slow.onsuccess?.call(opening, event);
    });
    return slow as IDBOpenDBRequest;
  });
  onTestFinished(() => opens.mockRestore());
}

const removals = [
  { tab: 'open', whenDeleted: async (page: ServedPage) => page },
  {
    tab: 'closed',
    whenDeleted: async (page: ServedPage) => {
      await page.closes();
      return page;
    },
  },
  {
    tab: 'closed a moment before',
    whenDeleted: async (page: ServedPage) => {
      nextOpeningOfTheCopyIsSlow(page.copyName);
      page.pool.close(page.name);
      return page;
    },
  },
  { tab: 'gone in a crash', whenDeleted: (page: ServedPage) => page.crashes() },
];

async function offeredAfterDeletion(
  page: ServedPage,
  whenDeleted: (typeof removals)[number]['whenDeleted'],
): Promise<string[]> {
  const window = await whenDeleted(page);
  await window.isDeletedElsewhere();
  return (await window.offered()).sort();
}

const underEach = <Row extends Happening>(scenes: readonly Row[]) =>
  scenes.flatMap((scene) => removals.map((removal) => ({ ...scene, ...removal })));

test.each(underEach(serverHasEverything))(
  'a page deleted elsewhere offers nothing when $when (its tab $tab)',
  async ({ brain, holds = savedInBothViews, happens, whenDeleted }) => {
    const page = await openServedPage({ brain, holds });
    await happens(page);
    expect(await offeredAfterDeletion(page, whenDeleted)).toEqual([]);
  },
);

test.each(underEach(serverLacksSomething))(
  'a page deleted elsewhere offers what the server lacks: $when (its tab $tab)',
  async ({ happens, offered, whenDeleted }) => {
    const page = await openServedPage({ holds: savedInBothViews });
    await happens(page);
    expect(await offeredAfterDeletion(page, whenDeleted)).toEqual([...offered].sort());
  },
);

const typesInSource = (page: ServedPage) => page.types('Typed.\n');
const typesOnThePage = (page: ServedPage) =>
  page.paragraph.insert(page.paragraph.length, ' Typed.');

function typesOnThePageAndUndoes(page: ServedPage): void {
  const history = new Y.UndoManager(page.document.getXmlFragment('default'));
  typesOnThePage(page);
  history.undo();
  history.destroy();
}

function changesProperty(page: ServedPage): void {
  const properties = bindFrontmatterDoc(page.entry.provider);
  expect(properties.patch({ title: 'Lunch' })).toMatchObject({ ok: true });
  properties.dispose();
}

interface UnsentText {
  readonly when: string;
  readonly brain?: BrainPlace;
  readonly holds?: (page: Y.Doc) => void;
  readonly online?: (page: ServedPage) => void;
  readonly offline: (page: ServedPage) => Promise<void> | void;
  readonly lacksSourceText: boolean;
}

const unsentText: UnsentText[] = [
  { when: 'nothing was typed', offline: () => {}, lacksSourceText: false },
  { when: 'someone typed in Markdown', offline: typesInSource, lacksSourceText: true },
  {
    when: 'someone replaced the whole Markdown, properties included, in one go',
    offline: (page) => {
      page.source.delete(0, page.source.length);
      page.source.insert(0, '---\ntitle: Lunch\n---\nTyped.\n');
    },
    lacksSourceText: true,
  },
  { when: 'someone typed on the page', offline: typesOnThePage, lacksSourceText: false },
  {
    when: 'someone changed a property and typed on the page',
    holds: (page) => {
      savedInBothViews(page);
      page.getText('source').insert(0, '---\ntitle: Picnic\n---\n');
    },
    offline: (page) => {
      changesProperty(page);
      typesOnThePage(page);
    },
    lacksSourceText: false,
  },
  {
    when: 'someone typed in both',
    offline: (page) => {
      typesInSource(page);
      typesOnThePage(page);
    },
    lacksSourceText: true,
  },
  {
    when: 'someone typed in Markdown, then typed on the page and undid that',
    offline: (page) => {
      typesInSource(page);
      typesOnThePageAndUndoes(page);
    },
    lacksSourceText: true,
  },
  {
    when: 'someone typed in Markdown and deleted that again, then typed on the page',
    offline: (page) => {
      typesInSource(page);
      page.source.delete(`${PAGE}\n`.length, 'Typed.\n'.length);
      typesOnThePage(page);
    },
    lacksSourceText: false,
  },
  {
    when: 'someone only deleted words in Markdown',
    offline: (page) => page.source.delete(0, 'Saved '.length),
    lacksSourceText: false,
  },
  {
    when: 'the server had carried Markdown to the page without saving it, and more was typed in Markdown',
    brain: 'this computer',
    online: (page) => {
      page.server.saves(page);
      typesInSource(page);
      page.server.takes();
      paragraphOf(page.server.page).insert(PAGE.length, ' Typed.');
    },
    offline: typesInSource,
    lacksSourceText: true,
  },
  {
    when: 'the server had carried the page to Markdown without saving it, and more was typed on the page',
    brain: 'this computer',
    online: (page) => {
      page.server.saves(page);
      typesOnThePage(page);
      page.server.takes();
      page.server.page.getText('source').insert(PAGE.length, ' Typed.');
    },
    offline: typesOnThePage,
    lacksSourceText: false,
  },
  {
    when: 'someone typed in Markdown, but the page was opened again without a connection',
    offline: async (page) => {
      typesInSource(page);
      await page.closes();
      await page.opens();
      expect(page.source.toString()).toBe(`${PAGE}\nTyped.\n`);
    },
    lacksSourceText: false,
  },
];

test.each(unsentText)(
  'an offline page knows whether the server lacks text of its Markdown ($lacksSourceText) when $when',
  async ({ brain, holds = savedInBothViews, online, offline, lacksSourceText }) => {
    const page = await openServedPage({ brain, holds });
    online?.(page);
    page.loses();
    await offline(page);
    expect(page.pool.serverLacksSourceText(page.entry.provider)).toBe(lacksSourceText);
  },
);

test.each(removals)(
  'a page on this computer whose file is deleted offers what the server took and has not written to it (its tab $tab)',
  async ({ whenDeleted }) => {
    const page = await openServedPage({ brain: 'this computer', holds: savedInBothViews });
    page.server.saves(page);
    page.types('Typed.\n');
    page.server.takes();
    expect(await offeredAfterDeletion(page, whenDeleted)).toEqual(['Saved words.\nTyped.\n']);
  },
);

test.each([
  ...removals
    .filter(({ tab }) => tab !== 'open')
    .map((removal) => ({ ...removal, offered: ['Saved words.\nTyped.\n'] })),
  {
    tab: 'open, waiting for an answer of the server',
    offered: ['Saved words.\n', 'Saved words.\nTyped.\n'],
    whenDeleted: async (page: ServedPage) => {
      page.entry.provider.forceSync();
      return page;
    },
  },
])(
  'a page on this computer whose file is deleted offers what the server took and never said it wrote (its tab $tab)',
  async ({ whenDeleted, offered }) => {
    const page = await openServedPage({ brain: 'this computer', holds: savedInBothViews });
    page.types('Typed.\n');
    page.server.takes();
    expect(page.pool.documentPathsUncommitted()).toEqual([]);
    expect(await offeredAfterDeletion(page, whenDeleted)).toEqual(offered);
  },
);

test.each(removals)(
  'a page on this computer whose file is deleted offers text that was already there when it opened and never reached the file (its tab $tab)',
  async ({ whenDeleted }) => {
    const page = new ServedPage('this computer', savedInBothViews);
    page.server.saves(page);
    page.server.page.getText('source').insert(0, 'Not in the file. ');
    await page.opens();
    await page.connects();
    page.server.takes();
    await page.storedHere();
    expect(await offeredAfterDeletion(page, whenDeleted)).toEqual([
      'Not in the file. Saved words.\n',
    ]);
  },
);

test('a page deleted after a crash offers nothing when someone else wrote while its copy on this device was loading', async () => {
  const page = new ServedPage('cloud', savedInBothViews);
  const attach = page.holdStoredCopyLookup();
  await page.opens();
  await page.connects();
  page.server.takes();
  page.whileNextCopyLoads = () => {
    expect(page.entry.persistence?.synced).toBe(false);
    page.server.page.getText('source').insert(0, 'Theirs. ');
  };
  attach();
  await page.storedHere();
  expect(page.source.toString()).toBe('Theirs. Saved words.\n');
  const window = await page.crashes();
  await window.isDeletedElsewhere();
  expect(await window.offered()).toEqual([]);
});

test('a deletion that waits for nothing reads the copy of a closed page before a slow opening of it would end', async () => {
  const page = await openServedPage({ holds: savedInBothViews });
  await page.closes();
  const opens = vi.spyOn(indexedDB, 'open');
  onTestFinished(() => opens.mockRestore());

  const deleted = page.isDeletedElsewhere();
  await slowOpening();

  expect(opens.mock.calls.map(([name]) => name)).toContain(page.copyName);
  await deleted;
});

test('a page deleted the moment it first loads offers nothing', async () => {
  const page = new ServedPage('cloud', savedInBothViews);
  await page.opens();
  await page.storedHere();
  await page.connects();
  await page.isDeletedElsewhere();
  expect(await page.offered()).toEqual([]);
});

test('a page deleted elsewhere offers the whole copy an older app kept without noting what the server had', async () => {
  const page = new ServedPage('cloud', savedInBothViews);
  await page.anotherWindowKeeps(() => {});
  await page.isDeletedElsewhere();
  expect(await page.offered()).toEqual(['Saved words.\n']);
});

const writer = new Y.Doc();

function nextEdit(text: string): Uint8Array {
  const before = Y.encodeStateVector(writer);
  writer.getText('source').insert(writer.getText('source').length, text);
  return Y.encodeStateAsUpdate(writer, before);
}

const first = nextEdit('One. ');
const second = nextEdit('Two. ');
const third = nextEdit('Three.');

test.each([
  {
    words: 'typing',
    edit: (other: Y.Doc) => other.getText('source').insert(0, 'Other window. '),
    offered: ['Other window. Saved words.\n'],
  },
  {
    words: 'a deletion',
    edit: (other: Y.Doc) => other.getText('source').delete(0, 'Saved '.length),
    offered: ['words.\n'],
  },
  {
    words: 'typing in the visual editor',
    edit: (other: Y.Doc) => paragraphOf(other).insert(PAGE.length, ' Other window.'),
    offered: ['Saved words. Other window.\n'],
  },
  {
    words: 'typing the server lacks between two edits it has',
    holds: (page: Y.Doc) => {
      for (const update of [first, third]) Y.applyUpdate(page, update);
    },
    edit: (other: Y.Doc) => Y.applyUpdate(other, second),
    offered: ['One. Two. Three.'],
  },
])(
  'a page deleted elsewhere offers $words that another window left on this device while the page was opening here',
  async ({ holds = savedInBothViews, edit, offered }) => {
    const page = new ServedPage('cloud', holds);
    const attach = page.holdStoredCopyLookup();
    await page.opens();
    await page.connects();
    page.server.takes();
    await page.anotherWindowKeeps(edit);
    attach();
    await page.storedHere();
    await page.isDeletedElsewhere();
    expect(await page.offered()).toEqual(offered);
  },
);
