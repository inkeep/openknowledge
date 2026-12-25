import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { type Edit, openDeviceBrain } from './device-brain.test-helper';

async function openSavedPageBeforeItsCopyLoads({
  answered = true,
  openedIn,
}: { answered?: boolean } & Pick<
  NonNullable<Parameters<typeof openDeviceBrain>[1]>,
  'openedIn'
> = {}) {
  const lookup = Promise.withResolvers<string | null>();
  const brain = await openDeviceBrain('Page', {
    openedIn,
    peekStoredLineageEpoch: () => lookup.promise,
  });
  onTestFinished(() => lookup.resolve(null));
  const { window, documentPath, server } = brain;
  const stamp = new Y.Doc();
  stamp.getMap('lifecycle').set('docId', documentPath);
  Y.applyUpdate(server, Y.encodeStateAsUpdate(stamp));
  const pageWithoutStamp = () => {
    const clocks = Y.decodeStateVector(Y.encodeStateVector(server));
    clocks.delete(stamp.clientID);
    return Y.encodeStateVector(clocks);
  };
  const reportWritten = (written = pageWithoutStamp()) =>
    window.pool.observeDiskAck(documentPath, written);
  reportWritten();
  if (answered) window.sync();
  else window.receivePage();
  await window.replayed();
  expect(window.page().hasSynced).toBe(true);
  expect(window.page().persistence).toBeNull();
  return {
    ...brain,
    lookup,
    pageWithoutStamp,
    reportWritten,
    close: () => window.pool.close(documentPath),
  };
}

type OpenPage = Awaited<ReturnType<typeof openSavedPageBeforeItsCopyLoads>>;
async function offered(page: OpenPage) {
  await page.settled();
  return (await page.copies()).map(({ markdown }) => markdown.trim());
}

const addWords: Edit = ({ source }) => source.insert('Page'.length, ' updated');

test.for<[string, (page: OpenPage) => void]>([
  ['with nothing typed', () => {}],
  [
    'after someone else’s words arrived',
    (page) => {
      page.changeOnServer(addWords);
      page.window.receivePage();
      page.reportWritten();
    },
  ],
  [
    'after typing that its file has',
    (page) => {
      page.window.edit(addWords);
      page.window.deliver();
      page.reportWritten();
    },
  ],
  [
    'after a deletion and later typing that its file has',
    (page) => {
      page.window.edit(({ source }) => {
        source.delete(3, 1);
        source.insert(3, 'e updated');
      });
      page.window.deliver();
      page.reportWritten();
    },
  ],
])(
  'on this computer, a page closed before its copy on this device loads offers nothing %s',
  async ([, happens]) => {
    const page = await openSavedPageBeforeItsCopyLoads();
    happens(page);
    page.close();
    expect(await offered(page)).toEqual([]);
  },
);

test('on this computer, a page closed before the server heard that it arrived offers nothing', async () => {
  const page = await openSavedPageBeforeItsCopyLoads({ answered: false });
  expect(page.window.page().provider.unsyncedChanges).toBe(1);
  page.close();
  expect(await offered(page)).toEqual([]);
});

test.each([{ switches: true }, { switches: false }])(
  'on this computer, leaving a brain before its pages’ copies load offers nothing (to another brain: $switches)',
  async ({ switches }) => {
    const page = await openSavedPageBeforeItsCopyLoads();
    if (switches) await page.window.pool.prepareForNavigation();
    page.window.leave();
    expect(await offered(page)).toEqual([]);
  },
);

test('Home is reached while the copy of a saved page still loads, and offers nothing', async () => {
  const page = await openSavedPageBeforeItsCopyLoads();
  let stillLoading = false;
  const place = await page.goHome(() => {
    stillLoading = page.window.page().persistence === null;
    return undefined;
  });
  expect(place).toBe('Home');
  expect(stillLoading).toBe(true);
  expect(await offered(page)).toEqual([]);
});

test('Home is reached though this device cannot load the copy of a saved page, and offers nothing', async () => {
  const page = await openSavedPageBeforeItsCopyLoads();
  page.lookup.reject(new Error('Storage unavailable'));
  await page.window.page().persistenceAttachTask;
  expect(page.window.page().persistence).toBeNull();
  expect(await page.goHome()).toBe('Home');
  expect(await offered(page)).toEqual([]);
});

test('Home is reached though a saved page closes while Home looks at it, and offers nothing', async () => {
  const page = await openSavedPageBeforeItsCopyLoads();
  page.onNextLookup(async (read) => {
    const row = await read();
    page.close();
    return row;
  });
  expect(await page.goHome()).toBe('Home');
  expect(page.window.pool.has(page.documentPath)).toBe(false);
  expect(await offered(page)).toEqual([]);
});

test.for<[string, Edit, string]>([
  ['typing', ({ paragraph }) => paragraph.insert(4, ' draft'), 'Page draft'],
  ['a deletion', ({ paragraph }) => paragraph.delete(3, 1), 'Pag'],
  [
    'formatting',
    ({ paragraph }) => paragraph.format(0, 4, { strong: { sourceDelimiter: '**' } }),
    '**Page**',
  ],
  [
    'typing taken back with Undo',
    ({ paragraph }) => {
      const undo = new Y.UndoManager(paragraph);
      paragraph.insert(4, ' draft');
      undo.undo();
      undo.destroy();
    },
    'Page',
  ],
])(
  'on this computer, a page closed before its copy on this device loads offers unsent %s, and cannot be left before',
  async ([, edit, expected]) => {
    const page = await openSavedPageBeforeItsCopyLoads();
    page.window.edit(edit);
    await expect(page.window.pool.prepareForNavigation()).rejects.toThrow(
      'Pending edits do not have local persistence',
    );
    page.close();
    expect(await offered(page)).toContain(expected);
  },
);

test.for<[string, Edit, string]>([
  ['typing', ({ source }) => source.insert(4, ' still unwritten'), 'Page still unwritten'],
  ['a deletion', ({ source }) => source.delete(3, 1), 'Pag'],
])(
  'on this computer, a page closed before its copy on this device loads offers %s that the server took and its file lacks',
  async ([, edit, expected]) => {
    const page = await openSavedPageBeforeItsCopyLoads();
    const file = page.pageWithoutStamp();
    page.window.edit(edit);
    page.window.deliver();
    expect(page.window.page().provider.unsyncedChanges).toBe(0);
    expect(page.serverText().source).toBe(expected);
    page.reportWritten(file);
    page.close();
    expect(await offered(page)).toContain(expected);
  },
);

test('in a folder opened in a browser, a page closed before its copy on this device loads offers nothing', async () => {
  const page = await openSavedPageBeforeItsCopyLoads({ openedIn: 'a browser' });
  page.close();
  expect(await offered(page)).toEqual([]);
});
