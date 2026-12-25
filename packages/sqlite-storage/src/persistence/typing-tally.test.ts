import { randomUUID } from 'node:crypto';
import {
  type DocId,
  parseDocId,
  setRuntimeLoggerFactory,
  withLiveAgentClientId,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { StaleLineageAppendError, UpdateAppender } from './append.ts';
import { createSocketCaptureHook, MalformedUpdateError } from './capture.ts';
import {
  SOCKET_EDITOR_CONTEXT,
  SOCKET_EDITOR_ID,
  SOCKET_EDITOR_WRITER,
} from './socket-context.test-helper.ts';

const YJS_UPDATE = 2;
const MINUTE_MS = 60_000;

const brain = randomUUID();
const epoch = randomUUID();
const pages: Record<string, DocId> = {
  'notes.md': parseDocId(randomUUID()),
  'plans.md': parseDocId(randomUUID()),
};
const notes = pages['notes.md'];

let db: NodeBrainDb;
let appender: UpdateAppender;
let hook: ReturnType<typeof createSocketCaptureHook>;
let logged: { level: string; data: unknown }[];
let timeBetweenChanges: number;

beforeEach(async ({ onTestFinished }) => {
  logged = [];
  timeBetweenChanges = MINUTE_MS;
  const record = (level: string) => (data: unknown) => {
    logged.push({ level, data });
  };
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error: record('error'),
    warn: record('warn'),
    info: record('info'),
    debug: () => {},
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
  for (const [name, id] of Object.entries(pages))
    await db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      id,
      brain,
      name,
      epoch,
    ]);
  hook = createSocketCaptureHook({
    appender,
    registry: { lookupForLoad: (name) => ({ id: pages[name], epoch }) },
    brainId: brain,
    capacity: db.capacity,
  });
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  appender.destroy();
  db.close();
});

function block(kind: string, words: string): Y.XmlElement {
  const element = new Y.XmlElement(kind);
  const text = new Y.XmlText();
  text.insert(0, words);
  element.insert(0, [text]);
  return element;
}

function textOf(element: Y.XmlFragment | undefined): Y.XmlText {
  const text = element?.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('The block holds no text');
  return text;
}

function blockAt(page: Y.Doc, ...path: number[]): Y.XmlElement {
  let at: Y.XmlFragment = page.getXmlFragment('default');
  for (const index of path) {
    const child = at.get(index);
    if (!(child instanceof Y.XmlElement)) throw new Error('No block there');
    at = child;
  }
  return at as Y.XmlElement;
}

function write(page: Y.Doc, words: string): void {
  const text = textOf(blockAt(page, 0));
  text.insert(text.length, words);
}

function replaceBlock(page: Y.Doc, index: number, kind: string): void {
  const words = textOf(blockAt(page, index)).toString();
  page.transact(() => {
    const body = page.getXmlFragment('default');
    body.delete(index, 1);
    body.insert(index, [block(kind, words)]);
  });
}

class Page {
  readonly server = new Y.Doc();
  readonly name: string;
  private readonly nextClientId: (() => number) | undefined;

  constructor(name: string, blocks: readonly Y.XmlElement[], nextClientId?: () => number) {
    this.name = name;
    this.nextClientId = nextClientId;
    if (nextClientId) this.server.clientID = nextClientId();
    this.server.getXmlFragment('default').insert(0, [...blocks]);
  }

  person(connectionType: string | null = 'browser', principalId: string = SOCKET_EDITOR_ID) {
    const local = new Y.Doc();
    if (this.nextClientId) local.clientID = this.nextClientId();
    Y.applyUpdate(local, Y.encodeStateAsUpdate(this.server));
    const waiting: Uint8Array[] = [];
    local.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'server') waiting.push(update);
    });
    const context = {
      ...SOCKET_EDITOR_CONTEXT,
      principalId,
      writer: { ...SOCKET_EDITOR_WRITER, connectionType, principalId },
    };
    const deliver = async (payload: Uint8Array): Promise<void> => {
      vi.advanceTimersByTime(timeBetweenChanges);
      await hook({
        type: YJS_UPDATE,
        payload,
        documentName: this.name,
        context,
        document: this.server,
      });
      Y.applyUpdate(this.server, payload);
    };
    return {
      local,
      type: (text: Y.Text, letters: string) => {
        for (const letter of letters) text.insert(text.length, letter);
      },
      deliver,
      receive: () => Y.applyUpdate(local, Y.encodeStateAsUpdate(this.server), 'server'),
      async sendEach() {
        for (const update of waiting.splice(0)) await deliver(update);
      },
      async sendMerged() {
        await deliver(Y.mergeUpdates(waiting.splice(0)));
      },
    };
  }
}

function tallies(): Record<string, unknown>[] {
  return logged.map(({ level, data }) => {
    const { people: _people, ...line } = data as Record<string, unknown>;
    return { level, ...line };
  });
}

function peopleInEachLine(): unknown[] {
  return logged.map(({ data }) => (data as { people?: unknown }).people);
}

function addedUp(): unknown[] {
  const sums = new Map<unknown, Record<string, unknown>>();
  for (const line of tallies()) {
    const sum = sums.get(line.doc) ?? {};
    for (const [field, value] of Object.entries(line))
      sum[field] = typeof value === 'number' ? Number(sum[field] ?? 0) + value : value;
    sums.set(line.doc, sum);
  }
  return [...sums.values()];
}

function tally(typedLetters: number, lostLetters: number, lossTimes: number, doc = notes) {
  return {
    level: 'info',
    event: 'typing-tally',
    brainId: brain,
    doc,
    typedLetters,
    lostLetters,
    lostOtherLetters: 0,
    lossTimes,
    uncountedChanges: 0,
  };
}

const paragraphs = () => [block('paragraph', 'first line'), block('paragraph', 'second line')];
const MANY = 2_000;
const manyParagraphs = () => Array.from({ length: MANY }, () => block('paragraph', 'a line'));

describe('letters that arrive in a block somebody else has already replaced', () => {
  test('are lost, and the letters typed elsewhere are not', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    const colleague = page.person();
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    typist.type(textOf(blockAt(typist.local, 1)), 'defgh');
    replaceBlock(colleague.local, 0, 'heading');
    await colleague.sendEach();
    await typist.sendEach();

    expect(page.server.getXmlFragment('default').toString()).toBe(
      '<heading>first line</heading><paragraph>second linedefgh</paragraph>',
    );
    expect(addedUp()).toEqual([tally('first line'.length + 'abcdefgh'.length, 3, 3)]);
  });

  test('are lost as one change when they arrive merged', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    typist.type(textOf(blockAt(typist.local, 1)), 'defgh');
    replaceBlock(page.server, 0, 'heading');
    await typist.sendMerged();

    expect(addedUp()).toEqual([tally(8, 3, 1)]);
  });

  test('are lost when the block itself is new and stands in a list that is gone', async () => {
    const page = new Page('notes.md', [new Y.XmlElement('list'), block('paragraph', 'below')]);
    const typist = page.person();
    blockAt(typist.local, 0).insert(0, [new Y.XmlElement('item')]);
    blockAt(typist.local, 0, 0).insert(0, [block('paragraph', 'n')]);
    typist.type(textOf(blockAt(typist.local, 0, 0, 0)), 'ew');
    page.server.getXmlFragment('default').delete(0, 1);
    await typist.sendMerged();

    expect(page.server.getXmlFragment('default').toString()).toBe('<paragraph>below</paragraph>');
    expect(addedUp()).toEqual([tally(3, 3, 1)]);
  });

  test('are lost when the server keeps the replaced block for an undo', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    const undo = new Y.UndoManager(page.server.getXmlFragment('default'), {
      trackedOrigins: new Set(['agent']),
    });
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    page.server.transact(() => replaceBlock(page.server, 0, 'heading'), 'agent');
    await typist.sendEach();
    undo.destroy();

    expect(textOf(blockAt(page.server, 0)).toString()).toBe('first line');
    expect(addedUp()).toEqual([tally(3, 3, 3)]);
  });

  test('are lost when they were typed into an empty block', async () => {
    const page = new Page('notes.md', [block('paragraph', ''), block('paragraph', 'below')]);
    const typist = page.person();
    typist.type(textOf(blockAt(typist.local, 0)), 'ab');
    page.server.getXmlFragment('default').delete(0, 1);
    await typist.sendEach();

    expect(addedUp()).toEqual([tally(2, 2, 2)]);
  });
});

describe('letters already on the page when somebody who has not received them replaces their block', () => {
  test('are lost, and the ones that person had received are not', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    const colleague = page.person();
    typist.type(textOf(blockAt(typist.local, 0)), 'ab');
    await typist.sendEach();
    colleague.receive();
    typist.type(textOf(blockAt(typist.local, 0)), 'cde');
    await typist.sendEach();
    replaceBlock(colleague.local, 0, 'heading');
    await colleague.sendEach();

    expect(textOf(blockAt(page.server, 0)).toString()).toBe('first lineab');
    expect(addedUp()).toEqual([tally('abcde'.length + 'first lineab'.length, 3, 1)]);
  });

  test('are lost with a whole new item when its list is deleted', async () => {
    const page = new Page('notes.md', [new Y.XmlElement('list'), block('paragraph', 'below')]);
    const typist = page.person();
    const colleague = page.person();
    blockAt(typist.local, 0).insert(0, [block('item', 'milk')]);
    await typist.sendEach();
    colleague.local.getXmlFragment('default').delete(0, 1);
    await colleague.sendEach();

    expect(addedUp()).toEqual([tally(4, 4, 1)]);
  });

  test('are lost when folder sync replaces it', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    const sync = page.person('folder_sync');
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    await typist.sendEach();
    replaceBlock(sync.local, 0, 'heading');
    await sync.sendEach();

    expect(addedUp()).toEqual([tally(3, 3, 1)]);
  });

  test('are not counted when an agent had deleted them, though the server keeps them for its undo', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    const colleague = page.person();
    const undo = new Y.UndoManager(page.server.getXmlFragment('default'), {
      trackedOrigins: new Set(['agent']),
    });
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    await typist.sendEach();
    page.server.transact(
      () => textOf(blockAt(page.server, 0)).delete('first line'.length, 3),
      'agent',
    );
    replaceBlock(colleague.local, 0, 'heading');
    await colleague.sendEach();
    undo.destroy();

    expect(addedUp()).toEqual([tally('abcfirst line'.length, 0, 0)]);
  });

  test.for([
    {
      writer: 'the server had copied them from the Markdown',
      write: (page: Y.Doc) => write(page, 'abc'),
    },
    {
      writer: 'an agent wrote them',
      write: (page: Y.Doc) => withLiveAgentClientId(page, () => write(page, 'abc')),
    },
    {
      writer: 'a program wrote them into the file',
      write: (page: Y.Doc) => {
        const copy = new Y.Doc();
        Y.applyUpdate(copy, Y.encodeStateAsUpdate(page));
        write(copy, 'abc');
        Y.applyUpdate(page, Y.encodeStateAsUpdate(copy));
      },
    },
  ])('are counted apart from what people typed when $writer', async ({ write: writeInto }) => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    const colleague = page.person();
    writeInto(page.server);
    typist.type(textOf(blockAt(typist.local, 0)), 'de');
    await typist.sendMerged();
    replaceBlock(colleague.local, 0, 'heading');
    await colleague.sendEach();

    expect(addedUp()).toEqual([{ ...tally('defirst line'.length, 2, 1), lostOtherLetters: 3 }]);
  });
});

describe('letters that stay on the page', () => {
  test('are not lost when the words around them are deleted', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    textOf(blockAt(page.server, 0)).delete(0, 'first line'.length);
    await typist.sendEach();

    expect(textOf(blockAt(page.server, 0)).toString()).toBe('abc');
    expect(addedUp()).toEqual([tally(3, 0, 0)]);
  });

  test('are not lost when their block is deleted later', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    await typist.sendEach();
    page.server.getXmlFragment('default').delete(0, 1);

    expect(addedUp()).toEqual([tally(3, 0, 0)]);
  });

  test('are not lost when the same change goes on to replace their block', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    replaceBlock(typist.local, 0, 'heading');
    await typist.sendMerged();

    expect(textOf(blockAt(page.server, 0)).toString()).toBe('first lineabc');
    expect(addedUp()).toEqual([tally('abcfirst lineabc'.length, 0, 0)]);
  });

  test('are counted in the Markdown view too', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    typist.type(typist.local.getText('source'), 'abc');
    page.server.getXmlFragment('default').delete(0, 1);
    await typist.sendEach();

    expect(addedUp()).toEqual([tally(3, 0, 0)]);
  });
});

describe('what is not counted', () => {
  test('a deletion alone writes no line', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    typist.local.getXmlFragment('default').delete(0, 1);
    await typist.sendEach();

    expect(page.server.getXmlFragment('default').length).toBe(1);
    expect(addedUp()).toEqual([]);
  });

  test('a change the server refuses', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    await db.query('UPDATE docs SET deleted_at = 1 WHERE doc_id = ?', [notes]);

    await expect(typist.sendEach()).rejects.toThrow(StaleLineageAppendError);

    expect(addedUp()).toEqual([]);
  });

  test("letters the server already has are not counted again, nor taken for the sender's own", async () => {
    const page = new Page('notes.md', paragraphs());
    const colleague = page.person();
    withLiveAgentClientId(page.server, () => write(page.server, 'an agent'));
    const typist = page.person();
    typist.type(textOf(blockAt(typist.local, 1)), 'abc');
    await typist.sendEach();
    typist.type(textOf(blockAt(typist.local, 1)), 'de');
    await typist.deliver(Y.encodeStateAsUpdate(typist.local));
    colleague.local.getXmlFragment('default').delete(0, 1);
    await colleague.sendEach();

    expect(addedUp()).toEqual([{ ...tally(5, 0, 0), lostOtherLetters: 'an agent'.length }]);
  });

  test.for([
    ['folder sync', 'folder_sync'],
    ['a command', 'cli'],
    ['a client that names no kind', null],
  ] as const)('text sent by %s is not typing', async ([, sender]) => {
    const page = new Page('notes.md', paragraphs());
    const other = page.person(sender);
    other.type(textOf(blockAt(other.local, 0)), 'abc');
    await other.sendEach();
    const typist = page.person('desktop');
    typist.type(textOf(blockAt(typist.local, 1)), 'de');
    await typist.sendEach();

    expect(addedUp()).toEqual([tally(2, 0, 0)]);
  });
});

describe('a change the counter cannot place', () => {
  test('is refused exactly as before when it is not readable, and writes no line', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();

    await expect(typist.deliver(Uint8Array.of(1, 1, 255))).rejects.toThrow(MalformedUpdateError);

    expect(addedUp()).toEqual([]);
  });

  test.for([
    { block: 'still there', replaced: false, lost: 0, times: 0 },
    { block: 'replaced meanwhile', replaced: true, lost: 4, times: 1 },
  ])(
    'is counted once when the editor sends it again after a dropped connection, its end already waiting on the page and its block $block',
    async ({ replaced, lost, times }) => {
      const page = new Page('notes.md', paragraphs());
      const typist = page.person();
      const text = textOf(blockAt(typist.local, 0));
      const sent: Uint8Array[] = [];
      typist.local.on('update', (update: Uint8Array) => sent.push(update));
      typist.type(text, 'abcd');
      if (replaced) replaceBlock(page.server, 0, 'heading');
      const [, , flushedFirst, flushedSecond] = sent;
      Y.applyUpdate(page.server, flushedFirst);
      await typist.deliver(Y.mergeUpdates([flushedFirst, flushedSecond]));
      expect(page.server.store.pendingStructs).not.toBeNull();
      await typist.deliver(Y.encodeStateAsUpdate(typist.local, Y.encodeStateVector(page.server)));

      expect(page.server.store.pendingStructs).toBeNull();
      expect(addedUp()).toEqual([tally(4, lost, times)]);
    },
  );

  test.for([
    { meanwhile: 'nobody typed there', letters: '', times: 0 },
    { meanwhile: 'somebody typed there', letters: 'abc', times: 1 },
  ])(
    'is taken in full and named in the line when it removes too much to look into and $meanwhile meanwhile',
    async ({ letters, times }) => {
      const page = new Page('notes.md', manyParagraphs());
      const typist = page.person();
      const colleague = page.person();
      typist.type(textOf(blockAt(typist.local, 0)), letters);
      await typist.sendEach();
      colleague.local.getXmlFragment('default').delete(0, MANY);
      await colleague.sendEach();

      expect(page.server.getXmlFragment('default').length).toBe(0);
      expect(addedUp()).toEqual([
        { ...tally(letters.length, letters.length, times), uncountedChanges: 1 },
      ]);
    },
  );

  test('is taken in full and named in the line when it brings too much to look into', async () => {
    const page = new Page('notes.md', []);
    const typist = page.person();
    typist.local.getXmlFragment('default').insert(0, manyParagraphs());
    await typist.sendEach();

    expect(page.server.getXmlFragment('default').length).toBe(MANY);
    expect(addedUp()).toEqual([expect.objectContaining({ lostLetters: 0, uncountedChanges: 1 })]);
  });
});

describe('the line', () => {
  beforeEach(() => {
    timeBetweenChanges = 0;
  });

  test('is written at the first letters of each window on a page, then a minute later at the earliest, with everything counted since', async () => {
    const page = new Page('notes.md', [...paragraphs(), ...manyParagraphs()]);
    const other = new Page('plans.md', paragraphs());
    const typist = page.person();
    const secondWindow = page.person();
    const second = other.person();
    typist.type(textOf(blockAt(typist.local, 0)), 'abc');
    await typist.sendEach();
    second.type(textOf(blockAt(second.local, 0)), 'xy');
    await second.sendMerged();
    expect(tallies()).toEqual([tally(1, 0, 0), tally(2, 0, 0, pages['plans.md'])]);

    secondWindow.type(textOf(blockAt(secondWindow.local, 1)), 'de');
    await secondWindow.sendEach();
    expect(tallies().slice(2)).toEqual([tally('bcd'.length, 0, 0)]);

    secondWindow.local.getXmlFragment('default').delete(paragraphs().length, MANY);
    vi.advanceTimersByTime(MINUTE_MS - 1);
    await secondWindow.sendEach();
    expect(page.server.getXmlFragment('default').length).toBe(paragraphs().length);
    expect(tallies()).toHaveLength(3);

    vi.advanceTimersByTime(1);
    typist.type(textOf(blockAt(typist.local, 0)), 'f');
    await typist.sendEach();
    expect(tallies().slice(3)).toEqual([{ ...tally('ef'.length, 0, 0), uncountedChanges: 1 }]);
  });

  test('says how many people have changed the page from an app window since it was loaded', async () => {
    const page = new Page('notes.md', paragraphs());
    const typist = page.person();
    const secondWindow = page.person();
    const command = page.person('cli', 'somebody at a command line');
    const colleague = page.person('browser', 'a colleague');
    typist.type(textOf(blockAt(typist.local, 0)), 'a');
    await typist.sendEach();
    secondWindow.type(textOf(blockAt(secondWindow.local, 0)), 'b');
    await secondWindow.sendEach();
    command.type(textOf(blockAt(command.local, 0)), 'written by a command');
    await command.sendEach();
    colleague.local.getXmlFragment('default').delete(1, 1);
    await colleague.sendEach();
    expect(peopleInEachLine()).toEqual([1, 1]);

    for (const letter of 'cd') {
      vi.advanceTimersByTime(MINUTE_MS);
      typist.type(textOf(blockAt(typist.local, 0)), letter);
      await typist.sendEach();
    }
    expect(peopleInEachLine().slice(2)).toEqual([2, 2]);

    const loadedAgain = new Page('notes.md', paragraphs()).person();
    loadedAgain.type(textOf(blockAt(loadedAgain.local, 0)), 'e');
    await loadedAgain.sendEach();
    expect(peopleInEachLine().slice(4)).toEqual([1]);
  });

  test.for([
    { whose: 'somebody typed', typedInto: 0, agentWrote: '', loss: tally('bcd'.length, 1, 1) },
    {
      whose: 'an agent wrote',
      typedInto: 1,
      agentWrote: 'xyz',
      loss: { ...tally('bcd'.length, 0, 0), lostOtherLetters: 'xyz'.length },
    },
  ])(
    'is written at once when letters $whose are lost, with everything typed since the last one, and the minute starts again',
    async ({ typedInto, agentWrote, loss }) => {
      const page = new Page('notes.md', paragraphs());
      const typist = page.person();
      const colleague = page.person();
      withLiveAgentClientId(page.server, () => write(page.server, agentWrote));
      typist.type(textOf(blockAt(typist.local, 1)), 'abc');
      await typist.sendEach();
      typist.type(textOf(blockAt(typist.local, typedInto)), 'd');
      await typist.sendEach();
      colleague.local.getXmlFragment('default').delete(0, 1);
      vi.advanceTimersByTime(MINUTE_MS - 1);
      await colleague.sendEach();
      expect(tallies()).toEqual([tally(1, 0, 0), loss]);

      vi.advanceTimersByTime(MINUTE_MS - 1);
      typist.type(textOf(blockAt(typist.local, 1)), 'e');
      await typist.sendEach();
      expect(tallies()).toHaveLength(2);
    },
  );
});

function mulberry32(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
  };
}

function* lettersIn(document: Y.Doc): Generator<Y.Item> {
  for (const structs of document.store.clients.values())
    for (const struct of structs)
      if (struct instanceof Y.Item && struct.content instanceof Y.ContentString) yield struct;
}

function fateInYjs(witness: Y.Doc, payload: Uint8Array, serverClientId: number) {
  const stateBefore = Y.decodeStateVector(Y.encodeStateVector(witness));
  const goneBefore = Y.createDeleteSetFromStructStore(witness.store);
  const { ds: removedByAuthor } = Y.decodeUpdate(payload);
  Y.applyUpdate(witness, payload);
  const goneAfter = Y.createDeleteSetFromStructStore(witness.store);
  const fate = { typed: 0, lost: 0, lostOther: 0 };
  for (const item of lettersIn(witness)) {
    for (let clock = item.id.clock; clock < item.id.clock + item.length; clock++) {
      const letter = Y.createID(item.id.client, clock);
      const arrived = clock >= (stateBefore.get(letter.client) ?? 0);
      if (arrived) fate.typed += 1;
      let inRemovedBlock = false;
      for (let at = item; at.parent instanceof Y.AbstractType && at.parent._item !== null; ) {
        at = at.parent._item;
        if (Y.isDeleted(goneBefore, at.id)) inRemovedBlock = true;
      }
      const removedUnseen =
        !Y.isDeleted(goneBefore, letter) &&
        Y.isDeleted(goneAfter, letter) &&
        !Y.isDeleted(removedByAuthor, letter);
      if (arrived ? inRemovedBlock : removedUnseen)
        fate[item.id.client === serverClientId ? 'lostOther' : 'lost'] += 1;
    }
  }
  return fate;
}

test('agrees with what Yjs does to every letter across random editing by three people', async () => {
  const seen = { typed: 0, lost: 0, lostOther: 0, histories: 0 };
  for (let seed = 1; seed <= 60; seed++) {
    logged = [];
    const below = mulberry32(seed);
    const page = new Page(
      'notes.md',
      [block('paragraph', 'one'), new Y.XmlElement('list'), block('paragraph', 'two')],
      () => below(2 ** 31),
    );
    blockAt(page.server, 1).insert(0, [block('item', 'three')]);
    const witness = new Y.Doc({ gc: false });
    Y.applyUpdate(witness, Y.encodeStateAsUpdate(page.server));
    const expected = { typed: 0, lost: 0, lostOther: 0, times: 0 };
    const people = [page.person(), page.person(), page.person()];
    const heldBack = people.map((person) => {
      const updates: Uint8Array[] = [];
      person.local.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin !== 'server') updates.push(update);
      });
      return updates;
    });
    for (let step = 0; step < 60; step++) {
      const who = below(people.length);
      const { local, type, deliver } = people[who];
      const body = local.getXmlFragment('default');
      const list = body.toArray().find((node) => (node as Y.XmlElement).nodeName === 'list');
      const blocks = [...body.toArray(), ...(list instanceof Y.XmlElement ? list.toArray() : [])];
      const texts = blocks.flatMap((node) => {
        const text = node instanceof Y.XmlElement ? node.get(0) : undefined;
        return text instanceof Y.XmlText ? [text] : [];
      });
      const text = texts[below(Math.max(1, texts.length))];
      const roll = below(100);
      if (roll < 40 && text) type(text, 'xyz'.slice(0, 1 + below(3)));
      else if (roll < 48 && text && text.length > 0) text.delete(below(text.length), 1);
      else if (roll < 54 && texts.length > 0 && body.length > 0) body.delete(below(body.length), 1);
      else if (roll < 60) body.insert(below(body.length + 1), [block('paragraph', 'new')]);
      else if (roll < 66 && list instanceof Y.XmlElement)
        list.insert(below(list.length + 1), [block('item', 'entry')]);
      else if (roll < 74) {
        const before = Y.encodeStateVector(page.server);
        const [carriedInto] = page.server.getXmlFragment('default').toArray();
        if (!(carriedInto instanceof Y.XmlElement && carriedInto.get(0) instanceof Y.XmlText))
          continue;
        textOf(carriedInto).insert(0, 'uvw'.slice(0, 1 + below(3)));
        Y.applyUpdate(witness, Y.encodeStateAsUpdate(page.server, before));
      } else if (roll < 88) {
        const updates = heldBack[who].splice(0);
        if (updates.length === 0) continue;
        for (const payload of below(2) === 0 ? updates : [Y.mergeUpdates(updates)]) {
          const { typed, lost, lostOther } = fateInYjs(witness, payload, page.server.clientID);
          expected.typed += typed;
          expected.lost += lost;
          expected.lostOther += lostOther;
          if (lost > 0) expected.times += 1;
          await deliver(payload);
        }
      } else people[who].receive();
    }
    expect(addedUp(), `seed ${seed}`).toEqual(
      expected.typed === 0
        ? []
        : [
            {
              ...tally(expected.typed, expected.lost, expected.times),
              lostOtherLetters: expected.lostOther,
            },
          ],
    );
    seen.typed += expected.typed;
    seen.lost += expected.lost;
    seen.lostOther += expected.lostOther;
    seen.histories += expected.lost > 0 ? 1 : 0;
  }
  expect(seen.histories).toBeGreaterThan(30);
  expect(seen.typed - seen.lost).toBeGreaterThan(1_000);
  expect(seen.lostOther).toBeGreaterThan(30);
});
