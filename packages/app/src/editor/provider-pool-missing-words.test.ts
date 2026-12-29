import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { getSchema } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { noteServerLost } from '../lib/server-reachability';
import { sharedExtensions } from './extensions/shared';
import { saveRecoveredEdit } from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import { currentRecoveryFailure, editsAreBeingKept } from './recovery-failure';
import { openServedPage, type ServedPage, soon, writeInBothViews } from './served-page.test-helper';

vi.mock('./recovered-edits', { spy: true });
vi.mock('./recovered-edits-notice', { spy: true });

function holdsMarkdown(source: string) {
  return (doc: Y.Doc) => {
    doc.getText('source').insert(0, source);
    const manager = new MarkdownManager({ extensions: sharedExtensions });
    prosemirrorJSONToYXmlFragment(
      getSchema(sharedExtensions),
      manager.parse(source),
      doc.getXmlFragment('default'),
    );
  };
}

function holdsStorageOf(page: ServedPage): () => void {
  const release = Promise.withResolvers<void>();
  const open = indexedDB.open.bind(indexedDB);
  const spy = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    const request = open(name, version);
    if (name === page.copyName)
      request.addEventListener('success', (event) => {
        const loaded = request.onsuccess;
        request.onsuccess = null;
        void release.promise.then(() => loaded?.call(request, event));
      });
    return request;
  });
  onTestFinished(() => {
    release.resolve();
    spy.mockRestore();
  });
  return release.resolve;
}

test.each(['cloud', 'this computer'] as const)(
  'keeps the page with the missing words when a paragraph is replaced offline (%s)',
  async (brain) => {
    const page = await openServedPage({ brain });
    if (brain === 'this computer') page.server.saves(page);
    page.loses();
    page.paragraph.insert(0, 'Take the ferry. ');
    if (brain === 'this computer') await page.closes();

    const other = page.server.page;
    other.getXmlFragment('default').delete(0, 1);
    other.getText('source').delete(0, other.getText('source').length);
    writeInBothViews(other, 'Take the train.');
    if (brain === 'this computer') await page.opens();
    await page.connects();
    page.server.takes();
    await page.kept();

    expect(await page.offered()).toEqual(['Take the ferry. Saved.\n']);
    expect((await page.copies()).map(({ reason }) => reason)).toEqual(['missing-words']);
  },
);

test.each(['cloud', 'this computer'] as const)(
  'syncs while storage is stalled and keeps the words when it loads (%s)',
  async (brain) => {
    const page = await openServedPage({ brain });
    if (brain === 'this computer') page.server.saves(page);
    page.loses();
    page.paragraph.insert(0, 'Take the ferry. ');
    const release = holdsStorageOf(page);
    await page.closes();
    page.server.page.getXmlFragment('default').delete(0, 1);
    const { saveRecoveredEdit: save } =
      await vi.importActual<typeof import('./recovered-edits')>('./recovered-edits');
    const keepingWhileSaved = vi.fn(editsAreBeingKept);
    vi.mocked(saveRecoveredEdit).mockImplementation(async (...copy) => {
      const saved = await save(...copy);
      keepingWhileSaved();
      return saved;
    });
    onTestFinished(() => {
      vi.mocked(saveRecoveredEdit).mockReset();
    });
    const opened = page.opens();
    try {
      await page.connects();
      expect(page.entry.hasSynced).toBe(true);
      expect(page.entry.persistence?.synced).toBe(false);
      expect(editsAreBeingKept()).toBe(false);
    } finally {
      release();
    }
    await opened;
    page.server.takes();

    await soon(async () => expect(await page.offered()).toEqual(['Take the ferry. Saved.\n']));
    expect(keepingWhileSaved).toHaveReturnedWith(true);
  },
);

test('counts words as being kept from the first edit after reopening, while storage is still stalled', async () => {
  const page = await openServedPage();
  page.loses();
  page.paragraph.insert(0, 'Take the ferry. ');
  const release = holdsStorageOf(page);
  await page.closes();
  page.server.page.getXmlFragment('default').delete(0, 1);
  const opened = page.opens();
  try {
    writeInBothViews(page.document, 'Buy tickets.');
    await page.connects();
    expect(page.entry.persistence?.synced).toBe(false);
    expect(editsAreBeingKept()).toBe(true);
  } finally {
    release();
  }
  await opened;

  await soon(async () => expect((await page.offered()).join()).toContain('Take the ferry. Saved.'));
});

test('keeps the words when the page is closed again before storage loads', async () => {
  const page = await openServedPage();
  page.loses();
  page.paragraph.insert(0, 'Take the ferry. ');
  await page.closes();
  page.server.page.getXmlFragment('default').delete(0, 1);
  const release = holdsStorageOf(page);
  const opened = page.opens();
  await page.connects();
  page.pool.close(page.name);
  release();
  await opened;

  await soon(async () => expect(await page.offered()).toEqual(['Take the ferry. Saved.\n']));
});

test('keeps words typed before the window noticed that its connection was gone', async () => {
  const page = await openServedPage();
  page.paragraph.insert(0, 'Take the ferry. ');
  page.loses();
  page.server.page.getXmlFragment('default').delete(0, 1);
  await page.connects();
  page.server.takes();
  await page.kept();

  expect(await page.offered()).toEqual(['Take the ferry. Saved.\n']);
});

function losesTheNetwork() {
  vi.stubGlobal('navigator', { onLine: false });
  noteServerLost();
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

async function typesWhileTheBrowserIsOffline() {
  const page = await openServedPage();
  losesTheNetwork();
  page.paragraph.insert(0, 'Take the ferry. ');
  vi.unstubAllGlobals();
  return page;
}

test('stays quiet when somebody deletes words that had arrived over the same connection', async () => {
  const page = await typesWhileTheBrowserIsOffline();
  page.server.takes();
  await page.kept();
  page.server.page.getXmlFragment('default').delete(0, 1);
  await soon(() => expect(page.document.getXmlFragment('default').length).toBe(0));
  await page.kept();

  expect(await page.offered()).toEqual([]);
});

test('typing goes on between an unrelated change and the one that removes the paragraph', async () => {
  const page = await typesWhileTheBrowserIsOffline();

  const other = page.server.page;
  other.getText('source').delete(0, 1);
  await soon(() => expect(page.source.toString()).toBe('aved.\n'));
  page.paragraph.insert(0, 'At nine. ');
  other.getXmlFragment('default').delete(0, 1);
  page.server.takes();
  await page.kept();

  expect(await page.offered()).toEqual(['At nine. Take the ferry. Saved.\n']);
  expect(vi.mocked(showRecoveredEdit).mock.lastCall?.[2]).toBe('Take the ferry.');
});

test('stays quiet about words that had reached the server before the connection went', async () => {
  const page = await openServedPage();
  page.paragraph.insert(0, 'Take the ferry. ');
  page.server.takes();
  page.loses();
  writeInBothViews(page.document, 'Bring maps.');
  page.server.page.getXmlFragment('default').delete(0, 1);
  await page.connects();
  page.server.takes();
  await page.kept();

  expect(page.paragraph.toString()).toBe('Bring maps.');
  expect(await page.offered()).toEqual([]);
});

test('a callout can still carry the old markup after its visible text was replaced', async () => {
  const page = await openServedPage({
    holds(doc) {
      const callout = new Y.XmlElement('jsxComponent');
      callout.setAttribute('componentName', 'Callout');
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText('Saved.')]);
      callout.push([paragraph]);
      doc.getXmlFragment('default').push([callout]);
      doc.getText('source').insert(0, '<Callout>Saved.</Callout>');
    },
  });
  page.loses();
  const callout = (doc: Y.Doc) => {
    const block = doc.getXmlFragment('default').get(0);
    if (!(block instanceof Y.XmlElement)) throw new Error('Expected callout');
    return block;
  };
  const expected = '<Callout>Take the ferry. Saved.</Callout>';
  const block = callout(page.document);
  block.setAttribute('sourceRaw', expected);
  const paragraph = block.get(0);
  if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected paragraph');
  const text = paragraph.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('Expected callout text');
  text.insert(0, 'Take the ferry. ');
  callout(page.server.page).delete(0, 1);
  await page.connects();
  page.server.takes();
  await page.kept();

  expect(await page.offered()).toEqual([`${expected}\n`]);
});

test.each([
  ['x', []],
  ['7', ['7Saved.\n']],
  ['Saved.', ['Saved.Saved.\n']],
  ['Take the ferry.', []],
  ['24', ['24Saved.\n']],
  ['B٢', ['B٢Saved.\n']],
] as const)('requires a digit or two letters missing after sync (%s)', async (words, copies) => {
  const page = await openServedPage();
  page.loses();
  page.paragraph.insert(0, words);

  const other = page.server.page;
  other.getXmlFragment('default').delete(0, 1);
  other.getText('source').delete(0, other.getText('source').length);
  writeInBothViews(other, 'Take the ferry.');
  await page.connects();
  page.server.takes();
  await page.kept();

  expect(await page.offered()).toEqual(copies);
});

test('retry still has the original words after two failed recovery writes', async () => {
  const page = await openServedPage();
  page.loses();
  page.paragraph.insert(0, 'Take the ferry. ');
  page.server.page.getXmlFragment('default').delete(0, 1);
  const warn = vi.spyOn(console, 'warn');
  onTestFinished(() => warn.mockRestore());
  const full = new DOMException('Full', 'QuotaExceededError');
  vi.mocked(saveRecoveredEdit)
    .mockRejectedValueOnce(full)
    .mockRejectedValueOnce(new DOMException('Closed', 'AbortError'));
  await page.connects();
  page.server.takes();
  await page.kept();
  expect(warn).toHaveBeenCalledWith(expect.any(String), full);
  currentRecoveryFailure()?.keepAgain?.();
  await soon(() => expect(currentRecoveryFailure()?.retryFailed).toBe(true));
  currentRecoveryFailure()?.keepAgain?.();
  await soon(() => expect(currentRecoveryFailure()).toBeNull());
  expect(await page.offered()).toEqual(['Take the ferry. Saved.\n']);
});

test.each([
  ['ct', 'a', 'Catalog', 'cat', 'cat'],
  ['24', '', 'June 2024', '24', '24 Saved'],
  ['tent', '', 'intent', 'tent', 'tent'],
  ['12', '', '2012-08-01', '12', '12 Saved'],
  ['24', '', '2026-01-24', undefined, undefined],
  ['tent', '', 'A tent.', undefined, undefined],
] as const)(
  'looks for the whole addition %s with insert %s (%#)',
  async (typed, middle, replacement, missing, quote) => {
    const page = await openServedPage();
    page.loses();
    page.paragraph.insert(0, `${typed} `);
    if (middle) page.paragraph.insert(1, middle);
    const other = page.server.page;
    other.getXmlFragment('default').delete(0, 1);
    writeInBothViews(other, replacement);
    await page.connects();
    page.server.takes();
    await page.kept();
    expect(await page.offered()).toEqual(missing ? [`${missing} Saved.\n`] : []);
    if (quote) expect(vi.mocked(showRecoveredEdit).mock.lastCall?.[2]).toBe(quote);
  },
);

test.each([
  ['Meet', ' outside', ' outside', '', 'Removed', undefined],
  ['Lunch', '', ' (paid in full)', '', 'Lunch', '(paid in full)'],
  ['Boxes ', '6', '8', '0', 'Boxes 60', 'Boxes 80'],
  ['Rate 4', '10', '25', '', 'Rate 410', 'Rate 425'],
  ['Due on ', '3', '8', ' May', 'Due on 3 May', 'on 8 May'],
  ['Paid €1', '2', '7', '.50 today', 'Paid €12.50 today', 'Paid €17.50 today'],
  ['Pro', 'of', 'ject', '', 'Projects', 'Project'],
  ['明天', '', '上午', '出发', '上午集合', undefined],
  ['明天', '', '上午', '出发', '明天出发', '上午'],
  ['Due on ', '3', '8', ' May', 'Arrive 8 June', undefined],
  ['Rental 12', '', '.', '50 net', 'Rental 1250 net', 'Rental 12.50 net'],
  ['Tarps 29', '', '⁹⁹', '', 'Tarps 32⁹⁹', 'Tarps 29⁹⁹'],
  ['Tarps ', '28', '29', '⁹⁹', 'Tarps 29⁵⁰', 'Tarps 29⁹⁹'],
  ['Paid 50', '', '.', '', 'Paid 50', undefined],
  ['Rent', 'e', 'a', 'l', 'Rentel', undefined],
] as const)(
  'checks the number of whole matches after replacing a line (%#)',
  async (left, erased, typed, right, replacement, quote) => {
    const page = await openServedPage({
      holds(doc) {
        writeInBothViews(doc, 'Snacks (paid in full) 80 on 2026-01-08');
        writeInBothViews(doc, left + erased + right);
      },
    });
    page.loses();
    page.paragraph.delete(left.length, erased.length);
    page.paragraph.insert(left.length, typed);
    const other = page.server.page;
    other.getXmlFragment('default').delete(0, 1);
    writeInBothViews(other, replacement);
    await page.connects();
    page.server.takes();
    await page.kept();

    expect(await page.offered()).toEqual(
      quote ? [`${left}${typed}${right}\n\nSnacks (paid in full) 80 on 2026-01-08\n`] : [],
    );
    if (quote) expect(vi.mocked(showRecoveredEdit).mock.lastCall?.[2]).toBe(quote);
  },
);

test('an automatic list number does not hide the same digit typed on another line', async () => {
  const page = await openServedPage({ holds: holdsMarkdown('2\n\n1. Count the boxes\n') });
  page.loses();
  page.paragraph.delete(0, 1);
  page.paragraph.insert(0, '1');
  page.server.page.getXmlFragment('default').delete(0, 1);
  await page.connects();
  page.server.takes();
  await page.kept();
  expect(await page.offered()).toEqual(['1\n\n1. Count the boxes\n']);
});

test('a line that says the same as another one in bold still counts as its own', async () => {
  const page = await openServedPage({ holds: holdsMarkdown('Pick **tents**\n\nPick maps\n') });
  page.loses();
  page.paragraph.insert(6, 'maps');
  page.paragraph.delete(10, 4);
  page.paragraph.delete(5, 1);
  page.server.page.getXmlFragment('default').delete(0, 1);
  await page.connects();
  page.server.takes();
  await page.kept();
  expect(await page.offered()).toEqual(['Pick **maps**\n\nPick maps\n']);
  expect(vi.mocked(showRecoveredEdit).mock.lastCall?.[2]).toBe('maps');
});

test('a rewritten word still contains the ending typed offline', async () => {
  const page = await openServedPage({ holds: (doc) => writeInBothViews(doc, 'test') });
  page.loses();
  page.paragraph.insert(4, 'ing');
  const other = page.server.page;
  other.getXmlFragment('default').delete(0, 1);
  writeInBothViews(other, 'testing');
  await page.connects();
  page.server.takes();
  await page.kept();
  expect(await page.offered()).toEqual([]);
});

test('a new connection can report the missing edit as held before sending the deletion', async () => {
  const page = await openServedPage();
  page.paragraph.insert(0, 'At noon. ');
  page.server.takesWithoutAnswering();
  page.loses();
  page.server.page.getXmlFragment('default').delete(0, 1);
  await page.connects();
  page.server.takes();
  await page.kept();
  expect(await page.offered()).toEqual(['At noon. Saved.\n']);
});

test('a deletion of one letter leaves the next unconfirmed line under watch', async () => {
  const page = await openServedPage({
    holds(doc) {
      writeInBothViews(doc, 'Saved.');
      writeInBothViews(doc, 'First.');
    },
  });
  losesTheNetwork();
  page.paragraph.insert(0, 'x');
  const second = page.document.getXmlFragment('default').get(1);
  if (!(second instanceof Y.XmlElement)) throw new Error('Expected a second paragraph');
  const text = second.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('Expected paragraph text');
  text.insert(0, 'At noon. ');
  vi.unstubAllGlobals();
  const other = page.server.page.getXmlFragment('default');
  other.delete(0, 1);
  await soon(() => expect(page.paragraph.toString()).toBe('At noon. Saved.'));
  other.delete(0, 1);
  page.server.takes();
  await page.kept();
  expect(await page.offered()).toEqual(['At noon. Saved.\n']);
});

test('closing the page after the deletion lets the recovery finish', async () => {
  const page = await openServedPage();
  page.loses();
  page.paragraph.insert(0, 'At noon. ');
  page.server.page.getXmlFragment('default').delete(0, 1);
  page.entry.provider.on('synced', () => page.pool.close(page.name));
  await page.connects();
  await page.kept();
  expect(await page.offered()).toEqual(['At noon. Saved.\n']);
});

test('the snapshot leaves unconfirmed words under watch for the next deletion', async () => {
  const page = await openServedPage();
  page.loses();
  page.paragraph.insert(0, 'At noon. ');
  await page.connects();
  page.server.page.getXmlFragment('default').delete(0, 1);
  page.server.takes();
  await page.kept();
  expect(await page.offered()).toEqual(['At noon. Saved.\n']);
});
