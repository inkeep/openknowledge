import type { Document } from '@hocuspocus/server';
import {
  applyFastDiff,
  COMMENT_THREAD_MARK_NAME,
  findCommentThreadRange,
  findCommentThreadRanges,
} from '@inkeep/openknowledge-core';
import { Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN, applyAgentMarkdownWrite } from './agent-sessions.ts';
import { withDerivedFragment } from './bash/commit-staged.ts';
import { withPreservedFragmentOnlyState } from './bridge-fragment-only-state.ts';
import {
  composeAndWriteRawBody,
  deriveFragmentFromYtext,
  observeAppliedDeriveLoss,
  replaceRawBody,
} from './bridge-intake.ts';
import { type DeriveLossDetectOptions, detectPairedIntakeLoss } from './bridge-loss-detector.ts';
import { newFormsFor } from './changed-lines.ts';
import { fragmentHasCommentThreadMark } from './comments/mark-bridge.ts';
import { applyCommittedPublication } from './committed-publication.ts';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
import {
  findXmlTextContaining,
  plainText,
  plainTextsContaining,
  xmlTextContaining,
} from './fragment-text.test-helper.ts';
import { mdManager, schema } from './md-manager.ts';
import { getMetrics } from './metrics.ts';
import { setupServerObservers } from './server-observers.ts';
import { stageFileContentInto } from './staged-file-content.ts';
import { captureTransactionUpdate } from './transaction-update.ts';
import { linesOf } from './typed-spelling.ts';
import { letSpellingWait } from './waiting-spelling.ts';

const BOB = 'Bob:';
const CANONICAL_CALLOUT =
  '<Callout type="info">\n  Bob: started\n\n  Other line.\n</Callout>\n\nAfter.\n';
const LIST_IN_CALLOUT =
  '<Callout type="info">\n\n- Bob: started\n- Carol: started\n\n</Callout>\n\nWrap up\n';
const AUTHORED_CALLOUT =
  '<Callout type="info">\n\nBob: started\n\nOther line.\n\n</Callout>\n\nAfter.\n';
const AUTHORED_NESTED_CALLOUTS =
  '<Callout type="info">\n\n<Callout type="warning">\n\nBob: started\n\n</Callout>\n\n</Callout>\n\nAfter.\n';
const AUTHORED_CALLOUT_IN_LIST =
  '- Item one\n\n  <Callout type="info">\n\n  Bob: started\n\n  </Callout>\n\n- Item two\n';
const RESIZED_PICTURE = '<img src="kit.png" alt="Kit" width="120" />';
const PAGES_OF_LINES = {
  'a list': (lines: readonly string[]) => `${lines.map((line) => `- ${line}`).join('\n')}\n`,
  'a table': (lines: readonly string[]) =>
    `| Task | Day |\n| --- | --- |\n${lines.map((line) => `| ${line} | 1 |`).join('\n')}\n`,
  paragraphs: (lines: readonly string[]) => `${lines.join('\n\n')}\n`,
};

function parse(
  markdown: string,
  options?: Parameters<typeof mdManager.parseWithFallback>[1],
): PMNode {
  return schema.nodeFromJSON(mdManager.parseWithFallback(markdown, options));
}

function serialize(node: PMNode): string {
  return mdManager.serialize(node.toJSON());
}

function applyTarget(doc: Y.Doc, fragment: Y.XmlFragment, target: PMNode): void {
  doc.transact(() => {
    updateYFragment(doc, fragment, target, { mapping: new Map(), isOMark: new Map() });
  });
}

interface Session {
  readonly doc: Y.Doc;
  readonly fragment: Y.XmlFragment;
  projected(): PMNode;
  drained(): string;
}

function seeded(seed: string | PMNode): Session {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  applyTarget(doc, fragment, typeof seed === 'string' ? parse(seed) : seed);
  const projected = (): PMNode => yXmlFragmentToProseMirrorRootNode(fragment, schema);
  return { doc, fragment, projected, drained: () => serialize(projected()) };
}

function typeAtEnd(session: Session, needle: string, typed: string): Y.XmlText {
  const typist = findXmlTextContaining(session.fragment, needle);
  if (!typist) throw new Error(`no fragment text holds ${JSON.stringify(needle)}`);
  const ops = typist.toDelta() as { attributes?: Record<string, unknown> }[];
  session.doc.transact(() => typist.insert(typist.length, typed, ops.at(-1)?.attributes ?? {}));
  return typist;
}

function tablesOf(node: Y.XmlFragment | Y.XmlElement): Y.XmlElement[] {
  return node.toArray().flatMap((child) => {
    if (!(child instanceof Y.XmlElement)) return [];
    return child.nodeName === 'table' ? [child] : tablesOf(child);
  });
}

function tableCellAt(fragment: Y.XmlFragment, row: number, column: number, table = 0): unknown {
  const cells = tablesOf(fragment)[table]?.get(row);
  return cells instanceof Y.XmlElement ? cells.get(column) : undefined;
}

interface Rederived {
  readonly derived: PMNode;
  readonly target: PMNode;
  eventsOn(typist: Y.XmlText): number;
}

function rederive(session: Session, next: string, typists: readonly Y.XmlText[] = []): Rederived {
  const derived = parse(next);
  const target = withPreservedFragmentOnlyState(session.fragment, schema, derived, next);
  const events = new Map<Y.XmlText, number>(typists.map((typist) => [typist, 0]));
  const listeners = typists.map((typist) => {
    const listener = (): void => {
      events.set(typist, (events.get(typist) ?? 0) + 1);
    };
    typist.observe(listener);
    return () => typist.unobserve(listener);
  });
  applyTarget(session.doc, session.fragment, target);
  for (const detach of listeners) detach();
  return { derived, target, eventsOn: (typist) => events.get(typist) ?? -1 };
}

function expectSerializerInvisible(result: Rederived): void {
  expect(serialize(result.target)).toBe(serialize(result.derived));
}

function expectSpaceKept(
  session: Session,
  result: Rederived,
  needle: string,
  expected: string,
): void {
  expect(plainTextsContaining(session.fragment, needle)).toEqual([expected]);
  expectSerializerInvisible(result);
}

function expectCarried(
  session: Session,
  result: Rederived,
  typist: Y.XmlText,
  needle: string,
  expected: string,
): void {
  expectSpaceKept(session, result, needle, expected);
  expect(findXmlTextContaining(session.fragment, needle)).toBe(typist);
  expect(result.eventsOn(typist)).toBe(0);
}

function expectDerivedWins(session: Session, result: Rederived): void {
  expect(session.projected().toJSON().content).toEqual(result.derived.toJSON().content);
  expectSerializerInvisible(result);
}

test('an edit to the second of two identical steps survives a Markdown edit above the break', () => {
  const page = seeded('1. Start\n2. Repeat\n\nPause\n\n3. Repeat\n4. End\n');
  xmlTextContaining(page.fragment, 'Pause').delete(0, 5);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(page.doc));
  const lower = peer.getXmlFragment('default').get(2);
  if (!(lower instanceof Y.XmlElement)) throw new Error('missing second list');
  xmlTextContaining(lower, 'Repeat').insert(6, ' twice');

  page.doc.transact(() => replaceRawBody(page.doc, '1. Begin\n2. Repeat\n\n\n3. Repeat\n4. End\n'));
  Y.applyUpdate(page.doc, Y.encodeStateAsUpdate(peer));

  expect(page.drained()).toBe('1. Begin\n2. Repeat\n\n\n3. Repeat twice\n4. End\n');
});

test('changing the step at one break leaves the next break and its numbering in place', () => {
  const page = seeded('1) Begin\n2) Wash\n\nPause\n\n3) Dry\n4) Cut\n\nRest\n\n5) Serve\n');
  xmlTextContaining(page.fragment, 'Pause').delete(0, 5);
  xmlTextContaining(page.fragment, 'Rest').delete(0, 4);

  rederive(page, '1) Begin\n2) Wash\n3) Dry well\n4) Cut\n\n\n5) Serve\n');

  expect(page.drained()).toBe('1) Begin\n2) Wash\n3) Dry well\n4) Cut\n\n\n5) Serve\n');
});

test.each([
  ['closing the gap', '- Red\n- Blue\n- Green\n'],
  ['making the gap one line smaller', '- Red\n\n- Blue\n\n- Green\n'],
])('%s in the Markdown of two lists joins them on the page', (_, markdown) => {
  const page = seeded('- Red\n- Blue\n\nNote\n\n- Green\n');
  xmlTextContaining(page.fragment, 'Note').delete(0, 4);

  rederive(page, markdown);

  expect(page.projected().childCount).toBe(1);
});

const bullets = (...items: string[]) => parse(items.map((item) => `- ${item}\n`).join('')).child(0);
const emptyLine = schema.nodes.paragraph.create();

function hasEmptyLine(page: Pick<Session, 'projected'>): boolean {
  return page.projected().children.some((block) => block.eq(emptyLine));
}

function listsOn(page: Pick<Session, 'projected'>): string[] {
  const lists: string[] = [];
  page.projected().descendants(({ type, attrs, children }) => {
    if (type.name !== 'list') return;
    const lines = children.map(({ firstChild }) => firstChild?.textContent);
    lists.push(lines.join(attrs.spread ? '\n\n' : '\n'));
  });
  return lists;
}

function pageWithGaps(markdown: string): Session {
  const page = seeded(markdown);
  const touching = page.projected().children.findIndex(({ textContent }) => textContent === 'Cut');
  if (touching >= 0) page.fragment.delete(touching, 1);
  for (let note = findXmlTextContaining(page.fragment, 'Note'); note; ) {
    note.delete(0, 4);
    note = findXmlTextContaining(page.fragment, 'Note');
  }
  return page;
}

function writeWhileSomebodyTypes(page: Session, markdown: string, words: string): void {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(page.doc));
  const text = xmlTextContaining(peer.getXmlFragment('default'), words);
  text.insert(text.length, ' and Lime');
  page.doc.transact(() => replaceRawBody(page.doc, markdown));
  Y.applyUpdate(page.doc, Y.encodeStateAsUpdate(peer));
}

function bulletsPerList(page: Pick<Session, 'projected'>): number[] {
  const bullets: number[] = [];
  page.projected().descendants((node) => {
    if (node.type.name === 'list') bullets.push(node.childCount);
  });
  return bullets;
}

test('closing the gap in the Markdown of two lists in an accordion joins them on the page', () => {
  const page = seeded('<Accordion>\n\n- Red\n- Rose\n\nNote\n\n- Blue\n\n</Accordion>\n');
  xmlTextContaining(page.fragment, 'Note').delete(0, 4);

  rederive(page, '<Accordion>\n\n- Red\n- Rose\n- Blue\n\n</Accordion>\n');

  expect(bulletsPerList(page)).toEqual([3]);
});

test.each([
  ['in a Markdown callout', '> [!NOTE]\n> - Red\n> - Rose\n>\n> Note\n>\n> - Blue\n'],
  ['in an accordion', '<Accordion>\n\n- Red\n- Rose\n\nNote\n\n- Blue\n\n</Accordion>\n'],
  ['in a list item', '- Colors\n  - Red\n  - Rose\n\n  Note\n\n  - Blue\n'],
  [
    'below a component the app does not know',
    '<Widget>\n\n- Pink\n\n</Widget>\n\n- Red\n- Rose\n\nNote\n\n- Blue\n',
  ],
  [
    'below a component with a wrong end',
    '<Widget>Pink</Other>\n\n- Red\n- Rose\n\nNote\n\n- Blue\n',
  ],
  ['with a sign that gets a backslash', '- Red\n- ~Rose\n\nNote\n\n- ~Blue\n'],
  ['with a new empty bullet at the end', '- Red\n- Rose\n\nNote\n\n- Blue\n- \n'],
  ['with a new empty to-do at the end', '- [ ] Red\n- [x] Rose\n\nNote\n\n- [ ] Blue\n- [ ] \n'],
  ['below an empty to-do with an inner list', '- [ ] \n  - Red\n\nNote\n\n- [ ] Blue\n'],
  ['in a list that a bullet begins with', '- - Red\n  - Rose\n\n  Note\n\n  - Blue\n'],
])('the break between two lists %s stays when other words change in the Markdown', (_, lists) => {
  const page = seeded(`${lists}\nEnd\n`);
  xmlTextContaining(page.fragment, 'Note').delete(0, 4);
  const bullets = bulletsPerList(page);
  const markdown = page.drained().replace('End', 'The end');

  rederive(page, markdown);

  expect(page.drained()).toBe(markdown);
  expect(bulletsPerList(page)).toEqual(bullets);
});

test.each([
  ['with a byte order mark', '\uFEFF- Red\n- Rose\n\n\n- Blue\n\nEnd\n'],
  ['with Windows line endings', '- Red\r\n- Rose\r\n\r\n\r\n- Blue\r\n\r\nEnd\r\n'],
  ['with carriage returns alone', '- Red\r- Rose\r\r\r- Blue\r\rEnd\r'],
  ['with spaces behind its words', '- Red \n- Rose  \n\n \n- Blue \n\nEnd\n'],
])('the break between two lists stays when the Markdown comes %s', (_, markdown) => {
  const page = seeded('- Red\n- Rose\n\nNote\n\n- Blue\n');
  xmlTextContaining(page.fragment, 'Note').delete(0, 4);

  rederive(page, markdown);

  expect(bulletsPerList(page)).toEqual([2, 1]);
});

test.each([
  { what: 'words above the list change', written: 'Start', becomes: 'The start' },
  { what: 'the bullet above its gap changes', written: '- Red', becomes: '- Dark red' },
  { what: 'the bullet below its gap changes', written: '- Blue', becomes: '- Dark blue' },
  { what: 'a bullet comes below its gap', written: '- Blue', becomes: '- Pink\n- Blue' },
  {
    what: 'a bullet comes above its gap',
    written: '\n\n\n- Blue',
    becomes: '\n\n- Pink\n\n\n- Blue',
  },
  { what: 'a bullet comes first below it', written: '  - Ruby', becomes: '  - Pink\n  - Ruby' },
  { what: 'the first bullet below it goes', written: '  - Ruby\n', becomes: '' },
])(
  'words typed in a bullet with a pasted table stay when $what in the Markdown',
  ({ written, becomes }) => {
    const page = seeded('Start\n\n- Red\n  - Ruby\n  - Rose\n\nNote\n\n- Blue\n');
    xmlTextContaining(page.fragment, 'Note').delete(0, 4);
    const [start, red] = page.projected().children;
    const pasted = parse('| Day | Place |\n| --- | --- |\n| Mon | Bern |\n').child(0);
    const withTable = new Transform(page.projected()).insert(
      start.nodeSize + red.nodeSize - 2,
      pasted,
    );
    applyTarget(page.doc, page.fragment, withTable.doc);
    const markdown = page.drained().replace(written, becomes);

    writeWhileSomebodyTypes(page, markdown, 'Rose');

    expect(page.drained()).toBe(markdown.replace('Rose', 'Rose and Lime'));
  },
);

test.each([
  {
    what: 'a spaced bullet comes among close ones',
    lists: '- Red\n- Rose\n\nNote\n\n- Blue\n',
    changes: [['- Rose', '- Pink\n\n- Rose']],
    typedBehind: 'Rose',
    becomes: ['Red\nPink\nRose and Lime', 'Blue'],
  },
  {
    what: 'a close bullet comes among spaced ones',
    lists: '- Red\n\n- Rose\n\nNote\n\n- Blue\n',
    changes: [['- Rose', '- Pink\n- Rose']],
    typedBehind: 'Rose',
    becomes: ['Red\n\nPink\n\nRose and Lime', 'Blue'],
  },
  {
    what: 'a spaced bullet goes and leaves its blank line',
    lists: '- Red\n\n- Pink\n\n- Rose\n\nNote\n\n- Blue\n',
    changes: [['- Pink\n', '']],
    typedBehind: 'Rose',
    becomes: ['Red\n\nRose and Lime', 'Blue'],
  },
  {
    what: 'the first spaced bullet below the gap goes and leaves its blank line',
    lists: '- Red\n\n- Rose\n\nNote\n\n- Blue\n\n- Green\n',
    changes: [['- Blue\n', '']],
    typedBehind: 'Green',
    becomes: ['Red\n\nRose', 'Green and Lime'],
  },
  {
    what: 'a bullet comes beside one with a sign that gets a backslash',
    lists: '- Red\n- ~Rose\n\nNote\n\n- Blue\n',
    changes: [['- Red', '- Red\n- Pink']],
    typedBehind: '~Rose',
    becomes: ['Red\nPink\n~Rose and Lime', 'Blue'],
  },
  {
    what: 'the two bullets at the gap change places',
    lists: '- ~Red\n\nNote\n\n- Blue\n',
    changes: [
      ['- \\~Red', '- Other'],
      ['- Blue', '- \\~Red'],
      ['- Other', '- Blue'],
    ],
    typedBehind: 'Blue',
    becomes: ['Blue and Lime', '~Red'],
  },
  {
    what: 'the bullet below, between two gaps, goes under it',
    lists: '- Red\n\nNote\n\n- Rose\n- Pink\n\nNote\n\n- Blue\n',
    changes: [['- Pink', '  - Pink']],
    typedBehind: 'Rose',
    becomes: ['Red', 'Rose and Lime', 'Pink', 'Blue'],
  },
  {
    what: 'the bullet under it, between two gaps, goes below it',
    lists: '- Red\n\nNote\n\n- Rose\n  - Pink\n\nNote\n\n- Blue\n',
    changes: [['  - Pink', '- Pink']],
    typedBehind: 'Rose',
    becomes: ['Red', 'Rose and Lime\nPink', 'Blue'],
  },
  {
    what: 'the outer bullets get new names and one more comes',
    lists: '- Red\n  - Ruby\n\nNote\n\n- Blue\n  - Navy\n',
    changes: [
      ['- Red', '- Dark red'],
      ['- Blue', '- Dark blue'],
      ['  - Navy', '  - Navy\n- Green'],
    ],
    typedBehind: 'Navy',
    becomes: ['Dark red', 'Ruby', 'Dark blue\nGreen', 'Navy and Lime'],
  },
  {
    what: 'a spaced bullet comes and another one gets new signs for bold',
    lists: '- Red\n- **Rose**\n\nNote\n\n- Blue\n',
    changes: [['- **Rose**', '- Pink\n\n- __Rose__']],
    typedBehind: 'Red',
    becomes: ['Red and Lime\nPink\nRose', 'Blue'],
  },
  {
    what: 'a spaced bullet comes and two other lists on the page touch',
    lists: '- Red\n- Rose\n\nNote\n\n- Blue\n\nHalf\n\n- Ant\n\nCut\n\n- Bee\n',
    changes: [['- Rose', '- Pink\n\n- Rose']],
    typedBehind: 'Rose',
    becomes: ['Red\nPink\nRose and Lime', 'Blue', 'Ant', 'Bee'],
  },
  {
    what: 'the gap gets one line larger',
    lists: '- Red\n- Rose\n\nNote\n\n- Blue\n',
    changes: [['\n- Blue', '\n\n- Blue']],
    typedBehind: 'Blue',
    becomes: ['Red\nRose', 'Blue and Lime'],
  },
  {
    what: 'Windows line endings come',
    lists: '- Red\n  and wine\n- Rose\n\nNote\n\n- Blue\n',
    changes: [['\n', '\r\n']],
    typedBehind: 'wine',
    becomes: ['Red\nand wine and Lime\nRose', 'Blue'],
  },
  {
    what: 'a spaced bullet comes into a list with a quote in it',
    lists: '- Red\n- Rose\n\n  > one\n  >\n  > two\n\nNote\n\n- Blue\n',
    changes: [['- Rose', '- Pink\n\n- Rose']],
    typedBehind: 'Red',
    becomes: ['Red and Lime\nPink\nRose', 'Blue'],
  },
  {
    what: 'a blank line comes above an empty quote that ends the list',
    lists: '- Red\n\nNote\n\n- Blue\n  >\n',
    changes: [['- Blue', '- Blue\n']],
    typedBehind: 'Red',
    becomes: ['Red and Lime', 'Blue'],
  },
  {
    what: 'a bullet comes beside one that ends in the sign the search uses',
    lists: '- Red\uE000\n- Rose\n\nNote\n\n- Blue\n',
    changes: [['- Rose', '- Pink\n- Rose']],
    typedBehind: 'Rose',
    becomes: ['Red\uE000\nPink\nRose and Lime', 'Blue'],
  },
  {
    what: 'words change below a quote without spaces behind its signs',
    lists: '>- Red\n>\n> Note\n>\n>- Blue\n\nEnd\n',
    changes: [['End', 'The end']],
    typedBehind: 'Red',
    becomes: ['Red and Lime', 'Blue'],
  },
  {
    what: 'a bullet comes into a quote without spaces behind its signs',
    lists: '>- Red\n>\n> Note\n>\n>- Blue\n',
    changes: [['- Blue', '- Blue\n>- Green']],
    typedBehind: 'Blue',
    becomes: ['Red', 'Blue and Lime\nGreen'],
  },
  {
    what: 'the only bullet below the gap changes and one more comes',
    lists: '- Red\n\nNote\n\n- Blue\n',
    changes: [['- Blue', '- Dark Blue\n- Green']],
    typedBehind: 'Blue',
    becomes: ['Red', 'Dark Blue and Lime\nGreen'],
  },
  {
    what: 'a to-do comes that is there twice, once ticked and once not',
    lists: '- [x] Pack\n\nNote\n\n- [ ] Pack\n',
    changes: [['- [x] Pack', '- [ ] Pack\n- [x] Pack']],
    typedBehind: 'Pack',
    becomes: ['Pack\nPack and Lime', 'Pack'],
  },
  {
    what: 'an inner bullet takes the place of its outer one',
    lists: '- Red\n\nNote\n\n- Blue\n  - Navy\n- Green\n',
    changes: [['- Blue\n  - Navy', '- Navy']],
    typedBehind: 'Green',
    becomes: ['Red', 'Navy\nGreen and Lime'],
  },
])(
  'what one types in a list with a gap stays there, and the gap too, when $what in the Markdown',
  ({ lists, changes, typedBehind, becomes }) => {
    const page = pageWithGaps(lists);
    const markdown = changes.reduce(
      (text, [written, now]) => text.replaceAll(written, now),
      page.drained(),
    );

    writeWhileSomebodyTypes(page, markdown, typedBehind);

    expect(listsOn(page)).toEqual(becomes);
  },
);

test('the numbers an agent gives the steps of a list with a gap stay, and so do words typed in one', () => {
  const page = pageWithGaps('1. Red\n2. Rose\n\nNote\n\n3. Blue\n');
  const markdown = '1. Pink\n1. Red\n2. Rose\n\n\n3. Blue\n';

  writeWhileSomebodyTypes(page, markdown, 'Rose');

  expect(page.drained()).toBe(markdown.replace('Rose', 'Rose and Lime'));
});

test.each([
  ['a line break', '- Red\n  wine\n', 'Red', 'Red  '],
  ['spaces at the end of a line of code', '- Red\n\n  ```\n  one  \n  ```\n', 'one  ', 'one'],
  ['a tab on an empty line of code', '- Red\n\n  ```\n  1\n\n  3\n  ```\n', '1\n\n', '1\n  \t\n'],
  ['two quotes in place of one', '- Red\n  > one\n  >\n  > two\n', '\n  >\n', '\n\n'],
])('%s that the Markdown gets in a list with a gap comes to the page', (_, list, from, to) => {
  const page = pageWithGaps(`${list}\nNote\n\n- Blue\n`);
  const markdown = page.drained().replace(from, to);

  rederive(page, markdown);

  expect(page.drained()).toBe(markdown);
});

test('a page that has the same list with a gap twice as often is printed about twice as much', () => {
  const blocksPrinted = (days: number) => {
    const day = '# Day\n\n- Check till\n\nNote\n\n- Lock doors\n\n';
    const page = pageWithGaps(`Start\n\n${day.repeat(days)}`);
    const markdown = page.drained().replace('Start', 'The start');
    const serialize = vi.spyOn(mdManager, 'serialize');
    rederive(page, markdown);
    const printed = serialize.mock.calls.map(([{ content }]) => content?.length ?? 0);
    serialize.mockRestore();
    return printed.reduce((sum, blocks) => sum + blocks, 0);
  };

  expect(blocksPrinted(40)).toBeLessThan(2.5 * blocksPrinted(20));
});

test('a blank line that goes from code in a list with a gap goes from the page too', () => {
  const page = pageWithGaps('- Red\n\n  ```\n  one\n\n  two\n  ```\n- Rose\n\nNote\n\n- Blue\n');
  const markdown = page.drained().replace('one\n\n', 'one\n').replace('- Rose', '- Pink\n\n- Rose');

  rederive(page, markdown);

  expect(plainTextsContaining(page.fragment, 'one')).toEqual(['one\ntwo']);
  expect(bulletsPerList(page)).toEqual([3, 1]);
});

test.each([
  { what: 'stays when the Markdown never had it', before: '- Red\n\n- Blue\n', becomes: [1, 1] },
  { what: 'goes when it goes from the Markdown', before: '- Red\n\n\n- Blue\n', becomes: [2] },
])('the empty line between two spaced bullets $what', ({ before, becomes }) => {
  const [red, blue] = parse('- Red\n\n- Blue\n').child(0).children;
  const spaced = (item: PMNode) => schema.nodes.list.create({ spread: true }, [item]);
  const end = parse('End\n').child(0);
  const page = seeded(schema.nodes.doc.create(null, [spaced(red), emptyLine, spaced(blue), end]));
  page.doc.getText('source').insert(0, `${before}\nEnd\n`);

  page.doc.transact(() => replaceRawBody(page.doc, '- Red\n\n- Blue\n\nThe end\n'));

  expect(bulletsPerList(page)).toEqual(becomes);
});

test.each([
  {
    what: 'an embedded file follows it to its new folder',
    markdown: '- Red\n- ![[kit.png]]\n\n\n- Blue\n',
    changed: '- Red\n- ![[kit.png]]\n\n\n- Blue\n',
  },
  {
    what: 'a link follows its address at the end of the page',
    markdown: '- Red\n- [Kit][kit]\n\n\n- Blue\n\n[kit]: old/kit.png\n',
    changed: '- Red\n- [Kit][kit]\n\n\n- Blue\n\n[kit]: new/kit.png\n',
  },
  {
    what: 'a link follows its address when the links beside it have the same ones',
    markdown: '- [Red][a]\n- [Kit][b]\n\n\n- [Blue][c]\n\n[a]: old\n[b]: old\n[c]: new/kit.png\n',
    changed:
      '- [Red][a]\n- [Kit][b]\n\n\n- [Blue][c]\n\n[a]: old\n[b]: new/kit.png\n[c]: new/kit.png\n',
  },
  {
    what: 'a link follows its title at the end of the page',
    markdown: '- Red\n- [Kit][kit]\n\n\n- Blue\n\n[kit]: a.md "old"\n',
    changed: '- Red\n- [Kit][kit]\n\n\n- Blue\n\n[kit]: a.md "new/kit.png"\n',
  },
])('in a list with a gap $what', ({ markdown, changed }) => {
  const readFrom = (folder: string, text: string) =>
    parse(text, { resolveEmbed: (name) => `${folder}/${name}`, sourcePath: 'page' });
  const [list, ...rest] = readFrom('old', markdown).children;
  const part = (from: number, to: number) => list.type.create(null, list.children.slice(from, to));
  const page = seeded(schema.nodes.doc.create(null, [part(0, 2), emptyLine, part(2, 3), ...rest]));

  const next = readFrom('new', changed);
  applyTarget(
    page.doc,
    page.fragment,
    withPreservedFragmentOnlyState(page.fragment, schema, next, changed),
  );

  expect(JSON.stringify(page.projected().child(0))).toContain('new/kit.png');
  expect(bulletsPerList(page)).toEqual([2, 1]);
});

test('the middle one of three links that touch follows its address in a list with a gap', () => {
  const definitions = '[a]: guide.md\n[b]: guide.md\n[c]: plan.md\n';
  const page = pageWithGaps(`- See [1][a][2][b][3][c]\n\nNote\n\n- Blue\n\n${definitions}`);
  const before = page.drained();
  const markdown = before.replace('[b]: guide.md', '[b]: plan.md');
  expect(markdown).not.toBe(before);

  rederive(page, markdown);

  const addresses: unknown[] = [];
  page.projected().descendants(({ marks }) => {
    for (const { attrs } of marks) if ('href' in attrs) addresses.push(attrs.href);
  });
  expect(addresses).toEqual(['guide.md', 'plan.md', 'plan.md']);
});

test('a list with a gap stays when words change elsewhere, also with a sign that was once read as letters', () => {
  const page = pageWithGaps('- Red\n- Sign\n\nNote\n\n- Blue\n\nEnd\n');
  const sign = xmlTextContaining(page.fragment, 'Sign');
  sign.insert(4, ' <!-- x -->');
  const markdown = page.drained();
  expect(markdown).toContain('Sign <!-- x -->');
  expect(parse(markdown).textContent).not.toContain('<!--');
  const before = sign.toJSON();

  rederive(page, markdown.replace('End', 'The end'));

  expect(sign.toJSON()).toBe(before);
});

test('an empty line that goes from an inner list in the Markdown goes from the page', () => {
  const inner = [bullets('Red'), emptyLine, bullets('Rose', 'Blue')];
  const [{ firstChild: colors }] = bullets('Colors').children;
  const outer = schema.nodes.listItem.create(null, [colors ?? emptyLine, ...inner]);
  const page = seeded(schema.nodes.doc.create(null, schema.nodes.list.create(null, outer)));
  expect(page.drained()).toBe('- Colors\n  - Red\n\n  - Rose\n  - Blue\n');

  rederive(page, '- Colors\n  - Red\n  - Rose\n  - Blue\n');

  expect(bulletsPerList(page)).toEqual([1, 3]);
});

test('the empty line that ends a quoted list with a gap stays when other words change in the Markdown', () => {
  const [item] = bullets('Blue').children;
  const lower = schema.nodes.list.create(null, item.copy(item.content.addToEnd(emptyLine)));
  const quote = schema.nodes.blockquote.create(null, [bullets('Red'), lower]);
  const page = seeded(schema.nodes.doc.create(null, [parse('Start\n').child(0), quote]));

  rederive(page, page.drained().replace('Start', 'The start'));

  expect(page.projected().child(1).lastChild?.lastChild?.lastChild).toEqual(emptyLine);
});

test('a new spelling in one of two parted lists that say the same stays with that list', () => {
  const list = [parse('- Red\n- **Rose**\n').child(0), emptyLine, bullets('Blue')];
  const half = parse('Half\n').child(0);
  const page = seeded(schema.nodes.doc.create(null, [...list, half, ...list]));
  const markdown = page.drained().replace('**Rose**', '__Rose__');

  rederive(page, markdown);

  expect(page.drained()).toBe(markdown);
});

test.each([
  {
    what: 'a new number',
    becomes: '1. Check till\n\n\n1. Lock doors',
    typed: '1. Check till\n\n\n1. Lock doors and Lime',
  },
  {
    what: 'no empty lines any more',
    becomes: '1. Check till\n2. Lock doors',
    typed: '1. Check till\n2. Lock doors and Lime',
  },
])(
  'one of two days with the same steps keeps $what although the other day still has them as before',
  ({ becomes, typed }) => {
    const steps = '1. Check till\n\n\n2. Lock doors';
    const friday = `\n\n# Friday\n\n${steps}\n`;
    const page = pageWithGaps(`# Monday\n\n1. Check till\n\nNote\n\n2. Lock doors${friday}`);
    page.doc.getText('source').insert(0, `# Monday\n\n${steps}${friday}`);

    page.doc.transact(() => replaceRawBody(page.doc, `# Monday\n\n${becomes}${friday}`));
    typeAtEnd(page, 'Lock doors', ' and Lime');

    expect(page.drained()).toContain(`# Monday\n\n${typed}\n\n# Friday`);
  },
);

test('a gap between two bullets that say the same stays when a third one comes', () => {
  const repeat = (dash: string) => parse(`- Repeat\n\n  ${dash}Note\n`).child(0);
  const page = seeded(schema.nodes.doc.create(null, [repeat('- '), emptyLine, repeat('-  ')]));
  const markdown = `${page.drained()}\n- Repeat\n\n  -   Note\n`;

  rederive(page, markdown);

  expect(page.projected().child(1)).toEqual(emptyLine);
});

test('an empty line that ends a parted list is there once when other words change in the Markdown', () => {
  const [item] = parse('- Blue\n  - Rose\n\n  | Day |\n  | --- |\n').child(0).children;
  const lower = schema.nodes.list.create(null, [
    item.type.create(item.attrs, [...item.children, emptyLine]),
  ]);
  const start = parse('Start\n').child(0);
  const end = parse('End\n').child(0);
  const page = seeded(
    schema.nodes.doc.create(null, [start, bullets('Red'), emptyLine, lower, end]),
  );
  const markdown = page.drained().replace('Start', 'The start');

  rederive(page, markdown);

  expect(page.drained()).toBe(markdown);
});

test.each([
  {
    what: 'the text below a quote changes',
    blocks: [schema.nodes.blockquote.create(null, [bullets('Red'), emptyLine, bullets('Blue')])],
    markdown: '> - Red\n>\n> - Blue\n\nEnd\n',
    lists: [1, 1],
  },
  {
    what: 'the bullet above an earlier break changes',
    blocks: [bullets('Red'), emptyLine, bullets('Blue'), bullets('Green')],
    markdown: '- Rose\n\n- Blue\n\n- Green\n',
    lists: [2, 1],
  },
  {
    what: 'a blank line comes between two bullets above it',
    blocks: [parse('- Red\n- Blue\n').child(0), emptyLine, bullets('Green')],
    markdown: '- Red\n\n- Blue\n\n\n- Green\n',
    lists: [2, 1],
  },
  {
    what: 'the bullets become numbers',
    blocks: [bullets('Red'), emptyLine, bullets('Blue')],
    markdown: '1. Red\n\n\n2. Blue\n',
    lists: [1, 1],
  },
])('the last break between two lists stays when $what', ({ blocks, markdown, lists }) => {
  const page = seeded(schema.nodes.doc.create(null, blocks));

  rederive(page, markdown);

  expect(page.drained()).toBe(markdown);
  expect(bulletsPerList(page)).toEqual(lists);
});

test.each([
  ['- Red\n\n* Blue\n', '- Red\n\n- Blue\n'],
  ['1. Red\n\n1) Blue\n', '1. Red\n\n2. Blue\n'],
])(
  'two lists with different signs become one list once the Markdown gives them one sign: %j',
  (source, markdown) => {
    const page = seeded(source);

    rederive(page, markdown);

    expect(page.projected().childCount).toBe(1);
  },
);

test.each([
  ['on from new numbers', [2, 1], '5. Red\n6. Blue\n\n\n7. Green\n', [5, 7]],
  ['on after a new step above', [2, 1], '1. Red\n2. Rose\n2. Blue\n\n\n3. Green\n', [1, 4]],
  ['on although they begin with 1', [2, 1], '1. Red\n2. Blue\n\n\n1. Green\n', [1, 3]],
  ['anew as before', [1, 2], '1. Red\n\n\n1. Blue\n2. Green\n\nEnd\n', [1, 1]],
  ['anew after a new step above', [1, 2], '1. Rose\n1. Red\n\n\n1. Blue\n2. Green\n', [1, 1]],
  ['on where they began anew before', [1, 2], '1. Red\n\n\n2. Blue\n3. Green\n', [1, 2]],
])('the steps below a break count %s in the Markdown', (_, sizes, markdown, starts) => {
  const [above, below] = sizes;
  const steps = ['Red', 'Blue', 'Green'];
  const list = (words: string[], start: number) =>
    parse(words.map((word, i) => `${start + i}. ${word}\n`).join('')).child(0);
  const lower = list(steps.slice(above), below === 1 ? 3 : 1);
  const page = seeded(
    schema.nodes.doc.create(null, [list(steps.slice(0, above), 1), emptyLine, lower]),
  );

  rederive(page, markdown);

  const starting = page.projected().children.filter(({ type }) => type.name === 'list');
  expect(starting.map(({ attrs }) => attrs.start)).toEqual(starts);
});

test('a space being typed on the first task below a break stays with that task', () => {
  const page = seeded('- [ ] Wash\n- [x] Dry\n\nNote\n\n- [ ] Fold\n');
  page.fragment.delete(1, 1);
  typeAtEnd(page, 'Fold', ' ');

  rederive(page, '- [x] Wash\n- [x] Dry\n\n- [ ] Fold\n');

  expect(plainTextsContaining(page.fragment, 'Fold')).toEqual(['Fold ']);
});

describe('an empty line that somebody has just opened', () => {
  const withLineAt = (side: 'above' | 'below', block: PMNode, words: string): PMNode =>
    block.isTextblock
      ? block
      : block.copy(
          Fragment.from(
            block.children.flatMap((child) => {
              if (!child.isTextblock || child.textContent !== words)
                return [withLineAt(side, child, words)];
              return side === 'above' ? [emptyLine, child] : [child, emptyLine];
            }),
          ),
        );
  const withLineBelow = (block: PMNode, words: string) => withLineAt('below', block, words);
  const opened = (markdown: string, words = 'Rope') =>
    seeded(withLineBelow(parse(markdown), words));

  test.each([
    ['a quote', '> Rope'],
    ['a quote with more below', '> Rope\n>\n> Maps'],
    ['a quote in a quote', '> > Rope'],
    ['a quote in a list', '- Pack\n\n  > Rope'],
    ['a note', '%%\nRope\n%%'],
    ['a note with empty lines at its marks', '%%\n\nRope\n\n%%'],
    ['an HTML comment', '<!--\nRope\n-->'],
    ['a callout', '> [!NOTE]\n> Rope'],
    ['a callout in a list', '- Pack\n\n  > [!TIP] Mind\n  > Rope'],
  ])('stays in %s when other words change in the Markdown', (_where, block) => {
    const page = opened(`Start\n\n${block}\n\nEnd\n`);
    const before = page.projected().child(1).toString();

    rederive(page, `The start\n\n${block}\n\nEnd\n`);

    expect(page.projected().child(1).toString()).toBe(before);
    expect(page.projected().child(0).textContent).toBe('The start');
  });

  test.each([
    ['a paragraph comes right above its quote', 'Start\n\nNew\n\n> Rope\n\nEnd\n', 2],
    ['a paragraph comes right below its quote', 'Start\n\n> Rope\n\nNew\n\nEnd\n', 1],
    ['the words above it change', 'Start\n\n> Ropes\n\nEnd\n', 1],
    ['the words above it become two paragraphs', 'Start\n\n> Red\n>\n> Rope 2\n\nEnd\n', 1],
    ['its quote moves up', '> Rope\n\nStart\n\nEnd\n', 0],
    ['its quote moves down', 'Start\n\nEnd\n\n> Rope\n', 2],
    ['its words change below a new paragraph', 'Start\n\nNew\n\n> Ropes\n\nEnd\n', 2],
    ['much comes above', `${'New\n\n'.repeat(70)}Start\n\n> Rope\n\nEnd\n`, 71],
  ])('stays at the end of its quote when %s', (_what, markdown, at) => {
    const page = opened('Start\n\n> Rope\n\nEnd\n');

    rederive(page, markdown);

    const { type, children } = page.projected().child(at);
    expect(type.name).toBe('blockquote');
    expect(children.map(({ childCount }) => childCount).indexOf(0)).toBe(children.length - 1);
    expect(page.projected().textContent).toBe(parse(markdown).textContent);
  });

  test.each([
    ['one comes at the end', '> Maps\n\n> Ropes for ten\n\nEnd\n\n> New\n', 1],
    ['one comes right above', '> Maps\n\n> New\n\n> Ropes for ten\n\nEnd\n', 2],
    ['one comes right below', '> Maps\n\n> Ropes for ten\n\n> New\n\nEnd\n', 1],
    ['the one above goes', '> Ropes for ten\n\nEnd\n', 0],
    ['one comes at the end and no word is left', '> Maps\n\n> Cords\n\nEnd\n\n> New\n', 1],
  ])(
    'stays with its quote when its words change and of the other quotes %s',
    (_what, markdown, at) => {
      const page = opened('> Maps\n\n> Rope for ten\n\nEnd\n', 'Rope for ten');

      rederive(page, markdown);

      const { children } = page.projected();
      const holders = children.filter(({ lastChild }) => lastChild?.eq(emptyLine));
      expect(holders.map((block) => children.indexOf(block))).toEqual([at]);
      expect(page.projected().textContent).toBe(parse(markdown).textContent);
    },
  );

  test.each([
    ['a callout tag', '<Callout type="note">\n\nWater\n\n</Callout>'],
    ['a tab', '<Tabs>\n<Tab title="Bags">\n\nWater\n\n</Tab>\n</Tabs>'],
    ['a folded section', '<details>\n<summary>Bags</summary>\n\nWater\n\n</details>'],
    ['a compact alert', '>[!NOTE]\n> Water'],
    ['an accordion', '<Accordion title="Gear">\n\nWater\n\n</Accordion>'],
    ['a tag in a list', '- Gear\n\n  <Callout type="tip">\n\n  Water\n\n  </Callout>'],
  ])('stays in %s without adding blank lines to the file', (_where, block) => {
    const page = opened(`Start\n\n${block}\n\nEnd\n`, 'Water');
    const next = `The start\n\n${block}\n\nEnd\n`;

    rederive(page, next);

    expect(page.projected().eq(withLineBelow(parse(next), 'Water'))).toBe(true);
    expect(page.drained()).toBe(next);
  });

  test.each([
    ['a callout tag', '<Callout type="note">\nWater\n</Callout>'],
    ['the second of two tabs', '<Tabs>\n<Tab>\nBread\n</Tab>\n<Tab>\nWater\n</Tab>\n</Tabs>'],
    ['a folded section', '<details>\n<summary>Bags</summary>\n\nWater\n\n</details>'],
  ])('stays above the words in %s', (_where, block) => {
    const page = seeded(withLineAt('above', parse(`Start\n\n${block}\n\nEnd\n`), 'Water'));
    const next = `The start\n\n${block}\n\nEnd\n`;

    rederive(page, next);

    expect(page.projected().eq(withLineAt('above', parse(next), 'Water'))).toBe(true);
    expect(page.drained()).toBe(next);
  });

  test.each([
    ['its quote goes', 'Start\n\nEnd\n'],
    ['its quote becomes a list', 'Start\n\n- Rope\n\nEnd\n'],
  ])('goes when %s', (_what, markdown) => {
    const page = opened('Start\n\n> Rope\n\nEnd\n');

    expectDerivedWins(page, rederive(page, markdown));
  });

  test('is taken out by Undo alone after somebody else wrote, beside a line that a third one opened', () => {
    const page = opened('Start\n\n> Rope\n\nEnd\n');
    const before = page.projected().child(1);
    const history = new Y.UndoManager(page.fragment, { trackedOrigins: new Set(['me']) });
    const quote = page.fragment.get(1) as Y.XmlElement;
    page.doc.transact(() => quote.insert(quote.length, [new Y.XmlElement('paragraph')]), 'me');

    rederive(page, 'The start\n\n> Rope\n\nEnd\n');
    expect(page.projected().child(1).childCount).toBe(before.childCount + 1);
    history.undo();

    expect(page.projected().child(1).eq(before)).toBe(true);
    expect(page.projected().child(0).textContent).toBe('The start');
  });
});

describe('a line that somebody has emptied in a paragraph of several lines', () => {
  function emptied(markdown: string, ...words: readonly string[]): Session {
    const page = seeded(markdown);
    for (const gone of words) {
      const text = xmlTextContaining(page.fragment, gone);
      page.doc.transact(() => text.delete(plainText(text).indexOf(gone), gone.length));
    }
    return page;
  }

  test.each([
    ['a paragraph', 'Feed\nWater\nWalk'],
    ['a list item', '- Feed\n  Water\n  Walk'],
    ['a task', '- [ ] Feed\n  Water\n  Walk'],
    ['a quote', '> Feed\n> Water\n> Walk'],
    ['a callout', '> [!NOTE]\n> Feed\n> Water\n> Walk'],
    ['a callout tag', '<Callout>\n\nFeed\nWater\nWalk\n\n</Callout>'],
    ['bold words', '**Feed\nWater\nWalk**'],
  ])('stays in %s when other words change in the Markdown', (_where, block) => {
    const page = emptied(`Start\n\n${block}\n\nEnd\n`, 'Water');
    const next = page.drained().replace('Start', 'The start');

    rederive(page, next);

    expect(plainTextsContaining(page.fragment, 'Walk')).toEqual(['Feed\n\nWalk']);
    expect(page.drained()).toBe(next);
  });

  test.each([
    ['the first line, and the next one changes', ['Feed'], 'Water', 'Waters', '\nWaters\nWalk'],
    ['the first line, and the last one changes', ['Feed'], 'Walk', 'Walks', '\nWater\nWalks'],
    ['a line, and the one above changes', ['Water'], 'Feed', 'Feed them', 'Feed them\n\nWalk'],
    ['a line, and the one below changes', ['Water'], 'Walk', 'Then walk', 'Feed\n\nThen walk'],
    ['a line, and both beside it change', ['Water'], 'Feed\nWalk', 'Fed\nRun', 'Fed\n\nRun'],
    ['a line, and one comes at the end', ['Water'], 'Walk', 'Walk\nRest', 'Feed\n\nWalk\nRest'],
    ['a line, and one comes at the start', ['Water'], 'Feed', 'Up\nFeed', 'Up\nFeed\n\nWalk'],
    [
      'a line, one comes above and the one below changes',
      ['Water'],
      'Feed\nWalk',
      'Up\nFeed\nRun',
      'Up\nFeed\n\nRun',
    ],
    [
      'a line, one comes above and the next changes',
      ['Water'],
      'Feed\nWalk',
      'Up\nFed\nWalk',
      'Up\nFed\n\nWalk',
    ],
    [
      'a line, both beside it change and one comes',
      ['Water'],
      'Feed\nWalk',
      'Fed\nRun\nRest',
      'Fed\n\nRun\nRest',
    ],
    ['a line, and one comes in its place', ['Water'], 'Feed', 'Feed\nRest', 'Feed\n\nRest\nWalk'],
    ['a line, and one comes at each end', ['Water'], /^|$/g, 'Up\n', 'Up\nFeed\n\nWalk\nUp'],
    ['the last line, and the one above changes', ['Walk'], 'Water', 'Waters', 'Feed\nWaters\n'],
    ['the last line, and the first one changes', ['Walk'], 'Feed', 'Fed', 'Fed\nWater\n'],
    ['two lines, and the one left changes', ['Feed', 'Walk'], 'Water', 'Waters', '\nWaters\n'],
  ])('stays in its place: %s', (_what, words, from, to, expected) => {
    const page = emptied('Feed\nWater\nWalk\n', ...words);
    const next = page.drained().replace(from, to);

    rederive(page, next);

    expect(page.projected().textContent).toBe(expected);
    expect(page.drained()).toBe(next);
  });

  test.each([
    ['the first line', 'Feed', '\r\nWaters\r\nWalk'],
    ['a line', 'Water', 'Feed\r\n\r\nWalks'],
    ['the last line', 'Walk', 'Feed\r\nWaters\r\n'],
  ])('stays in a file with Windows line endings: %s', (_what, gone, expected) => {
    const page = emptied('Feed\r\nWater\r\nWalk\r\n', gone);
    const next = page.drained().replace(/(Water|Walk)$/m, '$1s');

    rederive(page, next);

    expect(page.projected().textContent).toBe(expected);
    expect(page.drained()).toBe(next);
  });

  test('takes the words that come next, also when a letter arrives in the line below', () => {
    const page = emptied('Feed\nWater\nWalk\n', 'Water');
    const text = xmlTextContaining(page.fragment, 'Walk');
    const caret = Y.createRelativePositionFromTypeIndex(text, 'Feed\n'.length);

    rederive(page, 'Feed\nWalk!\n');
    const at = Y.createAbsolutePositionFromRelativePosition(caret, page.doc);
    expect(at?.type).toBe(text);
    page.doc.transact(() => text.insert(at?.index ?? -1, 'Brush'));

    expect(page.drained()).toBe('Feed\nBrush\nWalk!\n');
  });

  test.each([
    ['the spaces typed in it', 'Water', 'Feed\n', '  ', 'Feed\n  \nWalks'],
    ['the space typed above it', 'Walk', 'Feed\nWater', ' ', 'Feed\nWaters \n'],
  ])('stays with %s', (_what, gone, above, typed, expected) => {
    const page = emptied('Feed\nWater\nWalk\n', gone);
    const text = xmlTextContaining(page.fragment, 'Feed');
    page.doc.transact(() => text.insert(above.length, typed));
    const next = page.drained().replace(/(Water|Walk)$/m, '$1s');

    rederive(page, next);

    expect(page.projected().textContent).toBe(expected);
    expect(page.drained()).toBe(next);
  });

  test.each([
    ['other words change', 'The start\n\nFeed\\\nWalk\n', '\nWalk'],
    ['the line below changes', 'Start\n\nFeed\\\nWalks\n', '\nWalks'],
  ])('stays when a hard break opened it above the next line and %s', (_what, next, expected) => {
    const page = seeded('Start\n\nFeed\\\nWalk\n');
    const text = xmlTextContaining(page.fragment, 'Walk');
    page.doc.transact(() => text.insert(0, '\n'));
    expect(page.drained()).toBe('Start\n\nFeed\\\nWalk\n');

    rederive(page, next);

    expect(plainTextsContaining(page.fragment, 'Walk')).toEqual([expected]);
    expect(page.drained()).toBe(next);
  });

  test('stays between the same two lines when the last one goes to the top', () => {
    const page = emptied('Start\nFeed\nWater\nWalk\nEnd\n', 'Water');

    rederive(page, 'End\nStart\nFeed\nWalk\n');

    expect(page.projected().textContent).toBe('End\nStart\nFeed\n\nWalk');
  });

  test.each([
    ['holds a written-out space', 'Feed\n&#x20;\nWalk\n', 'Feed\nWalk\n'],
    ['is the end of some code', '`npm test\n`\n', '`npm test`\n'],
  ])('goes when it %s and the Markdown loses it', (_what, written, next) => {
    const page = seeded(written);

    expectDerivedWins(page, rederive(page, next));
  });

  test.each([
    ['~~Feed\nWater\nWalk~~\n', 'Feed\nWalk\n', 'Feed\n\nWalk'],
    ['Feed\nWater\nWalk\n', '~~Feed\nWalk~~\n', 'Feed\n\nWalk'],
    ['~~Feed\nWater~~\n', 'Feed\n', 'Feed\n'],
  ])('takes on the format that the lines beside it get: %j becomes %j', (written, next, shown) => {
    const page = emptied(written, 'Water');

    rederive(page, next);

    const paragraph = page.projected().child(0);
    expect(paragraph.textContent).toBe(shown);
    expect(paragraph.childCount).toBe(1);
    expect(page.drained()).toBe(next);
  });

  test.each([
    ['\n', 'Walk', 'Walk'],
    ['\n', 'Walks', 'Walks'],
    ['\n ', 'Walks', 'Walks '],
  ])(
    'goes from a table cell with %j at its end when the Markdown says %j there',
    (typed, words, expected) => {
      const page = seeded('| Task | Day |\n| --- | --- |\n| Walk | Mon |\n');
      typeAtEnd(page, 'Walk', typed);
      const markdown = page.drained();
      expect(markdown).toContain('| Walk<br /> |');
      const next = markdown.replace('Walk<br />', words);

      rederive(page, next);

      expect(plainTextsContaining(page.fragment, 'Walk')).toEqual([expected]);
      expect(page.drained()).toBe(next);
    },
  );

  test('goes when somebody parts its paragraph there', () => {
    const page = emptied('Feed\nWater\nWalk\n', 'Water');

    expectDerivedWins(page, rederive(page, 'Feed\n\nWalk\n'));
  });

  test('takes its words back by Undo after somebody else wrote', () => {
    const page = seeded('Start\n\nFeed\nWater\nWalk\n');
    const history = new Y.UndoManager(page.fragment, { trackedOrigins: new Set(['me']) });
    const text = xmlTextContaining(page.fragment, 'Water');
    page.doc.transact(() => text.delete('Feed\n'.length, 'Water'.length), 'me');

    rederive(page, 'The start\n\nFeed\nWalk far\n');
    history.undo();

    expect(page.drained()).toBe('The start\n\nFeed\nWater\nWalk far\n');
  });
});

describe('withPreservedFragmentOnlyState returns the derived node untouched', () => {
  test.each([
    ['pictures stand on lines of their own', '![Kit](kit.png)\n![Bag](bag.png)\n\nEnd\n'],
    ['a tag ends a line', 'Feed<br>\nWater\n\nEnd\n'],
  ])('when %s', (_what, markdown) => {
    const session = seeded(markdown);
    const next = markdown.replace('End', 'The end');
    const derived = parse(next);

    expect(withPreservedFragmentOnlyState(session.fragment, schema, derived, next)).toBe(derived);
  });

  test('when no paragraph or heading in the fragment ends in typed whitespace', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    const next = '- Bob: started\n- Carol: started!\n';
    const derived = parse(next);

    expect(withPreservedFragmentOnlyState(session.fragment, schema, derived, next)).toBe(derived);
  });
});

describe('a re-derive keeps a typist trailing space the Y.Text change did not touch', () => {
  test('on an older page with stored numbers on all 33 steps', () => {
    const steps = Array.from(
      { length: 33 },
      (_, i) => `${i + 1}. ${i === 12 ? 'Bob: started' : `step ${i}`}`,
    );
    const stored = new Transform(parse(`${steps.join('\n')}\n\nAfter.\n`));
    stored.doc.child(0).forEach((_item, offset, i) => {
      stored.setNodeAttribute(1 + offset, 'sourceOrdinal', i + 1);
    });
    const session = seeded(stored.doc);
    const typist = typeAtEnd(session, BOB, ' ');
    const result = rederive(session, session.drained().replace('After.', 'Changed.'), [typist]);
    expectCarried(session, result, typist, BOB, 'Bob: started ');
  });

  test('on a ticked task between new ones, one of them with the same words', () => {
    const session = seeded('- [x] Bob: started\n- [ ] Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' ');
    const { target } = rederive(
      session,
      `- [ ] Bob: started\n${session.drained()}- [ ] Dana: started\n`,
      [typist],
    );
    const tasks = target
      .child(0)
      .children.map(({ attrs, textContent }) => [attrs.checked, textContent]);
    expect(tasks).toEqual([
      [false, 'Bob: started'],
      [true, 'Bob: started '],
      [false, 'Carol: started'],
      [false, 'Dana: started'],
    ]);
  });

  test('on a list-item paragraph when another item changes', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('- Carol: started', '- Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('on a top-level paragraph when another paragraph changes', () => {
    const session = seeded('Bob: started\n\nCarol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('Carol: started', 'Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('on a heading when the paragraph below changes', () => {
    const session = seeded('# Bob: started\n\nCarol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('Carol: started', 'Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('in a table cell when another row changes', () => {
    const session = seeded(
      '| Name | Status |\n| --- | --- |\n| Bob: started | x |\n| Carol | y |\n',
    );
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(session, session.drained().replace('| Carol |', '| Carol! |'), [
      typist,
    ]);

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('for a run of trailing tabs and spaces', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped \t\t');
    const result = rederive(
      session,
      session.drained().replace('- Carol: started', '- Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped \t\t');
  });

  test('after a hard break that ends the paragraph and already reads <br />', () => {
    const session = seeded('Bob: started<br />\n\nCarol: started\n');
    const paragraph = findXmlTextContaining(session.fragment, BOB)?.parent as Y.XmlElement;
    const typist = new Y.XmlText(' ');
    session.doc.transact(() => paragraph.insert(paragraph.length, [typist]));
    const result = rederive(session, session.drained().replace('Carol: started', 'Carol: done'), [
      typist,
    ]);

    expect(findXmlTextContaining(session.fragment, BOB)?.parent).toBe(paragraph);
    const kept = paragraph.toArray();
    expect((kept[1] as Y.XmlElement).getAttribute('sourceRaw')).toBe('<br />');
    expect(kept.at(-1)).toBe(typist);
    expect(plainText(typist)).toBe(' ');
    expect(result.eventsOn(typist)).toBe(0);
    expect(plainTextsContaining(session.fragment, 'Carol')).toEqual(['Carol: done']);
    expectSerializerInvisible(result);
  });

  test('after a hard break that ends the paragraph and has no source spelling yet', () => {
    const session = seeded('Bob: started\n\nCarol: started\n');
    const paragraph = findXmlTextContaining(session.fragment, BOB)?.parent as Y.XmlElement;
    session.doc.transact(() =>
      paragraph.insert(paragraph.length, [new Y.XmlElement('hardBreak'), new Y.XmlText(' ')]),
    );
    const result = rederive(session, session.drained().replace('Carol: started', 'Carol: done'));

    const kept = paragraph.toArray();
    expect((kept[1] as Y.XmlElement).getAttribute('sourceRaw')).toBe('<br />');
    expect(plainText(kept.at(-1) as Y.XmlText)).toBe(' ');
    expectSerializerInvisible(result);
  });

  test('when the lines above and below it in the same list both change', () => {
    const session = seeded('- Alice: started\n- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session
        .drained()
        .replace('- Alice: started', '- Alice: done')
        .replace('- Carol: started', '- Carol: done'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('when a heading is inserted above it and the paragraph below changes', () => {
    const session = seeded('Intro\n\nBob: started\n\nCarol: started\n\nDave: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session
        .drained()
        .replace('Intro\n\n', 'Intro\n\n## Update\n\n')
        .replace('Carol: started', 'Carol: done'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('when the heading above the list and another item of the list both change', () => {
    const session = seeded('# Plan\n\n- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('# Plan', '# Plan!').replace('- Carol: started', '- Carol: done'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('when an agent replace adds a line directly above it and edits the line below', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      '- Alice: started\n- Bob: started shipped\n- Carol: started!\n',
    );

    expectSpaceKept(session, result, BOB, 'Bob: started shipped ');
  });

  test('when a paragraph is inserted directly above it and another deleted below', () => {
    const session = seeded('Intro\n\nBob: started\n\nCarol: started\n\nDave: started\n');
    typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session
        .drained()
        .replace('Intro\n\n', 'Intro\n\nNew line\n\n')
        .replace('Carol: started\n\n', ''),
    );

    expectSpaceKept(session, result, BOB, 'Bob: started shipped ');
  });

  test('when a paragraph is inserted directly above it', () => {
    const session = seeded('Intro\n\nBob: started\n\nCarol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('Intro\n\n', 'Intro\n\nNew line\n\n'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test.each(
    Object.entries(PAGES_OF_LINES).flatMap(([where, pageOf]) => [
      { where, age: 'written now', pageOf, keepsAttributePositions: false },
      { where, age: 'from before', pageOf, keepsAttributePositions: true },
    ]),
  )(
    'behind a resized picture in $where of a page $age when a line is added above',
    ({ pageOf, keepsAttributePositions }) => {
      const lineOf = (who: string) => `${RESIZED_PICTURE} ${who}: started`;
      const [alice, bob, carol, dana] = ['Alice', 'Bob', 'Carol', 'Dana'].map(lineOf);
      const session = seeded(parse(pageOf([alice, bob, carol]), { keepsAttributePositions }));
      const pictures = () =>
        Array.from(
          session.fragment.createTreeWalker(
            (node) => node instanceof Y.XmlElement && node.nodeName === 'jsxInline',
          ),
          (picture) => (picture as Y.XmlElement).getAttributes(),
        );
      const stored = structuredClone(pictures());
      const typist = typeAtEnd(session, BOB, ' shipped ');
      const result = rederive(session, pageOf([dana, alice, `${bob} shipped`, carol]), [typist]);

      expectCarried(session, result, typist, BOB, ' Bob: started shipped ');
      expect(stored.map((picture) => JSON.stringify(picture).includes('"offset"'))).toEqual(
        Array(3).fill(keepsAttributePositions),
      );
      expect(pictures().slice(1)).toEqual(stored);
    },
  );

  test('inside a canonical-form Callout when text after it changes', () => {
    const session = seeded(CANONICAL_CALLOUT);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(session, session.drained().replace('After.', 'After!'), [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('in a list nested in a Callout when another item of that list changes', () => {
    const session = seeded(LIST_IN_CALLOUT);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('- Carol: started', '- Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('alongside a comment thread anchored on the same paragraph', () => {
    const base = parse('- Bob: started\n- Carol: started\n');
    let anchorFrom = -1;
    base.descendants((node, pos) => {
      if (anchorFrom === -1 && node.isText && node.textContent.startsWith('Bob')) anchorFrom = pos;
      return anchorFrom === -1;
    });
    const commented = new Transform(base).addMark(
      anchorFrom,
      anchorFrom + 'Bob'.length,
      schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId: 'thread-1' }),
    ).doc;
    const session = seeded(commented);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(
      session,
      session.drained().replace('- Carol: started', '- Carol: started!'),
      [typist],
    );

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
    expect(fragmentHasCommentThreadMark(session.fragment)).toBe(true);
    const live = session.projected();
    const range = findCommentThreadRange(live, 'thread-1');
    expect(range).not.toBeNull();
    expect(live.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe('Bob');
  });

  test('without slowing down on a long blank run inside another paragraph', () => {
    const wide = `wide${' '.repeat(40_000)}gap`;
    const session = seeded(`Bob: started\n\n${wide}\n\nCarol: started\n`);
    typeAtEnd(session, BOB, ' ');
    const next = `Bob: started\n\n${wide}\n\nCarol: started!\n`;
    const derived = parse(next);

    const start = performance.now();
    const target = withPreservedFragmentOnlyState(session.fragment, schema, derived, next);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(250);
    applyTarget(session.doc, session.fragment, target);
    expect(plainTextsContaining(session.fragment, BOB)).toEqual(['Bob: started ']);
    expect(plainTextsContaining(session.fragment, 'gap')).toEqual([wide]);
  });
});

describe('a re-derive keeps a typist trailing space when the Y.Text change is on the typist line', () => {
  const caretAtEnd = (typist: Y.XmlText): Y.RelativePosition =>
    Y.createRelativePositionFromTypeIndex(typist, typist.length, -1);

  function expectCaretAtEnd(session: Session, typist: Y.XmlText, caret: Y.RelativePosition): void {
    const at = Y.createAbsolutePositionFromRelativePosition(caret, session.doc);
    expect(at?.type).toBe(typist);
    expect(at?.index).toBe(typist.length);
  }

  test.each([
    ['a list item', '- Bob: started\n- Carol: started\n'],
    ['a paragraph', 'Bob: started\n\nCarol: started\n'],
    ['a heading', '# Bob: started\n\nCarol: started\n'],
    ['a table cell', '| Name | Status |\n| --- | --- |\n| Bob: started | x |\n'],
    ['a canonical Callout', CANONICAL_CALLOUT],
  ])('in %s, with the caret still behind the space', (_label, seed) => {
    const session = seeded(seed);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const caret = caretAtEnd(typist);
    const result = rederive(
      session,
      session.drained().replace('Bob: started shipped', 'Bob: finished, shipped'),
    );

    expectSpaceKept(session, result, BOB, 'Bob: finished, shipped ');
    expectCaretAtEnd(session, typist, caret);
  });

  test('when the word before the space is the one that changed', () => {
    const session = seeded('- Bob: started\n- Carol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const caret = caretAtEnd(typist);
    const result = rederive(session, session.drained().replace('started shipped', 'started done'));

    expectSpaceKept(session, result, BOB, 'Bob: started done ');
    expectCaretAtEnd(session, typist, caret);
  });
});

describe('a re-derive takes the derived node where the fragment differs beyond the dropped class', () => {
  test.each([
    ['a list item', '- Bob: started\n- Carol: started\n', '- \n- Carol: started\n'],
    ['a heading', '# Bob: started\n\nCarol: started\n', '#\n\nCarol: started\n'],
  ])('when the Y.Text change emptied the typist line in %s', (_label, seed, emptied) => {
    const session = seeded(seed);
    typeAtEnd(session, BOB, ' shipped ');
    const result = rederive(session, emptied);

    expectDerivedWins(session, result);
  });

  test('for trailing whitespace the typist added inside a code block', () => {
    const session = seeded('```\nconst a = 1\n```\n\n- Bob: started\n- Carol: started\n');
    typeAtEnd(session, 'const a', ' ');
    const typist = typeAtEnd(session, BOB, ' ');
    const result = rederive(
      session,
      '```\nconst a = 1\n```\n\n- Bob: started\n- Carol: started!\n',
      [typist],
    );

    expect(plainTextsContaining(session.fragment, 'const a')).toEqual(['const a = 1']);
    expectCarried(session, result, typist, BOB, 'Bob: started ');
  });

  test('for trailing whitespace Y.Text holds inside a code block the fragment lacks', () => {
    const session = seeded('```\nconst a = 1 \n```\n\n- Bob: started\n- Carol: started\n');
    const coder = findXmlTextContaining(session.fragment, 'const a');
    session.doc.transact(() => coder?.delete((coder?.length ?? 1) - 1, 1));
    const typist = typeAtEnd(session, BOB, ' ');
    const result = rederive(
      session,
      '```\nconst a = 1 \n```\n\n- Bob: started\n- Carol: started!\n',
      [typist],
    );

    expect(plainTextsContaining(session.fragment, 'const a')).toEqual(['const a = 1 ']);
    expectCarried(session, result, typist, BOB, 'Bob: started ');
  });

  test('for a trailing no-break space', () => {
    const session = seeded('- Bob: started\n- Carol: started\n- Dave: started\n');
    typeAtEnd(session, BOB, '\u00a0');
    const typist = typeAtEnd(session, 'Dave:', ' ');
    const result = rederive(session, '- Bob: started\n- Carol: started!\n- Dave: started\n', [
      typist,
    ]);

    expect(plainTextsContaining(session.fragment, BOB)).toEqual(['Bob: started']);
    expectCarried(session, result, typist, 'Dave:', 'Dave: started ');
  });

  test.each([
    ['strong', '- Bob: **started**'],
    ['a link', '- Bob: [started](https://example.test)'],
    ['inline code', '- Bob: `started`'],
  ])('for a trailing space typed inside %s', (_label, bobLine) => {
    const session = seeded(`${bobLine}\n- Carol: started\n- Dave: started\n`);
    typeAtEnd(session, 'started', ' ');
    const typist = typeAtEnd(session, 'Dave:', ' ');
    const result = rederive(session, `${bobLine}\n- Carol: started!\n- Dave: started\n`, [typist]);

    expect(
      plainTextsContaining(session.fragment, 'started').filter((t) => t.endsWith(' ')),
    ).toEqual(['Dave: started ']);
    expect(session.projected().child(0).child(0).toJSON()).toEqual(
      result.derived.child(0).child(0).toJSON(),
    );
    expectCarried(session, result, typist, 'Dave:', 'Dave: started ');
  });

  test('for a whitespace-only paragraph', () => {
    const session = seeded('-\n- Carol: started\n- Dave: started\n');
    const empty = session.fragment.get(0) as Y.XmlElement;
    const paragraph = (empty.get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    session.doc.transact(() => paragraph.insert(paragraph.length, [new Y.XmlText(' ')]));
    const typist = typeAtEnd(session, 'Dave:', ' ');
    const result = rederive(session, '-\n- Carol: started!\n- Dave: started\n', [typist]);

    expect(session.projected().child(0).child(0).toJSON()).toEqual(
      result.derived.child(0).child(0).toJSON(),
    );
    expectCarried(session, result, typist, 'Dave:', 'Dave: started ');
  });

  test('for duplicated blocks, keeping the surviving copy space', () => {
    const session = seeded('Intro\n\nBob: started\n\nCarol: started\n');
    const typist = typeAtEnd(session, BOB, ' shipped ');
    const paragraph = typist.parent as Y.XmlElement;
    const at = session.fragment.toArray().indexOf(paragraph);
    session.doc.transact(() => session.fragment.insert(at + 1, [paragraph.clone()]));
    expect(plainTextsContaining(session.fragment, BOB)).toHaveLength(2);
    const result = rederive(session, 'Intro\n\nBob: started shipped\n\nCarol: started!\n');

    expect(plainTextsContaining(session.fragment, BOB)).toEqual(['Bob: started shipped ']);
    expect(plainTextsContaining(session.fragment, 'Carol')).toEqual(['Carol: started!']);
    expectSerializerInvisible(result);
  });
});

function numberedLines(count: number, from: number, mark: string): string {
  return Array.from({ length: count }, (_, i) => `Line ${from + i}${mark}`).join('\n\n');
}

describe('past the edit budget a re-derive takes the derived blocks of the edited run only', () => {
  test('dropping the space on a typist line inside a run of more than 32 replaced blocks', () => {
    const session = seeded(
      `${numberedLines(40, 0, '.')}\n\nBob: started\n\n${numberedLines(40, 40, '.')}\n`,
    );
    typeAtEnd(session, BOB, ' ');
    const result = rederive(
      session,
      `${numberedLines(40, 0, '!')}\n\nBob: started\n\n${numberedLines(40, 40, '!')}\n`,
    );

    expectDerivedWins(session, result);
    expect(plainTextsContaining(session.fragment, BOB)).toEqual(['Bob: started']);
  });

  test('keeping the space on a typist line above more than 32 replaced blocks', () => {
    const session = seeded(`Bob: started\n\n${numberedLines(40, 0, '.')}\n`);
    const typist = typeAtEnd(session, BOB, ' ');
    const result = rederive(session, `Bob: started\n\n${numberedLines(40, 0, '!')}\n`, [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started ');
    expect(plainTextsContaining(session.fragment, 'Line 39')).toEqual(['Line 39!']);
  });

  test('keeping the space on a typist line below more than 32 replaced blocks', () => {
    const session = seeded(`${numberedLines(40, 0, '.')}\n\nBob: started\n`);
    const typist = typeAtEnd(session, BOB, ' ');
    const result = rederive(session, `${numberedLines(40, 0, '!')}\n\nBob: started\n`, [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started ');
    expect(plainTextsContaining(session.fragment, 'Line 0')).toEqual(['Line 0!']);
  });
});

function expectRawBlockDerivedWins(session: Session, result: Rederived, bobText: string): void {
  expectSerializerInvisible(result);
  expect(plainTextsContaining(session.fragment, BOB)).toEqual([bobText]);
  expect(session.projected().toJSON().content).toEqual(result.derived.toJSON().content);
}

describe('at a raw-preserving container a re-derive keeps the typist space only when the block bytes stay the same', () => {
  test('drops the space when Y.Text rewrites another line of a drained Callout back to its authored form', () => {
    const session = seeded(AUTHORED_CALLOUT);
    typeAtEnd(session, BOB, ' shipped ');
    expect(session.drained()).toBe(
      '<Callout type="info">\n  Bob: started shipped\n\n  Other line.\n</Callout>\n\nAfter.\n',
    );
    const result = rederive(
      session,
      '<Callout type="info">\n\nBob: started shipped\n\nOther line edited.\n\n</Callout>\n\nAfter.\n',
    );

    expectRawBlockDerivedWins(session, result, 'Bob: started shipped');
  });

  test.each([
    ['an exact revert of a drained Callout to its authored form', AUTHORED_CALLOUT],
    [
      'an edit after a Callout whose authored form Y.Text still holds undrained',
      AUTHORED_CALLOUT.replace('After.', 'After!'),
    ],
  ])('drops the space when the Callout itself is unchanged, for %s', (_label, next) => {
    const session = seeded(AUTHORED_CALLOUT);
    typeAtEnd(session, BOB, ' ');
    const result = rederive(session, next);

    expectRawBlockDerivedWins(session, result, 'Bob: started');
  });

  test('keeps the space in a canonical Callout nested in a canonical Callout when text after both changes', () => {
    const session = seeded(AUTHORED_NESTED_CALLOUTS);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    expect(session.drained()).toBe(
      '<Callout type="info">\n  <Callout type="warning">\n    Bob: started shipped\n  </Callout>\n</Callout>\n\nAfter.\n',
    );
    const result = rederive(session, session.drained().replace('After.', 'After!'), [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('drops the space when a drained nested Callout pair reverts to its authored form and text after it changes', () => {
    const session = seeded(AUTHORED_NESTED_CALLOUTS);
    typeAtEnd(session, BOB, ' ');
    const result = rederive(session, AUTHORED_NESTED_CALLOUTS.replace('After.', 'After!'));

    expectRawBlockDerivedWins(session, result, 'Bob: started');
  });

  test('keeps the space in a canonical Callout inside a list item when another item changes', () => {
    const session = seeded(AUTHORED_CALLOUT_IN_LIST);
    const typist = typeAtEnd(session, BOB, ' shipped ');
    expect(session.drained()).toBe(
      '- Item one\n\n  <Callout type="info">\n    Bob: started shipped\n  </Callout>\n\n- Item two\n',
    );
    const result = rederive(session, session.drained().replace('Item two', 'Item two!'), [typist]);

    expectCarried(session, result, typist, BOB, 'Bob: started shipped ');
  });

  test('drops the space when a Callout inside a list item reverts to its authored form and another item changes', () => {
    const session = seeded(AUTHORED_CALLOUT_IN_LIST);
    typeAtEnd(session, BOB, ' ');
    const result = rederive(session, AUTHORED_CALLOUT_IN_LIST.replace('Item two', 'Item two!'));

    expectRawBlockDerivedWins(session, result, 'Bob: started');
  });
});

interface ObservedServer {
  readonly server: Y.Doc;
  source(): string;
  editFromReplica(needle: string, edit: (text: Y.XmlText) => void): void;
  typeFromReplica(needle: string, typed: string): void;
  dispose(): void;
}

function observedServer(
  seed: string,
  resolveEmbed?: (basename: string) => string | null,
): ObservedServer {
  const server = new Y.Doc();
  server.transact(() => applyDiskContentToDoc(server, seed), FILE_WATCHER_ORIGIN);
  const dispose = setupServerObservers({
    doc: server,
    xmlFragment: server.getXmlFragment('default'),
    ytext: server.getText('source'),
    mdManager,
    schema,
    documentPath: 'all-hands/raw-container-controls',
    resolveEmbed,
  });
  const editFromReplica = (needle: string, edit: (text: Y.XmlText) => void): void => {
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(server));
    replica.transact(() => {
      const text = findXmlTextContaining(replica.getXmlFragment('default'), needle);
      if (!text) throw new Error(`no fragment text holds ${JSON.stringify(needle)}`);
      edit(text);
    });
    Y.applyUpdate(server, Y.encodeStateAsUpdate(replica, Y.encodeStateVector(server)), {
      source: 'connection',
      context: { origin: `wysiwyg-${needle}` },
    });
  };
  return {
    server,
    source: () => server.getText('source').toString(),
    editFromReplica,
    typeFromReplica: (needle, typed) =>
      editFromReplica(needle, (text) => text.insert(text.length, typed)),
    dispose,
  };
}

function asDocument(ydoc: Y.Doc): Document {
  return {
    name: 'all-hands/raw-container-controls.md',
    awareness: undefined,
    getText: (n: string) => ydoc.getText(n),
    getMap: (n: string) => ydoc.getMap(n),
    getXmlFragment: (n: string) => ydoc.getXmlFragment(n),
    transact: (fn: () => void, origin?: unknown) => ydoc.transact(fn, origin),
    on: ydoc.on.bind(ydoc),
    off: ydoc.off.bind(ydoc),
  } as unknown as Document;
}

const AGENT_REWRITTEN_CALLOUT =
  '<Callout type="info">\n\nBob: started shipped\n\nOther line edited.\n\n</Callout>\n\nAfter.\n';

const WRITES_OF_AN_AUTHORED_CALLOUT: ReadonlyArray<{
  writer: string;
  typed: string;
  written: string;
  write: (observed: ObservedServer) => void;
}> = [
  {
    writer: 'a file-watcher revert of a drained Callout to its authored form',
    typed: ' ',
    written: AUTHORED_CALLOUT,
    write: ({ server }) =>
      server.transact(() => applyDiskContentToDoc(server, AUTHORED_CALLOUT), FILE_WATCHER_ORIGIN),
  },
  {
    writer: 'a file-watcher revert of a drained Callout to its authored form with an edit after it',
    typed: ' ',
    written: AUTHORED_CALLOUT.replace('After.', 'After!'),
    write: ({ server }) =>
      server.transact(
        () => applyDiskContentToDoc(server, AUTHORED_CALLOUT.replace('After.', 'After!')),
        FILE_WATCHER_ORIGIN,
      ),
  },
  {
    writer: 'an agent replace writing a non-canonical Callout',
    typed: ' shipped ',
    written: AGENT_REWRITTEN_CALLOUT,
    write: ({ server }) =>
      server.transact(
        () =>
          applyAgentMarkdownWrite(
            asDocument(server),
            AGENT_REWRITTEN_CALLOUT,
            'replace',
            undefined,
            undefined,
            undefined,
            undefined,
          ),
        AGENT_WRITE_ORIGIN,
      ),
  },
];

describe('through the real observers a written Callout keeps its bytes while a typist space sits inside it', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-05T16:32:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test.each(WRITES_OF_AN_AUTHORED_CALLOUT.map((row) => [row.writer, row] as const))(
    '%s, then an unrelated keystroke after the Callout',
    (_writer, { typed, written, write }) => {
      const observed = observedServer(AUTHORED_CALLOUT);
      try {
        vi.setSystemTime(Date.now() + 30_000);
        observed.typeFromReplica(BOB, typed);
        expect(observed.source()).toBe(
          CANONICAL_CALLOUT.replace('Bob: started', `Bob: started${typed.trimEnd()}`),
        );
        expect(plainTextsContaining(observed.server.getXmlFragment('default'), BOB)).toEqual([
          `Bob: started${typed}`,
        ]);
        vi.setSystemTime(Date.now() + 30_000);

        write(observed);

        expect(observed.source()).toBe(written);
        expect(
          serialize(
            yXmlFragmentToProseMirrorRootNode(observed.server.getXmlFragment('default'), schema),
          ),
        ).toBe(written);

        vi.setSystemTime(Date.now() + 30_000);
        observed.typeFromReplica('After', 'x');

        expect(observed.source()).toBe(written.replace(/\n$/, 'x\n'));
      } finally {
        observed.dispose();
      }
    },
  );
});

describe('through the real observers, while somebody else ends a word with a space in the Markdown', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const CALLOUT = '<Callout type="info">\n  Rope\n\n  Maps\n</Callout>';
  const TAB = '<Tabs>\n  <Tab title="Bags">\n    Rope\n\n    Maps\n  </Tab>\n</Tabs>';
  const holdersOf = (node: Y.XmlText | Y.XmlElement): Y.XmlElement[] =>
    node.parent instanceof Y.XmlElement ? [node.parent, ...holdersOf(node.parent)] : [];
  const openLineBelow = (words: Y.XmlText): Y.XmlText => {
    const [block, holder] = holdersOf(words);
    const line = new Y.XmlElement('paragraph');
    const letters = new Y.XmlText();
    line.insert(0, [letters]);
    holder.insertAfter(block, [line]);
    return letters;
  };
  const endWithSpace = (words: Y.XmlText): Y.XmlText => {
    words.insert(words.length, ' ');
    return words;
  };

  test.each([
    ['a line opened in a callout stays open', CALLOUT, openLineBelow, 'Rope\n\n  Pegs', '\n'],
    ['a line opened in a tab stays open', TAB, openLineBelow, 'Rope\n\n    Pegs', '\n'],
    ['a space typed in a callout stays', CALLOUT, endWithSpace, 'Rope Pegs', '\n'],
    ['a space typed in a tab stays', TAB, endWithSpace, 'Rope Pegs', '\n'],
    ['a space typed beside Windows line ends stays', CALLOUT, endWithSpace, 'Rope Pegs', '\r\n'],
  ])('%s', (_what, block, act, written, eol) => {
    const seed = `Start\n\n${block}\n\nEnd\n`.replaceAll('\n', eol);
    const observed = observedServer(seed);
    onTestFinished(observed.dispose);
    const [typist, writer] = [new Y.Doc(), new Y.Doc()];
    const send = (from: Y.Doc) =>
      Y.applyUpdate(observed.server, Y.encodeStateAsUpdate(from), { source: 'connection' });
    Y.applyUpdate(typist, Y.encodeStateAsUpdate(observed.server));
    const rope = findXmlTextContaining(typist.getXmlFragment('default'), 'Rope');
    if (!rope) throw new Error('the page lacks its first line');
    const place = typist.transact(() => {
      for (const holder of holdersOf(rope).slice(1))
        (holder as Y.XmlElement<{ sourceDirty: boolean }>).setAttribute('sourceDirty', true);
      return act(rope);
    });
    send(typist);
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(observed.server));
    const source = writer.getText('source');
    source.insert(source.toString().indexOf('Maps') + 'Maps'.length, ' too ');
    send(writer);

    place.insert(place.length, 'Pegs');
    send(typist);

    expect(observed.source()).toBe(seed.replace('Rope', written).replace('Maps', 'Maps too '));
  });
});

describe('a space at the end of a word inside a component', () => {
  const callout = '<Callout type="tip">\n\nPack\n\n</Callout>';
  const inList = '- Trip\n\n  <Callout type="tip">\n\n  Pack\n\n  </Callout>';

  describe.each([
    ['a callout', callout],
    ['a tab', '<Tabs>\n<Tab title="Trip">\n\nPack\n\n</Tab>\n</Tabs>'],
    ['a fold', '<details>\n<summary>Trip</summary>\n\nPack\n\n</details>'],
    ['a toggle', '<Toggle title="Trip">\n\nPack\n\n</Toggle>'],
    ['a note', '> [!NOTE]\n> Pack'],
    ['a nested callout', `<Callout type="note">\n\n${callout}\n\n</Callout>`],
    ['a callout in a list item', inList],
    ['a callout in a quote', '> <Callout type="tip">\n>\n> Pack\n>\n> </Callout>'],
    ['a list in a callout', callout.replace('Pack', '- Pack')],
  ])('in %s', (_where, block) => {
    test('keeps the next word separate when an agent appends below an edited component', () => {
      const page = observedServer(`${block}\n`);
      onTestFinished(page.dispose);
      page.editFromReplica('Pack', (text) => {
        text.insert(text.length, ' extra ');
        for (let holder = text.parent; holder instanceof Y.XmlElement; holder = holder.parent)
          if (holder.nodeName === 'jsxComponent')
            (holder as Y.XmlElement<{ sourceDirty: boolean }>).setAttribute('sourceDirty', true);
      });
      const written = `${page.source()}\nDeparture\n`;
      page.server.transact(
        () =>
          applyAgentMarkdownWrite(
            asDocument(page.server),
            'Departure\n',
            'append',
            undefined,
            undefined,
            undefined,
            undefined,
          ),
        AGENT_WRITE_ORIGIN,
      );
      page.typeFromReplica('Pack', 'socks');
      expect(page.source()).toBe(written.replace('Pack extra', 'Pack extra socks'));
    });

    test.each([
      ['above', 'Route\n\n', ''],
      ['below', '', '\nDeparture\n'],
      ['with another callout below', '', `\n${callout.replace('Pack', 'Return')}\n`],
      ['on both sides', 'Route\n\n', '\nDeparture\n'],
    ])('keeps the next word separate when someone adds a line %s', (_side, above, below) => {
      const page = observedServer(`${block}\n`);
      onTestFinished(page.dispose);
      page.typeFromReplica('Pack', ' extra ');
      const written = above + page.source() + below;
      page.server.transact(() => {
        const text = page.server.getText('source');
        text.insert(0, above);
        text.insert(text.length, below);
      }, 'source');
      page.typeFromReplica('Pack', 'socks');
      expect(page.source()).toBe(written.replace('Pack extra', 'Pack extra socks'));
    });
  });

  test.each([
    [
      'between two callouts',
      `${callout}\n\n${callout.replace('Pack', 'Return')}`,
      '\n\n<Callout',
      '\n\nRoute\n\n<Callout',
    ],
    ['above the list item containing it', inList, '- Trip', '- Route\n\n- Trip'],
    [
      'below and the one above goes',
      `Route\n\n${callout}`,
      /^Route\n\n([\s\S]*)$/,
      '$1\nDeparture\n',
    ],
  ])('keeps words separate when a line is added %s', (_where, block, from, to) => {
    const page = seeded(`${block}\n`);
    typeAtEnd(page, 'Pack', ' extra ');
    const written = page.drained().replace(from, to);
    rederive(page, written);
    typeAtEnd(page, 'Pack', 'socks');
    expect(page.drained()).toBe(written.replace('Pack extra', 'Pack extra socks'));
  });

  test.each([
    ['above', `Route\n\n${callout}`, 'Route\n\n'],
    ['below', `${callout}\n\nDeparture`, '\nDeparture\n'],
    ['above the list item containing it', `- Route\n- Home\n${inList}`, '- Route\n'],
  ])('keeps words separate when a line goes %s', (_where, block, line) => {
    const page = seeded(`${block}\n`);
    typeAtEnd(page, 'Pack', ' extra ');
    const written = page.drained().replace(line, '');
    expect(written).not.toBe(page.drained());
    rederive(page, written);
    typeAtEnd(page, 'Pack', 'socks');
    expect(page.drained()).toBe(written.replace('Pack extra', 'Pack extra socks'));
  });

  test('leaves the space out when the callout gets another kind and a copy of it is added', () => {
    const page = seeded(`North\n\n${callout}\n`);
    typeAtEnd(page, 'Pack', ' extra ');
    const box = page.drained().split('\n\n')[1].trimEnd();
    rederive(page, `North\n\n${box.replace('tip', 'warning')}\n\nSouth\n\n${box}\n`);
    const lines = linesOf([page.projected()]).map((line) => line.textContent);
    expect(lines).toEqual(['North', 'Pack extra', 'South', 'Pack extra']);
  });

  test.each([
    ['a longer callout', '<Callout type="tip">\n  Pack\n\n  Hotel\n</Callout>'],
    ['a callout of another kind', '<Callout type="warning">\n  Pack\n</Callout>'],
    ['a paragraph', 'Pack'],
  ])(
    'leaves the space out when the callout changes places with %s of the same words',
    (_what, alike) => {
      const other = alike.replace('Pack', 'Pack extra');
      const page = seeded(`${callout}\n\n${other}\n\nRoute\n`);
      typeAtEnd(page, 'Pack', ' extra ');
      const [box] = page.drained().split(`\n\n${other}`);
      const written = `${other}\n\n${box}\n\nRoute\n`;
      rederive(page, written);
      typeAtEnd(page, 'Pack extra', '!');
      expect(page.drained()).toBe(written.replace('Pack extra', 'Pack extra!'));
    },
  );

  test.each([
    [
      'a callout of another kind',
      callout,
      '  Pack extra\n</Callout>\n',
      '  Please pack\n</Callout>\n\n<Callout type="warning">\n  Pack extra\n</Callout>\n',
    ],
    [
      'a finished to-do in the callout',
      callout.replace('Pack', '- [ ] Pack'),
      '- [ ] Pack extra\n',
      '- [ ] Please pack\n  - [x] Pack extra\n',
    ],
  ])(
    'leaves the space out of %s that an agent adds with the words it takes away',
    (_what, block, from, to) => {
      const page = seeded(`${block}\n`);
      typeAtEnd(page, 'Pack', ' extra ');
      const written = page.drained().replace(from, to);
      expect(written).not.toBe(page.drained());
      rederive(page, written);
      const lines = linesOf([page.projected()]).map((line) => line.textContent);
      expect(lines).toEqual(['Please pack', 'Pack extra']);
    },
  );

  test('leaves the space out when the callout moves below another line', () => {
    const page = seeded(`${callout}\n\nRoute\n`);
    typeAtEnd(page, 'Pack', ' extra ');
    const [box] = page.drained().split('\n\nRoute');
    rederive(page, `Route\n\n${box}\n`);
    const lines = linesOf([page.projected()]).map((line) => line.textContent);
    expect(lines).toEqual(['Route', 'Pack extra']);
  });

  test('keeps one space in each of two callouts when a line is added between them', () => {
    const page = seeded(`${callout}\n\nRoute\n\n${callout.replace('Pack', 'Bring')}\n`);
    typeAtEnd(page, 'Pack', ' extra ');
    typeAtEnd(page, 'Bring', ' dry ');
    rederive(page, page.drained().replace('Route\n', 'Route\n\nDeparture\n'));
    const lines = linesOf([page.projected()]).map((line) => line.textContent);
    expect(lines).toEqual(['Pack extra ', 'Route', 'Departure', 'Bring dry ']);
  });

  test('leaves the other lines of the callout as somebody has written them meanwhile', () => {
    const page = seeded(`${callout.replace('Pack', 'Pack\n\nSentinel')}\n\nRoute\n`);
    typeAtEnd(page, 'Pack', ' extra ');
    const written = page
      .drained()
      .replace('Sentinel', 'Sentinel  ')
      .replace('Route', 'Departure\n\nRoute');
    rederive(page, written);
    typeAtEnd(page, 'Route', 's');
    expect(page.drained()).toBe(written.replace('Route', 'Routes'));
  });

  test('keeps the space in the other callout when one is copied', () => {
    const page = seeded(`${callout}\n\n${callout.replace('Pack', 'Bring')}\n`);
    typeAtEnd(page, 'Pack', ' extra ');
    typeAtEnd(page, 'Bring', ' dry ');
    const [first, second] = page.drained().trimEnd().split('\n\n');
    rederive(page, `${first}\n\n${first}\n\n${second}\n`);
    expect(page.projected().children.map((box) => box.textContent)).toEqual([
      'Pack extra',
      'Pack extra',
      'Bring dry ',
    ]);
  });
});

describe('through the real observers a source block someone types in', () => {
  const TAG = '</CustomWidget>';
  const BLOCK = `<CustomWidget>\n\nAAA\n\n${TAG}`;
  const PAGE = `Top.\n\n${BLOCK}\n\n| A | B |\n| --- | --- |\n| x |\n`;
  const FULL = PAGE.replace('| x |', '| x | y |');
  const PICTURES = {
    resolveEmbed: (basename: string) => `pictures/${basename}`,
    sourcePath: 'page',
  };
  const LIST = `- item\n\n  ${BLOCK.replace(/\n(?=.)/g, '\n  ')}`;

  const open = (page: string, resolveEmbed?: (basename: string) => string): ObservedServer => {
    const observed = observedServer(page, resolveEmbed);
    onTestFinished(observed.dispose);
    return observed;
  };
  const sourceBlocks = ({ server }: ObservedServer): string[] =>
    plainTextsContaining(server.getXmlFragment('default'), TAG);
  const inMarkdown = ({ server, source }: ObservedServer, change: (source: string) => string) =>
    server.transact(() => {
      const text = server.getText('source');
      const next = change(source());
      text.delete(0, text.length);
      text.insert(0, next);
    }, 'source');
  const someoneElse = (observed: ObservedServer) =>
    observed.server.transact(() => observed.server.getText('source').insert(3, '!'), 'source');

  const SPACED = 'Top.\n\n- Red\n\n- Blue\n\n- Green\n\nEnd.\n';
  const pageOf = (server: Y.Doc) => ({
    projected: () => yXmlFragmentToProseMirrorRootNode(server.getXmlFragment('default'), schema),
  });
  const observeAgain = (server: Y.Doc) => {
    onTestFinished(
      setupServerObservers({
        doc: server,
        xmlFragment: server.getXmlFragment('default'),
        ytext: server.getText('source'),
        mdManager,
        schema,
        documentPath: 'all-hands/raw-container-controls',
      }),
    );
  };
  const openWithLineOnPageAlone = (markdown = SPACED): Y.Doc => {
    const { server, dispose } = open(markdown);
    dispose();
    const [top, list, end] = pageOf(server).projected().children;
    const part = (from: number, to: number) =>
      list.copy(Fragment.from(list.children.slice(from, to)));
    const parted = schema.nodes.doc.create(null, [top, part(0, 1), emptyLine, part(1, 3), end]);
    applyTarget(server, server.getXmlFragment('default'), parted);
    observeAgain(server);
    expect(server.getText('source').toString()).toBe(markdown);
    return server;
  };

  const openAgainLacking = (observed: ObservedServer, onPage: string, inFile: string): void => {
    const { server, source } = observed;
    const mended = source();
    observed.dispose();
    server.transact(() => {
      const text = server.getText('source');
      const at = mended.indexOf(onPage);
      text.delete(at, onPage.length);
      text.insert(at, inFile);
    });
    const { forms = [] } = newFormsFor(source(), source(), mended, () => true) ?? {};
    letSpellingWait(server, 'page', source(), forms);
    observeAgain(server);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    ['letters', FULL, [...'zebra']],
    ['two words', FULL, ['see ', 'n', 'ote']],
    ['words after a space', FULL, [...' and']],
    ['words after a space at the end of the page', `Top.\n\n${BLOCK}\n`, [...' and']],
    ['a space that waits for the next word', FULL, [...'see ']],
    ['paragraphs', FULL, ['one\n\nt', 'wo']],
    ['letters in a list', FULL.replace(BLOCK, LIST), [...'zebra']],
    [
      'letters in a list with an item after it',
      FULL.replace(BLOCK, `${LIST}\n\n- next`),
      [...'zebra'],
    ],
    ['a paragraph after an empty line', PAGE, ['\n\nt', 'wo']],
  ])(
    'keeps %s behind its closing tag, and the rest of the page, when someone else edits the page after each of them',
    (_label, page, typed) => {
      const observed = open(page);

      for (const letters of typed) {
        for (const letter of letters) observed.typeFromReplica(TAG, letter);
        someoneElse(observed);
      }

      const written = `${TAG}${typed.join('')}`;
      expect(sourceBlocks(observed).map((text) => text.slice(text.indexOf(TAG)))).toEqual([
        written,
      ]);
      expect(observed.source()).toBe(
        page.replace('Top', `Top${'!'.repeat(typed.length)}`).replace(TAG, written),
      );
    },
  );

  test.each([
    ['letters in the middle', [...'zebra'], '\n\nEnd.\n'],
    ['letters at the end', [...'zebra'], '\n'],
    ['a paragraph in the middle', ['\n\nz', 'ebra'], '\n\nEnd.\n'],
  ])(
    'keeps %s of the page, and the component around it, when someone else edits the page after each of them',
    (_label, typed, rest) => {
      const observed = open(`Top.\n\n<Callout type="note">\n\n${BLOCK}\n\n</Callout>${rest}`);

      for (const letters of typed) {
        observed.editFromReplica(TAG, (text) => {
          text.insert(text.length, letters);
          const component = text.parent?.parent;
          if (!(component instanceof Y.XmlElement)) throw new Error('no component around it');
          component.setAttribute('sourceDirty', true);
        });
        someoneElse(observed);
      }

      const written = `${BLOCK}${typed.join('')}`;
      expect(sourceBlocks(observed)).toEqual([written]);
      expect(observed.source()).toBe(
        `Top${'!'.repeat(typed.length)}.\n\n<Callout type="note">\n${written}\n</Callout>${rest}`,
      );
    },
  );

  test('keeps the lines typed on a page with Windows line endings, and its line endings', () => {
    const page = `Top.\r\n\r\n${BLOCK.replaceAll('\n', '\r\n')}\r\n\r\nEnd.\r\n`;
    const observed = open(page);

    observed.typeFromReplica(TAG, 'one\n\nt');
    someoneElse(observed);
    observed.typeFromReplica(TAG, 'wo');

    expect(observed.source()).toBe(
      page.replace('Top', 'Top!').replace(TAG, `${TAG}one\r\n\r\ntwo`),
    );
  });

  describe.each([
    [
      'an agent runs a command',
      (server: Y.Doc, staged: Y.Doc, from = 'Top', to = 'Top!') => {
        const source = staged.getText('source');
        const at = source.toString().indexOf(from);
        const change = () => {
          source.delete(at, from.length);
          source.insert(at, to);
        };
        return withDerivedFragment(server, captureTransactionUpdate(staged, change), undefined);
      },
    ],
    [
      'an agent writes the whole page',
      (_server: Y.Doc, staged: Y.Doc, from = 'Top', to = 'Top!') =>
        captureTransactionUpdate(staged, () => {
          const next = staged.getText('source').toString().replace(from, to);
          applyAgentMarkdownWrite(
            asDocument(staged),
            next,
            'replace',
            undefined,
            undefined,
            undefined,
            undefined,
          );
        }),
    ],
    [
      'a program saves the file',
      (_server: Y.Doc, staged: Y.Doc, from = 'Top', to = 'Top!') =>
        stageFileContentInto(staged, staged.getText('source').toString().replace(from, to)),
    ],
  ])('when %s after each of them', (_label, stage) => {
    test.each([
      ['letters', `Top.\n\n${BLOCK}\n\nEnd.\n`, ['z', 'e', 'b', 'ra']],
      ['a paragraph after an empty line', PAGE, ['\n\no', 'n', 'l', 'y']],
    ])('keeps %s, and the rest of the file as it was', (_typed, page, typed) => {
      const observed = open(page);

      for (const letters of typed) {
        observed.typeFromReplica(TAG, letters);
        const staged = new Y.Doc();
        onTestFinished(() => staged.destroy());
        Y.applyUpdate(staged, Y.encodeStateAsUpdate(observed.server));
        applyCommittedPublication(
          observed.server,
          'page',
          stage(observed.server, staged),
          undefined,
        );
      }

      const written = `${BLOCK}${typed.join('')}`;
      expect(observed.source()).toBe(page.replace('Top', 'Top!!!!').replace(BLOCK, written));
      expect(sourceBlocks(observed)).toEqual([written]);
    });

    test('keeps the empty line between two spaced bullets that only the page has', () => {
      const server = openWithLineOnPageAlone();

      const staged = new Y.Doc();
      onTestFinished(() => staged.destroy());
      Y.applyUpdate(staged, Y.encodeStateAsUpdate(server));
      applyCommittedPublication(server, 'page', stage(server, staged), undefined);

      expect(server.getText('source').toString()).toBe(SPACED.replace('Top', 'Top!'));
      expect(listsOn(pageOf(server))).toEqual(['Red', 'Blue\n\nGreen']);
      expect(hasEmptyLine(pageOf(server))).toBe(true);
    });

    test.each([
      ['a new bullet below it', '- Blue', '- Pink\n\n- Blue', ['Red\n\nPink', 'Blue\n\nGreen']],
      ['a bullet that changes above it', '- Red', '- Dark red', ['Dark red', 'Blue\n\nGreen']],
      ['both of its bullets changed', 'Red\n\n- Bl', 'Rose\n\n- L', ['Rose', 'Lue\n\nGreen']],
    ])(
      'keeps the empty line that only the page has beside %s',
      (_what, written, becomes, lists) => {
        const server = openWithLineOnPageAlone();

        const staged = new Y.Doc();
        onTestFinished(() => staged.destroy());
        Y.applyUpdate(staged, Y.encodeStateAsUpdate(server));
        const update = stage(server, staged, written, becomes);
        applyCommittedPublication(server, 'page', update, undefined);

        expect(server.getText('source').toString()).toBe(SPACED.replace(written, becomes));
        expect(listsOn(pageOf(server))).toEqual(lists);
        expect(hasEmptyLine(pageOf(server))).toBe(true);
      },
    );
  });

  test('the empty line goes when a command that brings only Markdown takes a blank line out there', () => {
    const server = openWithLineOnPageAlone(SPACED.replace('- Blue', '\n- Blue'));
    const staged = new Y.Doc();
    onTestFinished(() => staged.destroy());
    Y.applyUpdate(staged, Y.encodeStateAsUpdate(server));
    const source = staged.getText('source');

    const update = captureTransactionUpdate(staged, () =>
      source.delete(source.toString().indexOf('\n- Blue'), 1),
    );
    applyCommittedPublication(server, 'page', update, undefined);

    expect(server.getText('source').toString()).toBe(SPACED);
    expect(listsOn(pageOf(server))).toEqual(['Red\n\nBlue\n\nGreen']);
    expect(hasEmptyLine(pageOf(server))).toBe(false);
  });

  test.each([
    ['corrects', 'horse'],
    ['deletes', ''],
  ])(
    'shows it when someone else %s the word in the Markdown while the page is being typed in',
    (_label, word) => {
      const observed = open(`Top.\n\n${BLOCK}\n\nEnd.\n`);
      observed.typeFromReplica(TAG, 'zebra');
      someoneElse(observed);
      observed.typeFromReplica('End.', 'x');

      inMarkdown(observed, (source) => source.replace('zebra', word));

      expect(
        yXmlFragmentToProseMirrorRootNode(observed.server.getXmlFragment('default'), schema)
          .textContent,
      ).toBe(`Top!.${BLOCK}${word}End.x`);
    },
  );

  test('keeps a sentence with an embedded picture behind it', () => {
    const observed = open(`Top.\n\n${BLOCK}\n\nEnd.\n`, PICTURES.resolveEmbed);
    observed.typeFromReplica(TAG, 'see ![[a.png]] an');

    someoneElse(observed);
    observed.typeFromReplica(TAG, 'd');

    expect(observed.source()).toBe(`Top!.\n\n${BLOCK}see ![[a.png]] and\n\nEnd.\n`);
  });

  test('stays when someone else changes another block that was typed in just now', () => {
    const other = BLOCK.replaceAll('CustomWidget', 'Other').replace('AAA', 'BBB');
    const page = `Top.\n\n${BLOCK}\n\n${other}\n\nEnd.\n`;
    const observed = open(page);
    observed.typeFromReplica(TAG, 'zebra');
    observed.typeFromReplica('</Other>', 'horse');

    inMarkdown(observed, (source) => source.replace('BBB', 'BBBB'));

    expect(sourceBlocks(observed)).toEqual([`${BLOCK}zebra`]);
    expect(observed.source()).toBe(
      page.replace(TAG, `${TAG}zebra`).replace('BBB', 'BBBB').replace('</Other>', '</Other>horse'),
    );
  });

  test('is read anew when more than 16 blocks were typed in at once', () => {
    const block = (at: number) => BLOCK.replaceAll('CustomWidget', `Widget${at}`);
    const written = [16, 17].map((count) => {
      const observed = open(
        `Top.\n\n${Array.from({ length: count }, (_, i) => block(i)).join('\n\n')}\n`,
      );
      for (let at = 0; at < count; at++) observed.typeFromReplica(`</Widget${at}>`, '\n\nmore');
      someoneElse(observed);
      return plainTextsContaining(observed.server.getXmlFragment('default'), '\n\nmore').length;
    });

    expect(written).toEqual([16, 0]);
  });

  test('gives the letters back to Undo one by one after someone else edits the page', () => {
    const observed = open(`Top.\n\n${BLOCK}\n\nEnd.\n`);
    const typist = new Y.Doc();
    onTestFinished(() => typist.destroy());
    const sync = () => {
      Y.applyUpdate(typist, Y.encodeStateAsUpdate(observed.server, Y.encodeStateVector(typist)));
      Y.applyUpdate(
        observed.server,
        Y.encodeStateAsUpdate(typist, Y.encodeStateVector(observed.server)),
        { source: 'connection' },
      );
    };
    sync();
    const undo = new Y.UndoManager(typist.getXmlFragment('default'), {
      captureTimeout: 0,
      trackedOrigins: new Set(['typist']),
    });
    for (const letter of 'zeb') {
      typist.transact(() => {
        const text = findXmlTextContaining(typist.getXmlFragment('default'), TAG);
        text?.insert(text.length, letter);
      }, 'typist');
      sync();
      someoneElse(observed);
      sync();
    }

    const left = ['ze', 'z', ''].map(() => {
      undo.undo();
      sync();
      return observed.source();
    });

    expect(left).toEqual(
      ['ze', 'z', ''].map((letters) => `Top!!!.\n\n${BLOCK}${letters}\n\nEnd.\n`),
    );
  });

  test('is read anew at an append by an agent after the minute, however often it appended before', () => {
    const observed = open(`Top.\n\n${BLOCK}\n\nEnd.\n`);
    const document = asDocument(observed.server);
    const append = (line: string) =>
      observed.server.transact(
        () =>
          applyAgentMarkdownWrite(
            document,
            line,
            'append',
            undefined,
            undefined,
            undefined,
            undefined,
          ),
        AGENT_WRITE_ORIGIN,
      );
    observed.typeFromReplica(TAG, '\n\nmore');
    append('One.');
    append('Two.');
    expect(sourceBlocks(observed)).toEqual([`${BLOCK}\n\nmore`]);

    vi.setSystemTime(Date.now() + 60_000);
    append('Three.');

    expect(sourceBlocks(observed)).toEqual([BLOCK]);
    expect(observed.source()).toBe(`Top.\n\n${BLOCK}\n\nmore\n\nEnd.\n\nOne.\n\nTwo.\n\nThree.`);
  });

  test.each([
    [
      'writes into the page',
      (server: Y.Doc, next: string, detect: DeriveLossDetectOptions) =>
        composeAndWriteRawBody(server, next, 'agent', PICTURES, undefined, detect),
    ],
    [
      'writes the whole page',
      (server: Y.Doc, next: string, detect: DeriveLossDetectOptions) =>
        replaceRawBody(server, next, PICTURES, undefined, detect),
    ],
    [
      'takes back what it wrote',
      (server: Y.Doc, next: string, detect: DeriveLossDetectOptions) => {
        const text = server.getText('source');
        text.delete(0, text.length);
        text.insert(0, next);
        deriveFragmentFromYtext(server, PICTURES, detect);
      },
    ],
  ])(
    'stays with an embedded picture, and is not reported as lost, when an agent %s',
    (_label, write) => {
      const observed = open(`Top.\n\n${BLOCK}\n\nEnd.\n`, PICTURES.resolveEmbed);
      observed.typeFromReplica(TAG, 'see ![[a.png]] an');
      const reports: string[][] = [];

      observed.server.transact(
        () =>
          write(observed.server, observed.source().replace('Top', 'Top!'), {
            report: (seen) => reports.push(detectPairedIntakeLoss(seen)),
            baselineFullMd: observed.source(),
          }),
        AGENT_WRITE_ORIGIN,
      );
      observed.typeFromReplica(TAG, 'd');

      expect(reports).toEqual([[]]);
      expect(observed.source()).toBe(`Top!.\n\n${BLOCK}see ![[a.png]] and\n\nEnd.\n`);
    },
  );

  test.each([
    [
      'an agent',
      (server: Y.Doc, change: (source: string) => string) =>
        server.transact(
          () =>
            composeAndWriteRawBody(server, change(server.getText('source').toString()), 'agent'),
          AGENT_WRITE_ORIGIN,
        ),
    ],
    [
      'an agent that writes the whole page',
      (server: Y.Doc, change: (source: string) => string) =>
        server.transact(
          () => replaceRawBody(server, change(server.getText('source').toString())),
          AGENT_WRITE_ORIGIN,
        ),
    ],
    [
      'a command',
      (server: Y.Doc) => {
        const staged = new Y.Doc();
        Y.applyUpdate(staged, Y.encodeStateAsUpdate(server));
        const update = captureTransactionUpdate(staged, () =>
          staged.getText('source').insert(3, '!'),
        );
        applyCommittedPublication(
          server,
          'page',
          withDerivedFragment(server, update, undefined),
          undefined,
        );
        staged.destroy();
      },
    ],
    [
      'a person in the Markdown',
      (server: Y.Doc) => server.transact(() => server.getText('source').insert(3, '!'), 'source'),
    ],
  ])(
    'stays, and so does what the file lacks, when %s edits a page that was closed and opened again meanwhile',
    (_label, edit) => {
      const observed = open(`Top.\n\n${LIST}\n\n- **next**\n\nEnd.\n`);
      observed.typeFromReplica(TAG, 'zebr');
      const mended = observed.source();
      openAgainLacking(observed, '**next**', 'next');

      edit(observed.server, (source) => source.replace('Top', 'Top!'));
      expect(observed.source()).toBe(mended.replace('Top', 'Top!').replace('**next**', 'next'));
      expect(sourceBlocks(observed)).toEqual([`${BLOCK}zebr`]);
      observed.typeFromReplica(TAG, 'a');

      expect(observed.source()).toBe(mended.replace('Top', 'Top!').replace('zebr', 'zebra'));
      expect(sourceBlocks(observed)).toEqual([`${BLOCK}zebra`]);
    },
  );

  test('is not reported as lost beside a word the file lacks', () => {
    const observed = open(`Top.\n\n${LIST}\n\n- next **week**\n\nEnd.\n`);
    observed.typeFromReplica(TAG, 'zebra');
    openAgainLacking(observed, 'next **week**', 'next');
    const reports: string[][] = [];

    observeAppliedDeriveLoss(
      'page',
      observed.server,
      (seen) => reports.push(detectPairedIntakeLoss(seen)),
      undefined,
      () =>
        observed.server.transact(
          () =>
            composeAndWriteRawBody(
              observed.server,
              observed.source().replace('Top', 'Top!'),
              'agent',
            ),
          AGENT_WRITE_ORIGIN,
        ),
    );

    expect(reports).toEqual([[]]);
    expect(sourceBlocks(observed)).toEqual([`${BLOCK}zebra`]);
  });

  test('costs no merge when the next letter follows an edit by someone else', () => {
    const observed = open(`Top.\n\n${BLOCK}\n\nEnd.\n`);
    observed.typeFromReplica(TAG, 'z');
    someoneElse(observed);
    const merges = getMetrics().observerAResidualMergeRuns;

    observed.typeFromReplica(TAG, 'e');

    expect(getMetrics().observerAResidualMergeRuns).toBe(merges);
    expect(observed.source()).toBe(`Top!.\n\n${BLOCK}ze\n\nEnd.\n`);
  });

  describe.each([
    [
      'an agent',
      (observed: ObservedServer, change: (source: string) => string) =>
        observed.server.transact(
          () =>
            applyAgentMarkdownWrite(
              asDocument(observed.server),
              change(observed.source()),
              'replace',
              undefined,
              undefined,
              undefined,
              undefined,
            ),
          AGENT_WRITE_ORIGIN,
        ),
    ],
    ['a person in the Markdown', inMarkdown],
  ])('while someone types in it, %s', (_label, edit) => {
    const inList = (marker: string, next: string): string => {
      const indent = ' '.repeat(marker.length + 1);
      return `Top.\n\n${marker} item\n\n${indent}${BLOCK.replace(/\n(?=.)/g, `\n${indent}`)}\n\n${next}\n\nEnd.\n`;
    };
    const inComponent = `Top.\n\n<Callout type="note">\n\n${BLOCK}\n\n</Callout>\n\nEnd.\n`;

    test.each([
      [
        'adds a wiki link as an item',
        inList('-', '- next'),
        '- next',
        '- next\n\n- [[Other page]]',
      ],
      ['adds a picture as an item', inList('-', '- next'), '- next', '- next\n\n- ![](pic.png)'],
      ['adds a wiki link to an item', inList('-', '- next'), '- next', '- next [[Other page]]'],
      ['adds a wiki link in front', inList('-', '- next'), '- item', '- [[Other page]]\n\n- item'],
      ['adds an empty item', inList('-', '- next'), '- next', '- next\n\n- '],
      ['changes the first number', inList('1.', '2. next'), '1. item', '11. item'],
      ['ticks an item', inList('-', '- [ ] next'), '[ ]', '[x]'],
      ['changes an address', inList('-', '- [next](a.md)'), '(a.md)', '(b.md)'],
      ['makes an item bold', inList('-', '- next'), '- next', '- **next**'],
      ['changes a property', inComponent, 'type="note"', 'type="tip"'],
    ])('%s, and it stays in the file and on the page', (_change, page, from, to) => {
      for (const [at, typed] of [
        ['AAA', 'zebra'],
        [TAG, 'zebra'],
        [TAG, '\n\nzebra'],
      ]) {
        const observed = open(page);
        const type = (letters: string) =>
          observed.editFromReplica(TAG, (text) => {
            const shown = plainText(text);
            const after = shown.includes('zebra') ? 'zebra' : at;
            text.insert(shown.lastIndexOf(after) + after.length, letters);
          });
        type(typed);

        edit(observed, (source) => source.replace(from, to));
        type('s');

        const shown = yXmlFragmentToProseMirrorRootNode(
          observed.server.getXmlFragment('default'),
          schema,
        );
        expect(observed.source()).toContain(to);
        expect(mdManager.serialize(shown.toJSON())).toContain(to);
      }
    });
  });

  test.each([
    ['puts the word on a line of its own', `${BLOCK}\n\nzebra`, [BLOCK]],
    ['changes the word', `${BLOCK}zebras`, [BLOCK]],
    ['changes the block', `${BLOCK.replace('AAA', 'AAAB')}zebra`, [BLOCK.replace('AAA', 'AAAB')]],
    ['adds a copy of both', `${BLOCK}zebra\n\n${BLOCK}zebra`, [BLOCK, BLOCK]],
  ])('is read anew when someone else %s in the Markdown', (_label, blocks, shown) => {
    const observed = open(PAGE);
    observed.typeFromReplica(TAG, 'zebra');

    inMarkdown(observed, (source) => source.replace(`${BLOCK}zebra`, blocks));

    expect(sourceBlocks(observed)).toEqual(shown);
  });

  test.each([
    ['on its own', BLOCK],
    ['in a list with an item after it', `${LIST}\n\n- next`],
  ])(
    'adds no empty lines when a line break waits behind it %s while others edit the page',
    (_label, place) => {
      const observed = open(`Top.\n\n${place}\n\nEnd.\n`);
      observed.typeFromReplica(TAG, 'one\n');
      const saved = observed.source();

      someoneElse(observed);
      someoneElse(observed);
      observed.typeFromReplica('End.', 'x');

      expect(observed.source()).toBe(saved.replace('Top', 'Top!!').replace('End.', 'End.x'));
    },
  );

  test('stays for a minute after the last letter, and is read anew at the next edit by someone else after that', () => {
    const observed = open(PAGE);
    observed.typeFromReplica(TAG, 'zebr');
    vi.setSystemTime(Date.now() + 59_999);
    observed.typeFromReplica(TAG, 'a');
    vi.setSystemTime(Date.now() + 59_999);
    someoneElse(observed);
    expect(sourceBlocks(observed)).toEqual([`${BLOCK}zebra`]);

    vi.setSystemTime(Date.now() + 1);
    someoneElse(observed);

    expect(sourceBlocks(observed)).toEqual([BLOCK]);
    expect(observed.source()).toContain(`${BLOCK}zebra\n`);
  });

  test.each([
    ['its finished component', '<Callout type="note">\n\nAAA\n\n</Callout>', ['jsxComponent']],
    ['the paragraphs it holds', 'One.\n\nTwo.', ['paragraph', 'paragraph']],
    ['a table behind it', `${BLOCK}\n\n| C |\n| --- |\n| y |`, ['rawMdxFallback', 'table']],
    ['a heading behind it', `${BLOCK}\n\n# Now`, ['rawMdxFallback', 'heading']],
    ['a callout around it', `<Callout type="note">\n\n${BLOCK}\n\n</Callout>`, ['jsxComponent']],
  ])('turns into %s at the next edit by someone else', (_label, typed, blocks) => {
    const observed = open(PAGE);
    observed.editFromReplica(TAG, (text) => {
      text.delete(0, text.length);
      text.insert(0, typed);
    });

    someoneElse(observed);

    expect(
      yXmlFragmentToProseMirrorRootNode(
        observed.server.getXmlFragment('default'),
        schema,
      ).children.map((node) => node.type.name),
    ).toEqual(['paragraph', ...blocks, 'table']);
  });

  test('shows a list item typed behind it in a list at the next edit by someone else', () => {
    const observed = open(PAGE.replace(BLOCK, LIST));
    observed.typeFromReplica(TAG, '\n\n- next');

    someoneElse(observed);

    expect(sourceBlocks(observed)).toEqual([BLOCK]);
    expect(plainTextsContaining(observed.server.getXmlFragment('default'), 'next')).toEqual([
      'next',
    ]);
  });

  test('does not hold back an edit in the paragraph right behind it', () => {
    const observed = open(
      `Top.\n\n${BLOCK}\n\nSee [**Guide**](guide.md) and [**Setup**](setup.md) now\n\n  - one\n  - two\n`,
    );
    observed.typeFromReplica(TAG, 'z');
    someoneElse(observed);

    observed.editFromReplica('See Guide', (text) => text.delete(4, 'Guide and '.length));

    expect(observed.source()).toContain(`${TAG}z\n\nSee **[Setup](setup.md)** now\n\n`);
  });
});

describe('typing in a table cell during a Markdown edit', () => {
  function pageWith(source: string, blocks: Record<string, string>): Session {
    const change = new Transform(parse(source));
    change.doc.descendants((node, pos) => {
      const inCell = node.type.name === 'paragraph' ? blocks[node.textContent] : undefined;
      if (inCell === undefined) return;
      const start = change.mapping.map(pos);
      change.replaceWith(start, start + node.nodeSize, parse(inCell).content);
    });
    return seeded(change.doc);
  }

  function withBlocks(blocks: string, extra = ''): Session {
    return pageWith(`| Task | Day |\n| --- | --- |\n| Draft | Mon |\n\nLater\n${extra}`, {
      Draft: blocks,
    });
  }

  test('a concurrent edit below the table leaves the next words in the private note', () => {
    const page = withBlocks('Order lunch\n\n%%\nCall Sam\n%%\n');
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(page.doc));
    const note = xmlTextContaining(peer.getXmlFragment('default'), 'Call Sam');
    note.insert(note.length, ' first');

    page.doc.transact(() => replaceRawBody(page.doc, page.drained().replace('Later', 'Today')));
    Y.applyUpdate(page.doc, Y.encodeStateAsUpdate(peer));

    expect(page.drained()).toBe(
      '| Task | Day |\n| --- | --- |\n| Order lunch<br />%% Call Sam first %% | Mon |\n\nToday\n',
    );
  });

  test('the next words are private after clearing a note and an edit below the table', () => {
    const page = withBlocks('%%\nDraft note\n%%\n');
    const note = xmlTextContaining(page.fragment, 'Draft note');
    note.delete(0, note.length);
    const next = page.drained().replace('Later', 'Soon');

    rederive(page, next);
    note.insert(0, 'Revised');

    expect(page.drained()).toBe('| Task | Day |\n| --- | --- |\n|  %% Revised %%| Mon |\n\nSoon\n');
  });

  test('a space already in a note stays there exactly once while the next word arrives', () => {
    const page = withBlocks('%%\nOrder\n%%\n');
    const note = typeAtEnd(page, 'Order', ' ');
    const next = page.drained().replace('Later', 'Soon');

    rederive(page, next);
    note.insert(note.length, 'lunch');

    expect(page.drained()).toBe(
      '| Task | Day |\n| --- | --- |\n| %% Order lunch %% | Mon |\n\nSoon\n',
    );
  });

  test('one replacement across two tables leaves the notes beside it alone', () => {
    const page = withBlocks(
      '%%\nCall Sam\n%%\n',
      '\n| Meal | Day |\n| --- | --- |\n| Lunch | Mon |\n',
    );
    const note = xmlTextContaining(page.fragment, 'Call Sam');
    const next = page.drained().replaceAll('Mon', 'Wed');

    rederive(page, next);
    note.insert(note.length, ' soon');

    expect(page.drained()).toBe(next.replace('Call Sam', 'Call Sam soon'));
  });

  test.each([
    ['two paragraphs', 'Rice\n\nBeans'],
    ['a heading', '## Beans'],
    ['a quote', '> Beans'],
    ['code', '```\nBeans\n```'],
    ['a list', '- Rice\n- Beans'],
    ['a note with two lines', '%%\nRice\nBeans\n%%'],
    ['a list in an HTML comment', '<!--\n- Rice\n- Beans\n-->'],
  ])('keeps typing in %s when the next cell changes', (_, blocks) => {
    const page = withBlocks(`${blocks}\n`);
    const text = xmlTextContaining(page.fragment, 'Beans');
    const next = page.drained().replace('Mon', 'Tue');

    rederive(page, next);
    text.insert(text.length, ' and peas');

    expect(page.drained()).toBe(next.replace('Beans', 'Beans and peas'));
  });

  test.each([
    {
      what: '65 rows are added below',
      change: (page: string) =>
        page.replace('\n\nLater', `${'\n| Buy tea | Tue |'.repeat(65)}\n\nLater`),
    },
    {
      what: '100 rows are added, half of them above',
      change: (page: string) =>
        page
          .replace('| %%', `${'| Buy tea | Tue |\n'.repeat(50)}| %%`)
          .replace('\n\nLater', `${'\n| Buy milk | Tue |'.repeat(50)}\n\nLater`),
    },
    {
      what: 'the next cell changes and another table is added',
      change: (page: string) => `${page.replace('Mon', 'Tue')}\n| Meal |\n| --- |\n| Lunch |\n`,
    },
  ])('keeps typing in a note when $what', ({ change }) => {
    const page = withBlocks('%%\nOrder lunch\n%%\n');
    const text = xmlTextContaining(page.fragment, 'Order lunch');
    const next = change(page.drained());

    rederive(page, next);
    text.insert(text.length, ' early');

    expect(page.drained()).toBe(next.replace('Order lunch', 'Order lunch early'));
  });

  const WHO = '| Who | Status |\n| --- | --- |\n';

  test.each<{
    what: string;
    page: string;
    blocks: string;
    typedIn: [row: number, column: number];
    saves: string;
    becomes: string;
  }>([
    {
      what: 'a row that says the same comes above it',
      page: `${WHO}| Ana | First |\n`,
      blocks: 'Ready\n\nToday\n',
      typedIn: [1, 1],
      saves: `${WHO}| Ben | Ready<br />Today |\n| Ana | Ready<br />Today |\n`,
      becomes: `${WHO}| Ben | Ready<br />Today |\n| Ana | Ready now<br />Today |\n`,
    },
    {
      what: 'a row comes above two that say the same',
      page: `${WHO}| Ana | First |\n| Ben | Ready |\n`,
      blocks: '## Ready\n',
      typedIn: [2, 1],
      saves: `${WHO}| Cy | Waiting |\n| Ana | Ready |\n| Ben | Ready |\n`,
      becomes: `${WHO}| Cy | Waiting |\n| Ana | Ready |\n| Ben | Ready now |\n`,
    },
    {
      what: 'its row changes places with one that says the same',
      page: `${WHO}| Ana | First |\n| Ben | Ready |\n`,
      blocks: '## Ready\n',
      typedIn: [2, 1],
      saves: `${WHO}| Ben | Ready |\n| Ana | Ready |\n`,
      becomes: `${WHO}| Ben | Ready now |\n| Ana | Ready |\n`,
    },
    {
      what: 'a column that says the same comes in front of it',
      page: `${WHO}| Ana | First |\n`,
      blocks: '## Ready\n',
      typedIn: [1, 1],
      saves: '| Who | Stage | Status |\n| --- | --- | --- |\n| Ana | Ready | Ready |\n',
      becomes: '| Who | Stage | Status |\n| --- | --- | --- |\n| Ana | Ready | Ready now |\n',
    },
    {
      what: 'a column comes in front of its row and another row below it',
      page: `${WHO}| Ana | First |\n`,
      blocks: '## Ready\n',
      typedIn: [1, 1],
      saves:
        '| City | Who | Status |\n| --- | --- | --- |\n| Rome | Ana | Ready |\n| Oslo | Ben | Waiting |\n',
      becomes:
        '| City | Who | Status |\n| --- | --- | --- |\n| Rome | Ana | Ready now |\n| Oslo | Ben | Waiting |\n',
    },
    {
      what: 'a table that says the same comes above it',
      page: `${WHO}| Ana | First |\n`,
      blocks: '## Ready\n',
      typedIn: [1, 1],
      saves: `${WHO}| Ben | Ready |\n\nAbove\n\n${WHO}| Ana | Ready |\n`,
      becomes: `${WHO}| Ben | Ready |\n\nAbove\n\n${WHO}| Ana | Ready now |\n`,
    },
    {
      what: 'a table with the same headings comes above it and its own row changes',
      page: `${WHO}| Ana | First |\n`,
      blocks: '## Ready\n',
      typedIn: [1, 1],
      saves: `${WHO}| Ben | Ready |\n\nAbove\n\n${WHO}| Ann | Ready |\n`,
      becomes: `${WHO}| Ben | Ready |\n\nAbove\n\n${WHO}| Ann | Ready |\n`,
    },
    {
      what: 'its words go to somebody else and it says something new',
      page: '| Ana | Ben |\n| --- | --- |\n| First | Pending |\n',
      blocks: '## Ready\n',
      typedIn: [1, 0],
      saves: '| Ana | Ben |\n| --- | --- |\n| Done | Ready |\n',
      becomes: '| Ana | Ben |\n| --- | --- |\n| Done | Ready |\n',
    },
  ])(
    'letters on their way reach their own cell or none when $what',
    ({ page: source, blocks, typedIn: [row, column], saves, becomes }) => {
      const page = pageWith(source, { First: blocks });
      const writer = new Y.Doc();
      Y.applyUpdate(writer, Y.encodeStateAsUpdate(page.doc));
      const cell = tableCellAt(writer.getXmlFragment('default'), row, column);
      assert(cell instanceof Y.XmlElement);
      const [text] = cell.createTreeWalker((node) => node instanceof Y.XmlText);
      assert(text instanceof Y.XmlText);
      text.insert(text.length, ' now');

      page.doc.transact(() => replaceRawBody(page.doc, saves));
      Y.applyUpdate(page.doc, Y.encodeStateAsUpdate(writer));

      expect(page.drained()).toBe(becomes);
    },
  );

  test('a note that ends in a link stays a note when the next cell changes', () => {
    const page = withBlocks('%%\nSee the [plan](plan.md)\n%%\n');

    rederive(page, page.drained().replace('Mon', 'Tue'));

    expect(page.projected().child(0).child(1).child(0).child(0).type.name).toBe('commentBlock');
  });

  test.each([
    {
      merged: 'to the right',
      page: '| Trip | Who | Ana | Ben |\n| --- | --- | --- | --- |\n| Rome |  | Ready<br />Today | First |\n\nLater\n',
      span: { colspan: 2 },
      at: [1, 0],
      covered: [1, 1],
    },
    {
      merged: 'downwards',
      page: '| Label | Ana | Ben |\n| --- | --- | --- |\n| Rent | Open | Open |\n|  | Ready<br />Today | First |\n\nLater\n',
      span: { rowspan: 2 },
      at: [1, 0],
      covered: [2, 0],
    },
  ])(
    'beside cells merged $merged nobody gets the lines of a neighbor who says the same',
    ({ page: source, span, at, covered }) => {
      const page = pageWith(source, { First: 'Ready\n\nToday\n' });
      const label = tableCellAt(page.fragment, at[0], at[1]);
      const row = tablesOf(page.fragment)[0].get(covered[0]);
      assert(label instanceof Y.XmlElement && row instanceof Y.XmlElement);
      page.doc.transact(() => {
        for (const [name, count] of Object.entries(span))
          label.setAttribute(name, count as unknown as string);
        row.delete(covered[1], 1);
      });

      rederive(page, page.drained().replace('Later', 'Soon'));

      const ana = page.projected().child(0).child(covered[0]).children.at(-2);
      expect(ana?.textContent).toBe('ReadyToday');
      expect(ana?.childCount).toBe(1);
    },
  );

  test.each([
    {
      what: 'her row is given to somebody else',
      before: '| Who | Rent |\n| --- | --- |\n| Ana | First |\n',
      after: '| Who | Rent |\n| --- | --- |\n| Ben | - Paid |\n',
    },
    {
      what: 'the headings above two equal tables change places',
      before: '## Ana\n\n| Rent |\n| --- |\n| First |\n\n## Ben\n\n| Rent |\n| --- |\n| Second |\n',
      after: '## Ben\n\n| Rent |\n| --- |\n| - Paid |\n\n## Ana\n\n| Rent |\n| --- |\n| - Paid |\n',
    },
  ])("the box ticked for Ana ticks nobody else's when $what", ({ before, after }) => {
    const page = pageWith(before, { First: '- [x] Paid\n', Second: '- [ ] Paid\n' });
    const ticks = () => JSON.stringify(page.projected()).match(/"checked":true/g) ?? [];
    expect(ticks()).toHaveLength(1);

    rederive(page, after);

    expect(ticks()).toEqual([]);
  });

  const lookOfRow = (page: Session, row: number) =>
    page
      .projected()
      .child(0)
      .child(row)
      .children.map((cell) => cell.child(0).type.name);

  test('a heading, the same word in bold and the same word in a new cell each keep their own look', () => {
    const page = pageWith(
      '| Food | Also | Note | Day |\n| --- | --- | --- | --- |\n| First | **Beans** | Beans | Mon |\n',
      { First: '## Beans\n' },
    );

    rederive(page, page.drained().replace('Mon', 'Beans'));

    expect(lookOfRow(page, 1)).toEqual(['heading', 'paragraph', 'paragraph', 'paragraph']);
  });

  test('two equal lists and a cell with two links stay as they are when a row comes above them', () => {
    const page = pageWith(
      '| Buy | Who | Day |\n| --- | --- | --- |\n| First | Second | Mon |\n| First | | Tue |\n',
      { First: '- Rice\n- Beans\n', Second: '[[Ana]]\n\n[[Ben]]\n' },
    );

    rederive(page, page.drained().replace('| - Rice', '| Tea | | Sun |\n| - Rice'));

    expect([2, 3].map((row) => lookOfRow(page, row))).toEqual([
      ['list', 'paragraph', 'paragraph'],
      ['list', 'paragraph', 'paragraph'],
    ]);
    expect(page.projected().child(0).child(2).child(1).childCount).toBe(2);
  });

  test('a comment on a heading in a cell stays there alone when the next cell gets the same word', () => {
    const page = pageWith('| Plan | Map |\n| --- | --- |\n| First | Pending |\n', {
      First: '## Ready\n',
    });
    const text = xmlTextContaining(page.fragment, 'Ready');
    const threadId = 'thread-1';
    text.format(0, text.length, { [COMMENT_THREAD_MARK_NAME]: { threadId } });

    rederive(page, page.drained().replace('Pending', 'Ready'));

    expect(lookOfRow(page, 1)).toEqual(['heading', 'paragraph']);
    expect(findCommentThreadRanges(page.projected())).toHaveLength(1);
  });

  test('a comment stays on its word when the row changes places with one that says the same', () => {
    const said = 'Ready<br />Call Sam.<br />Call Kim.';
    const page = pageWith(`${WHO}| Dee | ${said} |\n| Bo | First |\n`, {
      First: 'Ready\n\nCall Sam.\n\nCall Kim.\n',
    });
    const [, text] = tablesOf(page.fragment)
      .flatMap((table) => [...table.createTreeWalker((node) => node instanceof Y.XmlText)])
      .filter((node): node is Y.XmlText => node instanceof Y.XmlText)
      .filter((node) => node.toString().includes('Kim'));
    text.format(5, 'Kim'.length, { [COMMENT_THREAD_MARK_NAME]: { threadId: 'thread-1' } });

    rederive(page, `${WHO}| Bo | ${said} |\n| Dee | ${said} |\n`);

    const saved = page.projected();
    const commented = findCommentThreadRanges(saved).map(({ from, to }) => [
      saved.resolve(from).node(2).firstChild?.textContent,
      saved.textBetween(from, to),
    ]);
    expect(commented).toEqual([['Bo', 'Kim']]);
  });

  test.each([
    { commented: ['Ready', 'Today'], where: 'a new row', added: '| Cy | Today |\n' },
    { commented: ['Ready', 'Today'], where: 'a line below the table', added: '\nToday\n' },
    { commented: ['Ana', 'Ready', 'Today'], where: 'a line below the table', added: '\nToday\n' },
  ])(
    'a comment on $commented stays there alone, and typing goes on, when $where says one of them',
    ({ commented, added }) => {
      const page = pageWith(`${WHO}| Ana | First |\n`, { First: 'Ready\n\nToday\n' });
      for (const words of commented) {
        const text = xmlTextContaining(page.fragment, words);
        text.format(0, words.length, { [COMMENT_THREAD_MARK_NAME]: { threadId: 'thread-1' } });
      }
      const typedIn = xmlTextContaining(page.fragment, 'Today');
      const next = `${page.drained()}${added}`;

      rederive(page, next);

      const saved = page.projected();
      const quoted = findCommentThreadRanges(saved).map(({ from, to }) => [
        saved.resolve(from).node(2).firstChild?.textContent,
        saved.textBetween(from, to),
      ]);
      expect(quoted).toEqual(commented.map((words) => ['Ana', words]));
      typedIn.insert(typedIn.length, ' at noon');
      expect(page.drained()).toBe(next.replace('Today', 'Today at noon'));
    },
  );

  test('the next words stay in their line of a cell while someone writes below it in the Markdown view', () => {
    const observed = observedServer('| Task | Day |\n| --- | --- |\n| Rice | Mon |\n\nLater\n');
    onTestFinished(observed.dispose);
    observed.editFromReplica('Rice', ({ parent: line }) => {
      const cell = line?.parent;
      assert(cell instanceof Y.XmlElement);
      const added = new Y.XmlElement('paragraph');
      added.insert(0, [new Y.XmlText('Beans')]);
      cell.insert(1, [added]);
    });
    const writer = new Y.Doc();
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(observed.server));
    const beans = xmlTextContaining(writer.getXmlFragment('default'), 'Beans');
    beans.insert(beans.length, ' and peas');

    const source = observed.server.getText('source');
    observed.server.transact(
      () => source.insert(source.toString().indexOf('Later'), 'Not '),
      'source',
    );
    Y.applyUpdate(observed.server, Y.encodeStateAsUpdate(writer), { source: 'connection' });

    expect(observed.source()).toBe(
      '| Task | Day |\n| --- | --- |\n| Rice<br />Beans and peas | Mon |\n\nNot Later\n',
    );
  });

  test('a new row above a note keeps it until the note itself is replaced', () => {
    const page = withBlocks('%%\nOrder lunch\n%%\n');
    const text = xmlTextContaining(page.fragment, 'Order lunch');
    const next = page.drained().replace('| %%', '| Buy tea | Sun |\n| %%');

    rederive(page, next);
    text.insert(text.length, ' early');

    expect(page.drained()).toBe(next.replace('Order lunch', 'Order lunch early'));
    expectDerivedWins(page, rederive(page, next.replace('%% Order lunch %%', 'Pick up lunch')));
  });

  test('a heading stays until its embedded picture resolves to a different file', () => {
    const page = withBlocks('## Plan ![[map.png]]\n');
    const next = page.drained().replace('Mon', 'Tue');
    rederive(page, next);
    expect(page.projected().child(0).child(1).child(0).child(0).type.name).toBe('heading');

    const moved = parse(next, { resolveEmbed: (name) => `maps/${name}`, sourcePath: 'plan' });
    applyTarget(
      page.doc,
      page.fragment,
      withPreservedFragmentOnlyState(page.fragment, schema, moved, next),
    );

    expect(JSON.stringify(page.projected())).toContain('maps/map.png');
  });

  test('a callout keeps its exact spelling beside a list in another table', () => {
    const table = '| Task | Day |\n| --- | --- |\n| Draft | Wed |';
    const callout = `<Callout type="note">\n\n${table}\n\n</Callout>\n`;
    const page = withBlocks('- Rice\n- Beans\n', `\n${callout}`);
    const written = callout.replace('Draft', '- Rice<br />- Beans');
    const next = `| Task | Day |\n| --- | --- |\n| - Rice<br />- Beans | Mon |\n\nSoon\n\n${written}`;
    const text = xmlTextContaining(page.fragment, 'Beans');

    rederive(page, next);
    text.insert(text.length, ' and peas');

    expect(page.drained()).toBe(next.replace('Beans', 'Beans and peas'));
  });
});

describe('a re-derive keeps column widths on unchanged tables', () => {
  const table = '| Crop | Bed |\n| --- | --- |\n| Peas | East |\n';
  const page = `Garden plans\n\n${table}\nNext week\n`;

  function resized(markdown: string, tableIndex = 0): PMNode {
    const change = new Transform(parse(markdown));
    let index = -1;
    change.doc.descendants((node, pos, parent, column) => {
      if (node.type.name === 'table') index++;
      if (index === tableIndex && parent?.type.name === 'tableRow' && column === 0) {
        change.setNodeAttribute(pos, 'colwidth', [241]);
      }
    });
    expect(change.steps).toHaveLength(2);
    return change.doc;
  }

  test.each([
    ['a word changes above it', page.replace('Garden', 'Planting'), 0],
    ['it moves below another paragraph', `Garden plans\n\nNext week\n\n${table}`, 0],
    ['another table is added above it', `| Tool |\n| --- |\n| Rake |\n\n${page}`, 1],
  ])('when %s, until a cell changes', (_, next, index) => {
    const session = seeded(resized(page));
    expectSerializerInvisible(rederive(session, next));
    expect(session.projected().toJSON()).toEqual(resized(next, index).toJSON());

    expectDerivedWins(session, rederive(session, next.replace('East', 'West')));
  });

  test.each([0, 1])('only on table %i of two identical tables', (index) => {
    const both = `${page}\n${table}`;
    const session = seeded(resized(both, index));
    const next = both.replace('Next', 'Last');
    expectSerializerInvisible(rederive(session, next));
    expect(session.projected().toJSON()).toEqual(resized(next, index).toJSON());
  });

  test.each([
    ['a callout', `<Callout type="note">\n\n${table}\n</Callout>`],
    ['an alert', `> [!tip] Seeds\n> Planned beds\n>\n${table.replaceAll(/^(?=.)/gm, '> ')}`],
    [
      'a section with its title on the first line',
      `<details><summary>Seeds</summary>\n\n${table}\n</details>`,
    ],
  ])('inside %s without rewriting its Markdown', (_where, component) => {
    const source = `${component}\n\nGarden plans\n`;
    const session = seeded(resized(source));
    const next = source.replace('Garden', 'Planting');
    expectSerializerInvisible(rederive(session, next));
    expect(session.projected().toJSON()).toEqual(resized(next).toJSON());
    expect(serialize(session.projected())).toBe(next);
  });

  test('on two tables in a row that each hold a space someone just typed', () => {
    const both = `${page}\n${table.replace('Peas', 'Kale')}`;
    const change = new Transform(resized(both, 0));
    change.doc.descendants((node, pos) => {
      if (node.text === 'East') change.insert(change.mapping.map(pos + 4), schema.text(' '));
    });
    const session = seeded(change.doc);

    rederive(session, both.replace('Next', 'Last'));

    const widths: unknown[] = [];
    session.projected().descendants((node) => {
      if (node.type.name === 'tableRow') widths.push(node.child(0).attrs.colwidth);
    });
    expect(widths).toEqual([[241], [241], null, null]);
  });

  test('with a space someone just typed in it when a line is added above', () => {
    const session = seeded(resized(table));
    const note = typeAtEnd(session, 'East', ' ');

    rederive(session, `Garden plans\n\n${table}`);
    note.insert(note.length, 'side');

    expect(session.drained()).toBe(`Garden plans\n\n${table.replace('East', 'East side')}`);
  });

  test('on the first Markdown edit after inserting a table in the page editor', () => {
    const row = (type: string, text: string) =>
      schema.node('tableRow', null, [
        schema.node(type, { colwidth: [241] }, schema.node('paragraph', null, schema.text(text))),
      ]);
    const inserted = schema.node('table', null, [
      row('tableHeader', 'Crop'),
      row('tableCell', 'Peas'),
    ]);
    const session = seeded(schema.node('doc', null, [parse('Garden plans').child(0), inserted]));
    const next = session.drained().replace('Garden', 'Planting');
    expectSerializerInvisible(rederive(session, next));
    expect(session.projected().toJSON()).toEqual(resized(next).toJSON());
  });
});

describe('a re-derive keeps an empty last cell the page shows and the Markdown leaves out', () => {
  const PAGE = `Notes

| Day | Place | Cost |
| --- | --- | --- |
| Mon | Rome |  |
| Tue | Pisa | 20 |
| Wed |  |  |

| Who | Seat |
| --- | --- |
| Ann |  |
`;
  const SHORT = PAGE.replaceAll(/(?:\| {2})+\|$/gm, '|');
  const cells = (page: PMNode): string[][] => {
    const found: string[][] = [];
    page.descendants((node) => {
      if (node.type.name === 'tableRow') found.push(node.children.map((cell) => cell.textContent));
    });
    return found;
  };
  const DAYS = ['Day', 'Place', 'Cost'];
  const MON = ['Mon', 'Rome', ''];
  const TUE = ['Tue', 'Pisa', '20'];
  const WED = ['Wed', '', ''];
  const SEATS = [
    ['Who', 'Seat'],
    ['Ann', ''],
  ];
  const COPY = '| Who | Seat |\n| --- | --- |\n| Ann |\n';

  test.each([
    {
      change: 'another paragraph changes',
      next: SHORT.replace('Notes', 'Notes!'),
      expected: [DAYS, MON, TUE, WED, ...SEATS],
      row: 1,
    },
    {
      change: 'another cell of the row changes',
      next: SHORT.replace('Rome', 'Siena'),
      expected: [DAYS, ['Mon', 'Siena', ''], TUE, WED, ...SEATS],
      row: 1,
    },
    {
      change: 'a row that starts the same is added above, and gets no empty cell',
      next: SHORT.replace('| Mon |', '| Mon |\n| Mon |'),
      expected: [DAYS, ['Mon'], MON, TUE, WED, ...SEATS],
      row: 2,
    },
    {
      change: 'the row below is deleted',
      next: SHORT.replace('| Tue | Pisa | 20 |\n', ''),
      expected: [DAYS, MON, WED, ...SEATS],
      row: 1,
    },
    {
      change: 'the last row is deleted',
      next: SHORT.replace('| Wed |\n', ''),
      expected: [DAYS, MON, TUE, ...SEATS],
      row: 1,
    },
    {
      change: 'a table is added below',
      next: `${SHORT}\n| A | B |\n| --- | --- |\n| x |\n`,
      expected: [DAYS, MON, TUE, WED, ...SEATS, ['A', 'B'], ['x']],
      row: 1,
    },
  ])('when $change, with the same cell still in place', ({ next, expected, row }) => {
    const session = seeded(PAGE);
    const cell = tableCellAt(session.fragment, 1, 2);
    rederive(session, next);

    expect(cells(session.projected())).toEqual(expected);
    expect(tableCellAt(session.fragment, row, 2)).toBe(cell);
  });

  test.each([
    {
      change: 'a table is added above',
      page: PAGE,
      next: SHORT.replace('Notes\n', 'Notes\n\n| A | B |\n| --- | --- |\n| x |\n'),
      expected: [['A', 'B'], ['x'], DAYS, MON, TUE, WED, ...SEATS],
      table: { before: 1, after: 2 },
    },
    {
      change: 'the table above is deleted',
      page: PAGE,
      next: `Notes\n\n${SHORT.slice(SHORT.indexOf('| Who'))}`,
      expected: SEATS,
      table: { before: 1, after: 0 },
    },
    {
      change: 'another paragraph changes above a copy of the table and the table',
      page: `Notes\n\n${COPY}\nThen\n\n${COPY.replace('| Ann |', '| Ann |  |')}`,
      next: `Notes!\n\n${COPY}\nThen\n\n${COPY}`,
      expected: [['Who', 'Seat'], ['Ann'], ...SEATS],
      table: { before: 1, after: 1 },
    },
    {
      change: 'another paragraph changes above a table in a list',
      page: 'Notes\n\n- Seats\n\n  | Who | Seat |\n  | --- | --- |\n  | Ann |  |\n',
      next: 'Notes!\n\n- Seats\n\n  | Who | Seat |\n  | --- | --- |\n  | Ann |\n',
      expected: SEATS,
      table: { before: 0, after: 0 },
    },
  ])('when $change, with the same cell still in place', ({ page, next, expected, table }) => {
    const session = seeded(page);
    const cell = tableCellAt(session.fragment, 1, 1, table.before);
    expect(cell).toBeInstanceOf(Y.XmlElement);
    rederive(session, next);

    expect(cells(session.projected())).toEqual(expected);
    expect(tableCellAt(session.fragment, 1, 1, table.after)).toBe(cell);
  });

  test.each([
    { change: 'a short row is moved up past it', cost: '20', days: ['Mon', 'Wed', 'Tue'] },
    { change: 'the rows are sorted the other way round', cost: '20', days: ['Wed', 'Tue', 'Mon'] },
    {
      change: 'a short row is moved up past it, and its last cell is written as empty',
      cost: '',
      days: ['Mon', 'Wed', 'Tue'],
    },
  ] as const)('a full row stays the same row when $change', ({ cost, days }) => {
    const rows = [
      ['Mon', '| Mon | Rome |\n'],
      ['Tue', `| Tue | Pisa | ${cost} |\n`],
      ['Wed', '| Wed |\n'],
    ] as const;
    const head = '| Day | Place | Cost |\n| --- | --- | --- |\n';
    const session = seeded(`${head}| Mon | Rome |  |\n${rows[1][1]}| Wed |  |  |\n`);
    const cell = tableCellAt(session.fragment, 2, 2);
    rederive(session, `${head}${days.map((day) => new Map(rows).get(day)).join('')}`);

    expect(cells(session.projected()).map(([day]) => day)).toEqual(['Day', ...days]);
    expect(tableCellAt(session.fragment, 1 + days.indexOf('Tue'), 2)).toBe(cell);
  });

  test('a full table stays the same table when a short one is moved up past it', () => {
    const full = '| Day | Cost |\n| --- | --- |\n| Tue | 20 |\n';
    const seats = (last: string) => `| Who | Seat |\n| --- | --- |\n| Ann |${last}\n`;
    const session = seeded(`${full}\n${seats('  |')}`);
    const cell = tableCellAt(session.fragment, 1, 1);
    rederive(session, `${seats('')}\n${full}`);

    expect(tableCellAt(session.fragment, 1, 1, 1)).toBe(cell);
  });

  test('in a table of forty short rows, when one of them changes', () => {
    const rows = (last: string) =>
      Array.from({ length: 40 }, (_, i) => `| row ${i} |${last}\n`).join('');
    const head = '| Day | Place |\n| --- | --- |\n';
    const session = seeded(`${head}${rows('  |')}`);
    rederive(session, `${head}${rows('')}`.replace('| row 7 |', '| row seven |'));

    expect(cells(session.projected()).filter((row) => row.length === 1)).toEqual([]);
  });

  test.each([
    {
      cell: 'a cell whose words the Markdown took out, nor the empty one behind it',
      page: PAGE.replace('| Tue | Pisa | 20 |', '| Tue | Pisa |  |'),
      next: SHORT.replace('| Tue | Pisa | 20 |', '| Tue |'),
      expected: [DAYS, MON, ['Tue'], WED, ...SEATS],
    },
    {
      cell: 'a column the Markdown took out',
      page: 'Notes\n\n| A | B | C |\n| --- | --- | --- |\n| x | y | z |\n| v |  |  |\n',
      next: 'Notes\n\n| A | B |\n| --- | --- |\n| x | y |\n| v |\n',
      expected: [
        ['A', 'B'],
        ['x', 'y'],
        ['v', ''],
      ],
    },
    {
      cell: 'a cell in a component, whose Markdown would be written anew',
      page: 'Notes\n\n<Callout type="note">\n\n| A | B |\n| --- | --- |\n| x |  |\n\n</Callout>\n',
      next: 'Notes!\n\n<Callout type="note">\n\n| A | B |\n| --- | --- |\n| x |\n\n</Callout>\n',
      expected: [['A', 'B'], ['x']],
    },
  ])('but not $cell', ({ page, next, expected }) => {
    const session = seeded(page);
    rederive(session, next);

    expect(cells(session.projected())).toEqual(expected);
  });
});

test.each([
  ['**', ' ', 'draft'],
  ['*', ' ', 'draft'],
  ['~~', ' ', 'draft'],
  ['**', '：', '日程'],
])('keeps typing inside %s after %j while another paragraph changes', (sign, edge, word) => {
  const session = seeded(`${sign}${word}${sign}text\n\nOpen\n`);
  const line = findXmlTextContaining(session.fragment, word);
  if (!line) throw new Error('missing line');
  const [first] = line.toDelta();
  line.insert(word.length, edge, first.attributes);
  const written = `${sign}${word}${sign}${edge}text\n\nOpen\n`;
  expect(session.drained()).toBe(written);

  const result = rederive(session, written.replace('Open', 'Done'), [line]);
  expect(result.eventsOn(line)).toBe(0);
  expect(session.drained()).toBe(written.replace('Open', 'Done'));

  const edited = rederive(session, `${word}${edge}text\n\nDone\n`);
  expectDerivedWins(session, edited);
});

describe('words being typed in a format at the end of a line', () => {
  const typed = (words: string, format: string) =>
    [words, { [format]: schema.marks[format].create().attrs }] as const;
  const FORMATS = [
    ['strong', '**'],
    ['emphasis', '*'],
    ['strike', '~~'],
  ];

  test.each(FORMATS)('a blank typed first in %s waits for its word', (format, sign) => {
    const session = seeded('Spring\n\nOpen\n');
    const line = xmlTextContaining(session.fragment, 'Spring');
    line.insert(line.length, ...typed(' ', format));

    const result = rederive(session, session.drained().replace('Open', 'Done'), [line]);
    line.insert(line.length, ...typed('rain', format));

    expect(result.eventsOn(line)).toBe(0);
    expect(session.drained()).toBe(`Spring ${sign}rain${sign}\n\nDone\n`);
  });

  test.each([...FORMATS, ['highlight', '==']])(
    'a blank typed behind a word in %s waits for the next one',
    (format, sign) => {
      const session = seeded('Spring\n\nOpen\n');
      const line = xmlTextContaining(session.fragment, 'Spring');
      line.insert(line.length, ' ');
      line.insert(line.length, ...typed('rain ', format));

      const result = rederive(session, session.drained().replace('Open', 'Done'), [line]);
      line.insert(line.length, ...typed('now', format));

      expect(result.eventsOn(line)).toBe(0);
      expect(session.drained()).toBe(`Spring ${sign}rain now${sign}\n\nDone\n`);
    },
  );

  test('a blank typed at the end of a line inside a paragraph waits for its word', () => {
    const session = seeded('Spring\nsummer\n\nOpen\n');
    const line = xmlTextContaining(session.fragment, 'Spring');
    line.insert('Spring'.length, ...typed(' ', 'strong'));

    const result = rederive(session, session.drained().replace('Open', 'Done'), [line]);
    line.insert('Spring '.length, ...typed('rain', 'strong'));

    expect(result.eventsOn(line)).toBe(0);
    expect(session.drained()).toBe('Spring **rain**\nsummer\n\nDone\n');
  });

  test('a blank that the file spells anew is spelled so on the page', () => {
    const session = seeded('Spring\n\nOpen\n');
    const line = xmlTextContaining(session.fragment, 'Spring');
    line.insert(line.length, ...typed(' rain ', 'strong'));
    const respelled = 'Spring **rain&#32;**\n\nOpen\n';

    const edited = rederive(session, respelled);

    expectDerivedWins(session, edited);
    expect(session.drained()).toBe(respelled);
  });
});

const AGENT_WRITES = {
  'changes the page': (doc: Y.Doc, next: string) => composeAndWriteRawBody(doc, next, 'agent'),
  'replaces the page': (doc: Y.Doc, next: string) => replaceRawBody(doc, next),
  'takes back a change': (doc: Y.Doc, next: string) => {
    const source = doc.getText('source');
    const before = source.toString();
    applyFastDiff(source, before, next);
    deriveFragmentFromYtext(doc, undefined, undefined, before);
  },
};

function writeWhileALetterIsOnItsWay(
  page: ObservedServer,
  line: string,
  next: string,
  write = AGENT_WRITES['changes the page'],
): void {
  page.editFromReplica(line, (text) => {
    text.insert(text.length, 's');
    page.server.transact(() => write(page.server, next), AGENT_WRITE_ORIGIN);
  });
}

test.each([
  ['paragraphs', ' #seed', ' \\#seed', 's'],
  ['paragraphs', ' #seed ', ' \\#seed', ' s'],
  ['a list', ' ~20 tulip', ' \\~20 tulip', 's'],
  ['a list', ' https://example.org  ', ' https\\://example.org', '  s'],
  ['a list', ' me@example.org ', ' me@example.org', ' s'],
  ['a table', ' www.example.org', ' www\\.example.org', 's'],
] as const)(
  'a letter stays on the typed line in %s when an agent adds one above, after "%s"',
  (kind, typed, written, ending) => {
    const pageOf = PAGES_OF_LINES[kind];
    const page = observedServer(pageOf(['Garden']));
    onTestFinished(page.dispose);
    page.typeFromReplica('Garden', typed);

    writeWhileALetterIsOnItsWay(page, 'Garden', pageOf(['Plant bulbs', `Garden${written}`]));

    expect(page.source()).toBe(pageOf(['Plant bulbs', `Garden${written}${ending}`]));
  },
);

test.each(['changes the page', 'replaces the page', 'takes back a change'] as const)(
  'a letter stays on the typed line when an agent %s and a line comes in above',
  (way) => {
    const page = observedServer('Garden\n');
    onTestFinished(page.dispose);
    page.typeFromReplica('Garden', ' #seed');

    writeWhileALetterIsOnItsWay(page, 'Garden', 'Shed\n\nGarden \\#seed\n', AGENT_WRITES[way]);

    expect(page.source()).toBe('Shed\n\nGarden \\#seeds\n');
  },
);

test.each([
  [' #seed', ' \\#seed', ' \\#seeds'],
  [' ~20', ' ~20', ' \\~20s'],
])(
  'a letter stays on the line with "%s", and a comment on its words, when an agent adds a line above and writes "%s"',
  (typed, written, becomes) => {
    const page = observedServer('Garden\n');
    onTestFinished(page.dispose);
    const fragment = page.server.getXmlFragment('default');
    const comment = schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId: 'thread-1' });
    const live = yXmlFragmentToProseMirrorRootNode(fragment, schema);
    applyTarget(page.server, fragment, new Transform(live).addMark(1, 5, comment).doc);
    page.typeFromReplica('Garden', typed);

    writeWhileALetterIsOnItsWay(page, 'Garden', `Shed\n\nGarden${written}\n`);

    expect(page.source()).toBe(`Shed\n\nGarden${becomes}\n`);
    const commented = yXmlFragmentToProseMirrorRootNode(fragment, schema);
    const { from, to } = findCommentThreadRange(commented, 'thread-1') ?? { from: 0, to: 0 };
    expect(commented.textBetween(from, to)).toBe('Gard');
  },
);

test.each([
  {
    agent: 'writes the typed words under another heading',
    page: '## Train\n\nAsk Mia\n\n## Bus\n\nPlan\n',
    typed: ['Plan', ' ~20'],
    next: '## Train\n\nPlan \\~20\n\n## Bus\n\nOld plan \\~20\n',
    letterIn: 'Plan',
    becomes: '## Train\n\nPlan \\~20\n\n## Bus\n\nOld plan \\~20s\n',
  },
  {
    agent: 'moves the typed line above a heading and adds lines under it',
    page: '## Bus\n\nPlan\n',
    typed: ['Plan', ' ~20'],
    next: 'Plan \\~20\n\n## Bus\n\nAsk Mia\n\nAsk Jo\n',
    letterIn: 'Bus',
    becomes: 'Plan \\~20\n\n## Buss\n\nAsk Mia\n\nAsk Jo\n',
  },
  {
    agent: 'writes the typed words above a picture, with a line more',
    page: `Ask Mia\n\n${RESIZED_PICTURE}\n\nPlan\n`,
    typed: ['Plan', ' ~20'],
    next: `Plan \\~20\n\nAsk Jo\n\n${RESIZED_PICTURE}\n\nOld plan \\~20\n`,
    letterIn: 'Plan',
    becomes: `Plan \\~20\n\nAsk Jo\n\n${RESIZED_PICTURE}\n\nOld plan \\~20s\n`,
  },
  {
    agent: 'gives the next line the typed words and the typed line others',
    page: '- Plan\n- Ask Mia\n',
    typed: ['Plan', ' ~20'],
    next: '- Old plan \\~20\n- Plan \\~20\n',
    letterIn: 'Plan',
    becomes: '- Old plan \\~20s\n- Plan \\~20\n',
  },
  {
    agent: 'swaps the lines above and below',
    page: 'Fence\n\nCall Jo\n\nGarden\n',
    typed: ['Garden', ' #seed'],
    next: 'Garden \\#seed\n\nCall Jo\n\nFence\n',
    letterIn: 'Call Jo',
    becomes: 'Garden \\#seed\n\nCall Jos\n\nFence\n',
  },
  {
    agent: 'ticks the typed task and adds it anew',
    page: '- [ ] Stock\n- [ ] Report\n',
    typed: ['Stock', ' #daily'],
    next: '- [x] Stock \\#daily\n- [ ] Stock \\#daily\n- [ ] Report\n',
    letterIn: 'Stock',
    becomes: '- [x] Stock \\#dailys\n- [ ] Stock \\#daily\n- [ ] Report\n',
  },
  {
    agent: 'adds a line above and rewords the one beside it',
    page: 'Ask Mia\n\nGarden\n',
    typed: ['Garden', ' #seed'],
    next: 'Ask Mia and Jo\n\nPlant bulbs\n\nGarden \\#seed\n',
    letterIn: 'Garden',
    becomes: 'Ask Mia and Jo\n\nPlant bulbs\n\nGarden \\#seeds\n',
  },
])(
  'a letter stays in "$letterIn" when an agent $agent',
  ({ page: seed, typed: [line, words], next, letterIn, becomes }) => {
    const page = observedServer(seed);
    onTestFinished(page.dispose);
    page.typeFromReplica(line, words);

    writeWhileALetterIsOnItsWay(page, letterIn, next);

    expect(page.source()).toBe(becomes);
  },
);

test('a letter stays on its line when an agent takes out one of two equal lines above', () => {
  const page = observedServer('Garden\n\nGarden \\#seed\n\nShed\n');
  onTestFinished(page.dispose);
  page.typeFromReplica('Garden', ' #seed');
  page.typeFromReplica('Shed', ' #tool');

  writeWhileALetterIsOnItsWay(page, 'Shed', 'Garden \\#seed\n\nShed \\#tool\n');

  expect(page.source()).toBe('Garden \\#seed\n\nShed \\#tools\n');
});

test('a letter stays on its line when signs were typed in two lists and an agent adds a line to the first', () => {
  const page = observedServer('- Garden\n\nSaturday\n\n- Shed\n');
  onTestFinished(page.dispose);
  page.typeFromReplica('Garden', ' #seed');
  page.typeFromReplica('Shed', ' #tool');
  const rest = '\n\nSaturday\n\n- Shed \\#tool\n';

  writeWhileALetterIsOnItsWay(page, 'Garden', `- Plant bulbs\n- Garden \\#seed${rest}`);

  expect(page.source()).toBe(`- Plant bulbs\n- Garden \\#seeds${rest}`);
});

test.each([
  {
    agent: 'puts a heading before the last one',
    page: '- Soil\n- Pot\n- Seeds\n- Water\n- Fence\n',
    next: '- Soil \\~20\n- Pot\n- Seeds\n- Water\n\n## Later\n\n- Fence \\~45\n',
  },
  {
    agent: 'takes out the line between their lists',
    page: '- Soil\n- Pot\n- Seeds\n\nLater\n\n- Fence\n',
    next: '- Soil \\~20\n- Pot\n- Seeds\n\n- Fence \\~45\n',
  },
])(
  'a letter stays in a plain item between two typed ones when an agent $agent',
  ({ page: seed, next }) => {
    const page = observedServer(seed);
    onTestFinished(page.dispose);
    page.typeFromReplica('Soil', ' ~20');
    page.typeFromReplica('Fence', ' ~45');

    writeWhileALetterIsOnItsWay(page, 'Pot', next);

    expect(page.source()).toBe(next.replace('Pot', 'Pots'));
  },
);

const LINES_ALIKE = '- Garden ~20\n- Shed\n- Garden ~20\n';
const FIRST_CHANGED_AND_ADDED = '- Garden ~25\n- Garden \\~20\n- Shed\n- Garden ~20\n';

test.each([
  ['paragraphs', ' ~20', 's'],
  ['paragraphs', ' ~20 ', ' s'],
  ['a list', ' ~20', 's'],
  ['a list', ' ~20 ', ' s'],
  ['a table', ' ~20', 's'],
] as const)(
  'a letter stays on the typed line in %s when an agent adds one above and writes "%s" as it was typed',
  (kind, typed, ending) => {
    const pageOf = PAGES_OF_LINES[kind];
    const page = observedServer(pageOf(['Garden']));
    onTestFinished(page.dispose);
    page.typeFromReplica('Garden', typed);

    writeWhileALetterIsOnItsWay(page, 'Garden', pageOf(['Plant bulbs', 'Garden ~20']));

    expect(page.source()).toBe(pageOf(['Plant bulbs', `Garden \\~20${ending}`]));
  },
);

test('a line that the page spells otherwise than it would be printed is matched by its place', () => {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  doc.transact(() => composeAndWriteRawBody(doc, LINES_ALIKE, 'agent'));
  const first = findXmlTextContaining(fragment, 'Garden');
  if (!first) throw new Error('missing line');
  first.format(0, first.length, { sourceLiteral: null });
  const caret = Y.createRelativePositionFromTypeIndex(first, 0);

  doc.transact(() => composeAndWriteRawBody(doc, FIRST_CHANGED_AND_ADDED, 'agent'));

  const line = Y.createAbsolutePositionFromRelativePosition(caret, doc)?.type;
  expect(line instanceof Y.XmlText && line.toDelta()).toMatchObject([
    { insert: expect.stringContaining('25') },
  ]);
});
