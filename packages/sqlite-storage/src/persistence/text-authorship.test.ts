import { randomUUID } from 'node:crypto';
import {
  parseDocId,
  whoDeletedBefore,
  writerOf,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { pruneLogThroughHead } from '../doclog/log-heads.test-helper.ts';
import { recordHeldLogRow } from '../doclog/log-state.ts';
import { RESIDUAL_DERIVE_SESSION } from '../writer-sessions.ts';
import { insertKeyframe } from './payloads.ts';
import { readTextAuthorshipInTransaction } from './text-authorship.ts';

const brainId = randomUUID();
const docId = parseDocId(randomUUID());
const epoch = randomUUID();
let db: NodeBrainDb;
let page: Y.Doc;
let seq: number;

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Brain']);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      docId,
      brainId,
      'page.md',
      epoch,
    ]);
  });
  page = new Y.Doc();
  seq = 0;
});

afterEach(() => {
  page.destroy();
  db.close();
});

async function save(session: string, change: (page: Y.Doc) => void): Promise<void> {
  const before = Y.encodeStateVector(page);
  page.transact(() => change(page));
  const bytes = Buffer.from(Y.encodeStateAsUpdate(page, before));
  seq += 1;
  await db.transaction((tx) => {
    insertUpdateFixture(tx, {
      docId,
      epoch,
      seq,
      bytes,
      principal: 'someone',
      session,
      brainId,
      actorTimestamp: seq,
    });
    recordHeldLogRow(tx, docId, epoch, seq, bytes.byteLength);
  });
}

const inText = (words: string) => (doc: Y.Doc) => {
  doc.getText('source').insert(0, words);
};
const onPage = (words: string) => (doc: Y.Doc) => {
  const block = new Y.XmlElement('paragraph');
  block.insert(0, [new Y.XmlText(words)]);
  doc.getXmlFragment('default').insert(0, [block]);
};
const bothSides = (words: string) => (doc: Y.Doc) => {
  inText(words)(doc);
  onPage(words)(doc);
};
const outOfText = (words: string) => (doc: Y.Doc) => {
  const text = doc.getText('source');
  text.delete(text.toString().indexOf(words), words.length);
};

const readAuthorship = () =>
  db.transaction((tx) => readTextAuthorshipInTransaction(tx, docId, epoch));

async function authorship() {
  const read = await readAuthorship();
  const digits = [...(read?.hands ?? '')];
  const byServer = digits
    .slice(0, -1)
    .map((digit, at) => (writerOf(digit) === 'server' ? read?.textInStep[at] : '\0'))
    .join('')
    .split(/\0+/)
    .filter((words) => words !== '');
  const deleted = digits.flatMap((digit, at) => {
    const hand = whoDeletedBefore(digit);
    return hand === undefined ? [] : [{ hand, before: read?.textInStep.slice(at) }];
  });
  return { text: read?.textInStep, byServer, deleted, holdsWholePast: read?.holdsWholePast };
}

async function typeOnThePage(words: string): Promise<void> {
  await save('editor', onPage(words));
  await save(RESIDUAL_DERIVE_SESSION, inText(words));
}

async function typeInTheMarkdownView(words: string): Promise<void> {
  await save('editor', inText(words));
  await save(RESIDUAL_DERIVE_SESSION, onPage(words));
}

async function keepStateAt(uptoSeq: number): Promise<void> {
  const bytes = Buffer.from(Y.encodeStateAsUpdate(page));
  await db.transaction((tx) => insertKeyframe(tx, { docId, epoch, uptoSeq, bytes }));
}

async function cutLog(lastSession: string): Promise<void> {
  await pruneLogThroughHead(db, { id: docId, epoch }, seq);
  await db.query(
    `UPDATE doc_log_state SET truncated_session = ?, truncated_through = ?, archived_through = ?
      WHERE doc_id = ?`,
    [lastSession, seq, seq, docId],
  );
}

test('the server wrote what somebody typed on the page, and nothing else', async () => {
  await save('agent', bothSides('written '));
  await typeOnThePage('typed ');
  await typeInTheMarkdownView('in Markdown ');

  expect(await authorship()).toEqual({
    text: 'in Markdown typed written ',
    byServer: ['typed '],
    deleted: [],
    holdsWholePast: true,
  });
});

test('what an agent wrote over is no longer the words of the server', async () => {
  await typeOnThePage('typed on the page ');
  await save('agent', (doc) => {
    outOfText('typed on ')(doc);
    inText('QQ ')(doc);
    onPage('QQ the page ')(doc);
  });

  expect(await authorship()).toMatchObject({ text: 'QQ the page ', byServer: ['the page '] });
});

test.each([
  [
    'wrote anew in a list',
    (text: Y.Text) => {
      text.delete(0, text.length);
      text.insert(0, '- QQ\n- one two three\n- and more\n');
    },
    { text: '- QQ\n- one two three\n- and more\n', byServer: ['- QQ\n- ', '- '] },
  ],
  [
    'wrote anew around more than it can compare at once',
    (text: Y.Text) => {
      text.delete(0, text.length);
      text.insert(0, `1. ${'QQ '.repeat(800)}\n2. one two three\n`);
    },
    {
      text: `1. ${'QQ '.repeat(800)}\n2. one two three\n`,
      byServer: ['2. '],
    },
  ],
  [
    'moved to another place',
    (text: Y.Text) => {
      text.delete(0, 'one two three\n'.length);
      text.insert(text.length, 'QQ\none two three\n');
    },
    { text: 'and more\nQQ\none two three\n', byServer: ['QQ\n'] },
  ],
])('words the server only %s stay the words of who wrote them', async (_what, move, expected) => {
  await save('agent', bothSides('one two three\nand more\n'));
  await save('editor', onPage('typed '));
  await save(RESIDUAL_DERIVE_SESSION, (doc) => move(doc.getText('source')));

  expect(await authorship()).toMatchObject(expected);
});

test('the server wrote a long text that was put on the page at once', async () => {
  const long = 'QQ '.repeat(800);
  await typeOnThePage(long);

  expect(await authorship()).toMatchObject({ text: long, byServer: [long] });
});

test.each([
  ['over a word', 'one ', 'two', ' three\n'],
  ['on both sides of other words', 'one two three', '', '\n'],
])(
  'the server wrote a long text that was put %s, and only that',
  async (_where, before, over, after) => {
    const long = 'Q'.repeat(750);
    await save('agent', bothSides(before + over + after));
    await save('editor', onPage(long));
    await save(RESIDUAL_DERIVE_SESSION, (doc) => {
      const text = doc.getText('source');
      text.delete(0, text.length);
      text.insert(0, `${long}${before}${long}${after}`);
    });

    expect(await authorship()).toMatchObject({ byServer: [long, long] });
  },
);

test.each([
  ['the server', RESIDUAL_DERIVE_SESSION, 'server'],
  ['an agent', 'agent', 'others'],
])('a word %s took out leaves its place', async (_who, session, hand) => {
  await typeOnThePage('one two three');
  await save(session, (doc) => {
    outOfText('two ')(doc);
    onPage('one three')(doc);
  });

  expect(await authorship()).toMatchObject({
    text: 'one three',
    byServer: ['one three'],
    deleted: [{ hand, before: 'three' }],
  });
});

test('writes that reached only the text of a closed page are not in step with it', async () => {
  await typeOnThePage('typed ');
  await save('agent', inText('an agent '));
  await save('another agent', inText('and another '));

  expect(await authorship()).toMatchObject({ text: 'typed ', byServer: ['typed '] });
});

test('a write to a closed page is in step again once the page was read from it', async () => {
  await typeOnThePage('typed ');
  await save('agent', inText('an agent '));
  await save(RESIDUAL_DERIVE_SESSION, onPage('an agent '));

  expect(await authorship()).toMatchObject({ text: 'an agent typed ', byServer: ['typed '] });
});

test.each([
  ['came here as one row', () => save(RESIDUAL_DERIVE_SESSION, bothSides('earlier '))],
  [
    'has lost its older rows',
    async () => {
      await typeOnThePage('earlier ');
      await cutLog(RESIDUAL_DERIVE_SESSION);
    },
  ],
])('of a page that %s, the log only knows what was written since', async (_what, happened) => {
  await happened();

  expect(await authorship()).toMatchObject({
    text: 'earlier ',
    byServer: [],
    holdsWholePast: false,
  });
  await typeOnThePage('later ');
  await save('agent', inText('closed '));
  expect(await authorship()).toMatchObject({
    text: 'later earlier ',
    byServer: ['later '],
    holdsWholePast: false,
  });
});

test('a page whose older rows end with a write to its text alone has no known author until it is in step again', async () => {
  await typeOnThePage('typed ');
  await save('agent', inText('an agent '));
  await cutLog('agent');

  expect(await readAuthorship()).toBeUndefined();
  await save('another agent', inText('and another '));
  expect(await readAuthorship()).toBeUndefined();
  await save(RESIDUAL_DERIVE_SESSION, onPage('and another an agent '));
  expect(await authorship()).toMatchObject({ text: 'and another an agent typed ' });
});

test('a log with a damaged row does not tell', async () => {
  await typeOnThePage('typed ');
  await db.query('UPDATE doc_updates SET bytes0 = ? WHERE doc_id = ? AND seq = 1', [
    Buffer.alloc(3, 255),
    docId,
  ]);
  await db.query('UPDATE doc_updates SET total_bytes = 3 WHERE doc_id = ? AND seq = 1', [docId]);

  expect(await readAuthorship()).toBeUndefined();
});

describe('a log too long to read whole', () => {
  const pages = (count: number) =>
    Array.from({ length: count }, (_, at) => `${at} `.repeat(1_000_000));

  async function rewriteWholePage(texts: readonly string[]): Promise<void> {
    for (const text of texts)
      await save(RESIDUAL_DERIVE_SESSION, (doc) => {
        const source = doc.getText('source');
        source.delete(0, source.length);
        source.insert(0, text);
      });
  }

  test('tells what was written since the oldest saved state from which it can be read', async () => {
    await typeOnThePage('typed ');
    await keepStateAt(seq);
    await rewriteWholePage(pages(12));
    await keepStateAt(seq);
    await rewriteWholePage(['earlier ']);
    await typeOnThePage('later ');

    expect(await authorship()).toMatchObject({
      text: 'later earlier ',
      byServer: ['later '],
      holdsWholePast: false,
    });
  });

  test('does not tell without such a state', async () => {
    await typeOnThePage('typed ');
    await rewriteWholePage(pages(12));

    expect(await readAuthorship()).toBeUndefined();
  });
});

test('a page nothing was saved for has no known author', async () => {
  expect(await readAuthorship()).toBeUndefined();
});
