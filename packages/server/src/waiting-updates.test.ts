import { setImmediate } from 'node:timers/promises';
import { MessageType, type WebSocketLike } from '@hocuspocus/server';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import * as encoding from 'lib0/encoding';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { createBrainCollaboration } from './brain-collaboration.ts';
import { encodeUpdateFrame, MESSAGE_SYNC_STATUS, readFrameHeader } from './collab-frame.ts';
import { createCollaborationSizeGuard } from './collaboration-size-guard.ts';
import { DocumentAdmission } from './document-admission.ts';
import { mdManager, schema } from './md-manager.ts';
import { readObservedBridgeState, setupServerObservers } from './server-observers.ts';
import { joinableRuns, joinWaitingUpdates } from './waiting-updates.ts';

const PAGE = 'page.md';
type Form = 'markdown' | 'page';

const markdownOf = (doc: Y.Doc) => doc.getText('source');
const pageOf = (doc: Y.Doc) => doc.getXmlFragment('default');

function paragraphText(doc: Y.Doc): Y.XmlText {
  const paragraph = pageOf(doc).get(0);
  const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error('The page has no paragraph to type into');
  return text;
}

function type(doc: Y.Doc, form: Form, letters: string): void {
  for (const letter of letters)
    if (form === 'page') paragraphText(doc).insert(paragraphText(doc).length, letter);
    else markdownOf(doc).insert(markdownOf(doc).length - 1, letter);
}

function startedPage(body = 'Start', shown = body): Y.Doc {
  const doc = new Y.Doc();
  markdownOf(doc).insert(0, `${body}\n`);
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(shown)]);
  pageOf(doc).insert(0, [paragraph]);
  return doc;
}

function copyOf(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

function updatesOf(doc: Y.Doc, edit: (doc: Y.Doc) => void): Uint8Array[] {
  const updates: Uint8Array[] = [];
  const record = (update: Uint8Array) => updates.push(update);
  doc.on('update', record);
  edit(doc);
  doc.off('update', record);
  return updates;
}

async function serverRests(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await setImmediate();
}

async function serverWorksOnWhatWaits(): Promise<void> {
  while (vi.getTimerCount() > 0) {
    vi.runOnlyPendingTimers();
    await serverRests();
  }
}

async function openPage({
  body = 'Start',
  shown = body,
  guarded = false,
}: {
  body?: string;
  shown?: string;
  guarded?: boolean;
} = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => void vi.useRealTimers());
  const page = startedPage(body, shown);
  const settled: string[] = [];
  const bridgeAfter: (string | undefined)[] = [];
  const stored = copyOf(page);
  const admission = new DocumentAdmission({
    registry: {
      idForPath: () => undefined,
      pathForId: () => undefined,
      list: () => [],
      currentEpochForPath: () => undefined,
    },
  });
  onTestFinished(() => admission.destroy());
  const hocuspocus = createBrainCollaboration({
    quiet: true,
    admission,
    persistence: {
      extension: {
        async onLoadDocument({ document }) {
          Y.applyUpdate(document, Y.encodeStateAsUpdate(page));
          setupServerObservers({
            doc: document,
            xmlFragment: pageOf(document),
            ytext: markdownOf(document),
            mdManager,
            schema,
          });
          document.on('afterTransaction', ({ origin, changedParentTypes }: Y.Transaction) => {
            if (origin?.source !== 'connection') return;
            const forms = [pageOf(document), markdownOf(document)].filter((form) =>
              changedParentTypes.has(form as never),
            );
            settled.push(
              forms.map((form) => (form === pageOf(document) ? 'page' : 'markdown')).join('+'),
            );
          });
          document.on('afterAllTransactions', (_: Y.Doc, transactions: Y.Transaction[]) => {
            if (transactions.some(({ origin }) => origin?.source === 'connection'))
              bridgeAfter.push(readObservedBridgeState(document));
          });
        },
        async beforeSync({ type: kind, payload }) {
          if (kind === 2) Y.applyUpdate(stored, payload);
        },
      },
    },
  });
  if (guarded) hocuspocus.configuration.extensions.unshift(createCollaborationSizeGuard());
  const release = joinWaitingUpdates(hocuspocus);
  const connect = async () => {
    const sent: number[] = [];
    const socket = {
      readyState: 1,
      send(data: Uint8Array) {
        sent.push(readFrameHeader(data)?.type ?? -1);
      },
      close() {},
    };
    const client = hocuspocus.handleConnection(socket, new Request('http://localhost/collab'));
    const close = () => {
      socket.readyState = 3;
      client.handleClose({ code: 1001, reason: '' });
    };
    onTestFinished(async () => {
      if (socket.readyState !== 3) close();
      await serverRests();
    });
    const auth = encoding.createEncoder();
    encoding.writeVarString(auth, PAGE);
    encoding.writeVarUint(auth, MessageType.Auth);
    encoding.writeVarUint(auth, 0);
    encoding.writeVarString(auth, 'token');
    client.handleMessage(encoding.toUint8Array(auth));
    await vi.waitFor(() => expect(sent).toContain(MessageType.Auth));
    await serverRests();
    return {
      doc: copyOf(document()),
      send(updates: readonly Uint8Array[]) {
        for (const update of updates) client.handleMessage(encodeUpdateFrame(PAGE, update));
      },
      confirmed: () => sent.filter((kind) => kind === MESSAGE_SYNC_STATUS).length,
      denied: () => sent.filter((kind) => kind === MessageType.Auth).length > 1,
      windowStartsToClose() {
        socket.readyState = 2;
      },
      windowIsClosed: close,
    };
  };
  const document = () => {
    const resident = hocuspocus.documents.get(PAGE);
    if (resident === undefined) throw new Error('The page is not open');
    return resident;
  };
  return { connect, settled, bridgeAfter, stored, release, document };
}

function silenceExpectedErrors(): void {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => spy.mockRestore());
}

test('letters that wait behind another settle once, after the server was free, and each is confirmed', async () => {
  const { connect, settled, document } = await openPage();
  const typist = await connect();

  typist.send(updatesOf(typist.doc, (doc) => type(doc, 'markdown', 'abcd')));
  await serverRests();
  expect(markdownOf(document()).toString()).toBe('Starta\n');
  expect(typist.confirmed()).toBe(1);

  await serverWorksOnWhatWaits();
  expect(settled).toEqual(['markdown', 'markdown']);
  expect(markdownOf(document()).toString()).toBe('Startabcd\n');
  expect(pageOf(document()).toString()).toBe('<paragraph>Startabcd</paragraph>');
  expect(typist.confirmed()).toBe(4);
});

test('a change to the Markdown and a change to the page never settle together', async () => {
  const { connect, settled, document } = await openPage();
  const typist = await connect();

  typist.send(
    updatesOf(typist.doc, (doc) => {
      type(doc, 'markdown', 'UVW');
      type(doc, 'page', 'XY');
      type(doc, 'markdown', 'Z');
    }),
  );
  await serverRests();
  await serverWorksOnWhatWaits();

  expect(settled.slice(0, 3)).toEqual(['markdown', 'markdown', 'page']);
  expect(typist.confirmed()).toBe(6);
  expect(markdownOf(document()).toString().match(/[U-Z]/g)?.sort().join('')).toBe('UVWXYZ');
});

test('the letters of two people settle apart, one at a time', async () => {
  const { connect, settled, document } = await openPage();
  const [first, second] = [await connect(), await connect()];
  first.send(updatesOf(first.doc, (doc) => type(doc, 'markdown', 'abc')));
  second.send(updatesOf(second.doc, (doc) => type(doc, 'markdown', 'xyz')));
  await serverRests();
  expect(settled).toHaveLength(2);

  const settledAtEachTimer: number[] = [];
  while (vi.getTimerCount() > 0) {
    const before = settled.length;
    vi.advanceTimersToNextTimer();
    await serverRests();
    settledAtEachTimer.push(settled.length - before);
  }
  expect(settledAtEachTimer.join('')).toMatch(/^0*10+10*$/);
  expect([first.confirmed(), second.confirmed()]).toEqual([3, 3]);
  expect([...markdownOf(document()).toString()].sort().join('')).toBe(
    [...'Startabcxyz\n'].sort().join(''),
  );
});

test('an edit that the server refuses takes no other along', async () => {
  const { connect, document } = await openPage();
  await connect();
  const typist = await connect();
  const [a, b, c, d] = updatesOf(typist.doc, (doc) => type(doc, 'markdown', 'abcd'));
  const undecodable = Uint8Array.of(9, 9, 9);
  silenceExpectedErrors();

  typist.send([a, b, c, undecodable, d]);
  await serverRests();
  await serverWorksOnWhatWaits();

  expect(markdownOf(document()).toString()).toBe('Startabc\n');
  expect(typist.confirmed()).toBe(3);
});

test('letters that fit one by one are not refused together at the page limit', async () => {
  const { connect, document } = await openPage({
    body: 'a'.repeat(DOCUMENT_OPEN_BYTE_LIMIT - 80),
    guarded: true,
  });
  const typist = await connect();

  typist.send(updatesOf(typist.doc, (doc) => type(doc, 'markdown', 'wxyz')));
  await serverRests();
  await serverWorksOnWhatWaits();

  expect(typist.denied()).toBe(false);
  expect(typist.confirmed()).toBe(4);
  expect(markdownOf(document()).toString().slice(-5)).toBe('wxyz\n');
});

test('letters that wait when their window closes are stored and applied before the connection ends', async () => {
  const { connect, stored, document } = await openPage();
  const reader = await connect();
  const typist = await connect();
  typist.send(
    updatesOf(typist.doc, (doc) => {
      type(doc, 'markdown', 'ab');
      type(doc, 'page', 'cd');
    }),
  );
  typist.windowStartsToClose();
  await serverRests();
  typist.windowIsClosed();
  await serverRests();

  expect(markdownOf(stored).toString()).toBe('Startab\n');
  expect(pageOf(stored).toString()).toBe('<paragraph>Startcd</paragraph>');
  for (const letter of 'bcd') expect(markdownOf(document()).toString()).toContain(letter);
  expect(document().getConnectionsCount()).toBe(1);
  expect(reader.denied()).toBe(false);
});

test('an agent that asks for the page gets the letters that wait', async () => {
  const { connect, release, document } = await openPage();
  const typist = await connect();
  typist.send(updatesOf(typist.doc, (doc) => type(doc, 'markdown', 'abcd')));
  await serverRests();

  release('other.md' as never);
  await serverRests();
  expect(markdownOf(document()).toString()).toBe('Starta\n');
  release(PAGE as never);
  await serverRests();
  expect(markdownOf(document()).toString()).toBe('Startabcd\n');
});

const elsewhere = (doc: Y.Doc) => markdownOf(doc).insert(0, 'z');

function newParagraph(doc: Y.Doc): void {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText()]);
  pageOf(doc).insert(0, [paragraph]);
}

const socket: WebSocketLike = { readyState: 1, send() {}, close() {} };

function openIn(name: string, page: Y.Doc, connection: object = {}) {
  const getConnections = () => [{ webSocket: socket, readOnly: false, ...connection }];
  return { documents: new Map([[name, Object.assign(page, { getConnections })]]) };
}

test.for<{
  what: string;
  edit: (doc: Y.Doc) => void;
  runs: number[];
  underWay?: number;
  broken?: number;
  name?: string;
}>([
  { what: 'letters in the page', edit: (doc) => type(doc, 'page', 'abc'), runs: [3] },
  {
    what: 'letters, deletions around them and more letters',
    edit: (doc) => {
      type(doc, 'page', 'ab');
      for (const at of [6, 5, 4]) paragraphText(doc).delete(at, 1);
      type(doc, 'page', 'c');
    },
    runs: [6],
  },
  {
    what: 'a word that an input method replaces while it is composed',
    edit: (doc) => {
      type(doc, 'markdown', 'k');
      doc.transact(() => {
        markdownOf(doc).delete(5, 1);
        markdownOf(doc).insert(5, 'か');
      });
    },
    runs: [2],
  },
  {
    what: 'letters at two places of one paragraph',
    edit: (doc) => {
      type(doc, 'markdown', 'ab');
      elsewhere(doc);
    },
    runs: [2, 1],
  },
  {
    what: 'letters in two paragraphs of the page',
    edit: (doc) => {
      type(doc, 'page', 'ab');
      const last = pageOf(doc).get(pageOf(doc).length - 1);
      if (last instanceof Y.XmlElement) last.insert(0, [new Y.XmlText('z')]);
    },
    runs: [2, 1],
  },
  {
    what: 'a new paragraph and letters in it',
    edit: (doc) => {
      newParagraph(doc);
      type(doc, 'page', 'ab');
    },
    runs: [1, 2],
  },
  {
    what: 'letters in the Markdown and then in the page',
    edit: (doc) => {
      type(doc, 'markdown', 'ab');
      type(doc, 'page', 'c');
    },
    runs: [2, 1],
  },
  {
    what: 'one change of both forms and a letter',
    edit: (doc) => {
      doc.transact(() => {
        type(doc, 'markdown', 'a');
        type(doc, 'page', 'a');
      });
      type(doc, 'markdown', 'b');
    },
    runs: [1, 1],
  },
  {
    what: 'changes at two places of a file that has no page form',
    edit: (doc) => {
      type(doc, 'markdown', 'ab');
      elsewhere(doc);
    },
    runs: [3],
    name: 'board.excalidraw',
  },
  {
    what: 'a letter behind an undecodable update',
    edit: (doc) => type(doc, 'markdown', 'abc'),
    broken: 1,
    runs: [1, 1, 1],
  },
  {
    what: 'letters behind one at the same place that is still under way',
    edit: (doc) => type(doc, 'markdown', 'abc'),
    underWay: 1,
    runs: [2],
  },
  {
    what: 'letters in the page behind one in the Markdown that is still under way',
    edit: (doc) => {
      type(doc, 'markdown', 'a');
      type(doc, 'page', 'bcd');
    },
    underWay: 1,
    runs: [1, 2],
  },
  {
    what: 'letters in the Markdown behind changes of both forms that are still under way',
    edit: (doc) => {
      type(doc, 'page', 'a');
      type(doc, 'markdown', 'bcde');
    },
    underWay: 2,
    runs: [1, 2],
  },
])('$what join as $runs', ({ edit, runs, underWay = 0, broken, name = PAGE }) => {
  const resident = startedPage();
  const updates = updatesOf(copyOf(resident), edit);
  if (broken !== undefined) updates[broken] = Uint8Array.of(9, 9, 9);
  const waiting = updates.splice(underWay);
  expect(joinableRuns(openIn(name, resident), socket, name, waiting, updates)).toEqual(runs);
});

test('nothing joins onto what is under way and cannot be read', () => {
  const page = startedPage();
  const letters = updatesOf(copyOf(page), (doc) => type(doc, 'markdown', 'abc'));
  expect(joinableRuns(openIn(PAGE, page), socket, PAGE, letters, [])).toEqual([3]);
  expect(joinableRuns(openIn(PAGE, page), socket, PAGE, letters, [undefined])).toEqual([1, 2]);
});

test.for([
  { what: 'two letters of somebody who edits the page', count: 2, copied: true, runs: [2] },
  { what: 'one letter of somebody who edits the page', count: 1, copied: false, runs: [1] },
  {
    what: 'two of a reader',
    count: 2,
    copied: false,
    runs: [1, 1],
    connection: { readOnly: true },
  },
  {
    what: 'two of somebody who has not opened the page',
    count: 2,
    copied: false,
    runs: [1, 1],
    connection: { webSocket: { ...socket } },
  },
])('for $what the page is copied: $copied', ({ count, copied, runs, connection }) => {
  const page = startedPage();
  const letters = updatesOf(copyOf(page), (doc) => type(doc, 'markdown', 'ab')).slice(0, count);
  const { store } = page;
  let read = false;
  Object.defineProperty(page, 'store', {
    get() {
      read = true;
      return store;
    },
  });
  expect(joinableRuns(openIn(PAGE, page, connection), socket, PAGE, letters, [])).toEqual(runs);
  expect(read).toBe(copied);
});

test('letters are settled one by one while the bridge has put off a part of an earlier one', async () => {
  const { connect, bridgeAfter, document } = await openPage({ shown: 'Start more' });
  const typist = await connect();
  const pages = { documents: new Map([[PAGE, document()]]) };
  const [{ webSocket }] = document().getConnections();
  const next = () => updatesOf(copyOf(document()), (doc) => type(doc, 'markdown', 'pq'));
  const runs = () => joinableRuns(pages, webSocket, PAGE, next(), []);
  expect(runs()).toEqual([2]);

  typist.send(updatesOf(typist.doc, (doc) => type(doc, 'page', 'X')));
  await serverRests();
  await serverWorksOnWhatWaits();

  expect(bridgeAfter.at(-1)).toBe('deferred');
  expect(runs()).toEqual([1, 1]);
});
