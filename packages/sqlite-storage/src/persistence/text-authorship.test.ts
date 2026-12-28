import { randomUUID } from 'node:crypto';
import {
  blockId,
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

const readAuthorship = (throughSeq?: number) =>
  db.transaction((tx) => readTextAuthorshipInTransaction(tx, docId, epoch, throughSeq));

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

async function beforeUnwrittenEdits(
  throughSeq?: number,
): Promise<{ page: string; text: string } | undefined> {
  const state = (await readAuthorship(throughSeq))?.pageBeforeUnwrittenEdits;
  if (state === undefined) return undefined;
  const before = new Y.Doc();
  Y.applyUpdate(before, state);
  const shown = before.getXmlFragment('default').toArray();
  return {
    page: shown.map((block) => block.toString()).join(''),
    text: before.getText('source').toString(),
  };
}

const pageBeforeUnwrittenEdits = async () => (await beforeUnwrittenEdits())?.page;

const blocks = (...words: string[]) =>
  words.map((each) => `<paragraph>${each}</paragraph>`).join('');

async function typeOnThePage(words: string): Promise<void> {
  await save('tab-1', onPage(words));
  await save(RESIDUAL_DERIVE_SESSION, inText(words));
}

async function typeInTheMarkdownView(words: string): Promise<void> {
  await save('tab-1', inText(words));
  await save(RESIDUAL_DERIVE_SESSION, onPage(words));
}

async function keepStateAt(uptoSeq: number): Promise<void> {
  const bytes = Buffer.from(Y.encodeStateAsUpdate(page));
  await db.transaction((tx) => insertKeyframe(tx, { docId, epoch, uptoSeq, bytes }));
}

async function damage(row: number): Promise<void> {
  await db.query(
    'UPDATE doc_updates SET bytes0 = ?, total_bytes = 3 WHERE doc_id = ? AND seq = ?',
    [Buffer.alloc(3, 255), docId, row],
  );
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
  await save('tab-1', onPage('typed '));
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
    await save('tab-1', onPage(long));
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

describe('edits on the page that the server has not written into its text', () => {
  const withoutPage = (doc: Y.Doc) => {
    const shown = doc.getXmlFragment('default');
    shown.delete(0, shown.length);
  };

  test('leave the page as it was before the first of them', async () => {
    await typeOnThePage('one ');
    await save('tab-1', onPage('two '));
    await save('tab-2', onPage('three '));

    expect(await pageBeforeUnwrittenEdits()).toBe(blocks('one '));
  });

  test.each([
    ['before', inText('a property '), onPage('two ')],
    ['after', onPage('two '), inText('a property ')],
  ])(
    'leave the page as it last matched its text when only the text changed %s them',
    async (_when, first, second) => {
      await typeOnThePage('one ');
      await save('tab-1', first);
      await save('tab-2', second);

      expect(await pageBeforeUnwrittenEdits()).toBe(blocks('one '));
    },
  );

  test('are what somebody typed on the page after typing in the Markdown view of the same tab', async () => {
    await typeOnThePage('one ');
    await save('tab-1', inText('in Markdown '));
    await save('tab-1', onPage('two '));

    expect(await pageBeforeUnwrittenEdits()).toBe(blocks('one '));
  });

  test('are in what an editor sent for page and text at once, as after a time offline', async () => {
    await typeOnThePage('one ');
    await save('tab-1', (doc) => {
      onPage('two ')(doc);
      inText('a property ')(doc);
    });

    expect(await pageBeforeUnwrittenEdits()).toBe(blocks('one '));
  });

  test('are what somebody typed on the page after the server marked a comment on it', async () => {
    await typeOnThePage('one ');
    await save('tab-1', inText('in Markdown '));
    await save('residual', onPage('marker '));
    await save('tab-1', onPage('two '));

    expect(await pageBeforeUnwrittenEdits()).toBe(blocks('one '));
  });

  test('leave the oldest page there is when the rows before them are gone', async () => {
    await typeOnThePage('one ');
    await save('tab-1', onPage('two '));
    await cutLog('tab-1');
    await save('tab-1', onPage('three '));

    expect(await pageBeforeUnwrittenEdits()).toBe(blocks('two ', 'one '));
  });

  test('are the first there ever were on a page that has nothing written', async () => {
    await save('tab-1', onPage('one '));

    expect(await pageBeforeUnwrittenEdits()).toBe('');
  });

  test('are not what an editor left in the only row of a page that moved here without its history', async () => {
    await save('tab-1', bothSides('one '));
    expect(await pageBeforeUnwrittenEdits()).toBeUndefined();

    await save('mcp-1', outOfText('one '));
    expect(await pageBeforeUnwrittenEdits()).toBeUndefined();

    await save('tab-1', onPage('two '));
    expect(await pageBeforeUnwrittenEdits()).toBe(blocks('one '));
  });

  test('are still unwritten after a change that the server made to the page alone', async () => {
    await typeOnThePage('one ');
    await save('tab-1', onPage('two '));
    await save(RESIDUAL_DERIVE_SESSION, onPage('a picture '));

    expect(await pageBeforeUnwrittenEdits()).toBe(blocks('one '));
  });

  test.each([
    ['the server wrote them', () => save(RESIDUAL_DERIVE_SESSION, inText('two '))],
    ['an agent wrote on both sides after them', () => save('agent', bothSides('two '))],
    ['somebody typed in the Markdown view after them', () => typeInTheMarkdownView('two ')],
    ['the page became a text file', () => save('agent', withoutPage)],
  ])('are none once %s', async (_what, written) => {
    await typeOnThePage('one ');
    await save('tab-1', onPage('two '));
    await written();

    expect(await pageBeforeUnwrittenEdits()).toBeUndefined();
  });
});

describe.each([
  ['an agent', 'mcp-1'],
  ['a rename in the app', randomUUID()],
  ['a file moved in the folder', 'filesync:1'],
])('a write by %s, logged as the text and then the page read from it,', (_who, writer) => {
  beforeEach(async () => {
    await typeOnThePage('one ');
    await save(writer, inText('two '));
    await save(writer, onPage('two '));
  });

  test('leaves nothing unwritten on the page', async () => {
    expect(await pageBeforeUnwrittenEdits()).toBeUndefined();
    await save('tab-1', outOfText('two '));
    expect(await pageBeforeUnwrittenEdits()).toBeUndefined();
  });

  test('is on the page as it was before the edits after it', async () => {
    await save('tab-1', onPage('three '));

    expect(await beforeUnwrittenEdits()).toEqual({
      page: blocks('two ', 'one '),
      text: 'two one ',
    });
  });

  test('does not end the wait of edits that came between the two', async () => {
    await save(writer, inText('three '));
    await save('tab-1', onPage('typed '));
    await save(writer, onPage('three '));

    expect(await beforeUnwrittenEdits()).toEqual({
      page: blocks('two ', 'one '),
      text: 'two one ',
    });
  });
});

describe('a block of the page', () => {
  const blockWith = (words: string): Y.XmlElement => {
    const within = (type: unknown): Y.XmlElement[] =>
      type instanceof Y.XmlElement ? [type, ...type.toArray().flatMap(within)] : [];
    const found = page
      .getXmlFragment('default')
      .toArray()
      .flatMap(within)
      .findLast((block) => block.toString().includes(words));
    if (!found) throw new Error(`The page has no block with ${words}`);
    return found;
  };
  const wordsOf = (block: Y.XmlElement) => block.get(0) as Y.XmlText;
  const wasReadFrom = async (words: string, line = `${words}\n`) => {
    const read = await readAuthorship();
    const at = (read?.textInStep.split(/(?<=\n)/) ?? []).lastIndexOf(line);
    if (at < 0) throw new Error(`The text has no line ${line}`);
    return read?.wasReadAsItStands(blockId(blockWith(words)), [at, at + 1]);
  };
  const wasChangedOnPage = async (words: string) =>
    (await readAuthorship())?.wasChangedOnPage(blockId(blockWith(words)));
  const lineOnBothSides = (words: string) => (doc: Y.Doc) => {
    inText(`${words}\n`)(doc);
    onPage(words)(doc);
  };
  const paragraph = (words: string) => {
    const block = new Y.XmlElement('paragraph');
    block.insert(0, [new Y.XmlText(words)]);
    return block;
  };
  const readTwoLines = (one: string, two: string) =>
    save('agent', (doc) => {
      inText(`${one}\n${two}\n`)(doc);
      doc.getXmlFragment('default').insert(0, [paragraph(one), paragraph(two)]);
    });
  const rewrite = (session: string, from: string, to: string) =>
    save(session, (doc) => {
      const text = doc.getText('source');
      const at = text.toString().lastIndexOf(from);
      text.delete(at, from.length);
      text.insert(at, to);
    });

  test('was read from its line when an agent wrote both, and not when somebody typed it', async () => {
    await save('agent', lineOnBothSides('one'));
    await save('agent', lineOnBothSides('two'));
    await save('tab-1', onPage('typed'));
    await save(RESIDUAL_DERIVE_SESSION, inText('typed\n'));

    expect(await wasReadFrom('one')).toBe(true);
    expect(await wasReadFrom('two')).toBe(true);
    expect(await wasReadFrom('typed')).toBe(false);
  });

  test.each([
    ['the server put a word into', RESIDUAL_DERIVE_SESSION, 'two', 'two more'],
    ['the server took a word out of', RESIDUAL_DERIVE_SESSION, 'two', ''],
    ['an agent took a word out of', 'agent', 'two', ''],
  ])('was not read from a line that %s later', async (_what, session, from, to) => {
    await readTwoLines('one', 'and two');
    await rewrite(session, from, to);
    await save(RESIDUAL_DERIVE_SESSION, onPage('elsewhere'));

    expect(await wasReadFrom('one', 'one\n')).toBe(true);
    expect(await wasReadFrom('and two', `and ${to}\n`)).toBe(false);
  });

  const ONE = `one${' and more'.repeat(40)}`;
  const inOneGo = (from: string, to: string) => (doc: Y.Doc) => {
    const text = doc.getText('source');
    const at = text.toString().indexOf(from);
    text.delete(at, from.length);
    text.insert(at, to);
  };

  test.each<[string, string, string, (doc: Y.Doc) => void]>([
    ['a paragraph above it went', `gone\n\n${ONE}\n`, ONE, outOfText('gone\n\n')],
    [
      'lines above and below it changed in one go',
      `${ONE}\n\ntwo\n`,
      ONE,
      (doc) => {
        inOneGo('two', 'three')(doc);
        inText('Some new words above\n\n')(doc);
      },
    ],
    [
      'more came below it where the text had no line end',
      ONE,
      ONE,
      (doc) => doc.getText('source').insert(ONE.length, '\n\nmore\n'),
    ],
    [
      'a paragraph above it that begins like it went',
      `on it goes\n\n${ONE}\n`,
      ONE,
      outOfText(' it goes\n\non'),
    ],
    [
      'a paragraph below it went, with the line between them',
      `${ONE}\n\ngone\n`,
      ONE,
      outOfText('\ngone\n'),
    ],
  ])('was read from its line although %s', async (_what, text, words, change) => {
    await save('agent', (doc) => {
      inText(text)(doc);
      onPage(words)(doc);
    });
    await save(RESIDUAL_DERIVE_SESSION, change);
    await save(RESIDUAL_DERIVE_SESSION, onPage('elsewhere'));

    expect(await wasReadFrom(words)).toBe(true);
  });

  test.each<[string, string, string, (doc: Y.Doc) => void]>([
    ['many words went from it', `${ONE}\n`, 'one\n', outOfText(' and more'.repeat(40))],
    [
      'its first sign went while the line below it changed',
      `> ${ONE}\n> two\n`,
      `${ONE}\n`,
      inOneGo(`> ${ONE}\n> two\n`, `${ONE}\nthree\n`),
    ],
    ['the line above was put in front of it', `gone\n${ONE}\n`, `gone${ONE}\n`, outOfText('\n')],
  ])('was not read from its line as that stands since %s', async (_what, text, line, change) => {
    await save('agent', (doc) => {
      inText(text)(doc);
      onPage(ONE)(doc);
    });
    await save(RESIDUAL_DERIVE_SESSION, change);
    await save(RESIDUAL_DERIVE_SESSION, onPage('elsewhere'));

    expect(await wasReadFrom(ONE, line)).toBe(false);
  });

  test('was read from its line although a like line came later and the whole text was written anew', async () => {
    await readTwoLines('one', 'two');
    await save(RESIDUAL_DERIVE_SESSION, inOneGo('two\n', 'two\n- one\n'));
    await save(RESIDUAL_DERIVE_SESSION, inOneGo('one\ntwo\n- one\n', 'one\nthree\n- one\n'));
    await save(RESIDUAL_DERIVE_SESSION, onPage('elsewhere'));

    expect(await wasReadFrom('one')).toBe(true);
  });

  test('was not read from a line that another line was like when it was read', async () => {
    await readTwoLines('one', 'two');
    await rewrite(RESIDUAL_DERIVE_SESSION, 'two', 'one');

    expect(await wasReadFrom('two', 'one\n')).toBe(false);
  });

  test('is ahead of the text from when somebody types in it until it is read again', async () => {
    await readTwoLines('one', 'two');
    expect(await wasChangedOnPage('one')).toBe(false);
    await save('tab-1', () => wordsOf(blockWith('one')).insert(0, 'typed '));
    expect(await wasReadFrom('one')).toBe(false);
    expect(await wasChangedOnPage('one')).toBe(true);
    expect(await wasChangedOnPage('two')).toBe(false);

    await save(RESIDUAL_DERIVE_SESSION, inText('typed '));
    expect(await wasReadFrom('one', 'typed one\n')).toBe(false);
    expect(await wasChangedOnPage('one')).toBe(true);

    await save(RESIDUAL_DERIVE_SESSION, () => wordsOf(blockWith('one')).delete(0, 1));
    expect(await wasReadFrom('one', 'typed one\n')).toBe(true);
    expect(await wasChangedOnPage('one')).toBe(false);
  });

  test.each<[string, (inline: Y.XmlElement) => void]>([
    ['is changed', (inline) => inline.setAttribute('formula', 'a-b')],
    ['is typed in', (inline) => (inline.get(0) as Y.XmlText).insert(0, 'typed ')],
  ])('is ahead of the text when something inside its line %s', async (_what, change) => {
    const inline = new Y.XmlElement('mathInline');
    await save('agent', (doc) => {
      lineOnBothSides('one')(doc);
      inline.insert(0, [new Y.XmlText('within')]);
      blockWith('one').push([inline]);
    });
    const block = blockId(page.getXmlFragment('default').get(0) as Y.XmlElement);
    expect((await readAuthorship())?.wasReadAsItStands(block, [0, 1])).toBe(true);
    await save('tab-1', () => change(inline));

    expect((await readAuthorship())?.wasReadAsItStands(block, [0, 1])).toBe(false);
  });

  test('in a list is read or typed apart from its neighbours', async () => {
    const item = (words: string) => {
      const listItem = new Y.XmlElement('listItem');
      listItem.insert(0, [paragraph(words)]);
      return listItem;
    };
    await save('agent', (doc) => {
      inText('- one\n- two\n')(doc);
      const list = new Y.XmlElement('list');
      list.insert(0, [item('one'), item('two')]);
      doc.getXmlFragment('default').insert(0, [list]);
    });
    await save('tab-1', () => wordsOf(blockWith('one')).insert(0, 'typed '));

    expect(await wasReadFrom('one', '- one\n')).toBe(false);
    expect(await wasReadFrom('two', '- two\n')).toBe(true);
  });

  test('of a page that came here as one row was not read from a known text', async () => {
    await save(RESIDUAL_DERIVE_SESSION, lineOnBothSides('earlier'));

    expect(await wasReadFrom('earlier')).toBe(false);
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
  await damage(1);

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

  test.each<[string, () => Promise<void>]>([
    ['the server wrote before', () => typeOnThePage('one ')],
    ['an agent wrote before', () => save('agent', bothSides('one '))],
    [
      'a shell command wrote before',
      async () => {
        await save('agent', inText('one '));
        await save('agent', onPage('one '));
      },
    ],
  ])('leads back to the page and text before its unwritten edits when %s', async (_who, wrote) => {
    await save('import', bothSides('zero '));
    await wrote();
    for (const words of ['two ', 'three ']) {
      await save('tab-1', onPage(words));
      await keepStateAt(seq);
    }
    for (const words of pages(12)) await save('tab-1', onPage(words));
    await keepStateAt(seq);
    const expected = { page: blocks('one ', 'zero '), text: 'one zero ' };

    expect(await beforeUnwrittenEdits()).toEqual(expected);
    await save('tab-1', onPage('four '));
    expect(await beforeUnwrittenEdits()).toEqual(expected);
    const then = seq;
    await save(RESIDUAL_DERIVE_SESSION, inText('four '));
    expect(await beforeUnwrittenEdits()).toBeUndefined();
    expect(await beforeUnwrittenEdits(then)).toEqual(expected);
  });

  test("leads back to the server's own last row when one after it is damaged", async () => {
    await typeOnThePage('one ');
    await save('agent', bothSides('two '));
    await damage(seq);
    for (const words of pages(12)) await save('tab-1', onPage(words));
    await keepStateAt(seq);
    await save('tab-1', onPage('three '));

    expect(await pageBeforeUnwrittenEdits()).toBe(blocks('one '));
  });

  test('leads back to the oldest page there is when the rows before it are gone', async () => {
    await typeOnThePage('one ');
    await save('tab-1', onPage('two '));
    await cutLog('tab-1');
    for (const words of pages(12)) await save('tab-1', onPage(words));
    await keepStateAt(seq);
    await save('tab-1', onPage('three '));

    expect(await pageBeforeUnwrittenEdits()).toBe(blocks('two ', 'one '));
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
