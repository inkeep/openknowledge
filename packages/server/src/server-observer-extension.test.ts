import { Document, Hocuspocus } from '@hocuspocus/server';
import {
  applyFastDiff,
  COMMENT_THREAD_MARK_NAME,
  findCommentThreadRangesByThread,
  LINEAGE_DOC_ID_KEY,
  LINEAGE_EPOCH_KEY,
  structuralDivergence,
} from '@inkeep/openknowledge-core';
import { parsedBodyOf } from '@inkeep/openknowledge-core/bridge/doc-boundary-space';
import type { JSONContent } from '@tiptap/core';
import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import { withDerivedFragment } from './bash/commit-staged.ts';
import {
  composeAndWriteRawBody,
  deriveFragmentFromYtext,
  replaceRawBody,
} from './bridge-intake.ts';
import { EMPTY_FRAGMENT_SEED_ORIGIN } from './empty-fragment-seed-origin.ts';
import { withoutEscapeMarks } from './escape-marks.ts';
import {
  findXmlTextContaining,
  plainTextsContaining,
  xmlTextContaining,
} from './fragment-text.test-helper.ts';
import { linesOf } from './line-forms.ts';
import { blockId } from './line-rows.ts';
import { mdManager, mdManagerOfEarlierVersion, schema, structureMdManager } from './md-manager.ts';
import { getMetrics } from './metrics.ts';
import {
  createParseEquivalenceMemo,
  type ParseEquivalenceVerdictStore,
} from './parse-equivalence-memo.ts';
import {
  createServerObserverExtension,
  keepStoredPage,
  readBridgeAttachCheck,
  readBridgeAttachment,
  readBridgeParseEquivalence,
  reattachBridgeObservers,
  type ServerObserverExtensionOptions,
} from './server-observer-extension.ts';
import {
  OBSERVER_SYNC_ORIGIN,
  settlePendingFragmentForPublication,
  setupServerObservers,
} from './server-observers.ts';
import { StageDocument } from './stage-document.ts';
import type { TextAuthorship } from './storage/providers.ts';
import { withWaitingSpelling } from './waiting-spelling.ts';
import { afterTextEvent, wholeHands, wholeText, writtenByOthers } from './written-text.ts';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function load(
  source: string,
  renderedSource: string,
  name = 'notes',
  markdown: typeof mdManager = mdManager,
  extension: Partial<ServerObserverExtensionOptions> = {},
  seeded: (document: Y.Doc) => void = () => {},
) {
  const updates: unknown[] = [];
  const hocuspocus = new Hocuspocus({
    quiet: true,
    extensions: [
      {
        async onLoadDocument({ document }) {
          document.transact(() => {
            composeAndWriteRawBody(document, renderedSource, 'agent');
            applyFastDiff(document.getText('source'), renderedSource, source);
          });
          document.on('update', (_update: Uint8Array, origin: unknown) => updates.push(origin));
          seeded(document);
        },
      },
      createServerObserverExtension({ mdManager: markdown, schema, ...extension }),
    ],
  });
  cleanups.push(() =>
    Promise.all(
      [...hocuspocus.documents.values()].map((document) => hocuspocus.unloadDocument(document)),
    ),
  );
  const connection = await hocuspocus.openDirectConnection(name);
  cleanups.push(() => connection.disconnect());
  const { document } = connection;
  assert(document);
  return { document, updates, hocuspocus };
}

function rendered(document: Y.Doc): string {
  return mdManager.serialize(
    yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema).toJSON(),
  );
}

test('a page that nobody has opened yet reads its text once to build its rich text', async () => {
  const source = `---\ntitle: Notes\n---\n\n# Notes\n\n${'- *item* with `code`\n'.repeat(50)}`;
  const reads = vi.spyOn(mdManager, 'parseWithFallback');
  onTestFinished(() => reads.mockRestore());
  const { document } = await load(source, '');
  expect(reads.mock.calls.filter(([markdown]) => markdown.includes('# Notes'))).toHaveLength(1);
  expect(rendered(document)).toBe(source.replace(/^---.*?---\n\n/s, ''));
  expect(document.getText('source').toString()).toBe(source);
  expect(readBridgeAttachCheck(document)).toBe('rebuilt');
});

test.each([
  ['only a comment', '<!-- note -->\n'],
  ['only a link definition', '[a]: https://example.com\n'],
  ['only properties', '---\ntitle: Notes\n---\n'],
  ['only blank lines', '\n\n\n'],
  ['only a hard space', '&nbsp;\n'],
])('a page never opened with %s keeps its bytes and settles', async (_, source) => {
  const { document } = await load(source, '');
  expect(document.getText('source').toString()).toBe(source);
  expect(readBridgeAttachment(document)).toBe('attached');
  document.getText('source').insert(source.length, '\nTyped\n');
  expect(rendered(document)).toContain('Typed');
  expect(document.getText('source').toString()).toBe(`${source}\nTyped\n`);
});

test('a page opens joined to its text after an open that was refused and could not be cleaned up', async () => {
  const failures = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => failures.mockRestore());
  let isFirstOpen = true;
  const hocuspocus = new Hocuspocus({
    quiet: true,
    extensions: [
      {
        async onLoadDocument({ document }) {
          document.transact(() => composeAndWriteRawBody(document, '# Notes\n', 'agent'));
        },
      },
      createServerObserverExtension({ mdManager, schema }),
      {
        async afterLoadDocument() {
          if (isFirstOpen) throw new Error('refused');
        },
        async beforeUnloadDocument() {
          if (isFirstOpen) throw new Error('busy');
        },
      },
    ],
  });
  await expect(hocuspocus.openDirectConnection('notes')).rejects.toThrow('cleanup failed');
  isFirstOpen = false;

  const connection = await hocuspocus.openDirectConnection('notes');
  cleanups.push(() => connection.disconnect());
  const { document } = connection;
  assert(document);
  document.getText('source').insert(0, '# Typed\n\n');

  expect(rendered(document)).toBe('# Typed\n\n# Notes\n');
});

test('attach derives a stale fragment while preserving exact source and frontmatter bytes', async () => {
  const source = '---\r\ntitle: Notes\r\n---\r\n\n# Current\n\nBody  \n';
  const { document, updates } = await load(source, '# Previous\n');
  expect(document.getText('source').toString()).toBe(source);
  expect(rendered(document)).toContain('# Current');
  expect(rendered(document)).not.toContain('Previous');
  expect(updates).toEqual([OBSERVER_SYNC_ORIGIN]);
});

test.each([
  ['empty source', '', 'Old body\n'],
  ['text-only stored state', 'New body\n', ''],
])('attach repairs %s', async (_label, source, previous) => {
  const { document, updates } = await load(source, previous);
  expect(document.getText('source').toString()).toBe(source);
  expect(rendered(document).trim()).toBe(source.trim());
  expect(updates).toEqual([OBSERVER_SYNC_ORIGIN]);
});

function blockNames(document: Y.Doc): string[] {
  return document
    .getXmlFragment('default')
    .toArray()
    .map((node) => (node instanceof Y.XmlElement ? node.nodeName : 'text'));
}

test.each([
  ['a self-closing unknown component', '<UnknownWidget foo="bar" />\n'],
  ['an unknown component with a body', '<UnknownWidget>\n\nBody.\n\n</UnknownWidget>\n'],
  ['a flow expression', '{/* a note */}\n'],
])(
  'attach turns a stored structural block for %s into one source block with the same bytes',
  async (_label, source) => {
    const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
      writeStructuralFragment(stored, source);
      expect(blockNames(stored)).toEqual(['jsxComponent']);
    });
    expect(blockNames(document)).toEqual(['rawMdxFallback']);
    expect(document.getText('source').toString()).toBe(source);
    expect(rendered(document)).toBe(source);
  },
);

function writeStructuralFragment(stored: Y.Doc, source: string) {
  updateYFragment(
    stored,
    stored.getXmlFragment('default'),
    schema.nodeFromJSON(structureMdManager.parse(source)),
    { mapping: new Map(), isOMark: new Map() },
  );
}

function firstElementNamed(document: Y.Doc, name: string): Y.XmlElement {
  const found = document
    .getXmlFragment('default')
    .createTreeWalker((node) => node instanceof Y.XmlElement && node.nodeName === name)
    .next().value;
  if (!(found instanceof Y.XmlElement)) throw new Error(`no ${name} in the fragment`);
  return found;
}

test('an edit beside a block with an older stored reading keeps the bytes of that block', async () => {
  const source = '| Plan %%**ask** Ana%% | now %%later%% on\n\nEnd.\n';
  const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
    const text = (value: string, ...marks: string[]) => ({
      type: 'text',
      text: value,
      marks: marks.map((type) => ({ type })),
    });
    const line = [text('| Plan %%'), text('ask', 'strong'), text(' Ana%% | now %%later%% on')];
    const older = [line, [text('End.')]].map((content) => ({ type: 'paragraph', content }));
    writeFragment(stored, schema.nodeFromJSON({ type: 'doc', content: older }));
  });
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  document.transact(
    () => xmlTextContaining(document.getXmlFragment('default'), 'End.').insert(4, ' Done.'),
    'someone',
  );
  expect(document.getText('source').toString()).toBe(source.replace('End.', 'End. Done.'));
});

function* pagesOneLetterAway(page: PmNode): Generator<PmNode> {
  const places: number[] = [];
  page.descendants((node, pos) => {
    if (node.isText) places.push(...Array.from(node.text ?? '', (_letter, index) => pos + index));
  });
  for (const place of places) {
    yield new Transform(page).delete(place, place + 1).doc;
    yield new Transform(page).insert(place, schema.text('k', page.resolve(place).marks())).doc;
  }
}

const LINES_SPELLED_ANOTHER_WAY = [
  'one **==two==** three',
  'one *==two==* three',
  'one ~~==two==~~ three',
  'one <mark>two</mark> three',
  'one <mark style="background-color: #edb850">two</mark> three',
  'one [<u>two</u>](https://a.example/) three',
  'one [==two==](https://a.example/) three',
  'one <u>==two==</u> three',
];

const FORMATS_ACROSS_NOTE_MARKS = [
  'See %%ask **Ana%%** **%%not** yet%% today.',
  'See %%ask [Ana%%](https://example.com/) today and *more %%not* yet%% done.',
  'See **%%ask** Ana%% today.',
  'See <!--ask **Ana-->** today.',
  '%%ask **Ana%%**',
];

function withoutDevelopmentChecks() {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('OK_BRIDGE_THROW_ON_VIOLATION', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

const pageOf = (document: Y.Doc): PmNode =>
  yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema);

function save(document: Y.Doc, page: PmNode): string {
  document.transact(() => writeFragment(document, page), 'someone');
  return document.getText('source').toString();
}

function isReadAs(markdown: string, page: PmNode): boolean {
  const isSpelling = (name: string) => name.startsWith('source') || name === 'position';
  return !structuralDivergence(mdManager.parse(markdown), page.toJSON(), isSpelling);
}

const ONE_MORE_PARAGRAPH = '\n\nBelow **==it==** here.\n';

describe.each([
  ['a page of one line', (source: string) => source, '\n'],
  ['a page with more', (source: string) => source, ONE_MORE_PARAGRAPH],
  ['a file that changed while closed', () => 'An older page.\n', ONE_MORE_PARAGRAPH],
])('in %s', (_what, storedFor, below) => {
  test.each([...LINES_SPELLED_ANOTHER_WAY, ...FORMATS_ACROSS_NOTE_MARKS])(
    'the first letter typed or taken out anywhere in `%s`, and taken back, is saved as it reads on the page',
    async (line) => {
      withoutDevelopmentChecks();
      const source = `${line}${below}`;
      const page = schema.nodeFromJSON(mdManager.parse(source));
      const lineOf = new Transform(page).delete(page.child(0).nodeSize, page.content.size).doc;
      const wrong: string[] = [];
      for (const edited of pagesOneLetterAway(lineOf)) {
        const { document } = await load(source, storedFor(source));
        const next = page.copy(page.content.replaceChild(0, edited.child(0)));
        const saved = save(document, next);
        const undone = save(document, page);
        if (!isReadAs(saved, next) || !saved.endsWith(below)) wrong.push(saved);
        if (!isReadAs(undone, page)) wrong.push(undone);
      }
      expect(wrong).toEqual([]);
    },
  );
});

test('a letter taken out of a comment that ends in a link, and typed again, leaves the comment whole', async () => {
  const source = 'See <!-- ask [Ana -->](https://example.com/) today.\n';
  const { document } = await load(source, source);
  const page = yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema);
  let at = 0;
  page.descendants((node, pos) => {
    if (node.text?.startsWith('Ana')) at = pos;
  });
  const saved = [new Transform(page).delete(at, at + 1).doc, page].map((next) =>
    save(document, next),
  );
  expect(saved).toEqual([
    'See <!-- ask [na](https://example.com/) --> today.\n',
    'See <!-- ask [Ana](https://example.com/) --> today.\n',
  ]);
});

const COLORED = '<mark style="background: #efca44">cot</mark>';

test.each([
  ['a coloured highlight', `- The ${COLORED} is clear.\n`, ''],
  [
    'a coloured highlight above an item with a coded space',
    `- The ${COLORED} is clear.\n`,
    '- **Read the&#x20;**rules.\n',
  ],
  [
    'a coloured highlight above a paragraph with a coded space',
    `- The ${COLORED} is clear.\n`,
    '\n**Read the&#x20;**rules.\n',
  ],
  [
    'a coloured highlight in a line with a coded space',
    `- The ${COLORED} is **quite&#x20;**clear.\n`,
    '',
  ],
])(
  'the first letters typed inside %s stay on the page and in the file',
  async (_where, line, below) => {
    withoutDevelopmentChecks();
    const source = line + below;
    const { document } = await load(source, source);
    const text = xmlTextContaining(document.getXmlFragment('default'), 'cot');
    document.transact(() => text.insert('The co'.length, 'a'), 'someone');
    document.transact(() => text.insert('The coa'.length, 's'), 'someone');
    expect.soft(pageOf(document).textContent).toContain('The coast is');
    expect(document.getText('source').toString()).toBe(source.replace('cot', 'coast'));
  },
);

test.each(['&#x20;', '&#32;'])(
  'a space that the file spells %s stays so when somebody types in its line',
  async (space) => {
    const source = `**two${space}**end\n`;
    const { document } = await load(source, source);
    const line = xmlTextContaining(document.getXmlFragment('default'), 'end');
    document.transact(() => line.insert('two end'.length, 's'), 'someone');
    expect(document.getText('source').toString()).toBe(source.replace('end', 'ends'));
  },
);

test('a word taken back in the Markdown stays back when somebody types in a coloured highlight', async () => {
  withoutDevelopmentChecks();
  const source =
    'The <mark style="background: #efca44">cot</mark> is clear.\n\nThe <mark class="blue">hat</mark> is dry.\n';
  const { document } = await load(source, source);
  const text = document.getText('source');
  const line = xmlTextContaining(document.getXmlFragment('default'), 'cot');
  document.transact(() => text.insert(source.indexOf('at</mark>'), 'e'), 'colleague');
  document.transact(() => line.insert('The co'.length, 'a'), 'someone');
  document.transact(() => text.delete(text.toString().indexOf('eat</mark>'), 1), 'colleague');
  expect.soft(pageOf(document).lastChild?.textContent).toBe('The hat is dry.');
  document.transact(() => line.insert('The coat is clear.'.length, '!'), 'someone');
  expect(text.toString()).toBe(source.replace('cot', 'coat').replace('clear.', 'clear.!'));
});

test.each([
  [
    'a replaced word',
    'The <mark class="a">red</mark> one.',
    'red',
    'urgent',
    'The <mark class="a">urgent</mark> one.',
  ],
  ['a deleted word', '<mark class="a">red</mark>', 'red', '', ''],
  ['a deleted word behind a quoted sign', '<mark title="a > b">red</mark>', 'red', '', ''],
])('the first edit in a coloured highlight keeps %s', async (_what, line, from, to, saved) => {
  withoutDevelopmentChecks();
  const source = `Above.\n\n${line}\n\nBelow.\n`;
  const { document } = await load(source, source);
  const page = pageOf(document);
  const { from: start, to: end } = rangeOf(page, from);
  const marks = page.resolve(start + 1).marks();
  const edited = new Transform(page).replaceWith(start, end, to ? schema.text(to, marks) : []).doc;
  expect(save(document, edited)).toBe(source.replace(line, saved).replace('\n\n\n\n', '\n\n\n'));
  expect(pageOf(document).eq(edited)).toBe(true);
});

test.each([
  ['removing', [0, 2], 'Above.\n\nBelow.\n'],
  ['moving', [0, 2, 1], 'Above.\n\nBelow.\n\nThe red one.\n'],
])('%s a paragraph with a coloured highlight can be the first edit', async (_what, kept, words) => {
  withoutDevelopmentChecks();
  const source = 'Above.\n\nThe <mark class="a">red</mark> one.\n\nBelow.\n';
  const { document } = await load(source, source);
  const page = pageOf(document);
  const edited = page.copy(Fragment.from(kept.map((at) => page.child(at))));
  expect(save(document, edited).replace(/<\/?mark[^>]*>|==/g, '')).toBe(words);
  expect(pageOf(document).eq(edited)).toBe(true);
});

test.each([
  ['a quote', '> ', '> '],
  ['a list item', '- ', '  '],
])(
  'the first line of %s with the last coloured highlight of the page stays deleted, and Undo brings it back once',
  async (_what, sign, indent) => {
    withoutDevelopmentChecks();
    const rest = `and the rest\n\nBelow.\n`;
    const source = `${sign}Pack <mark class="a">the tent</mark>\n${indent}${rest}`;
    const { document } = await load(source, source);
    const below = xmlTextContaining(document.getXmlFragment('default'), 'Below.');
    document.transact(() => below.insert('Below.'.length, '!'), 'someone');
    const text = document.getText('source');
    expect(text.toString()).toBe(source.replace('Below.', 'Below.!'));
    const history = new Y.UndoManager(document.getXmlFragment('default'), {
      trackedOrigins: new Set(['someone']),
    });
    const page = pageOf(document);
    const { from } = rangeOf(page, 'Pack ');
    const edited = new Transform(page).delete(from, from + 'Pack the tent'.length).doc;
    const later = rest.replace('Below.', 'Below.!');

    expect(save(document, edited)).toBe(`${sign}${later}`);
    expect(pageOf(document).eq(edited)).toBe(true);
    history.undo();
    expect(text.toString()).toBe(`${sign}Pack ==the tent==\n${indent}${later}`);
    expect(pageOf(document).eq(page)).toBe(true);
  },
);

const BLUE = '<mark class="blue">blue</mark>';

test.each([
  ['a word below them', 'Next.', 'Next!'],
  ['the label of a wiki link below them', '[[Page|old]]', '[[Page|new]]'],
  ['the highlight before another one', `<mark class="red">red</mark> ${BLUE}`, BLUE],
])(
  'coloured highlights stay as written when an edit after a write by an agent changes %s',
  async (_what, from, to) => {
    withoutDevelopmentChecks();
    const source = `A <mark class="a">tea</mark><mark title="Due">cake</mark>.\n\n${from}\n`;
    const { document } = await load('Older.\n', 'Older.\n');
    document.transact(() => composeAndWriteRawBody(document, source, 'agent'), AGENT_WRITE_ORIGIN);
    const edited = source.replace(from, to);
    expect(save(document, schema.nodeFromJSON(mdManager.parse(edited)))).toBe(edited);
  },
);

test.each([
  [
    'words below a coloured highlight',
    '<mark title="Due">May</mark>\n\n',
    '- Order 1 crate of **paper**\n',
    '- Order 1 crate of **ink**\n',
  ],
  [
    'highlight title',
    '',
    '- <mark title="Ana">Monday</mark> at 1 am\n',
    '- <mark title="Ben">Monday</mark> at 1 pm\n',
  ],
])(
  'deleting an item leaves a similar one its %s while a colleague types there',
  async (_what, above, deleted, similar) => {
    withoutDevelopmentChecks();
    const source = above + deleted + similar;
    const { document } = await load('Older.\n', 'Older.\n');
    document.transact(() => composeAndWriteRawBody(document, source, 'agent'), AGENT_WRITE_ORIGIN);
    const colleague = new Y.Doc();
    Y.applyUpdate(colleague, Y.encodeStateAsUpdate(document));
    colleague.getText('source').insert(source.lastIndexOf('1') + 1, '0');
    const page = pageOf(document);
    const inItem = page.resolve(rangeOf(page, '1').from);
    save(document, new Transform(page).delete(inItem.before(-1), inItem.after(-1)).doc);
    Y.applyUpdate(document, Y.encodeStateAsUpdate(colleague), 'colleague');
    expect(document.getText('source').toString()).toBe(above + similar.replace('1', '10'));
  },
);

test.each([
  ['a colour', 'one two\nRead <mark style="background: #fc0">later</mark> here\n'],
  ['a highlight title', '- one\n- Read <mark title="Due">later</mark> here\n'],
  ['a highlight that would end in three signs', 'one <mark>x=</mark> three\n'],
])('the first edit in a block keeps %s, which our spelling loses', async (_what, block) => {
  withoutDevelopmentChecks();
  const source = block.trimEnd() + ONE_MORE_PARAGRAPH;
  const { document } = await load(source, source);
  const line = xmlTextContaining(document.getXmlFragment('default'), 'one');
  document.transact(() => line.insert('one'.length, 's'), 'someone');
  expect(document.getText('source').toString()).toBe(source.replace('one', 'ones'));
});

test.each([
  ['a sign that gets a backslash', 'About ~50 more.', (page: PmNode) => page],
  ['a comment', 'Read this.', (page: PmNode) => withThread(page, 'this', 'thread-1')],
  ['a space at its end', 'More.', (page: PmNode) => withSpaceAtEnd(page)],
  ['a closing tag without its start', '</Callout>', (page: PmNode) => page],
])(
  'the first edit is saved as it reads on the page when the block below holds %s',
  async (_what, below, asStored) => {
    withoutDevelopmentChecks();
    const source = `one <mark>two</mark> three\n\n${below}\n`;
    const page = asStored(schema.nodeFromJSON(mdManager.parseWithFallback(source)));
    const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
      writeFragment(stored, page);
    });
    expect(pageOf(document).eq(page)).toBe(true);
    const line = xmlTextContaining(document.getXmlFragment('default'), 'two');
    document.transact(() => line.insert('one tw'.length, 'k'), 'someone');
    const saved = document.getText('source').toString();
    expect(saved).toBe(source.replace('<mark>two</mark>', '==twko=='));
  },
);

test('attach upgrades a stored unknown component and leaves the other blocks and their attributes as they were', async () => {
  const source = 'Intro.\n\n<UnknownWidget foo="bar" />\n\n| a | b |\n| - | - |\n| c | d |\n';
  let storedParagraph: Y.XmlElement | undefined;
  const { document, updates } = await load(source, source, 'notes', mdManager, {}, (stored) => {
    writeStructuralFragment(stored, source);
    firstElementNamed(stored, 'tableCell').setAttribute('colwidth', [120] as unknown as string);
    storedParagraph = firstElementNamed(stored, 'paragraph');
  });
  expect(blockNames(document)).toEqual(['paragraph', 'rawMdxFallback', 'table']);
  expect(firstElementNamed(document, 'paragraph')).toBe(storedParagraph);
  expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
  expect(updates.filter((origin) => origin === OBSERVER_SYNC_ORIGIN)).toHaveLength(1);
});

function writeFragment(stored: Y.Doc, node: PmNode) {
  updateYFragment(stored, stored.getXmlFragment('default'), node, {
    mapping: new Map(),
    isOMark: new Map(),
  });
}

test('attach keeps a source block between two stored unknown components with the same bytes at its place', async () => {
  const source = '<UnknownWidget />\n\n<UnknownWidget />\n\n<UnknownWidget />\n';
  let storedMiddle: unknown;
  const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
    const structural = schema.nodeFromJSON(structureMdManager.parse(source));
    const current = schema.nodeFromJSON(mdManager.parse(source));
    writeFragment(
      stored,
      schema.node('doc', null, [structural.child(0), current.child(1), structural.child(2)]),
    );
    expect(blockNames(stored)).toEqual(['jsxComponent', 'rawMdxFallback', 'jsxComponent']);
    storedMiddle = stored.getXmlFragment('default').get(1);
  });
  expect(blockNames(document)).toEqual(['rawMdxFallback', 'rawMdxFallback', 'rawMdxFallback']);
  expect(document.getXmlFragment('default').get(1)).toBe(storedMiddle);
  expect(rendered(document)).toBe(source);
});

test('attach takes the bytes of an unknown component from the source when the stored block is older', async () => {
  const older = '<UnknownWidget>\n\n**`code`**\n\n</UnknownWidget>\n';
  const source = '<UnknownWidget>\n\n`code`\n\n</UnknownWidget>\n';
  const { document } = await load(source, older, 'notes', mdManager, {}, (stored) => {
    writeStructuralFragment(stored, older);
    expect(blockNames(stored)).toEqual(['jsxComponent']);
  });
  expect(blockNames(document)).toEqual(['rawMdxFallback']);
  expect(document.getText('source').toString()).toBe(source);
  expect(rendered(document)).toBe(source);
});

function rangeOf(doc: PmNode, phrase: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null || !node.isText || node.text == null) return true;
    const at = node.text.indexOf(phrase);
    if (at !== -1) found = { from: pos + at, to: pos + at + phrase.length };
    return true;
  });
  if (found === null) throw new Error(`phrase not found: ${phrase}`);
  return found;
}

function withThread(doc: PmNode, phrase: string, threadId: string): PmNode {
  const { from, to } = rangeOf(doc, phrase);
  const transform = new Transform(doc);
  transform.addMark(from, to, schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId }));
  return transform.doc;
}

function withSpaceAtEnd(page: PmNode): PmNode {
  return new Transform(page).insert(page.content.size - 1, schema.text(' ')).doc;
}

function threadPassages(document: Y.Doc): Record<string, string[]> {
  const doc = yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema);
  return Object.fromEntries(
    [...findCommentThreadRangesByThread(doc)].map(([threadId, pieces]) => [
      threadId,
      pieces.map((piece) => doc.textBetween(piece.from, piece.to)),
    ]),
  );
}

test('attach leaves the comment marks outside a stored unknown component as they were', async () => {
  const source =
    'Intro.\n\n<UnknownWidget>\n\nBody text with **bold** end.\n\n</UnknownWidget>\n\nAfter.\n';
  let storedParagraph: Y.XmlElement | undefined;
  const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
    let marked = schema.nodeFromJSON(structureMdManager.parse(source));
    marked = withThread(marked, 'Intro', 'on-a-neighbor');
    marked = withThread(marked, 'Body', 'in-the-component');
    marked = withThread(marked, 'text', 'across-the-edge');
    marked = withThread(marked, 'After', 'across-the-edge');
    writeFragment(stored, marked);
    expect(blockNames(stored)).toEqual(['paragraph', 'jsxComponent', 'paragraph']);
    storedParagraph = firstElementNamed(stored, 'paragraph');
  });
  expect(blockNames(document)).toEqual(['paragraph', 'rawMdxFallback', 'paragraph']);
  expect(firstElementNamed(document, 'paragraph')).toBe(storedParagraph);
  expect(threadPassages(document)).toEqual({
    'on-a-neighbor': ['Intro'],
    'across-the-edge': ['After'],
  });
});

test('attach takes the bytes of an unknown component from its place in the source when the old bytes are elsewhere on the page', async () => {
  const fence = '```mdx\n<UnknownWidget>\n\n**`code`**\n\n</UnknownWidget>\n```\n';
  const older = `<UnknownWidget>\n\n**\`code\`**\n\n</UnknownWidget>\n\n${fence}`;
  const source = `<UnknownWidget>\n\n\`code\`\n\n</UnknownWidget>\n\n${fence}`;
  const { document } = await load(source, older, 'notes', mdManager, {}, (stored) => {
    writeStructuralFragment(stored, older);
    expect(blockNames(stored)).toEqual(['jsxComponent', 'codeBlock']);
  });
  expect(blockNames(document)).toEqual(['rawMdxFallback', 'codeBlock']);
  expect(rendered(document)).toBe(source);
});

test('attach upgrades a stored unknown component in a blockquote and leaves a column width as it was', async () => {
  const source =
    '> <UnknownWidget>\n>\n> Body.\n>\n> </UnknownWidget>\n\n| a | b |\n| - | - |\n| c | d |\n';
  const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
    writeStructuralFragment(stored, source);
    expect(firstElementNamed(stored, 'jsxComponent').parent).toBe(
      firstElementNamed(stored, 'blockquote'),
    );
    firstElementNamed(stored, 'tableCell').setAttribute('colwidth', [120] as unknown as string);
  });
  expect(firstElementNamed(document, 'rawMdxFallback').parent).toBe(
    firstElementNamed(document, 'blockquote'),
  );
  expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
});

test('attach upgrades a stored unknown component and shows the blank lines of the source that the stored blocks do not hold', async () => {
  const stored = 'Intro.\n\n<UnknownWidget foo="bar" />\n\n| a | b |\n| - | - |\n| c | d |\n';
  const source = stored.replace('Intro.\n\n', 'Intro.\n\n\n\n');
  let storedParagraph: Y.XmlElement | undefined;
  const { document } = await load(source, source, 'notes', mdManager, {}, (storedDoc) => {
    writeStructuralFragment(storedDoc, stored);
    expect(blockNames(storedDoc)).toEqual(['paragraph', 'jsxComponent', 'table']);
    firstElementNamed(storedDoc, 'tableCell').setAttribute('colwidth', [120] as unknown as string);
    storedParagraph = firstElementNamed(storedDoc, 'paragraph');
  });
  expect(blockNames(document)).toEqual([
    'paragraph',
    'paragraph',
    'paragraph',
    'rawMdxFallback',
    'table',
  ]);
  expect(firstElementNamed(document, 'paragraph')).toBe(storedParagraph);
  expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
});

test('attach upgrades a stored unknown component and leaves the stored empty paragraphs beside it as they were', async () => {
  const source = 'Intro.\n\n\n\n<UnknownWidget foo="bar" />\n\nAfter.\n';
  let storedBlocks: unknown[] = [];
  const { document } = await load(source, source, 'notes', mdManager, {}, (storedDoc) => {
    writeStructuralFragment(storedDoc, source);
    expect(blockNames(storedDoc)).toEqual([
      'paragraph',
      'paragraph',
      'paragraph',
      'jsxComponent',
      'paragraph',
    ]);
    storedBlocks = storedDoc.getXmlFragment('default').toArray();
  });
  const blocks = document.getXmlFragment('default').toArray();
  expect(blockNames(document)).toEqual([
    'paragraph',
    'paragraph',
    'paragraph',
    'rawMdxFallback',
    'paragraph',
  ]);
  for (const index of [0, 1, 2, 4]) expect(blocks[index]).toBe(storedBlocks[index]);
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
});

function storeAsLinks(stored: Y.Doc, source: string, prepare = (page: PmNode) => page) {
  const page = new Transform(schema.nodeFromJSON(mdManager.parse(source)));
  page.doc.descendants((node, at) => {
    if (node.attrs.componentName !== 'WikiEmbedImage' || !node.isInline) return;
    const { src, target, anchor, alias, sourceTarget, sourceAnchor, sourceAlias } =
      node.attrs.props;
    const link = schema.marks.link.create({
      href: src,
      sourceForm: 'wikiembed',
      target,
      anchor,
      alias,
      sourceTarget,
      sourceAnchor,
      sourceAlias,
    });
    const from = page.mapping.map(at);
    const label = schema.text(alias ?? target, link.addToSet(node.marks));
    page.replaceWith(from, from + node.nodeSize, label);
  });
  writeFragment(stored, prepare(page.doc));
}

function inlinePictures(document: Y.Doc) {
  const pictures: Record<string, unknown>[] = [];
  yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema).descendants(
    ({ type, attrs, marks }) => {
      if (type.name !== 'jsxInline') return;
      const { src, target, alias } = attrs.props;
      pictures.push({ src, target, alias, marks: marks.map((mark) => mark.type.name) });
    },
  );
  return pictures;
}

test('attach shows the pictures that a page stored as links, and leaves the rest of the page as it was', async () => {
  const source =
    'Intro.\n\nSee **![[hill.png|200]]** and ![[plan.pdf]] here.\n\n| a | b |\n| - | - |\n| ![[lake.png\\|A lake]] | d |\n';
  let storedParagraph: Y.XmlElement | undefined;
  const { document, updates } = await load(
    source,
    source,
    'notes',
    mdManager,
    { resolveEmbed: (name) => `media/${name}` },
    (stored) => {
      storeAsLinks(stored, source, (page) => withThread(page, '200', 'on-the-picture'));
      expect(inlinePictures(stored)).toEqual([]);
      expect(rendered(stored)).toBe(source);
      firstElementNamed(stored, 'tableCell').setAttribute('colwidth', [120] as unknown as string);
      const blank = new Y.XmlElement('paragraph');
      stored.getXmlFragment('default').push([blank]);
      storedParagraph = firstElementNamed(stored, 'paragraph');
    },
  );
  expect(inlinePictures(document)).toEqual([
    {
      src: '/media/hill.png',
      target: 'hill.png',
      alias: '200',
      marks: expect.arrayContaining(['strong', COMMENT_THREAD_MARK_NAME]),
    },
    { src: '/media/lake.png', target: 'lake.png', alias: 'A lake', marks: [] },
  ]);
  expect(firstElementNamed(document, 'paragraph')).toBe(storedParagraph);
  expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);
  expect(blockNames(document)).toEqual(['paragraph', 'paragraph', 'table', 'paragraph']);
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
  expect(updates.filter((origin) => origin === OBSERVER_SYNC_ORIGIN)).toHaveLength(1);
});

test.each([
  [
    'an embed whose words are partly commented on',
    'See ![[hill.png|A green hill]] here.\n',
    (page: PmNode) => withThread(page, 'green', 'on-a-word'),
    'on-a-word',
  ],
  [
    'more pictures than it can read while the page opens',
    `${'![[a.png]] '.repeat(1_001).trim()}\n`,
    undefined,
    undefined,
  ],
])('attach leaves %s as links', async (_what, source, prepare, threadId) => {
  const { document, updates } = await load(source, source, 'notes', mdManager, {}, (stored) =>
    storeAsLinks(stored, source, prepare),
  );
  expect(inlinePictures(document)).toEqual([]);
  expect(threadPassages(document)).toEqual(threadId === undefined ? {} : { [threadId]: ['green'] });
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(updates).not.toContain(OBSERVER_SYNC_ORIGIN);
});

function storeHeadingLinksAsText(stored: Y.Doc, source: string, prepare = (page: PmNode) => page) {
  const mark = '\u2060';
  const read = mdManager.parse(source.replaceAll('[[#', `[${mark}[#`));
  const page = schema.nodeFromJSON(JSON.parse(JSON.stringify(read).replaceAll(mark, '')));
  writeFragment(stored, prepare(page));
  expect(rendered(stored)).toBe(source);
}

test('attach reads the links to headings on a stored page as its file has them', async () => {
  const source = [
    'See [[#Early trains]], **[[#Late trains|departures]]** and [[#^block]].',
    '[[#Early trains]][[Plan]] and [[#Early trains|the **first**]]',
    '- [[#Early trains]]\n  - [ ] [[#Late trains]] now',
    '> [!note]\n> [[#Early trains]]',
    '| a | b |\n| - | - |\n| [[#Early trains\\|departures]] | d |',
    '`[[#Early trains]]` and \\[[#Early trains]]',
    'A <Term>[[#Early trains]]</Term> now',
    '```\n[[#Early trains]]\n```',
    '## Early trains\n',
  ].join('\n\n');
  const { document } = await load(source, source, 'notes', mdManager, {}, (stored) =>
    storeHeadingLinksAsText(stored, source),
  );
  expect(
    yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema).toJSON(),
  ).toEqual(schema.nodeFromJSON(mdManager.parse(source)).toJSON());
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
});

test('attach leaves a line with a comment on it as it is, also inside a component', async () => {
  const source =
    'See [[#Early trains]] now.\n\nThen [[#Late trains]].\n\n[[#Early trains]] or <Term>later</Term>\n';
  const { document } = await load(source, source, 'notes', mdManager, {}, (stored) =>
    storeHeadingLinksAsText(stored, source, (page) =>
      withThread(withThread(page, 'now', 'on-a-word'), 'later', 'on-a-term'),
    ),
  );
  expect(threadPassages(document)).toEqual({ 'on-a-word': ['now'], 'on-a-term': ['later'] });
  expect(
    document
      .getXmlFragment('default')
      .toString()
      .match(/<wikilink/gi),
  ).toHaveLength(1);
  expect(document.getText('source').toString()).toBe(source);
});

test('attach gives a stored Windows page its pictures and its blank lines in one step', async () => {
  const source = 'See ![[hill.png]] here.\r\n\r\n\r\n\r\nLast.\r\n';
  const { document, updates } = await load(source, source, 'notes', mdManager, {}, (stored) =>
    storeAsLinks(stored, 'See ![[hill.png]] here.\n\nLast.\n'),
  );
  expect(inlinePictures(document)).toHaveLength(1);
  expect(
    yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema).children.map(
      ({ childCount }) => childCount > 0,
    ),
  ).toEqual([true, false, false, true]);
  expect(document.getText('source').toString()).toBe(source);
  expect(updates.filter((origin) => origin === OBSERVER_SYNC_ORIGIN)).toHaveLength(1);
});

test('attach leaves a page whose embeds are all shown as they should be untouched', async () => {
  const source = 'See ![[hill.png|200]] and ![[plan.pdf]] here.\n\n![[lake.png]]\n';
  const { document, updates } = await load(source, source);
  expect(inlinePictures(document)).toHaveLength(1);
  expect(updates).toEqual([]);
});

const blankLine = '\r\n';

test.each([
  ['above the first block', `${blankLine.repeat(2)}First.\r\n\r\nLast.\r\n`, [0, 0]],
  ['between two blocks', `First.\r\n\r\n${blankLine.repeat(2)}Last.\r\n`, [1, 1]],
  ['below the last block', `First.\r\n\r\nLast.\r\n${blankLine.repeat(2)}`, [2, 2]],
  [
    'in all three places below frontmatter',
    `---\r\ntitle: T\r\n---\r\n\r\n${blankLine.repeat(2)}First.\r\n\r\n${blankLine}Last.\r\n${blankLine}`,
    [0, 0, 1, 2],
  ],
])(
  'a page with Windows line endings stored without its blank lines %s shows them, and typing leaves them in the file',
  async (_place, source, blocksAbove) => {
    const shown = [0, 1, 2].flatMap((place) => [
      ...blocksAbove.filter((above) => above === place).map(() => ''),
      ...['First.', 'Last.'].slice(place, place + 1),
    ]);
    let stored: unknown[] = [];
    const { document, updates } = await load(
      source,
      'First.\n\nLast.\n',
      'notes',
      mdManager,
      {},
      (doc) => {
        stored = doc.getXmlFragment('default').toArray();
      },
    );
    const paragraphs = document.getXmlFragment('default').toArray() as Y.XmlElement[];
    const written = () => document.getText('source').toString();
    expect(paragraphs.map((paragraph) => plainTextsContaining(paragraph, '').join(''))).toEqual(
      shown,
    );
    expect(paragraphs.filter((paragraph) => paragraph.length > 0)).toEqual(stored);
    expect(updates).toEqual([OBSERVER_SYNC_ORIGIN]);
    expect(written()).toBe(source);

    let expected = source;
    for (const [before, after] of [
      ['First', 'First,'],
      ['First,', 'First, second'],
      ['Last', 'Last one'],
    ]) {
      xmlTextContaining(document.getXmlFragment('default'), before).insert(
        before.length,
        after.slice(before.length),
      );
      expected = expected.replace(before, after);
      expect(written()).toBe(expected);
    }
  },
);

test.each([
  ['begins', ['First.', '\nSecond.']],
  ['ends', ['First.\n', 'Second.']],
])(
  'a stored Windows page whose paragraph %s with the line end of a deleted line shows no blank line more',
  async (_where, paragraphs) => {
    const source = 'First.\r\n\r\n\r\nSecond.\r\n';
    const { document } = await load(source, source, 'notes', mdManager, {}, (doc) => {
      const stored = paragraphs.map((words) =>
        schema.node('paragraph', null, [schema.text(words)]),
      );
      writeFragment(doc, schema.node('doc', null, stored));
    });
    const shown = yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema);
    expect(shown.children.map(({ textContent }) => textContent)).toEqual(paragraphs);
    expect(document.getText('source').toString()).toBe(source);
  },
);

test('showing the blank lines of a stored Windows page keeps what its blocks hold and the source does not', async () => {
  const source = 'Intro.\r\n\r\n\r\n\r\n| a | b |\r\n| - | - |\r\n| c | d |\r\n\r\nAfter.\r\n';
  let stored: unknown[] = [];
  const { document } = await load(source, source, 'notes', mdManager, {}, (doc) => {
    const [intro, typed, , table, after] = schema.nodeFromJSON(mdManager.parse(source)).children;
    const page = schema.node('doc', null, [intro, typed, table, typed, after]);
    writeFragment(doc, withThread(page, 'After', 'a-thread'));
    firstElementNamed(doc, 'tableCell').setAttribute('colwidth', [120] as unknown as string);
    xmlTextContaining(doc.getXmlFragment('default'), 'Intro').insert('Intro.'.length, ' ');
    stored = doc.getXmlFragment('default').toArray();
  });
  const blocks = document.getXmlFragment('default').toArray();
  expect(blockNames(document)).toEqual([
    'paragraph',
    'paragraph',
    'paragraph',
    'table',
    'paragraph',
    'paragraph',
  ]);
  expect(stored.every((block) => blocks.includes(block as Y.XmlElement))).toBe(true);
  expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);
  expect(threadPassages(document)).toEqual({ 'a-thread': ['After'] });
  expect(findXmlTextContaining(document.getXmlFragment('default'), 'Intro. ')).not.toBeNull();
  expect(document.getText('source').toString()).toBe(source);
});

test.each([
  ['exact match', 'Current body\n'],
  ['bridge whitespace tolerance', '\nCurrent body\n\n'],
  ['parse equivalence', '> quote\nlazy continuation\n'],
  ['frontmatter', '---\ntitle: Notes\n---\n\nCurrent body\n'],
])('attach preserves matching fragment items for %s', async (_label, source) => {
  const { document, updates, hocuspocus } = await load(source, source);
  const before = Y.encodeStateAsUpdate(document);
  const second = await hocuspocus.openDirectConnection('notes');
  cleanups.push(() => second.disconnect());
  expect(second.document).toBe(document);
  expect(document.getText('source').toString()).toBe(source);
  expect(Y.encodeStateAsUpdate(document)).toEqual(before);
  expect(updates).toEqual([]);
});

function countingMarkdown() {
  const calls = { serialize: 0, parse: 0 };
  const counted = new Proxy(mdManager, {
    get(target, property) {
      if (property === 'serialize')
        return (json: Parameters<typeof mdManager.serialize>[0]) => {
          calls.serialize += 1;
          return target.serialize(json);
        };
      if (property === 'parseWithFallback')
        return (...args: Parameters<typeof mdManager.parseWithFallback>) => {
          calls.parse += 1;
          return target.parseWithFallback(...args);
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { calls, counted };
}

test.each([
  ['the serializer reproduces', '# Log\n\n- Current entry\n', { serialize: 1, parse: 0 }],
  ['holds blank lines, and', '# Log\n\n\n\n- Current entry\n\n', { serialize: 1, parse: 0 }],
  ['only parse equivalence accepts', '# Log\n\n-\tCurrent entry\n', { serialize: 2, parse: 1 }],
])(
  'attaching a stored page whose source %s renders its fragment once and parses its source at most once',
  async (_label, source, expected) => {
    const { calls, counted } = countingMarkdown();
    const { document, updates } = await load(source, source, 'notes', counted);
    expect(readBridgeAttachment(document)).toBe('attached');
    expect(document.getText('source').toString()).toBe(source);
    expect(updates).toEqual([]);
    expect(calls).toEqual(expected);
  },
);

test.each([
  ['the serializer reproduces its source', '# Log\n\n- Current entry\n', undefined, 'bytes-match'],
  ['only parse equivalence accepts', '# Log\n\n-\tCurrent entry\n', undefined, 'parse-equivalent'],
  ['its fragment is stale', '# Current\n', '# Previous\n', 'rebuilt'],
  ['no fragment ever matches its source', 'Pasted\u0000output\n', undefined, 'rebuilt-no-change'],
] as const)(
  'a load of a page where %s records the attach check as %s',
  async (_label, source, previous, expected) => {
    const { document } = await load(source, previous ?? source);
    expect(readBridgeAttachCheck(document)).toBe(expected);
  },
);

test.each([
  ['a real underline', 'Write <u>this</u> down.\n'],
  ['its words twice', 'Write Write <u>thisthis</u> down.\n'],
])(
  'a page stored with %s for an escaped tag shows its letters after a load, also where it is open',
  async (_label, stored) => {
    const source = 'Write \\<u>this\\</u> down.\n';
    const open = new Y.Doc();
    const { document } = await load(source, stored, 'notes', mdManager, {}, (loading) => {
      Y.applyUpdate(open, Y.encodeStateAsUpdate(loading));
    });
    expect(rendered(open)).toBe(stored);
    expect(readBridgeAttachCheck(document)).toBe('rebuilt');

    Y.applyUpdate(open, Y.encodeStateAsUpdate(document, Y.encodeStateVector(open)));
    expect(rendered(open)).toBe(source);
    expect(open.getText('source').toString()).toBe(source);
  },
);

function observerAMerges() {
  const metrics = getMetrics();
  return {
    divergedSourceMerges: metrics.observerAPathBFires + metrics.observerAPathBFiresSuppressed,
    settledSourceMerges: metrics.observerAResidualMergeRuns,
  };
}

function editEntry(document: Y.Doc, from: string, to: string) {
  const fragment = document.getXmlFragment('default');
  const body = rendered(document);
  const before = observerAMerges();
  updateYFragment(
    document,
    fragment,
    schema.nodeFromJSON(mdManager.parse(body.replace(from, to))),
    {
      mapping: new Map(),
      isOMark: new Map(),
    },
  );
  const after = observerAMerges();
  return {
    divergedSourceMerges: after.divergedSourceMerges - before.divergedSourceMerges,
    settledSourceMerges: after.settledSourceMerges - before.settledSourceMerges,
  };
}

function attachDirectly(source: string) {
  const document = new Y.Doc();
  document.transact(() => composeAndWriteRawBody(document, source, 'agent'));
  const detach = setupServerObservers({
    doc: document,
    xmlFragment: document.getXmlFragment('default'),
    ytext: document.getText('source'),
    mdManager,
    schema,
    documentPath: 'notes',
    isPageReadFromText: true,
  });
  cleanups.push(async () => detach());
  return document;
}

test('the first edit to a loaded page whose stale rich text was rebuilt lands as it does after attaching the observers directly', async () => {
  const source = '# Log\n\n- Current entry\n';
  const { document } = await load(source, '# Log\n\n- Previous entry\n');
  expect(readBridgeAttachCheck(document)).toBe('rebuilt');
  const direct = attachDirectly(source);
  const loadedEdit = editEntry(document, 'Current entry', 'Current entry, edited');
  const directEdit = editEntry(direct, 'Current entry', 'Current entry, edited');
  expect(loadedEdit).toEqual(directEdit);
  expect(document.getText('source').toString()).toBe(
    source.replace('Current entry', 'Current entry, edited'),
  );
  expect(rendered(document)).toBe(rendered(direct));
});

test.each([
  ['the serializer reproduces', '# Log\n\n- Current entry\n'],
  ['only parse equivalence accepts', '# Log\n\n-\tCurrent entry\n'],
])(
  'the first edit to a loaded page whose source %s lands as it does after attaching the observers directly',
  async (_label, source) => {
    const { document } = await load(source, source);
    const direct = attachDirectly(source);
    const loadedEdit = editEntry(document, 'Current entry', 'Current entry, edited');
    const directEdit = editEntry(direct, 'Current entry', 'Current entry, edited');
    expect(loadedEdit).toEqual(directEdit);
    expect(document.getText('source').toString()).toBe(direct.getText('source').toString());
    expect(document.getText('source').toString()).toBe(
      source.replace('Current entry', 'Current entry, edited'),
    );
    expect(rendered(document)).toBe(rendered(direct));
  },
);

const PAGES_AN_EARLIER_VERSION_WROTE: [string, string, string][] = [
  [
    'a link with words of its own',
    'See our site now.\n',
    'See [our site](https://example.com/a) now.\n',
  ],
  [
    'a formula with a bar in a table',
    '| a | b |\n| --- | --- |\n| $$x|y$$ | d |\n',
    '| a | b |\n| --- | --- |\n| $$x\\|y$$ | d |\n',
  ],
  [
    'a path in a link that the file closes too early',
    'Open [C:\\dir\\](https://example.com/a) now.\n',
    'Open [C:\\dir\\\\](https://example.com/a) now.\n',
  ],
  [
    'a bold word the file never got',
    'Open C:\\\\dir\\\\ please.\n',
    'Open C:\\\\dir\\\\ **now** please.\n',
  ],
  [
    'a file right below a callout',
    '- one\n  > [!NOTE]\n  > abc\n  ![[plan.pdf]]\n',
    '- one\n\n  > [!NOTE]\n  > abc\n\n  ![[plan.pdf]]\n',
  ],
  [
    'a callout of a type that has two names',
    '> [!QUESTION]- Can I?\n>\n> Yes.\n',
    '> [!faq]- Can I?\n>\n> Yes.\n',
  ],
  [
    'a to-do that begins with a callout',
    '- [ ] one\n- [ ] <Callout type="note">\n    abc\n  </Callout>\n',
    '- [ ] one\n- [ ] &#x20;\n  <Callout type="note">\n    abc\n  </Callout>\n',
  ],
  [
    'a to-do that begins with code',
    '- [ ] one\n- [ ] ```js\n  abc\n  ```\n',
    '- [ ] one\n- [ ] &#x20;\n  ```js\n  abc\n  ```\n',
  ],
  [
    'a picture in a line that has lost its source',
    'see  here\n',
    'see ![[photo.png|caption]] here\n',
  ],
];

const BELOW = '\nIt has ~250 lines.\n\n-\tLast words\n';

const shownFor = (source: string): string =>
  mdManager.serialize(mdManager.parseWithFallback(source));

function savedWith(textInStep: string, ...byServer: string[]): TextAuthorship {
  let hands = '0'.repeat(textInStep.length + 1);
  for (const words of byServer) {
    const at = textInStep.indexOf(words);
    hands = hands.slice(0, at) + '1'.repeat(words.length) + hands.slice(at + words.length);
  }
  return {
    textInStep,
    hands,
    holdsWholePast: true,
    wasReadAsItStands: () => false,
    wasChangedOnPage: () => false,
  };
}

function writtenInTurn(...versions: ['server' | 'others', string][]): TextAuthorship {
  const page = new Y.Doc();
  const text = page.getText('source');
  let written = writtenByOthers('');
  let hand: 'server' | 'others' = 'others';
  text.observe((event) => {
    written = afterTextEvent(written, event, hand);
  });
  for (const [by, version] of versions) {
    hand = by;
    page.transact(() => applyFastDiff(text, text.toString(), version));
  }
  return {
    textInStep: wholeText(written),
    hands: wholeHands(written),
    holdsWholePast: true,
    wasReadAsItStands: () => false,
    wasChangedOnPage: () => false,
  };
}

const savedBeforeTheLog = (textInStep: string): TextAuthorship => ({
  ...savedWith(textInStep),
  holdsWholePast: false,
});

function loadEarlierPage(
  earlier: string,
  now: string,
  {
    file = earlier + BELOW,
    authorship = savedWith(earlier + BELOW, earlier),
    ...extension
  }: { file?: string; authorship?: TextAuthorship } & Partial<ServerObserverExtensionOptions> = {},
) {
  return load(file, now + BELOW, 'notes', mdManager, {
    readTextAuthorship: async () => authorship,
    ...extension,
  });
}

test.each([
  ['imported', (text: string) => savedWith(text)],
  ['written by the editor', (text: string) => savedWith(text, text)],
  ['saved before the log', savedBeforeTheLog],
] as const)('an empty task %s stays as written after typing elsewhere', async (_, saved) => {
  const source = `- [ ]  \n${BELOW}`;
  const { document } = await load(
    source,
    source,
    'notes',
    mdManager,
    {
      readTextAuthorship: async () => saved(source),
    },
    (stored) => {
      const page = schema.nodeFromJSON(mdManager.parse(`- box\n${BELOW}`));
      writeFragment(stored, new Transform(page).replaceWith(3, 6, schema.text('[ ]')).doc);
    },
  );
  expect(document.getText('source').toString()).toBe(source);
  expect(firstElementNamed(document, 'listItem').getAttribute('checked')).toBe(false);
  expect(rendered(document)).toBe(shownFor(source));
  typeBelow(document);
  expect(document.getText('source').toString()).toBe(
    source.replace('Last words', 'Last words, typed'),
  );
});

test.each([
  ['all', (text: string) => savedWith(text, text)],
  ['unknown', savedBeforeTheLog],
] as const)('a code block inside an empty task survives with %s authorship', async (_, log) => {
  const words = '- [ ] seed\n\n  ```js\n  build()\n  ```\n\nLast words\n';
  const page = schema.nodeFromJSON(mdManager.parse(words));
  const stored = new Transform(page).delete(3, 7).doc;
  const source = '- [ ] ```js\n  build()\n  ```\n\nLast words\n';
  const { document } = await load(
    source,
    source,
    'notes',
    mdManager,
    { readTextAuthorship: async () => log(source) },
    (doc) => writeFragment(doc, stored),
  );
  expect(
    yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema).toJSON(),
  ).toEqual(stored.toJSON());
  expect(document.getText('source').toString()).toBe(source);
  typeBelow(document);
  const repaired = '- [ ] &#x20;\n\n  ```js\n  build()\n  ```\n\nLast words, typed\n';
  expect(document.getText('source').toString()).toBe(repaired);
  expect(rendered(document)).toBe(shownFor(repaired));
});

test('an older task with different code in the file follows the file without a log', async () => {
  const source = '- [ ] ```js\n  build()++\n  ```\n\nLast words\n';
  const stored = '- [ ] &#x20;\n\n  ```js\n  build()\n  ```\n\nLast words\n';
  const { document } = await load(source, stored, 'notes', mdManager, {
    readTextAuthorship: async () => savedBeforeTheLog(source),
  });
  expect(rendered(document)).toBe(shownFor(source));
  typeBelow(document);
  expect(document.getText('source').toString()).toBe(
    source.replace('Last words', 'Last words, typed'),
  );
});

test.each([
  ['an empty box', '', ' &#x20;'],
  ['a code block', '\n>\n>   ```js\n>   build()\n>   ```', ' ```js\n>   build()\n>   ```'],
])('an edited callout keeps %s from an earlier version', async (_, body, saved) => {
  const original = `> [!NOTE]\n> - [ ] Sow${body}\n${BELOW}`;
  const source = `> [!NOTE]\n>\n> - [ ]${saved}\n${BELOW}`;
  const page = schema.nodeFromJSON(mdManager.parse(original));
  const { from, to } = rangeOf(page, 'Sow');
  const stored = new Transform(page).delete(from, to).setNodeAttribute(0, 'sourceDirty', true).doc;
  const { document } = await load(
    source,
    source,
    'notes',
    mdManager,
    { readTextAuthorship: async () => savedWith(source, source) },
    (doc) => writeFragment(doc, stored),
  );
  expect(
    yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema).toJSON(),
  ).toEqual(stored.toJSON());
  expect(document.getText('source').toString()).toBe(source);
  typeBelow(document);
  const repaired = `> [!NOTE]\n>\n> - [ ] &#x20;${body}\n${BELOW}`.replace(
    'Last words',
    'Last words, typed',
  );
  expect(document.getText('source').toString()).toBe(repaired);
  expect(rendered(document)).toBe(shownFor(body ? repaired : repaired.replace('&#x20;', '')));
});

function typeBelow(document: Y.Doc): void {
  const words = xmlTextContaining(document.getXmlFragment('default'), 'Last words');
  document.transact(() => words.insert('Last words'.length, ', typed'), 'a person');
}

test('splitting a highlight leaves other highlights on its line and above it as written', async () => {
  withoutDevelopmentChecks();
  const above = 'Use **<mark style="background: #ea8">flour</mark>**.\n\n';
  const beside = ' with <mark class="blue">water</mark>.\n';
  const source = `${above}Mix <mark style="background: #bce">dough</mark>${beside}`;
  const { document } = await load(source, source);
  const page = pageOf(document);
  const split = new Transform(page).split(page.child(0).nodeSize + 1 + 'Mix do'.length).doc;
  expect(save(document, split)).toBe(`${above}Mix ==do==\n\n==ugh==${beside}`);
});

test('a coloured highlight over two lines keeps its tags when somebody types a space in it first', async () => {
  withoutDevelopmentChecks();
  const source = 'Bring <mark style="background: #eb9">water\nand fruit</mark> along.\n';
  const { document } = await load(source, source);
  const line = xmlTextContaining(document.getXmlFragment('default'), 'water');
  document.transact(() => line.insert('Bring water'.length, ' '), 'someone');
  expect(document.getText('source').toString()).toBe(source.replace('water', 'water '));
});

test('a highlight over two lines keeps its tags while somebody starts an item above it', async () => {
  withoutDevelopmentChecks();
  const source = '1. Leave <mark>ear\nly</mark>\n2. Other\n';
  const { document } = await load(source, source);
  const list = document.getXmlFragment('default').get(0);
  assert(list instanceof Y.XmlElement);
  const words = new Y.XmlText();
  document.transact(() => {
    const [item, line] = [new Y.XmlElement('listItem'), new Y.XmlElement('paragraph')];
    line.insert(0, [words]);
    item.insert(0, [line]);
    list.insert(0, [item]);
  }, 'a person');

  for (const letter of ' x')
    document.transact(() => words.insert(words.length, letter), 'a person');

  expect(document.getText('source').toString()).toBe(
    '1. &#x20;x\n2. Leave <mark>ear\nly</mark>\n3. Other\n',
  );
});

test('a highlight over two lines keeps its tags when its item leaves the list', async () => {
  withoutDevelopmentChecks();
  const source = '- Other\n- Leave <mark>ear\nly</mark> now\n';
  const { document } = await load(source, source);
  const other = xmlTextContaining(document.getXmlFragment('default'), 'Other');
  document.transact(() => other.insert('Other'.length, 's'), 'a person');

  const lifted = '- Others\n\nLeave <mark>ear\nly</mark> now\n';
  document.transact(
    () => writeFragment(document, schema.nodeFromJSON(mdManager.parse(lifted))),
    'a person',
  );

  expect(document.getText('source').toString()).toBe(lifted);
});

test.each([
  ['a coloured highlight', '<mark style="background: #fc0">early</mark>'],
  ['a highlighted picture', '<mark>![map](map.png)</mark>'],
  ['a highlight over two lines', '<mark>ear\nly</mark>'],
])(
  'words typed at the end of a line stay apart, and %s in the next line keeps its tags',
  async (_what, highlight) => {
    withoutDevelopmentChecks();
    const source = `Leave today\nMap ${highlight} here\n`;
    const { document } = await load(source, source);
    const line = xmlTextContaining(document.getXmlFragment('default'), 'Leave today');
    let caret = Y.createRelativePositionFromTypeIndex(line, 'Leave today'.length, -1);

    for (const letter of ' please ok') {
      const place = Y.createAbsolutePositionFromRelativePosition(caret, document);
      assert(place?.type instanceof Y.XmlText);
      const { type, index } = place;
      document.transact(() => {
        type.insert(index, letter);
        caret = Y.createRelativePositionFromTypeIndex(type, index + 1, -1);
      }, 'a person');
    }

    expect(document.getText('source').toString()).toBe(source.replace('today', 'today please ok'));
  },
);

test('Enter in front of a highlight over two lines leaves another one on the page as it was', async () => {
  withoutDevelopmentChecks();
  const below = 'Map <mark>two\nlines</mark> there.\n\nTent';
  const source = `Leave <mark>ear\nly</mark> now.\n\n${below}\n`;
  const { document } = await load(source, source);
  const tent = xmlTextContaining(document.getXmlFragment('default'), 'Tent');
  document.transact(() => tent.insert('Tent'.length, 's'), 'a person');

  const page = pageOf(document);
  save(document, new Transform(page).split('Leave'.length + 1).doc);

  expect(document.getText('source').toString()).toBe(
    `Leave\n\n&#x20;<mark>ear\nly</mark> now.\n\n${below}s\n`,
  );
});

const AGENT_ORIGIN = { context: { origin: 'agent-write', paired: true } };

type Change = (text: string) => string;

function writeWith(document: Y.Doc, change: Change, write: (copy: Y.Doc, written: string) => void) {
  const copy = new StageDocument('notes', document);
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(document));
  const before = Y.encodeStateVector(copy);
  const written = change(copy.getText('source').toString());
  copy.transact(() => write(copy, written), AGENT_ORIGIN);
  const update = Y.encodeStateAsUpdate(copy, before);
  Y.applyUpdate(document, update, AGENT_ORIGIN);
  return { written, update };
}

const writeAsAgent = (document: Y.Doc, change: Change) =>
  writeWith(document, change, (copy, written) => composeAndWriteRawBody(copy, written, 'agent'));

const writeWholePage = (document: Y.Doc, change: Change) =>
  writeWith(document, change, (copy, written) => replaceRawBody(copy, written));

function writeByCommand(document: Y.Doc, change: Change) {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(document));
  const before = Y.encodeStateVector(copy);
  const text = copy.getText('source');
  const written = change(text.toString());
  applyFastDiff(text, text.toString(), written);
  const update = withDerivedFragment(document, Y.encodeStateAsUpdate(copy, before), undefined);
  Y.applyUpdate(document, update, AGENT_ORIGIN);
  return { written, update };
}

describe.each(PAGES_AN_EARLIER_VERSION_WROTE)(
  'a page with %s that an earlier version saved in another form',
  (_what, earlier, now) => {
    test('opens as it was, and opening it does not touch the file', async () => {
      const { document, updates } = await loadEarlierPage(earlier, now);

      expect(rendered(document)).toBe(shownFor(now + BELOW));
      expect(document.getText('source').toString()).toBe(earlier + BELOW);
      expect(readBridgeAttachCheck(document)).toBe('earlier-spelling');
      expect(updates).toEqual([]);
    });

    test('is written in the new form with the first change on the page, and nothing else is', async () => {
      const { document } = await loadEarlierPage(earlier, now);

      typeBelow(document);

      expect(document.getText('source').toString()).toBe(
        now + BELOW.replace('Last words', 'Last words, typed'),
      );
    });

    test.each([
      ['an agent', writeAsAgent],
      ['a command', writeByCommand],
      ['a whole new page or a restored version', writeWholePage],
    ])(
      'keeps what %s writes elsewhere to the letter, and shows its own place whole all along',
      async (_who, write) => {
        const { document } = await loadEarlierPage(earlier, now);
        const viewer = new Y.Doc();
        Y.applyUpdate(viewer, Y.encodeStateAsUpdate(document));

        const { written, update } = write(document, (text) => text.replace('250', '300'));
        Y.applyUpdate(viewer, update);

        expect(document.getText('source').toString()).toBe(written);
        expect(rendered(viewer)).toBe(shownFor(now + BELOW.replace('250', '300')));
        expect(rendered(document)).toBe(shownFor(now + BELOW.replace('250', '300')));
        typeBelow(document);
        expect(document.getText('source').toString()).toBe(
          now + BELOW.replace('250', '300').replace('Last words', 'Last words, typed'),
        );
      },
    );

    test('shows a change somebody made elsewhere in the file while it was closed', async () => {
      const file = earlier + BELOW.replace('250', '300');
      const { document } = await loadEarlierPage(earlier, now, { file });

      expect(rendered(document)).toBe(shownFor(now + BELOW.replace('250', '300')));
      expect(document.getText('source').toString()).toBe(file);
    });

    test('follows the file where somebody rewrote that very place', async () => {
      const { document } = await loadEarlierPage(earlier, now);

      const { written } = writeAsAgent(document, (text) => text.replace(earlier, 'By hand\n'));

      expect(document.getText('source').toString()).toBe(written);
      expect(rendered(document)).toBe(shownFor(written));
    });

    test('is ready for a write by an agent as it is', async () => {
      const { document } = await loadEarlierPage(earlier, now);

      expect(settlePendingFragmentForPublication(document)).toBe(true);
      expect(document.getText('source').toString()).toBe(earlier + BELOW);
    });

    test('keeps its file when only a comment is added', async () => {
      const { document } = await loadEarlierPage(earlier, now);

      const page = yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema);
      writeFragment(document, withThread(page, 'Last', 'a-comment'));

      expect(threadPassages(document)).toEqual({ 'a-comment': ['Last'] });
      expect(document.getText('source').toString()).toBe(earlier + BELOW);
    });

    test('is read from its file when it was not the server that wrote that place', async () => {
      const { document } = await loadEarlierPage(earlier, now, {
        authorship: savedWith(earlier + BELOW, 'Last words'),
      });

      expect(rendered(document)).toBe(shownFor(earlier + BELOW));
      expect(readBridgeAttachCheck(document)).toBe('rebuilt');
    });
  },
);

test.each([
  [
    'both edited, the second with a list below its marker',
    '> [!TIP] Hint\n>\n> one\n\nand\n\n> [!TIP] Hint\n>\n> - two\n',
    '> [!tip] Hint\n> one\n\nand\n\n> [!tip] Hint\n>\n> - two\n',
  ],
  [
    'only the first one edited',
    '> [!NOTE]\n>\n> one\n\n> [!NOTE]\n> two\n',
    '> [!note]\n> one\n\n> [!NOTE]\n> two\n',
  ],
])(
  'two callouts that begin alike, %s, stand as the page has them until its next change writes them so',
  async (_how, earlier, now) => {
    const { document } = await loadEarlierPage(earlier, now);

    expect(rendered(document)).toBe(shownFor(now + BELOW));
    const { written } = writeAsAgent(document, (text) => text.replace('250', '300'));
    expect(document.getText('source').toString()).toBe(written);
    expect(rendered(document)).toBe(shownFor(now + BELOW.replace('250', '300')));
    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      now + BELOW.replace('250', '300').replace('Last words', 'Last words, typed'),
    );
  },
);

describe('a page whose file an earlier version wrote from it', () => {
  const words = (text: string, ...marks: string[]): JSONContent => ({
    type: 'text',
    text,
    marks: marks.map((type) => ({ type })),
  });
  const paragraph = (...content: JSONContent[]): JSONContent => ({ type: 'paragraph', content });
  const row = (type: string, ...cells: JSONContent[]): JSONContent => ({
    type: 'tableRow',
    content: cells.map((cell) => ({ type, content: [cell] })),
  });

  const STORED: [string, JSONContent, string, string][] = [
    [
      'a bold label that ends in a colon beside the next word',
      paragraph(words('Note:', 'strong'), words('this')),
      '**Note:**this\n',
      '**Note**:this\n',
    ],
    [
      'italics that begin with a quotation mark behind a letter',
      paragraph(words('l'), words('“été”', 'emphasis'), words(' ici')),
      'l*“été”* ici\n',
      'l“*été”* ici\n',
    ],
    [
      'bold words in a heading with a line of signs below it',
      {
        type: 'heading',
        attrs: { level: 1, headingStyle: 'setext' },
        content: [words('Note:', 'strong'), words('this')],
      },
      '**Note:**this\n=============\n',
      '**Note**:this\n=============\n',
    ],
    [
      'a struck label in a table',
      {
        type: 'table',
        content: [
          row('tableHeader', paragraph(words('a')), paragraph(words('b'))),
          row('tableCell', paragraph(words('Old:', 'strike'), words('new')), paragraph(words('c'))),
        ],
      },
      '| a | b |\n| - | - |\n| ~~Old:~~new | c |\n',
      '| a | b |\n| - | - |\n| ~~Old~~:new | c |\n',
    ],
    [
      'bold words that end in a space in front of the next word',
      paragraph(words('two ', 'strong'), words('you')),
      '**two&#x20;**you\n',
      '**two** you\n',
    ],
    ['a chain of comparisons', paragraph(words('a==b==c')), 'a==b==c\n', 'a==b\\==c\n'],
    [
      'a highlight that ends in an equals sign',
      paragraph(words('port='), words('n=', 'highlight'), words('400')),
      'port===n===400\n',
      'port=<mark>n=</mark>400\n',
    ],
    [
      'a highlight over three lines',
      paragraph(words('Meet at nine\nin the rain\nat the pier', 'highlight')),
      '==Meet at nine\nin the rain\nat the pier==\n',
      '<mark>Meet at nine\nin the rain\nat the pier</mark>\n',
    ],
  ];

  function open(
    stored: JSONContent,
    earlier: string,
    readTextAuthorship: () => Promise<TextAuthorship | undefined>,
  ) {
    const { content = [] } = mdManager.parse(BELOW);
    const page = schema.nodeFromJSON({ type: 'doc', content: [stored, ...content] });
    const file = earlier + BELOW;
    return load(file, file, 'notes', mdManager, { readTextAuthorship }, (document) =>
      writeFragment(document, page),
    ).then((opened) => ({ ...opened, page, file }));
  }

  test.each(STORED)(
    'keeps %s without asking the log, and the next change on the page mends its file',
    async (_what, stored, earlier, now) => {
      const readTextAuthorship = vi.fn(async () => undefined);
      const { document, page, file } = await open(stored, earlier, readTextAuthorship);

      expect(readTextAuthorship).not.toHaveBeenCalled();
      expect(pageOf(document).toJSON()).toEqual(page.toJSON());
      expect(document.getText('source').toString()).toBe(file);
      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        now + BELOW.replace('Last words', 'Last words, typed'),
      );
    },
  );

  const bulleted = (item: JSONContent): JSONContent => {
    const [list] = mdManager.parse('- x\n').content ?? [];
    return { ...list, content: list.content?.map((row) => ({ ...row, content: [item] })) };
  };

  test.each<[string, JSONContent, string, string]>([
    [
      'bold words that end in a space in a list that touches the next one',
      bulleted(paragraph(words('two ', 'strong'), words('you'))),
      '- **two&#x20;**you\n',
      '- **two** you\n',
    ],
    [
      'a comparison in a heading whose line of signs gets longer',
      {
        type: 'heading',
        attrs: { level: 1, headingStyle: 'setext' },
        content: [words('a==b==c')],
      },
      'a==b==c\n=======\n',
      'a==b\\==c\n========\n',
    ],
  ])(
    'keeps %s above a line whose link a still earlier version had left out of the file',
    async (_what, block, earlier, now) => {
      const parts = ['- our [site](https://example.com/a)\n- next\n', 'Last words\n'];
      const below = parts.flatMap((part) => mdManager.parse(part).content ?? []);
      const page = schema.nodeFromJSON({ type: 'doc', content: [block, ...below] });
      const today = [now, ...parts].join('\n');
      const file = today.replace(now, earlier).replace('[site](https://example.com/a)', 'site');
      const { document } = await load(
        file,
        file,
        'notes',
        mdManager,
        { readTextAuthorship: async () => savedWith(file, file) },
        (opened) => writeFragment(opened, page),
      );

      expect(pageOf(document).toJSON()).toEqual(page.toJSON());
      expect(document.getText('source').toString()).toBe(file);
      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        today.replace('Last words', 'Last words, typed'),
      );
      const untouched = (shown: PmNode) => shown.children.slice(0, -1).map(String);
      expect(untouched(pageOf(document))).toEqual(untouched(page));
    },
  );

  test.each([
    ['the log names others for all of it', async (file: string) => savedWith(file)],
    ['the log does not reach back', async (file: string) => savedBeforeTheLog(file)],
  ])(
    'leaves what somebody else changed in the file beside a label when %s',
    async (_log, readLog) => {
      const [, stored, earlier, now] = STORED[0];
      const below = '5. five\n\n```js\na\n\nb\n```\n\nLast words\n';
      const page = schema.nodeFromJSON({
        type: 'doc',
        content: [stored, ...(mdManager.parse(below).content ?? [])],
      });
      const file = `${earlier}\n${below.replace('5. five', '7. five').replace('a\n\nb', 'a\n\n\nb')}`;
      const { document } = await load(
        file,
        file,
        'notes',
        mdManager,
        { readTextAuthorship: () => readLog(file) },
        (opened) => writeFragment(opened, page),
      );

      expect(pageOf(document).child(0).toJSON()).toEqual(page.child(0).toJSON());
      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        file.replace(earlier, now).replace('Last words', 'Last words, typed'),
      );
    },
  );

  test.each([
    ['took out', (file: string) => file.replace('- next\n', '')],
    ['put in', (file: string) => file.replace('- next\n', '- new\n- next\n')],
  ])(
    'keeps a label bold above a line that somebody else %s while the page was closed',
    async (_what, change) => {
      const [{ content: items = [], ...attrs }] = mdManager.parse('- this\n- next\n').content ?? [];
      const [item, ...others] = items;
      const label = { ...item, content: [paragraph(words('Note:', 'strong'), words('this'))] };
      const page = schema.nodeFromJSON({
        type: 'doc',
        content: [
          { ...attrs, content: [label, ...others] },
          ...(mdManager.parse(BELOW).content ?? []),
        ],
      });
      const file = change(`- **Note:**this\n- next\n${BELOW}`);
      const { document } = await load(
        file,
        file,
        'notes',
        mdManager,
        { readTextAuthorship: async () => savedWith(file) },
        (opened) => writeFragment(opened, page),
      );

      const now = file.replace('**Note:**this', '**Note**:this');
      expect(rendered(document)).toBe(shownFor(now));
      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        now.replace('Last words', 'Last words, typed'),
      );
    },
  );

  test('keeps a label bold beside another label that somebody else changed while the page was closed', async () => {
    const [{ content: items = [], ...attrs }] = mdManager.parse('- a\n- b\n').content ?? [];
    const labels = [
      ['Note:', 'this'],
      ['Price:', 'that'],
    ].map(([label, rest], at) => ({
      ...items[at],
      content: [paragraph(words(label, 'strong'), words(rest))],
    }));
    const page = schema.nodeFromJSON({
      type: 'doc',
      content: [{ ...attrs, content: labels }, ...(mdManager.parse(BELOW).content ?? [])],
    });
    const file = `- **Note:**this\n- **Price:**20 euros\n${BELOW}`;
    const { document } = await load(
      file,
      file,
      'notes',
      mdManager,
      { readTextAuthorship: async () => savedWith(file) },
      (opened) => writeFragment(opened, page),
    );

    const now = file.replace('**Note:**this', '**Note**:this');
    expect(rendered(document)).toBe(shownFor(now));
    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      now.replace('Last words', 'Last words, typed'),
    );
  });

  test.each([
    ['a code block', '```\n', '```\n'],
    ['a formula', '$$\n', '$$\n'],
  ])(
    'leaves a label alone that somebody else put into %s while the page was closed',
    async (_what, above, below) => {
      const [, stored, earlier] = STORED[0];
      const { content = [] } = mdManager.parse(BELOW);
      const page = schema.nodeFromJSON({ type: 'doc', content: [stored, ...content] });
      const file = above + earlier + below + BELOW;
      const { document } = await load(
        file,
        file,
        'notes',
        mdManager,
        { readTextAuthorship: async () => savedWith(file) },
        (opened) => writeFragment(opened, page),
      );

      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        file.replace('Last words', 'Last words, typed'),
      );
    },
  );

  test('leaves a label alone that somebody puts into a code block while the page is open', async () => {
    const [, stored, earlier] = STORED[0];
    const { document, file } = await open(stored, earlier, async () => undefined);
    const text = document.getText('source');

    document.transact(() => {
      text.insert(earlier.length, '```\n');
      text.insert(0, '```\n');
    }, 'colleague');
    const fenced = `\`\`\`\n${earlier}\`\`\`\n${BELOW}`;
    expect(text.toString()).toBe(fenced);
    expect(rendered(document)).toBe(shownFor(fenced));
    typeBelow(document);
    expect(text.toString()).toBe(fenced.replace('Last words', 'Last words, typed'));
    expect(file).toBe(earlier + BELOW);
  });

  const logs = {
    'the file as it stands': (_before: string, file: string) => savedWith(file),
    'what the server had saved before': (before: string) => savedWith(before, before),
  };

  test.each(
    Object.entries(logs).flatMap(([log, authorshipOf]) => [
      {
        line: 'last',
        log,
        authorshipOf,
        highlighted: 'Meet at nine\nat the pier',
        old: 'at the pier',
        changed: 'at the **station**',
      },
      {
        line: 'first',
        log,
        authorshipOf,
        highlighted: 'Meet at nine\nin the rain\nat the pier',
        old: 'Meet at nine',
        changed: 'Meet at **ten**',
      },
    ]),
  )(
    'leaves both ends of a highlight over several lines as they were when somebody else changes its $line line and the log holds $log',
    async ({ authorshipOf, highlighted, old, changed }) => {
      const { content = [] } = mdManager.parse(BELOW);
      const stored = paragraph(words(highlighted, 'highlight'));
      const page = schema.nodeFromJSON({ type: 'doc', content: [stored, ...content] });
      const before = `==${highlighted}==\n${BELOW}`;
      const file = before.replace(old, changed);
      const { document } = await load(
        file,
        file,
        'notes',
        mdManager,
        { readTextAuthorship: async () => authorshipOf(before, file) },
        (opened) => writeFragment(opened, page),
      );

      expect(rendered(document)).toBe(shownFor(file));
      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        file.replace('Last words', 'Last words, typed'),
      );
    },
  );

  test.each([
    {
      next: 'a label',
      content: [words('Note:', 'strong'), words('this')],
      standing: '**Note:**this\n',
      mended: '**Note**:this\n',
    },
    {
      next: 'a highlight whose first line went the same way',
      content: [words('Bring a coat\nand a hat', 'highlight')],
      changed: 'Bring **two** coats\n',
      standing: 'and a hat==\n',
      mended: 'and a hat==\n',
    },
  ])(
    'a highlight whose last line somebody else changed leaves $next below it as it is due',
    async ({ content, changed = '', standing, mended }) => {
      const { content: below = [] } = mdManager.parse(BELOW);
      const highlight = paragraph(words('Meet at nine\nat the pier', 'highlight'));
      const page = schema.nodeFromJSON({
        type: 'doc',
        content: [highlight, paragraph(...content), ...below],
      });
      const first = '==Meet at nine\n';
      const file = `${first}at the **station**==\n\n${changed}${standing}${BELOW}`;
      const { document } = await load(
        file,
        file,
        'notes',
        mdManager,
        { readTextAuthorship: async () => savedWith(file, first, standing) },
        (opened) => writeFragment(opened, page),
      );

      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        file.replace(standing, mended).replace('Last words', 'Last words, typed'),
      );
    },
  );

  test.each([
    {
      place: 'around a line that ends one and begins the next',
      now: '<mark>Meet at nine\nat the pier</mark> and <mark>bring a coat\nand a hat</mark>\n',
      changes: [['and a hat', 'and a cap']],
    },
    {
      place: 'in two items of a list',
      now: '- <mark>Meet at nine\n  at the pier</mark>\n- <mark>bring a coat\n  and a hat</mark>\n',
      changes: [
        ['at the pier', 'at the station'],
        ['bring a coat', 'bring two coats'],
      ],
    },
  ])(
    'leaves highlights over several lines as they were when somebody else changes lines $place',
    async ({ now, changes }) => {
      const page = schema.nodeFromJSON(mdManager.parse(now + BELOW));
      const before = now.replaceAll(/<\/?mark>/g, '==');
      const changed = changes.reduce((text, [from, to]) => text.replace(from, to), before);
      const standing = linesOf(before).filter((line) => changed.includes(line));
      const file = changed + BELOW;
      const { document } = await load(
        file,
        file,
        'notes',
        mdManager,
        { readTextAuthorship: async () => savedWith(file, ...standing) },
        (opened) => writeFragment(opened, page),
      );

      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        file.replace('Last words', 'Last words, typed'),
      );
    },
  );

  test.each([
    {
      what: 'a label in the next line of it',
      highlight: [
        words('Meet at nine\n', 'highlight'),
        words('Note:', 'strong', 'highlight'),
        words('bring a coat', 'highlight'),
      ],
      file: '==Meet at **ten**\n**Note:**bring a coat==\n',
      standing: '**Note:**bring a coat==\n',
      mended: '==Meet at **ten**\n**Note**:bring a coat==\n',
    },
    {
      what: 'an empty quote line right behind it',
      highlight: [words('Meet at nine\nat the pier', 'highlight')],
      file: '==Meet at nine\nat the pier==\n>\n',
      standing: '==Meet at nine\nat the pier==\n',
      mended: '<mark>Meet at nine\nat the pier</mark>\n>\n',
    },
    {
      what: 'its tags, and another paragraph as somebody else left it',
      highlight: [words('Meet at nine\nat the pier', 'highlight')],
      file: '<mark>Meet at nine\nat the pier</mark>\n\nBring **two** coats\n',
      standing: '<mark>Meet at nine\nat the pier</mark>\n',
      mended: '<mark>Meet at nine\nat the pier</mark>\n\nBring **two** coats\n',
    },
    {
      what: 'the number that somebody else gave its list item',
      highlight: [words('Meet at nine\nat the pier', 'highlight')],
      inList: '1. x\n',
      file: '2. ==Meet at nine\n   at the pier==\n',
      standing: '   at the pier==\n',
      mended: '2. <mark>Meet at nine\n   at the pier</mark>\n',
    },
    {
      what: 'both ends alike where the file had one tag and equals signs',
      highlight: [words('Meet at nine\nat the pier', 'highlight')],
      file: '<mark>Meet at nine\nat the pier==\n',
      standing: 'at the pier==\n',
      mended: '<mark>Meet at nine\nat the pier</mark>\n',
    },
  ])(
    'a highlight over several lines keeps $what',
    async ({ highlight, inList, file, standing, mended }) => {
      const { content: below = [] } = mdManager.parse(BELOW);
      const [list] = mdManager.parse(inList ?? '').content ?? [];
      const [item] = list?.content ?? [];
      const own = paragraph(...highlight);
      const block = inList ? { ...list, content: [{ ...item, content: [own] }] } : own;
      const page = schema.nodeFromJSON({ type: 'doc', content: [block, ...below] });
      const { document } = await load(
        file + BELOW,
        file + BELOW,
        'notes',
        mdManager,
        { readTextAuthorship: async () => savedWith(file + BELOW, ...linesOf(standing)) },
        (opened) => writeFragment(opened, page),
      );

      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        mended + BELOW.replace('Last words', 'Last words, typed'),
      );
    },
  );

  test.each(
    [
      {
        repair: 'a label',
        content: [
          words('Note:', 'strong'),
          words('bring a coat. '),
          words('Meet at nine\nat the pier', 'highlight'),
        ],
        before: '**Note:**bring a coat. ==Meet at nine\nat the pier==\n',
        change: ['pier', 'station'] as const,
        after: '**Note**:bring a coat. ==Meet at nine\nat the station==\n',
      },
      {
        repair: 'a link that the file had lost',
        content: [
          words('Meet at nine\nat our ', 'highlight'),
          {
            ...words('site', 'highlight'),
            marks: [{ type: 'highlight' }, { type: 'link', attrs: { href: 'https://a.example' } }],
          },
        ],
        before: '==Meet at nine\nat our site==\n',
        change: ['nine', 'ten'] as const,
        after: '==Meet at ten\nat our [site](https://a.example)==\n',
      },
    ].flatMap((row) => [
      { ...row, when: 'once the page is open' },
      { ...row, when: 'before that, unknown to the log' },
    ]),
  )(
    'mends $repair in a highlight whose other line another program changes $when',
    async ({ content, before, change: [from, to], after, when }) => {
      const { content: below = [] } = mdManager.parse(BELOW);
      const page = schema.nodeFromJSON({ type: 'doc', content: [paragraph(...content), ...below] });
      const saved = before + BELOW;
      const changeFile: Change = (text) => text.replace(from, to);
      const isOpen = when === 'once the page is open';
      const file = isOpen ? saved : changeFile(saved);
      const { document } = await load(
        file,
        file,
        'notes',
        mdManager,
        { readTextAuthorship: async () => savedWith(saved, before) },
        (opened) => writeFragment(opened, page),
      );
      if (isOpen) writeAsAgent(document, changeFile);

      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        after + BELOW.replace('Last words', 'Last words, typed'),
      );
    },
  );

  test('leaves each list item its number when a highlight above it needs one line more', async () => {
    const items = [
      '1. <mark>Meet at nine\n   </mark>at the pier\n',
      '2. Set <mark>x=</mark> here\n',
      '3. Bring a coat\n',
    ];
    const now = `${items.join('')}\nLast words\n`;
    const page = schema.nodeFromJSON(mdManager.parse(now));
    const file = mdManagerOfEarlierVersion().serialize(page.toJSON());
    const { document } = await load(file, file, 'notes', mdManager, {}, (opened) =>
      writeFragment(opened, page),
    );

    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      now.replace('Last words', 'Last words, typed'),
    );
  });

  test('keeps a link that the file had lost below a tag in code that another program added', async () => {
    const today = '- our [site](https://example.com/a)\n- next\n\nLast words\n';
    const page = schema.nodeFromJSON(mdManager.parse(today));
    const earlier = today.replace('[site](https://example.com/a)', 'site');
    const file = `Use the \`<mark>\` tag.\n\n${earlier}`;
    const { document } = await load(
      file,
      file,
      'notes',
      mdManager,
      { readTextAuthorship: async () => savedWith(file, earlier) },
      (opened) => writeFragment(opened, page),
    );

    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      file.replace(earlier, today).replace('Last words', 'Last words, typed'),
    );
  });

  test('keeps a label when nobody can say who wrote the file', async () => {
    const [, stored, earlier, now] = STORED[0];
    const page = new Y.Doc();
    const { content = [] } = mdManager.parse(BELOW.replace('250', '300'));
    writeFragment(page, schema.nodeFromJSON({ type: 'doc', content: [stored, ...content] }));
    page.getText('source').insert(0, earlier + BELOW);

    keepStoredPage(page, undefined, () => undefined);
    expect(withWaitingSpelling(page, earlier + BELOW)).toBe(now + BELOW);
  });

  test('keeps a page whose last line is a label without a line break behind it', async () => {
    const [, stored, earlier, now] = STORED[0];
    const { content = [] } = mdManager.parse('- our [site](https://example.com/a)\n');
    const page = schema.nodeFromJSON({ type: 'doc', content: [...content, stored] });
    const file = `- our site\n\n${earlier.trimEnd()}`;
    const { document } = await load(
      file,
      file,
      'notes',
      mdManager,
      { readTextAuthorship: async () => savedWith(file, '- our site\n') },
      (opened) => writeFragment(opened, page),
    );

    expect(readBridgeAttachCheck(document)).toBe('earlier-spelling');
    expect(pageOf(document).toJSON()).toEqual(page.toJSON());
    const site = xmlTextContaining(document.getXmlFragment('default'), 'our ');
    document.transact(() => site.insert(0, 'See '), 'someone');
    expect(document.getText('source').toString()).toBe(
      `- See our [site](https://example.com/a)\n\n${now.trimEnd()}`,
    );
  });

  test('keeps the first letters typed inside a coloured highlight beside a label that waits for its new spelling', async () => {
    withoutDevelopmentChecks();
    const [, stored, earlier, now] = STORED[0];
    const colored = 'The <mark style="background: #efca44">cot</mark> is clear.\n';
    const page = schema.nodeFromJSON({
      type: 'doc',
      content: [
        ...(mdManager.parse(colored).content ?? []),
        stored,
        ...(mdManager.parse(BELOW).content ?? []),
      ],
    });
    const file = `${colored}\n${earlier}${BELOW.replace('250', '300')}`;
    const { document } = await load(
      file,
      file,
      'notes',
      mdManager,
      { readTextAuthorship: async () => savedWith(file) },
      (opened) => writeFragment(opened, page),
    );

    const line = xmlTextContaining(document.getXmlFragment('default'), 'cot');
    document.transact(() => line.insert('The co'.length, 'a'), 'someone');
    expect(document.getText('source').toString()).toBe(
      file.replace('cot', 'coat').replace(earlier, now),
    );
  });

  test('keeps a label on words an agent wrote when somebody else changed another line of the closed page', async () => {
    const [, stored, earlier] = STORED[0];
    const { content = [] } = mdManager.parse(BELOW);
    const page = schema.nodeFromJSON({ type: 'doc', content: [stored, ...content] });
    const file = earlier + BELOW.replace('250', '300');
    const { document } = await load(
      file,
      file,
      'notes',
      mdManager,
      {
        readTextAuthorship: async () => ({ ...savedWith(file), wasChangedOnPage: () => true }),
      },
      (opened) => writeFragment(opened, page),
    );

    expect(pageOf(document).child(0).toJSON()).toEqual(page.child(0).toJSON());
    expect(pageOf(document).textContent).toContain('It has ~300 lines.');
  });

  test('follows the file where somebody else took the bold out of it', async () => {
    const [, stored] = STORED[0];
    const { document } = await open(stored, 'Note:this\n', async () =>
      savedWith(`Note:this\n${BELOW}`),
    );

    expect(rendered(document)).toBe(shownFor(`Note:this\n${BELOW}`));
  });
});

test('a note stands without the empty line that an earlier server put below its marker, beside a note that has none', async () => {
  const other = '> [!NOTE]\n> other\n';
  const [earlier, now] = [
    `${other}\n> [!NOTE]\n>\n> abc\n>\n> - one\n`,
    `${other}\n> [!NOTE]\n> abc\n>\n> - one\n`,
  ];
  const { document } = await loadEarlierPage(earlier, now, {
    authorship: savedWith(earlier + BELOW),
  });

  expect(rendered(document)).toBe(shownFor(now + BELOW));
  typeBelow(document);
  expect(document.getText('source').toString()).toBe(
    now + BELOW.replace('Last words', 'Last words, typed'),
  );
});

describe('a line that nobody but others wrote', () => {
  const code = 'run `git commit now` first\n';
  const changedOnPage = (file: string): TextAuthorship => ({
    ...savedWith(file),
    wasChangedOnPage: () => true,
  });

  test('stands with the bold that somebody gave a part of its code and the earlier server did not write', async () => {
    const now = 'run `git `**`commit`**` now` first\n';
    const { document } = await loadEarlierPage(code, now, {
      authorship: changedOnPage(code + BELOW),
    });

    expect(rendered(document)).toBe(shownFor(now + BELOW));
    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      now + BELOW.replace('Last words', 'Last words, typed'),
    );
  });

  function withOneSpellingForItsText(node: JSONContent): JSONContent {
    const content = node.content?.map(withOneSpellingForItsText);
    const [words, last, ...rest] = content ?? [];
    const spelling = words?.marks?.find(({ type }) => type === 'sourceLiteral');
    if (!spelling || last?.text !== '\\' || rest.length > 0) return { ...node, content };
    const attrs = { sourceRaw: `${spelling.attrs?.sourceRaw}\\\\` };
    const text = `${words.text}\\`;
    return { ...node, content: [{ ...words, text, marks: [{ type: 'sourceLiteral', attrs }] }] };
  }

  function loadRow(file: string, now: string, changedCell: string, readCell?: string) {
    let [changed, read] = ['', ''];
    return load(
      file + BELOW,
      now + BELOW,
      'notes',
      mdManager,
      {
        readTextAuthorship: async () => ({
          ...savedWith(file + BELOW),
          wasChangedOnPage: (block) => block === changed,
          wasReadAsItStands: (block) => block === read,
        }),
      },
      (stored) => {
        const page = schema.nodeFromJSON(withOneSpellingForItsText(mdManager.parse(now + BELOW)));
        writeFragment(stored, withoutEscapeMarks(page));
        const cellWith = (words: string) => {
          const { parent } = xmlTextContaining(stored.getXmlFragment('default'), words);
          return blockId(parent as Y.XmlElement);
        };
        changed = cellWith(changedCell);
        if (readCell !== undefined) read = cellWith(readCell);
      },
    );
  }

  test.each([
    ['nobody changed', (cell: string, spaces = '') => `| ${cell} | c ${spaces}|`],
    ['nobody changed and end in a backslash', (cell: string) => `| c \\\\| ${cell} |`],
  ])(
    'stands with the bold on a part of its code in one cell of a table, whose other cells %s',
    async (_what, row) => {
      const head = '| a | b |\n| - | - |\n';
      const file = `${head}${row(code.trim(), '  ')}\n`;
      const now = `${head}${row('run `git `**`commit`**` now` first')}\n`;
      const { document } = await loadRow(file, now, 'commit');

      expect(rendered(document)).toBe(shownFor(now + BELOW));
    },
  );

  test.each([
    [
      'bold',
      '**`commit`**',
      'holds equals signs around a link',
      '==[the plan](https://example.com/plan)==',
      '\\==[the plan](https://example.com/plan)\\==',
      'highlight',
    ],
    [
      'a link',
      '[`commit`](https://example.com/commit)',
      'holds an address in angle brackets',
      '<https://www.example.com/plan>',
      '\\<https://[www.example.com/plan>](https://www.example.com/plan)',
      'link',
    ],
  ])(
    'keeps %s on a part of its code (%s) in one cell of a table, whose other cell %s that an earlier version read otherwise',
    async (_what, formatted, _other, other, readEarlier, format) => {
      const row = (first: string, second: string) =>
        `| a | b |\n| - | - |\n| ${first} | ${second} |\n`;
      const part = `run \`git \`${formatted}\` now\` first`;
      const file = row(code.trim(), other);
      const { document } = await loadRow(file, row(part, readEarlier), 'commit', 'plan');

      expect(rendered(document)).toBe(shownFor(row(part, other) + BELOW));
      const words = xmlTextContaining(document.getXmlFragment('default'), 'plan').toDelta();
      expect(words).toEqual([
        expect.objectContaining({
          attributes: expect.objectContaining({ [format]: expect.anything() }),
        }),
      ]);
      typeBelow(document);
      expect(document.getText('source').toString()).toBe(
        row(part, other) + BELOW.replace('Last words', 'Last words, typed'),
      );
    },
  );

  test('follows its file where that has less bold in a cell than the page, and only another cell was changed there', async () => {
    const head = '| a | b |\n| - | - |\n';
    const [file, now] = [`${head}| one | two |\n`, `${head}| one | **two** |\n`];
    const { document } = await loadRow(file, now, 'one');

    expect(rendered(document)).toBe(shownFor(file + BELOW));
  });

  test('follows its file where the page shows its bold as stars, also after somebody typed in it', async () => {
    const [file, misread] = ['see **one** now\n', 'see \\*\\*one\\*\\* now\n'];
    const { document } = await loadEarlierPage(file, misread, {
      authorship: changedOnPage(file + BELOW),
    });

    expect(rendered(document)).toBe(shownFor(file + BELOW));
  });
});

test.each([
  ['a word typed', 'See [[#Early trains]] right now.\n\nLast words\n'],
  ['a blank line taken out', 'See [[#Early trains]] now.\n\nLast words\n'],
])('attach keeps %s beside a link to a heading before it reached the file', async (edit, now) => {
  const blankLines = edit === 'a word typed' ? '' : '\n\n';
  const file = `See [[#Early trains]] now.\n\n${blankLines}Last words\n`;
  const before = new Y.Doc();
  storeHeadingLinksAsText(before, file);
  before.getText('source').insert(0, file);
  const { document } = await load(
    file,
    file,
    'notes',
    mdManager,
    {
      readTextAuthorship: async () => ({
        ...savedWith(file),
        pageBeforeUnwrittenEdits: Y.encodeStateAsUpdate(before),
      }),
    },
    (stored) => storeHeadingLinksAsText(stored, now),
  );
  expect(rendered(document)).toBe(now);
  typeBelow(document);
  expect(document.getText('source').toString().replace(blankLines, '')).toBe(
    now.replace('Last words', 'Last words, typed'),
  );
});

describe('a page with edits that the server never wrote into its text', () => {
  const file = '# Years\n\nAbove.\n\n+\tone\n+\ttwo\n\nBelow.\n';
  const stateOf = (source: string) => {
    const page = new Y.Doc();
    page.transact(() => composeAndWriteRawBody(page, source, 'agent'));
    return Y.encodeStateAsUpdate(page);
  };
  const open = (
    now: string,
    { text = file, before = text }: { text?: string; before?: string } = {},
  ) =>
    load(text, now, 'notes', mdManager, {
      readTextAuthorship: async () => ({
        ...savedWith(text),
        pageBeforeUnwrittenEdits: stateOf(before),
      }),
    });

  test('is written when it opens, and the lines nobody edited stay as they are', async () => {
    const now = file.replace('Above.', 'Now above.').replace('Below.', 'Below.\n\nAnd more.');
    const { document } = await open(now);

    expect(document.getText('source').toString()).toBe(now);
    expect(rendered(document)).toBe(shownFor(now));
    expect(readBridgeAttachCheck(document)).toBe('unwritten-edits');
  });

  test('keeps the words of an edited line that was spelled in another way than ours', async () => {
    const text = file.replace('Above.', 'one **==two==** three');
    const { document } = await open(text.replace('two', 'twos'), { text });

    const written = file.replace('Above.', 'one ==**twos**== three');
    expect(document.getText('source').toString()).toBe(written);
    expect(rendered(document)).toBe(shownFor(written));
  });

  test.each([
    [
      'around it',
      'One. Also.\n\n==later==\n\nThree. Typed.\n\nFour.\n',
      '<mark title="Due">later</mark>',
    ],
    ['in its place and the line below', 'One.\n\nThree. Typed.\n\nFour.\n', undefined],
  ])(
    'keeps all its words when the edits are %s and the page has no place for a title',
    async (_where, now, kept) => {
      const { document } = await open(now, {
        text: 'One.\n\n<mark title="Due">later</mark>\n\nThree.\n\nFour.\n',
      });

      expect(document.getText('source').toString()).toBe(
        kept === undefined ? now : now.replace('==later==', kept),
      );
      expect(rendered(document)).toBe(now);
    },
  );

  test.each<[string, string, Change]>([
    ['a property', `---\ntitle: A\n---\n\n${file}`, (text) => text.replace('title: A', 'title: B')],
    ['its first property', file, (text) => `---\ntitle: B\n---\n\n${text}`],
    ['words elsewhere', file, (text) => text.replace('Below.', 'Under.')],
  ])('keeps them beside %s that somebody changed in the text', async (_what, before, change) => {
    const now = before.replace('Above.', 'Now above.');
    const { document } = await open(now, { text: change(before), before });

    expect(document.getText('source').toString()).toBe(change(now));
    expect(rendered(document)).toBe(shownFor(parsedBodyOf(change(now))));
  });

  test('takes the next edit like any other page', async () => {
    const { document } = await open(file.replace('Above.', 'Now above.'));
    const words = xmlTextContaining(document.getXmlFragment('default'), 'Below.');
    document.transact(() => words.insert('Below.'.length, ' Typed.'), 'a person');

    expect(document.getText('source').toString()).toBe(
      file.replace('Above.', 'Now above.').replace('Below.', 'Below. Typed.'),
    );
  });

  describe('that are only bold on a part of a code', () => {
    const text = 'Above.\n\nrun `git commit now` first\n\nBelow.\n';
    const now = text.replace('`git commit now`', '`git `**`commit`**` now`');
    const openAfter = (change: Change) =>
      load(change(text), now, 'notes', mdManager, {
        readTextAuthorship: async () => ({
          ...savedWith(text),
          wasChangedOnPage: () => true,
          pageBeforeUnwrittenEdits: stateOf(text),
        }),
      });

    test('is written when it opens', async () => {
      const { document } = await openAfter((same) => same);

      expect(document.getText('source').toString()).toBe(now);
      expect(rendered(document)).toBe(shownFor(now));
    });

    test.each<[string, Change, string]>([
      [
        'in that line',
        (old) => old.replace('first', 'first, then push'),
        text.replace('first', 'first, then push'),
      ],
      ['elsewhere', (old) => old.replace('Below', 'Under'), now.replace('Below', 'Under')],
    ])('keeps what somebody changed %s in the text', async (_where, change, shown) => {
      const { document } = await openAfter(change);

      expect(rendered(document)).toBe(shownFor(shown));
    });
  });

  test('keeps a space in code beside words that somebody changed in the text', async () => {
    const before = 'Above.\n\n```python\nif a:\nprint(1)\n```\n\nBelow.\n';
    const now = before.replace('print', '  print');
    const { document } = await open(now, { text: before.replace('Below', 'Under'), before });

    expect(document.getText('source').toString()).toBe(now.replace('Below', 'Under'));
  });

  test('is read from its text as before when the edits left no words, only a comment for example', async () => {
    const now = file.replace('Above.', 'Now above.');
    const { document } = await open(now, { before: now });

    expect(document.getText('source').toString()).toBe(file);
    expect(rendered(document)).toBe(shownFor(file));
  });
});

describe('a page that the server cannot write into its text', () => {
  const file = 'Above.\n\nBelow.\n';
  const linkWithNumberForTitle = { link: { href: 'https://a.example/', title: 2026 } };
  const reporter = () => {
    const reports: string[] = [];
    const onSaveHeld = (name: string, isHeld: boolean) =>
      reports.push(`${name} ${isHeld ? 'held' : 'written'}`);
    return { reports, onSaveHeld };
  };
  const openHeld = async () => {
    const { reports, onSaveHeld } = reporter();
    const { document, hocuspocus } = await load(file, file, 'notes', mdManager, { onSaveHeld });
    const page = document.getXmlFragment('default');
    const linked = xmlTextContaining(page, 'Below.');
    expect(reports.splice(0)).toEqual(['notes written']);
    document.transact(() => linked.format(0, linked.length, linkWithNumberForTitle));
    expect(reports.splice(0)).toEqual(['notes held']);
    return { document, hocuspocus, page, linked, reports };
  };

  test('gets every edit once it can be written again, and no line twice', async () => {
    const { document } = await load(file, file);
    const page = document.getXmlFragment('default');
    const below = xmlTextContaining(page, 'Below.');

    document.transact(() => below.format(0, below.length, linkWithNumberForTitle));
    document.transact(() => xmlTextContaining(page, 'Above.').insert(0, 'Typed. '));
    expect(document.getText('source').toString()).toBe(file);

    document.transact(() => below.format(0, below.length, { link: null }));
    expect(document.getText('source').toString()).toBe(file.replace('Above.', 'Typed. Above.'));
  });

  test('keeps both forms of a line that somebody else changed in its text meanwhile', async () => {
    withoutDevelopmentChecks();
    const { document } = await load(file, file);
    const page = document.getXmlFragment('default');
    const above = xmlTextContaining(page, 'Above.');
    const below = xmlTextContaining(page, 'Below.');

    document.transact(() => below.format(0, below.length, linkWithNumberForTitle));
    document.transact(() => {
      above.delete(0, above.length);
      above.insert(0, 'On the page.');
    });
    document.transact(() => {
      document.getText('source').delete(0, 'Above.'.length);
      document.getText('source').insert(0, 'In Markdown.');
    });
    document.transact(() => below.format(0, below.length, { link: null }));

    const written = document.getText('source').toString();
    expect(written).toContain('On the page.');
    expect(written).toContain('In Markdown.');
  });

  test('is reported once, and reported written with the edit that takes the cause away', async () => {
    const { document, page, linked, reports } = await openHeld();

    document.transact(() => xmlTextContaining(page, 'Above.').insert(0, 'Typed. '));
    expect(reports).toEqual([]);

    document.transact(() => linked.format(0, linked.length, { link: null }));
    expect(reports).toEqual(['notes written']);
  });

  test.each(PAGES_AN_EARLIER_VERSION_WROTE)(
    'is reported, and gets every edit once it can be written, when it opened with %s in an earlier form',
    async (_what, earlier, now) => {
      const { reports, onSaveHeld } = reporter();
      const { document } = await loadEarlierPage(earlier, now, { onSaveHeld });
      const last = xmlTextContaining(document.getXmlFragment('default'), 'Last words');
      expect(reports.splice(0)).toEqual(['notes written']);

      document.transact(() => last.format(0, 'Last'.length, linkWithNumberForTitle));
      expect(reports.splice(0)).toEqual(['notes held']);
      document.transact(() => last.insert('Last words'.length, ', typed', { link: null }));
      expect(reports).toEqual([]);

      document.transact(() => last.format(0, 'Last'.length, { link: null }));
      expect(reports).toEqual(['notes written']);
      expect(document.getText('source').toString()).toBe(
        now + BELOW.replace('Last words', 'Last words, typed'),
      );
    },
  );

  test('is reported written with the edit that takes the cause away, however recent an edit of its text is', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { reports, onSaveHeld } = reporter();
    const { document } = await load(file, file, 'notes', mdManager, { onSaveHeld });
    const text = document.getText('source');
    document.transact(() => text.insert('Above'.length, ' all'), 'the Markdown view');
    const below = xmlTextContaining(document.getXmlFragment('default'), 'Below.');
    reports.length = 0;

    document.transact(() => below.format(0, below.length, linkWithNumberForTitle));
    document.transact(() => below.format(0, below.length, { link: null }));

    expect(reports).toEqual(['notes held', 'notes written']);
    expect(text.toString()).toBe(file.replace('Above', 'Above all'));
  });

  test('stays reported while only its text is edited', async () => {
    const { document, reports } = await openHeld();

    const text = document.getText('source');
    document.transact(() => text.insert('Above'.length, ' all'), 'the Markdown view');

    expect(reports).toEqual([]);
  });

  test('is reported written once other text takes its place', async () => {
    const { document, reports } = await openHeld();

    document.transact(() => composeAndWriteRawBody(document, 'From another program.\n', 'agent'), {
      context: { origin: 'file-watcher', paired: true },
    });
    expect(reports).toEqual(['notes written']);
    expect(rendered(document)).toBe('From another program.\n');
  });
});

describe('two links side by side that wait for the next change on their page', () => {
  const two = (first: string, second: string) =>
    `Top\n\n- see ${first}\n- see ${second}\n\nLast words\n`;
  const [a, b] = ['[one](https://example.com/1)', '[two](https://example.com/2)'];
  const textInStep = two('one', 'two');

  test.each([
    [
      'one of them is written over',
      (text: string) => text.replace('see one', 'look'),
      `Top\n\n- look\n- see ${b}`,
    ],
    [
      'a line is added above them',
      (text: string) => text.replace('Top\n', 'Top\n\nMore\n'),
      `Top\n\nMore\n\n- see ${a}\n- see ${b}`,
    ],
    [
      'the line above them is taken out',
      (text: string) => text.replace('Top\n\n', ''),
      `- see ${a}\n- see ${b}`,
    ],
  ])('the others stay when %s', async (_what, change, expected) => {
    const { document } = await load(textInStep, two(a, b), 'notes', mdManager, {
      readTextAuthorship: async () => savedWith(textInStep, 'see one', 'see two'),
    });

    writeAsAgent(document, change);
    expect(rendered(document)).toBe(shownFor(`${expected}\n\nLast words\n`));
    typeBelow(document);
    expect(document.getText('source').toString()).toBe(`${expected}\n\nLast words, typed\n`);
  });
});

describe('a waiting line that somebody copies', () => {
  const link = (word: string) => `[${word}](https://example.com/${word})`;
  const PAGES: Record<string, (word: (name: string) => string) => string> = {
    list: (word) => `- ${word('one')}\n- ${word('two')}\n- plain three\n\nLast words\n`,
    table: (word) =>
      `| a | b |\n| - | - |\n| ${word('one')} | c |\n| ${word('two')} | c |\n\nLast words\n`,
  };
  const withoutLinks = (text: string) => text.replace(/\[(\w+)\]\(\S+?\)/g, '$1');
  const lineOf = (text: string) => text.match(/.*\bone\b.*\n/)?.[0] ?? '';

  const inMarkdownView = (document: Y.Doc, change: Change): void => {
    const text = document.getText('source');
    document.transact(
      () => applyFastDiff(text, text.toString(), change(text.toString())),
      'a person',
    );
  };
  const byAgent = (document: Y.Doc, change: Change): void => {
    writeAsAgent(document, change);
  };
  const copyBelow = (text: string) => text.replace(lineOf(text), (line) => line + line);
  const editCopy = (text: string) => {
    const line = lineOf(text);
    return text.replace(line + line, line + line.replace('one', 'also one'));
  };
  const takeCopyBack = (text: string) => text.replace(lineOf(text), '');

  test.each([
    ['in the Markdown view and edits', 'list', inMarkdownView, [copyBelow, editCopy]],
    ['in the Markdown view and takes back', 'list', inMarkdownView, [copyBelow, takeCopyBack]],
    ['as a table row and edits', 'table', inMarkdownView, [copyBelow, editCopy]],
    ['as an agent and edits', 'list', byAgent, [copyBelow, editCopy]],
  ])('%s is there as often as in the file', async (_what, kind, by, changes) => {
    const textInStep = PAGES[kind]((name) => name);
    const { document } = await load(textInStep, PAGES[kind](link), 'notes', mdManager, {
      readTextAuthorship: async () => savedWith(textInStep, 'one', 'two'),
    });

    for (const change of changes) by(document, change);
    const file = document.getText('source').toString();
    expect(file).toBe(changes.reduce((text, change) => change(text), textInStep));
    typeBelow(document);

    const written = document.getText('source').toString();
    expect(written).toContain(link('one'));
    expect(withoutLinks(written)).toBe(file.replace('Last words', 'Last words, typed'));
  });

  test.each([
    ['somebody', inMarkdownView],
    ['an agent', byAgent],
  ])('stands in its new form again once %s took back a change in it', async (_who, by) => {
    const textInStep = PAGES.list((name) => name);
    const { document } = await load(textInStep, PAGES.list(link), 'notes', mdManager, {
      readTextAuthorship: async () => savedWith(textInStep, 'one', 'two'),
    });

    by(document, (text) => text.replace('one', 'once'));
    by(document, (text) => text.replace('three', '3'));
    by(document, (text) => text.replace('once', 'one'));
    typeBelow(document);

    expect(document.getText('source').toString()).toBe(
      PAGES.list(link).replace('three', '3').replace('Last words', 'Last words, typed'),
    );
  });

  test.each([
    ['in another section', 'Last', '## Ben\n\nOpen the folder\n\nLast'],
    ['above the new words', 'Use', 'Open the folder\n\nUse'],
  ])(
    'does not give its form to the same words that somebody writes %s once it is gone',
    async (_where, place, words) => {
      const file = '## Ana\n\nOpen the folder\n\nLast words\n';
      const page = file.replace('folder', 'folder **C:\\\\ana**');
      const { document } = await load(file, page, 'notes', mdManager, {
        readTextAuthorship: async () => savedWith(file, file),
      });

      writeAsAgent(document, (text) => text.replace('Open the folder', 'Use the app'));
      const { written } = writeAsAgent(document, (text) => text.replace(place, words));
      typeBelow(document);

      expect(document.getText('source').toString()).toBe(
        written.replace('Last words', 'Last words, typed'),
      );
    },
  );

  test('stands again on a page where nothing else waited, once an agent took back their change', async () => {
    const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;
    const { document } = await loadEarlierPage(earlier, now);

    byAgent(document, (text) => text.replace('our site', 'it'));
    byAgent(document, (text) => text.replace('it', 'our site').replace('-\t', '*\t'));
    expect(settlePendingFragmentForPublication(document)).toBe(true);
    expect(document.getText('source').toString()).toContain(earlier);
    typeBelow(document);

    expect(document.getText('source').toString()).toContain(now);
  });

  test('stays as the file has it when the page was written before somebody took back their change', async () => {
    const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;
    const { document } = await loadEarlierPage(earlier, now);

    byAgent(document, (text) => text.replace('our site', 'it'));
    typeBelow(document);
    byAgent(document, (text) => text.replace('it', 'our site'));
    typeBelow(document);

    expect(document.getText('source').toString()).toContain(earlier);
  });

  test('is there as often as in the file when the page is opened again', async () => {
    const [earlier, copied] = [PAGES.list((name) => name), copyBelow(PAGES.list((name) => name))];
    const page = copied.replace('- one', `- ${link('one')}`).replace('two', link('two'));
    const { document } = await load(copied, page, 'notes', mdManager, {
      readTextAuthorship: async () =>
        writtenInTurn(['others', ''], ['server', earlier], ['others', copied]),
    });

    typeBelow(document);

    const written = document.getText('source').toString();
    expect(written).toContain(link('two'));
    expect(withoutLinks(written)).toBe(copied.replace('Last words', 'Last words, typed'));
  });
});

test.each([
  ['three backticks', '```', '\\`\\`\\`'],
  ['three tildes', '~~~', '\\~\\~\\~'],
  ['two dollar signs', '$$', '\\$\\$'],
])(
  'words between %s that somebody typed read as the file has them',
  async (_what, frame, words) => {
    const around = (sign: string) => `${sign}\n\nask Ana\n\nand Ben\n\n${sign}\n${BELOW}`;
    const file = around(frame);

    for (const byServer of [`${frame}\n`, file]) {
      const { document } = await load(file, around(words), 'notes', mdManager, {
        readTextAuthorship: async () => savedWith(file, byServer),
      });
      expect(rendered(document)).toBe(shownFor(file));
    }
  },
);

test('a link stands beside a paragraph that only the page has, which follows the file', async () => {
  const file = 'First words\n\nSee our plan now\n\nLast words\n';
  const link = file.replace('our plan', '[our plan](https://example.com/a)');
  const { document } = await load(
    file,
    link.replace('See', 'A line more\n\nSee'),
    'notes',
    mdManager,
    {
      readTextAuthorship: async () => savedWith(file, file),
    },
  );

  expect(rendered(document)).toBe(shownFor(link));
});

test('a link stands below an empty line of an agent that the page does not have', async () => {
  const file = `- one\n\n- see two\n${BELOW}`;
  const link = '- see [two](https://example.com/2)';
  const { document } = await load(file, `- one\n${link}\n${BELOW}`, 'notes', mdManager, {
    readTextAuthorship: async () => savedWith(file, 'two'),
  });

  expect(rendered(document)).toBe(shownFor(`- one\n\n${link}\n${BELOW}`));
});

test('a link stands in a list that begins right below its heading', async () => {
  const file = `## Plan\n- see our plan\n- two\n${BELOW}`;
  const link = file.replace('our plan', '[our plan](https://example.com/a)');
  const { document } = await load(file, link, 'notes', mdManager, {
    readTextAuthorship: async () => savedWith(file, 'see our plan'),
  });

  expect(rendered(document)).toBe(shownFor(link));
  typeBelow(document);
  expect(document.getText('source').toString()).toBe(
    link.replace('Last words', 'Last words, typed'),
  );
});

test('two like lines that the page shows with different words follow the file, so that no section gets the words of the other', async () => {
  const sections = [
    ['## Ana', 'Open the folder', '**C:\\\\ana**'],
    ['## Ben', 'Open the folder', '**C:\\\\ben**'],
  ];
  const withPath = ([heading, words, path]: string[]) => `${heading}\n\n${words} ${path}\n\n`;
  const withoutPath = ([heading, words]: string[]) => `${heading}\n\n${words}\n\n`;
  const file = `${sections.map(withoutPath).join('')}Last words\n`;
  const { document } = await load(
    file,
    `${sections.map(withPath).join('')}Last words\n`,
    'notes',
    mdManager,
    { readTextAuthorship: async () => savedWith(file, file) },
  );

  const swapped = `${sections.toReversed().map(withoutPath).join('')}Last words\n`;
  writeAsAgent(document, () => swapped);
  typeBelow(document);

  expect(document.getText('source').toString()).toBe(
    swapped.replace('Last words', 'Last words, typed'),
  );
});

test('a callout in a quote that an earlier version read inside out follows its file', async () => {
  const quote = '> > [!NOTE]\n> > abc';
  const file = `${quote}\n${BELOW}`;
  const { document } = await load(
    file,
    file,
    'notes',
    mdManager,
    { readTextAuthorship: async () => savedWith(file, quote) },
    (stored) => {
      const { content = [], ...doc } = mdManager.parse(`> [!NOTE]\n> > abc\n${BELOW}`);
      const [callout, ...below] = content;
      const insideOut = { ...callout, attrs: { ...callout?.attrs, sourceRaw: quote } };
      writeFragment(stored, schema.nodeFromJSON({ ...doc, content: [insideOut, ...below] }));
    },
  );

  expect(rendered(document)).toBe(shownFor(file));
});

describe('a note on lines of its own that an earlier version stored', () => {
  const openStored = (file: string) =>
    load(file, file, 'notes', mdManager, {}, (stored) => {
      const page = schema.nodeFromJSON(mdManager.parse(file));
      const older = new Transform(page);
      page.descendants((node, at) => {
        if (node.type.name === 'tableCell') older.setNodeAttribute(at, 'colwidth', [120]);
        if (node.type.name !== 'commentBlock') return;
        const layout = node.attrs.sourceForm === 'html' ? 'inline' : 'block';
        older.setNodeAttribute(at, 'sourceLayout', layout);
      });
      writeFragment(stored, older.doc);
    });

  test.each([
    ['an HTML comment', '<!--\nask Ana\n-->'],
    ['an HTML comment with indented lines', '<!--\n  ask Ana\n  and Ben\n-->'],
    ['a note between `%%` marks', '%%\nask Ana\n%%'],
    ['one of two notes', '<!-- first -->\n\n<!--\nask Ana\n-->'],
  ])('leaves a table below it the widths somebody set: %s', async (_note, note) => {
    const file = `${note}\n\n| a | b |\n| - | - |\n| c | d |\n\nLast words\n`;
    const { document } = await openStored(file);
    expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);

    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      file.replace('Last words', 'Last words, typed'),
    );
  });

  test.each([
    ['a space', 'ask nowhere', 'ask now here'],
    ['a backslash in code', 'ask `a*b`', 'ask `a\\*b`'],
  ])('keeps an edit in it that the server never wrote: %s', async (_edit, before, after) => {
    const file = `%%\n${before}\n%%\n\nLast words\n`;
    const stored = (words: string) => {
      const page = mdManager.parse(file.replace(before, words));
      const older = new Transform(schema.nodeFromJSON(page));
      return older.setNodeAttribute(0, 'sourceLayout', 'block').doc;
    };
    const written = new Y.Doc();
    written.getText('source').insert(0, file);
    writeFragment(written, stored(before));
    const { document } = await load(
      file,
      file,
      'notes',
      mdManager,
      {
        readTextAuthorship: async () => ({
          ...savedWith(file),
          pageBeforeUnwrittenEdits: Y.encodeStateAsUpdate(written),
        }),
      },
      (page) => writeFragment(page, stored(after)),
    );

    expect(document.getText('source').toString()).toContain(after);
  });

  test.each([
    ['<!--', '-->'],
    ['%%', '%%'],
  ])('stays on lines of its own when somebody edits it: %s', async (open, close) => {
    const file = `${open}\nask Ana\n${close}\n\nLast words\n`;
    const { document } = await openStored(file);
    const note = xmlTextContaining(document.getXmlFragment('default'), 'ask Ana');
    document.transact(() => note.insert('ask Ana'.length, ' first'), 'a person');

    expect(document.getText('source').toString()).toBe(file.replace('Ana', 'Ana first'));
  });
});

describe('ranges that an earlier version crossed out', () => {
  function withTildesStruck(node: JSONContent): JSONContent[] {
    if (node.text === undefined)
      return [{ ...node, content: node.content?.flatMap(withTildesStruck) }];
    const [before, struck, ...after] = node.text.split('~');
    if (after.length === 0) return [node];
    const strike = { type: 'strike', attrs: { sourceDelimiter: '~' } };
    return [
      { ...node, text: before },
      { ...node, text: struck, marks: [...(node.marks ?? []), strike] },
      { ...node, text: after.join('~') },
    ].filter(({ text }) => text !== '');
  }

  function struckPage(file: string): PmNode {
    const page = schema.nodeFromJSON(withTildesStruck(mdManager.parse(file))[0]);
    expect(mdManager.serialize(page.toJSON())).toBe(file);
    return page;
  }

  const openStruck = (
    file: string,
    change = (page: PmNode) => page,
    extension: Partial<ServerObserverExtensionOptions> = {},
  ) =>
    load(file, file, 'notes', mdManager, extension, (stored) =>
      writeFragment(stored, change(struckPage(file))),
    );

  test.each([
    ['a paragraph', 'We expect 10~20 people, 5~6 tables.\n'],
    ['bold words', '**We expect 10~20 people, 5~6 tables.**\n'],
    ['an item of a list', '- 10~20, 30~40\n'],
    ['a cell of a table', '| a | b |\n| - | - |\n| 10~20 people, 5~6 tables | c |\n'],
    ['a line whose second tilde ends a word', 'Use 10~20 and append name~\n'],
    ['a line whose first tilde begins a word', 'Give or take ~10, or 20~30.\n'],
    ['a line with emoji beside the tildes', '🎉~new~🎉\n'],
  ])('show again in %s, and the file stays as it is', async (_where, line) => {
    const file = `${line}\nLast words\n`;
    const { document } = await openStruck(file);
    expect(rendered(document)).toBe(shownFor(file));
    expect(document.getText('source').toString()).toBe(file);

    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      file.replace('Last words', 'Last words, typed'),
    );
  });

  test('keep the comments on their words, a space at their end and the widths of a table', async () => {
    const file = '| a | b |\n| - | - |\n| 1~2, 3~4 | d |\n\n10~20 people, 30~40 tables\n';
    const { document } = await openStruck(file, (page) => {
      const struck = rangeOf(page, '20 people, 30');
      const change = new Transform(withThread(withSpaceAtEnd(page), 'people', 'on-a-word'));
      change.doc.descendants((node, at) => {
        if (node.type.name === 'tableCell') change.setNodeAttribute(at, 'colwidth', [120]);
      });
      const thread = schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId: 'over-ranges' });
      const all = change.addMark(struck.from - 2, struck.to + 2, thread).doc;
      return withThread(all, 'tables ', 'at-the-end');
    });
    const page = document.getXmlFragment('default').toString();
    expect(page).not.toContain('strike');
    expect(page).toContain('1~2, 3~4');
    expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);
    expect(threadPassages(document)).toEqual({
      'on-a-word': ['people'],
      'over-ranges': ['10~20 people, 30~40'],
      'at-the-end': ['tables '],
    });
  });

  test('keep a comment on a line of nothing but ranges, and add no space behind a tag', async () => {
    const file = '- 10~20, 30~40\n\n10~20 people, 5~6 tables #plan\n';
    const { document } = await openStruck(file, (page) => withThread(page, '20, 30', 'on-ranges'));
    expect(threadPassages(document)).toEqual({ 'on-ranges': ['20, 30'] });
    const page = document.getXmlFragment('default').toString();
    expect(page).toContain('<tag value="plan"></tag></paragraph>');
  });

  test('show again beside a blank line and an unknown component', async () => {
    const component = '<UnknownWidget>\n\nAbout ~10 people.\n\n</UnknownWidget>';
    const file = `10~20 people, 30~40 tables\n\n${component}\n`;
    const { document } = await openStruck(
      file,
      (page) => new Transform(page).insert(page.content.size, schema.node('paragraph')).doc,
    );

    expect(document.getXmlFragment('default').toString()).not.toContain('strike');
  });

  test('show again where the strike had also torn the bold apart', async () => {
    const file = '30~40 people, **5~6 tables**\n\nLast words\n';
    const { document } = await load(file, file, 'notes', mdManager, {}, (stored) => {
      const page = mdManager.parse(file);
      const [line, ...below] = page.content ?? [];
      const strike = { type: 'strike', attrs: { sourceDelimiter: '~' } };
      const torn = [
        { type: 'text', text: '30' },
        { type: 'text', text: '40 people, **5', marks: [strike] },
        { type: 'text', text: '6 tables**' },
      ];
      writeFragment(
        stored,
        schema.nodeFromJSON({ ...page, content: [{ ...line, content: torn }, ...below] }),
      );
    });

    expect(rendered(document)).toBe(shownFor(file));
    expect(document.getText('source').toString()).toBe(file);
  });

  const LINE = '10~20 people, 5~6 tables, `a~b`';
  const endOfLine = (page: PmNode) => page.child(0).nodeSize - 1;
  test.each<[string, (page: PmNode) => PmNode, string]>([
    [
      'a word made bold',
      (page) => {
        const { from, to } = rangeOf(page, 'tables');
        return new Transform(page).addMark(from, to, schema.mark('strong')).doc;
      },
      LINE.replace('tables', '**tables**'),
    ],
    [
      'the line made a heading',
      (page) =>
        new Transform(page).setBlockType(1, endOfLine(page), schema.nodes.heading, { level: 2 })
          .doc,
      `## ${LINE}`,
    ],
    [
      'a tilde taken out of code',
      (page) => {
        const { from } = rangeOf(page, 'a~b');
        return new Transform(page).delete(from + 1, from + 2).doc;
      },
      LINE.replace('a~b', 'ab'),
    ],
    [
      'words typed behind them',
      (page) => new Transform(page).insert(endOfLine(page), schema.text(' and chairs')).doc,
      `${LINE} and chairs`,
    ],
  ])(
    'keep an edit on their line that the server never wrote, and show again at the next opening: %s',
    async (_edit, change, line) => {
      const file = `${LINE}\n\nLast words\n`;
      const before = new Y.Doc();
      before.getText('source').insert(0, file);
      writeFragment(before, struckPage(file));
      const { document } = await openStruck(file, change, {
        readTextAuthorship: async () => ({
          ...savedWith(file),
          pageBeforeUnwrittenEdits: Y.encodeStateAsUpdate(before),
        }),
      });
      const written = document.getText('source').toString();
      expect(written.replaceAll('\\~', '~')).toBe(file.replace(LINE, line));

      const next = await load(written, written, 'notes', mdManager, {}, (stored) =>
        writeFragment(stored, pageOf(document)),
      );
      expect(rendered(next.document)).toBe(shownFor(written));
      expect(next.document.getText('source').toString()).toBe(written);
    },
  );
});

test.each(['this is ~old~ and ~~older~~\n', 'See ~old~[now](https://example.com/).\n'])(
  'a word crossed out with single tildes stays as it is stored: %s',
  async (file) => {
    const { document, updates } = await load(file, file);
    expect(document.getXmlFragment('default').toString()).toContain('sourceDelimiter="~"');
    expect(updates).toEqual([]);
  },
);

describe('a line that an earlier version read otherwise', () => {
  const words = (text: string, href?: string): JSONContent => ({
    type: 'text',
    text,
    marks: href === undefined ? [] : [{ type: 'link', attrs: { href, linkStyle: 'inline' } }],
  });
  const TAG = { type: 'hardBreak', attrs: { hardBreakStyle: 'html', sourceRaw: '<br>' } };
  const NOTE = [words('June'), TAG, words('_[Corrected: July]_')];

  function openStored(file: string, page: JSONContent, change = (stored: PmNode) => stored) {
    return load(
      file,
      file,
      'notes',
      mdManager,
      { readTextAuthorship: async () => savedWith(file, file) },
      (document) => writeFragment(document, change(schema.nodeFromJSON(page))),
    );
  }

  function openReadAs(file: string, stored: JSONContent[], change?: (page: PmNode) => PmNode) {
    const page = mdManager.parse(file);
    let line: JSONContent = page;
    while (line.type !== 'paragraph')
      [line] = (line.content ?? []).filter(({ type }) => type !== 'codeBlock');
    line.content = stored;
    return openStored(file, page, change);
  }

  function expectPageAndFileKept(document: Y.Doc, file: string) {
    expect(pageOf(document).toJSON()).toEqual(schema.nodeFromJSON(mdManager.parse(file)).toJSON());

    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      file.replace('Last words', 'Last words, typed'),
    );
  }

  test('keeps braces in a picture description on reopening and typing below it', async () => {
    const picture = '![Bay {/* tide */} {day}](bay.png)';
    const file = `${picture}\n\nLast words\n`;
    const earlier = mdManager.parse('![Bay /\\* tide \\*/ day](bay.png)\n\nLast words\n');
    const { document } = await openStored(
      file,
      earlier,
      (page) => new Transform(page).setNodeAttribute(0, 'sourceRaw', picture).doc,
    );

    expect.soft(pageOf(document).child(0).attrs.props.alt).toBe('Bay {/* tide */} {day}');
    typeBelow(document);
    expect(document.getText('source').toString()).toBe(`${picture}\n\nLast words, typed\n`);
  });

  test.each<[string, string, JSONContent[]]>([
    ['italics behind a line-break tag', 'June<br>_[Corrected: July]_\n', NOTE],
    ['italics behind one in a table', '| June<br>_[Corrected: July]_ | b |\n| - | - |\n', NOTE],
    [
      'italics behind one in a callout, where it stands as text',
      '<Callout type="info">\n  June<br>_[Corrected: July]_\n</Callout>\n',
      [words('June<br>_[Corrected: July]_')],
    ],
    [
      'a bold link in front of one',
      '**[one](https://example.com/a)**<br>two\n',
      [words('**'), words('one', 'https://example.com/a'), words('**'), TAG, words('two')],
    ],
    [
      'a web address in brackets',
      'See [https://example.com] today\n',
      [words('See ['), words('https://example.com', 'https://example.com'), words('] today')],
    ],
    [
      'a mail address in brackets',
      'Ask [me@example.org] today\n',
      [words('Ask ['), words('me@example.org', 'mailto:me@example.org'), words('] today')],
    ],
    [
      'a web address in brackets above the same words with another link',
      'See [www.example.org] today\n\nSee [[www.example.org](www.example.org)] today\n',
      [words('See ['), words('www.example.org', 'http://www.example.org'), words('] today')],
    ],
  ])('follows the file, which stays as it is: %s', async (_what, line, stored) => {
    const file = `${line}\nLast words\n`;
    const { document } = await openReadAs(file, stored);
    expectPageAndFileKept(document, file);
  });

  test.each([
    ['a page link', 'Link [[Plan|A &amp; B]] today\n'],
    ['an embedded page', 'See ![[Plan|A &amp; B]] today\n'],
    ['a footnote', 'See this[^a&amp;b] today\n\n[^a&amp;b]: great\n'],
    ['a reference', 'Use [site][x { y] today\n\n[x { y]: https://example.org\n'],
    ['a property', '<Callout title="A &amp; B">\n  Body\n</Callout>\n'],
  ])(
    'gets the signs of the file back that were stored as placeholders: %s',
    async (_what, line) => {
      const file = `${line}\nLast words\n`;
      const stored = JSON.parse(JSON.stringify(mdManager.parse(file)), (name, value) =>
        typeof value === 'string' && !['text', 'sourceRaw'].includes(name)
          ? value.replaceAll('&amp;', '\uE100amp\uE101').replaceAll('{', '\uE004')
          : value,
      );
      const { document } = await openStored(file, stored);
      expectPageAndFileKept(document, file);
    },
  );

  test('leaves a line alone that the file holds in two readings', async () => {
    const italic = 'June<br>_[Corrected: July]_\n\n';
    const file = `${italic}June<br>\\_[Corrected: July]\\_\n\n${italic}Last words\n`;
    const page = mdManager.parse(file);
    if (page.content) page.content[1].content = NOTE;
    const { document } = await openStored(file, page);
    expect(rendered(document)).toBe(file);

    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      file.replace('Last words', 'Last words, typed'),
    );
  });

  const code = (text: string): JSONContent => ({ type: 'text', text, marks: [{ type: 'code' }] });
  test.each<[string, string, JSONContent[]]>([
    [
      'a web address that leads to another page',
      'See [www.example.org] today',
      [words('See ['), words('www.example.org', 'https://www.example.org'), words('] today')],
    ],
    [
      'a web address that leads to a page of its name',
      'See [www.example.org] today',
      [words('See ['), words('www.example.org', 'www.example.org'), words('] today')],
    ],
    [
      'a mail address that leads to the web',
      'Ask [me@example.org] today',
      [words('Ask ['), words('me@example.org', 'http://me@example.org'), words('] today')],
    ],
    [
      'a mail address that leads to a page of its name',
      'Ask [me@example.md] today',
      [words('Ask ['), words('me@example.md', 'me@example.md'), words('] today')],
    ],
    [
      'the second of three links, which leads where the third does',
      '[Mail](mailto:me@example.org) or [me@example.org] or [Web](http://me@example.org)',
      [
        words('Mail', 'mailto:me@example.org'),
        words(' or ['),
        words('me@example.org', 'http://me@example.org'),
        words('] or '),
        words('Web', 'http://me@example.org'),
      ],
    ],
    [
      'code beside an address in brackets',
      'See [https://example.com] or `me@example.org` today',
      [
        words('See ['),
        words('https://example.com', 'https://example.com'),
        words('] or '),
        code('[me@example.org](http://me@example.org)'),
        words(' today'),
      ],
    ],
    [
      'two pieces of code beside one that changed places',
      'See [https://example.com] or `a*b` or `a\\*b`',
      [
        words('See ['),
        words('https://example.com', 'https://example.com'),
        words('] or '),
        code('a\\*b'),
        words(' or '),
        code('a*b'),
      ],
    ],
  ])('keeps what somebody just changed: %s', async (_what, line, stored) => {
    const { document } = await openReadAs(`${line}\n\nLast words\n`, stored);
    const page = pageOf(document).child(0).toJSON();
    expect(page).toEqual(schema.nodeFromJSON({ type: 'paragraph', content: stored }).toJSON());

    typeBelow(document);
    const written = schema.nodeFromJSON(mdManager.parse(document.getText('source').toString()));
    expect(written.lastChild?.textContent).toBe('Last words, typed');
    expect(written.child(0).toJSON()).toEqual(page);
    expect(pageOf(document).child(0).toJSON()).toEqual(page);
  });

  test('goes on showing a line-break tag that somebody typed as text', async () => {
    const file = 'Type <br>\\_\\_here\\_\\_\n\nLast words\n';
    const { document } = await openReadAs(file, [words('Type <br>__here__')]);
    expect(pageOf(document).textContent).toContain('Type <br>__here__');
  });

  test('gets its signs back when an older app pastes it with placeholders', async () => {
    const file = 'Last words\n';
    const pasted = `Link [[Plan|A &amp; B]] today\n\n${file}`;
    const page = mdManager.parse(pasted);
    const link = page.content?.[0]?.content?.[1];
    assert(link?.type === 'wikiLink');
    link.attrs = { ...link.attrs, alias: 'A \uE100amp\uE101 B' };
    const { document } = await openStored(file, mdManager.parse(file));
    writeFragment(document, schema.nodeFromJSON(page));
    expect(document.getText('source').toString()).toBe(pasted);
    expect(rendered(document)).toBe(pasted);
  });

  test('keeps a typed icon that is one of the placeholders', async () => {
    const file = '<Callout title="\uE004 timer">\n  Body\n</Callout>\n\nLast words\n';
    const { document } = await openStored(file, mdManager.parse(file));
    expectPageAndFileKept(document, file);
  });

  test.each<[string, JSONContent[], string]>([
    ['June<br>_[Corrected: July]_', NOTE, 'Corrected'],
    [
      'See [https://example.com] today',
      [words('See ['), words('https://example.com', 'https://example.com'), words('] today')],
      'example',
    ],
    [
      '```\nJune<br>_[Corrected]_\n```\n\n<Callout type="info">\n  June<br>_[Corrected]_\n</Callout>',
      [words('June<br>_[Corrected]_')],
      '_',
    ],
  ])('keeps a comment on its words: %s', async (line, stored, passage) => {
    const file = `${line}\n\nLast words\n`;
    const { document } = await openReadAs(file, stored, (page) =>
      withThread(page, passage, 'on-a-word'),
    );
    expect(threadPassages(document)).toEqual({ 'on-a-word': [passage] });

    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      file.replace('Last words', 'Last words, typed'),
    );
  });
});

describe('a line that an earlier version once read as words, stars and all', () => {
  const LINES: [string, string][] = [
    ['an item of a list', '- see **one**\n- see **two**\n'],
    ['a row of a table', '| a | b |\n| - | - |\n| see **one** | c |\n| see **two** | c |\n'],
    ['a paragraph of a quote', '> see **one**\n>\n> see **two**\n'],
    ['a heading', '# see **one**\n\n## see **two**\n'],
    ['a list in a quote', '> - see **one**\n> - see **two**\n'],
    ['a paragraph with a sign of its own', 'see **one** \u{F0000}1\u{F0000}\n\nsee **two**\n'],
    ['a line inside a paragraph', 'see **one**\n\nabove\nsee **two**\nbelow\n'],
    [
      'a paragraph beside a component of several lines',
      'see **one**\n\n<Callout type="note">\n\nA tip\n\n</Callout>\n\nsee **two**\n',
    ],
    [
      'a paragraph beside a callout with a title',
      '> [!TIP] Tip with **bold** end\n> The body.\n\nsee **one**\n\nsee **two**\n',
    ],
  ];
  const FILE = 'see **one**\n\nsee **two**\n';
  const withStarsAsWords = (word: string, file: string) =>
    file.replace(`**${word}**`, `\\*\\*${word}\\*\\*`);

  function withWords(node: JSONContent, misread: readonly string[]): JSONContent {
    const [first, bold, rest] = node.content ?? [];
    if (bold?.text === undefined || !misread.includes(bold.text))
      return node.content
        ? { ...node, content: node.content.map((child) => withWords(child, misread)) }
        : node;
    const text = `${first.text}**${bold.text}**${rest?.text ?? ''}`;
    return { ...node, content: [{ type: 'text', text }] };
  }

  function openMisread(file: string, wasRead: Record<string, boolean>, change = withWords) {
    const read = new Map<string, string>();
    const lines = linesOf(file + BELOW);
    return load(
      file + BELOW,
      file + BELOW,
      'notes',
      mdManager,
      {
        readTextAuthorship: async () => ({
          ...savedWith(file + BELOW, file),
          wasReadAsItStands: (block, inText) => lines.slice(...inText).join('') === read.get(block),
        }),
      },
      (stored) => {
        const page = change(mdManager.parse(file + BELOW), Object.keys(wasRead));
        writeFragment(stored, schema.nodeFromJSON(page));
        for (const [word, asItStands] of Object.entries(wasRead)) {
          const { parent } = xmlTextContaining(stored.getXmlFragment('default'), word);
          const line = lines.find((text) => text.includes(word)) ?? '';
          if (asItStands) read.set(blockId(parent as Y.XmlElement), line);
        }
      },
    );
  }

  test.each(LINES)(
    'follows the file in %s that was read as it stands, and stands where the server wrote it later',
    async (_where, file) => {
      const { document } = await openMisread(file, { one: false, two: true });

      expect(rendered(document)).toBe(shownFor(withStarsAsWords('one', file) + BELOW));
    },
  );

  test('follows the file in a line that is nothing but a formula', async () => {
    const file = `$x$\n\n${BELOW}`;
    let block = '';
    const { document } = await load(
      file,
      file,
      'notes',
      mdManager,
      {
        readTextAuthorship: async () => ({
          ...savedWith(file, file),
          wasReadAsItStands: (id) => id === block,
        }),
      },
      (stored) => {
        const page = mdManager.parse(file);
        const [paragraph] = page.content ?? [];
        paragraph.content = [{ type: 'mathInline', attrs: { formula: 'x' } }];
        writeFragment(stored, schema.nodeFromJSON(page));
        block = blockId(stored.getXmlFragment('default').get(0) as Y.XmlElement);
      },
    );

    typeBelow(document);

    expect(document.getText('source').toString()).toBe(
      file.replace('Last words', 'Last words, typed'),
    );
  });

  test.each([
    ['', (words: string) => `${words}\n`],
    [', in a cell of a table', (words: string) => `| a | b |\n| - | - |\n| ${words} | c |\n`],
  ])('stands where it shows words that its line does not have%s', async (_where, lineWith) => {
    const [file, page] = [lineWith('see one end'), lineWith('see **the** one end')];
    const { document } = await openMisread(file, { see: true }, () =>
      withWords(mdManager.parse(page + BELOW), ['the']),
    );

    expect(rendered(document)).toBe(shownFor(withStarsAsWords('the', page) + BELOW));
  });

  test('stands where the page does not read back with as many blocks', async () => {
    const file = `${FILE}\n> quote\n`;
    const withEmptyParagraph = (page: JSONContent, misread: readonly string[]) => {
      const { content = [], ...doc } = withWords(page, misread);
      content[2]?.content?.push({ type: 'paragraph' });
      return { ...doc, content };
    };
    const { document } = await openMisread(file, { two: true }, withEmptyParagraph);

    expect(rendered(document)).toContain(withStarsAsWords('two', FILE));
  });
});

test('a link that waits stays when an agent changed the next line of its paragraph, with a comment and a blank typed at its end', async () => {
  const file = `see our plan\nand more\n${BELOW}`;
  const page = file.replace('our plan', '[our plan](https://example.com/a)');
  let block = '';
  const { document } = await load(
    file,
    page,
    'notes',
    mdManager,
    {
      readTextAuthorship: async () => ({
        ...savedWith(file, 'see our plan'),
        wasReadAsItStands: (id) => id === block,
      }),
    },
    (stored) => {
      const typed = mdManager.parse(page);
      const lastWords = typed.content?.[0].content?.at(-1);
      if (lastWords) lastWords.text += ' ';
      const read = schema.nodeFromJSON(typed);
      writeFragment(stored, withThread(read, 'and', 'a-comment'));
      block = blockId(stored.getXmlFragment('default').get(0) as Y.XmlElement);
    },
  );

  expect(rendered(document)).toBe(shownFor(page));
});

describe('the lines nobody touched stay as the file has them with the first change of a page', () => {
  const PRICE = 'The new price is $12, the old one was 18$ per month.\n';
  const words = (text: string): JSONContent => ({ type: 'text', text });
  const formula = (attrs: JSONContent['attrs']): JSONContent => ({ type: 'mathInline', attrs });
  const cell = (text: string, attrs?: JSONContent['attrs']): JSONContent => ({
    type: 'tableCell',
    attrs,
    content: [{ type: 'paragraph', content: [words(text)] }],
  });
  const PAGES: [string, string, (page: JSONContent) => void, string, string][] = [
    [
      'a link waits',
      'See our site now.\n',
      ({ content = [] }) => {
        content[0].content = mdManager.parse(
          'See [our site](https://example.com/b) now.\n',
        ).content?.[0].content;
      },
      'See [our site](https://example.com/b) now.\n',
      'href="https://example.com/b"',
    ],
    [
      'a price was read as a formula',
      PRICE,
      ({ content = [] }) => {
        const attrs = { formula: '12, the old one was 18', sourceDelimiter: '$' };
        content[0].content = [words('The new price is '), formula(attrs), words(' per month.')];
      },
      PRICE,
      PRICE.trim(),
    ],
    [
      'formulas were written as something else',
      'Say $a*b*c$ and $x$5 now.\n',
      ({ content = [] }) => {
        const single = (tex: string) => formula({ formula: tex, sourceDelimiter: '$' });
        content[0].content = [
          words('Say '),
          single('a*b*c'),
          words(' and '),
          single('x'),
          words('5 now.'),
        ];
      },
      'Say $$a*b*c$$ and $$x$$5 now.\n',
      'formula="a*b*c"',
    ],
    [
      'a formula waits that does not read back as it is',
      'Say $$x$$\n',
      ({ content = [] }) => {
        content[0].content = [
          { ...words('Say'), marks: [{ type: 'strong' }] },
          words(' '),
          formula({ formula: 'x' }),
        ];
      },
      '**Say** $$x$$\n',
      'formula="x"',
    ],
    [
      'the cells of a table are merged',
      '| a | b |\n| - | - |\n| c |  |\n| d | e |\n',
      ({ content = [] }) => {
        content[0].content?.splice(1, 1, {
          type: 'tableRow',
          content: [cell('c', { colspan: 2 })],
        });
      },
      '| a | b |\n| - | - |\n| c |  |\n| d | e |\n',
      'colspan="2"',
    ],
  ];
  const UNTOUCHED = `
It has ~250 lines.

请看**[计划](https://example.com/a)**今天

x ~ y * z _ w [ q

<Callout type="note">
  A tip
</Callout>

Last words
`;
  const writeWord = (text: string) => text.replace('Last words', 'Last words, typed');
  const withMore = (text: string) => `${text}\nMore\n`;
  const FIRST_CHANGES: [string, (document: Y.Doc) => void, (file: string) => string][] = [
    ['a letter on the page', () => {}, (file) => file],
    [
      'a change in the Markdown view',
      (document) => {
        const text = document.getText('source');
        document.transact(() => text.insert(text.length, withMore('')), 'a person');
      },
      withMore,
    ],
    ['an edit by an agent', (document) => writeAsAgent(document, withMore), withMore],
  ];

  const PAGE_IN_STEP: (typeof PAGES)[number] = [
    'page and text are in step',
    'See it now.\n',
    () => {},
    'See it now.\n',
    'See it now.',
  ];
  const LINK_WAITS_BELOW: (typeof PAGES)[number] = [
    'a link waits below the first line',
    'About ~9 of them.\n\nSee our site now.\n',
    ({ content = [] }) => {
      content[1].content = mdManager.parse(
        'See [our site](https://example.com/b) now.\n',
      ).content?.[0].content;
    },
    'About ~9 of them.\n\nSee [our site](https://example.com/b) now.\n',
    'href="https://example.com/b"',
  ];
  const WORD_IN_FIRST_LINE: (typeof PAGES)[number] = [
    'the first line lacks a word of the page',
    'Open C:\\\\dir\\\\ please.\n',
    ({ content = [] }) => {
      content[0].content = mdManager.parse(
        'Open C:\\\\dir\\\\ **now** please.\n',
      ).content?.[0].content;
    },
    'Open C:\\\\dir\\\\ **now** please.\n',
    'now</strong>',
  ];
  const FILES: [string, (page: string) => string][] = [
    ['has properties', (page) => `---\ntitle: One\n---\n\n${page}`],
    ['begins with a blank line', (page) => `\n${page}`],
    ['begins with a byte-order mark', (page) => `\uFEFF${page}`],
    ['has two blank lines below its properties', (page) => `---\ntitle: One\n---\n\n\n${page}`],
    ['ends with blank lines', (page) => `${page}\n\n`],
  ];

  async function expectOthersToStay(
    file: string,
    [, first, misread, mended, shown]: (typeof PAGES)[number],
    change: (document: Y.Doc) => void,
    after: (file: string) => string,
  ) {
    const { document } = await load(
      file,
      file,
      'notes',
      mdManager,
      { readTextAuthorship: async () => savedWith(file, file) },
      (stored) => {
        const page = mdManager.parse(parsedBodyOf(file));
        misread(page);
        writeFragment(stored, schema.nodeFromJSON(page));
      },
    );

    expect(document.getXmlFragment('default').toString()).toContain(shown);
    change(document);
    expect(document.getText('source').toString()).toBe(after(file));
    typeBelow(document);

    expect(document.getText('source').toString()).toBe(
      writeWord(after(file).replace(first, () => mended)),
    );
  }

  describe.each(PAGES)('where %s', (...page) => {
    test.each(FIRST_CHANGES)('after %s', async (_how, change, after) => {
      await expectOthersToStay(page[1] + UNTOUCHED, page, change, after);
    });
  });

  describe.each(FILES)('in a file that %s', (_which, asFile) => {
    describe.each([PAGE_IN_STEP, PAGES[0], LINK_WAITS_BELOW, WORD_IN_FIRST_LINE])(
      'where %s',
      (...page) => {
        test.each(FIRST_CHANGES)('after %s', async (_how, change, after) => {
          await expectOthersToStay(asFile(page[1] + UNTOUCHED), page, change, after);
        });
      },
    );
  });
});

test.each([
  ['has Windows line ends', (text: string) => text.replaceAll('\n', '\r\n')],
  ['begins with a blank line', (text: string) => `\n${text}`],
  ['begins with a byte-order mark', (text: string) => `\uFEFF${text}`],
  ['has a line in its own spelling', (text: string) => `About ~250 people.\n\n${text}`],
])(
  'a callout that changed without being marked as changed, as after an undo, reaches the file when another line changes, in a file that %s',
  async (_what, inFile) => {
    const lists = (between: string) => `- one\n- two\n\n${between}- three\n- four\n`;
    const before = `> [!NOTE]\n> Remember it.\n\n${lists('Between\n\n')}\nLast words\n`;
    const file = inFile(`> [!NOTE]\n>\n> RememXXber it.\n\n${lists('')}\nLast words\n`);
    const { document } = await load(file, inFile(before), 'notes', mdManager, {}, (stored) => {
      const page = stored.getXmlFragment('default');
      xmlTextContaining(page, 'Remember it.').insert(5, 'XX');
      page.delete(
        page.toArray().findIndex((block) => block.toString().includes('Between')),
        1,
      );
    });
    expect(document.getText('source').toString()).toBe(file);

    typeBelow(document);

    expect(document.getText('source').toString()).toBe(
      file.replace('Last words', 'Last words, typed'),
    );
  },
);

describe('a page whose log no longer tells who wrote its text', () => {
  const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;

  test('stands where page and text show the same', async () => {
    const authorship = savedBeforeTheLog(earlier + BELOW);
    const { document } = await loadEarlierPage(earlier, now, { authorship });

    expect(rendered(document)).toBe(shownFor(now + BELOW));
  });

  test.each([
    ['other words', '- a\n- b\n', '- a, done today\n'],
    ['another address', 'Read [this](https://example.com/old).\n', 'Read [this](new.md).\n'],
    [
      'another address at a picture',
      '[![cat](./cat.png)](./old.md)\n',
      '[![cat](./cat.png)](./new.md)\n',
    ],
    ['a sign more', 'Pay $$12, more 18$$ now.\n', 'Pay $12, more 18$ now.\n'],
    ['bold', 'Say it now.\n', 'Say **it** now.\n'],
    ['a ticked box', '- [ ] one\n', '- [x] one\n'],
    ['a heading', '## Part\n', '# Part\n'],
    ['a tag as words', '| a |\n| - |\n| <A /> |\n', '| a |\n| - |\n| \\<A /> |\n'],
  ])('follows its text where that has %s', async (_what, onPage, inFile) => {
    const file = `${earlier}\n${inFile}${BELOW}`;
    const { document } = await load(file, `${now}\n${onPage}${BELOW}`, 'notes', mdManager, {
      readTextAuthorship: async () => savedBeforeTheLog(file),
    });

    expect(rendered(document)).toBe(shownFor(`${now}\n${inFile}${BELOW}`));
    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      `${now}\n${inFile}${BELOW}`.replace('Last words', 'Last words, typed'),
    );
  });
});

test.each([
  ['the bold of a command', 'Run **`cmd`**.\n', 'Run `cmd`.\n'],
  ['the first number of a list', '5. five\n', '7. five\n'],
  ['stars from words to italics', 'A \\*star\\*.\n', 'A *star*.\n'],
  ['nothing but blank lines', 'One\n\nTwo\n', 'One\n\n\n\nTwo\n'],
])('a page shows a write to its closed file that changed %s', async (_what, before, after) => {
  const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;
  const page = (first: string, second: string) => `${first}\n${second}\nLast words\n`;
  const { document } = await load(page(earlier, after), page(now, before), 'notes', mdManager, {
    readTextAuthorship: async () => savedWith(page(earlier, before), earlier),
  });

  expect(rendered(document)).toBe(shownFor(page(now, after)));
  typeBelow(document);
  expect(document.getText('source').toString()).toBe(
    page(now, after).replace('Last words', 'Last words, typed'),
  );
});

const MISREAD_BESIDE_WHAT_WAS_TYPED: [string, string, string, string][] = [
  [
    'another item of its list',
    '- [x] done\n- Pay $12, more 18$ now\n',
    '- [x] done\n- Pay $$12, more 18$$ now\n',
    'x',
  ],
  ['the same line', 'Pay $12, much more 18$ now.\n', 'Pay $$12, much more 18$$ now.\n', 'much '],
  [
    'another cell of its table',
    '| typed | b |\n| - | - |\n| c | Pay $12, more 18$ |\n',
    '| typed | b |\n| - | - |\n| c | Pay $$12, more 18$$ |\n',
    'typed',
  ],
  ['the words before it', 'Look: $12, more 18$ now.\n', 'Look: $$12, more 18$$ now.\n', 'Look: '],
  ['a comma behind it', 'Pay $12, more 18$, now.\n', 'Pay $$12, more 18$$, now.\n', ', now'],
  [
    'the next row of its table',
    '| a | b |\n| - | - |\n| typed | d |\n| Pay $12, more 18$ | e |\n',
    '| a | b |\n| - | - |\n| typed | d |\n| Pay $$12, more 18$$ | e |\n',
    'typed',
  ],
];

test.each(MISREAD_BESIDE_WHAT_WAS_TYPED)(
  'what an earlier version misread in %s stays out of the file',
  async (_where, text, misread, typed) => {
    const file = `See our site now.\n\n${text}${BELOW}`;
    const shownBefore = `See [our site](https://example.com/a) now.\n\n${misread}${BELOW}`;
    const { document } = await load(file, shownBefore, 'notes', mdManager, {
      readTextAuthorship: async () => savedWith(file, 'our site', typed),
    });

    const now = `See [our site](https://example.com/a) now.\n\n${text}${BELOW}`;
    expect(rendered(document)).toBe(shownFor(now));
    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      now.replace('Last words', 'Last words, typed'),
    );
  },
);

test.each([
  ['ends without a line break', (text: string) => text.slice(0, -1)],
  ['has Windows line ends', (text: string) => text.replaceAll('\n', '\r\n')],
])('a file that %s still does once its page mended it', async (_what, spelled) => {
  const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;
  const file = spelled(`${BELOW.trim()}\n\nEnd\n\n${earlier}`);
  const page = spelled(`${BELOW.trim()}\n\nEnd\n\n${now}`);
  const { document } = await load(file, page, 'notes', mdManager, {
    readTextAuthorship: async () => savedWith(file, 'our site'),
  });

  typeBelow(document);
  expect(document.getText('source').toString()).toBe(
    page.replace('Last words', 'Last words, typed'),
  );
});

test.each([
  [
    'words before a last backslash',
    'Open the folder C:\\dir\\\n',
    'Open the folder \\\\\n',
    'Open the folder **C:\\dir**\\\n',
  ],
  [
    'the words up to a last backslash',
    'Open the folder C:\\dir\\\n',
    '**Open the folder C:\\dir\\**\n',
    '**Open the folder C:\\dir\\\\**\n',
  ],
  [
    'words behind an ampersand',
    'Tom &lt;tom@x.org&gt; wrote\n',
    'Tom &**tom@x.org&gt;** wrote\n',
    'Tom \\&**lt;tom\\@x.org\\&gt;** wrote\n',
  ],
])(
  'a page keeps %s that an earlier version formatted and wrote badly beside the words of others',
  async (_what, byOthers, byServer, now) => {
    const [[, earlier, link]] = PAGES_AN_EARLIER_VERSION_WROTE;
    const page = (first: string, second: string) => `${first}\n${second}\nEnd\n`;
    const file = page(earlier, byServer);
    const { document } = await load(file, page(link, now), 'notes', mdManager, {
      readTextAuthorship: async () =>
        writtenInTurn(
          ['others', page('', byOthers)],
          ['server', page(earlier, byOthers)],
          ['server', file],
        ),
    });

    expect(rendered(document)).toBe(shownFor(page(link, now)));
  },
);

test('a link beside a picture and an embed stands', async () => {
  const pictures = '<img src="x.png" /> and ![[cat.png]] end';
  const file = `See our plan${pictures}\n${BELOW}`;
  const page = `See [our plan](https://example.com/a)${pictures}\n${BELOW}`;
  const { document } = await load(file, page, 'notes', mdManager, {
    resolveEmbed: (name) => `files/${name}`,
    readTextAuthorship: async () => savedWith(file, 'our plan'),
  });

  expect(rendered(document)).toBe(shownFor(page));
});

test.each([
  ['doubled words', 'Use Use here.'],
  ['lost signs', 'Use args here.'],
  ['did not mark the escaped signs', 'Use *args* here.'],
])(
  'a callout in which an earlier version %s shows them as its text has them',
  async (_what, misread) => {
    const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;
    const callout = '> [!NOTE]\n> Use \\*args\\* here.\n';
    const file = `${earlier}\n${callout}${BELOW}`;
    const { document } = await load(
      file,
      file,
      'notes',
      mdManager,
      { readTextAuthorship: async () => savedWith(file, file) },
      (stored) => {
        const page = mdManager.parse(`${now}\n${callout}${BELOW}`);
        const [note] = page.content?.filter(({ type }) => type === 'jsxComponent') ?? [];
        note.content = [{ type: 'paragraph', content: [{ type: 'text', text: misread }] }];
        writeFragment(stored, schema.nodeFromJSON(page));
      },
    );

    const tree = document.getXmlFragment('default');
    expect(tree.toString()).toContain('href="https://example.com/a"');
    expect(yXmlFragmentToProseMirrorRootNode(tree, schema).textContent).toContain(
      'Use *args* here.',
    );
    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      `${now}\n${callout}${BELOW}`.replace('Last words', 'Last words, typed'),
    );
  },
);

test.each([
  ['behind the sign of a list item', '- > [!NOTE]\n  > The field user\\_id is new.\n'],
  ['behind the number of a list item', '1. > [!NOTE]\n   > The field user\\_id is new.\n'],
])('a callout %s stays as the file has it', async (_where, callout) => {
  const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;
  const file = `${earlier}\n${callout}${BELOW}`;
  const { document } = await load(
    file,
    file,
    'notes',
    mdManager,
    { readTextAuthorship: async () => savedWith(file, file) },
    (stored) => {
      const page = mdManager.parse(`${now}\n${callout}${BELOW}`);
      const withoutMarks = (node: JSONContent): JSONContent => ({
        ...node,
        ...(node.marks && { marks: node.marks.filter(({ type }) => type !== 'escapeMark') }),
        ...(node.content && { content: node.content.map(withoutMarks) }),
      });
      writeFragment(stored, schema.nodeFromJSON(withoutMarks(page)));
    },
  );

  typeBelow(document);

  expect(document.getText('source').toString()).toBe(
    `${now}\n${callout}${BELOW}`.replace('Last words', 'Last words, typed'),
  );
});

test('a page with very many places to mend keeps them all through a write elsewhere', async () => {
  const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;
  const many = (line: string) => `${line}\n`.repeat(1_200);
  const file = many(earlier) + BELOW;
  const { document } = await load(file, many(now) + BELOW, 'notes', mdManager, {
    readTextAuthorship: async () => savedWith(file, many(earlier)),
  });

  writeAsAgent(document, (text) => text.replace('250', '300'));
  typeBelow(document);

  expect(document.getText('source').toString()).toBe(
    many(now) + BELOW.replace('250', '300').replace('Last words', 'Last words, typed'),
  );
});

test('a page whose text is only mended in part shows the same at every opening', async () => {
  const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;
  const file = `Say it.\n\n${earlier}${BELOW}`;
  const store = verdictStore();
  for (let opening = 0; opening < 2; opening += 1) {
    const { document } = await load(file, `Say **it**.\n\n${now}${BELOW}`, 'notes', mdManager, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
      readTextAuthorship: async () => savedWith(file, earlier),
    });
    expect(rendered(document)).toBe(shownFor(`Say it.\n\n${now}${BELOW}`));
    typeBelow(document);
    expect(document.getText('source').toString()).toBe(
      `Say it.\n\n${now}${BELOW}`.replace('Last words', 'Last words, typed'),
    );
  }
});

describe('a page whose log could not be read', () => {
  const [[, earlier, now]] = PAGES_AN_EARLIER_VERSION_WROTE;
  const errors = () => {
    const { serverObserverErrorsA, serverObserverErrorsB } = getMetrics();
    return [serverObserverErrorsA, serverObserverErrorsB];
  };
  let errorsBefore: number[];
  beforeEach(() => {
    errorsBefore = errors();
  });

  test('stands once it is read again', async () => {
    const { document } = await load(earlier + BELOW, now + BELOW, 'notes', mdManager, {
      readTextAuthorship: vi
        .fn<() => Promise<TextAuthorship>>()
        .mockRejectedValueOnce(new Error('the storage is busy'))
        .mockResolvedValue(savedWith(earlier + BELOW, earlier)),
    });

    expect(readBridgeAttachCheck(document)).toBe('earlier-spelling');
    expect(rendered(document)).toBe(shownFor(now + BELOW));
    expect(errors()).toEqual(errorsBefore);
  });

  test('follows its text when reading it fails again', async () => {
    const { document } = await load(earlier + BELOW, now + BELOW, 'notes', mdManager, {
      readTextAuthorship: () => Promise.reject(new Error('the storage is busy')),
    });

    expect(readBridgeAttachment(document)).toBe('attached');
    expect(rendered(document)).toBe(shownFor(earlier + BELOW));
    expect(errors()).toEqual(errorsBefore.map((count) => count + 1));
  });

  test('follows its text when the store has no answer', async () => {
    const { document } = await load(earlier + BELOW, now + BELOW, 'notes', mdManager, {
      readTextAuthorship: async () => undefined,
    });

    expect(readBridgeAttachCheck(document)).toBe('rebuilt');
    expect(rendered(document)).toBe(shownFor(earlier + BELOW));
  });

  test('follows its text when the two cannot be weighed', async () => {
    const authorship = savedWith(earlier + BELOW, earlier);
    const { document } = await load(earlier + BELOW, now + BELOW, 'notes', mdManager, {
      readTextAuthorship: async () => ({
        ...authorship,
        get hands(): string {
          throw new Error('damaged');
        },
      }),
    });

    expect(readBridgeAttachment(document)).toBe('attached');
    expect(rendered(document)).toBe(shownFor(earlier + BELOW));
    expect(errors()).toEqual(errorsBefore.map((count) => count + 1));
  });
});

function verdictStore(): ParseEquivalenceVerdictStore {
  const entries = new Map<string, unknown>();
  return {
    get: (key) => structuredClone(entries.get(key)),
    put: (key, value) => {
      entries.set(key, structuredClone(value));
    },
  };
}

async function loadCounting(
  source: string,
  extension: Partial<ServerObserverExtensionOptions>,
  name = 'notes',
) {
  const { calls, counted } = countingMarkdown();
  const loaded = await load(source, source, name, counted, extension);
  return { ...loaded, calls };
}

test('loading a Windows page that shows its blank lines reads its source as often as one without any, and writes nothing', async () => {
  const plain = '# Log\r\n\r\n- Current entry\r\n\r\nLast.\r\n';
  const spaced = `\r\n\r\n${plain.replace('\r\n\r\nLast', '\r\n\r\n\r\nLast')}\r\n`;
  const without = await loadCounting(plain, {}, 'plain');
  const { calls, updates } = await loadCounting(spaced, {}, 'spaced');
  expect(calls.parse).toBe(without.calls.parse);
  expect(updates).toEqual([]);
});

test('a page that shows two lists where its Markdown has a gap opens in step with it, and an empty line at its end leaves every other line as it was', async () => {
  const source = '* Milk\n* Bread\n\n* Soap\n\n- Red\n- Rose\n\n- Blue\n\nLast words\n';
  const withNote = source.replace('- Blue', 'Note\n\n- Blue');
  const store = verdictStore();
  for (let opening = 0; opening < 2; opening += 1) {
    const { document } = await load(
      source,
      withNote,
      'notes',
      mdManager,
      { parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1') },
      (stored) => stored.getXmlFragment('default').delete(2, 1),
    );
    expect(readBridgeAttachCheck(document)).toBe('parse-equivalent');

    document.getXmlFragment('default').push([new Y.XmlElement('paragraph')]);

    expect(document.getText('source').toString()).toBe(`${source}\n`);
  }
});

const RESTING_ONLY_UNDER_PARSE_EQUIVALENCE = [
  ['a character the serializer escapes', '# Log\n\n- Current entry took ~1h44m\n', 'bytes-match'],
  ['a tab after its list marker', '# Log\n\n-\tCurrent entry\n', 'parse-equivalent'],
] as const;

test.each(RESTING_ONLY_UNDER_PARSE_EQUIVALENCE)(
  'a reload of a page with %s reuses the verdict the previous load remembered instead of parsing the page again',
  async (_label, source, attachCheck) => {
    const store = verdictStore();
    const first = await loadCounting(source, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
    });
    expect(first.calls.parse).toBe(1);
    expect(readBridgeParseEquivalence(first.document)).toBe('computed');
    expect(readBridgeAttachCheck(first.document)).toBe(attachCheck);

    const second = await loadCounting(source, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
    });
    expect(second.calls.parse).toBe(0);
    expect(readBridgeParseEquivalence(second.document)).toBe('recalled');
    expect(readBridgeAttachCheck(second.document)).toBe(attachCheck);
    expect(readBridgeAttachment(second.document)).toBe('attached');
    expect(second.updates).toEqual([]);
    expect(second.document.getText('source').toString()).toBe(source);

    const direct = attachDirectly(source);
    const recalledEdit = editEntry(second.document, 'Current entry', 'Current entry, edited');
    const directEdit = editEntry(direct, 'Current entry', 'Current entry, edited');
    expect(recalledEdit).toEqual(directEdit);
    expect(second.document.getText('source').toString()).toBe(direct.getText('source').toString());
    expect(rendered(second.document)).toBe(rendered(direct));
  },
);

test.each([
  ['under another build', 'build-2', '# Log\n\n- Current entry took ~1h44m\n', 'notes'],
  ['for other text', 'build-1', '# Log\n\n- Current entry took ~2h\n', 'notes'],
  ['for another page', 'build-1', '# Log\n\n- Current entry took ~1h44m\n', 'other'],
])('a verdict remembered %s is not reused', async (_label, build, source, name) => {
  const store = verdictStore();
  await loadCounting('# Log\n\n- Current entry took ~1h44m\n', {
    parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
  });
  const reload = await loadCounting(
    source,
    { parseEquivalenceMemo: createParseEquivalenceMemo(store, build) },
    name,
  );
  expect(reload.calls.parse).toBe(1);
  expect(readBridgeParseEquivalence(reload.document)).toBe('computed');
});

test.each(RESTING_ONLY_UNDER_PARSE_EQUIVALENCE)(
  'a page with %s whose parse resolves an embed is checked again on every load',
  async (_label, page) => {
    const source = `${page}\n![[diagram.png]]\n`;
    const store = verdictStore();
    const resolved: string[] = [];
    const extension = {
      resolveEmbed: (basename: string) => {
        resolved.push(basename);
        return `assets/${basename}`;
      },
    };
    await loadCounting(source, {
      ...extension,
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
    });
    expect(resolved).toContain('diagram.png');
    const reload = await loadCounting(source, {
      ...extension,
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
    });
    expect(reload.calls.parse).toBeGreaterThan(0);
    expect(readBridgeParseEquivalence(reload.document)).toBe('computed');
  },
);

test('a load whose verdict store fails checks the page and attaches as it would without one', async () => {
  const failures: string[] = [];
  const failing: ParseEquivalenceVerdictStore = {
    get: () => {
      failures.push('get');
      throw new Error('storage reset');
    },
    put: () => {
      failures.push('put');
      throw new Error('storage reset');
    },
  };
  const source = '# Log\n\n- Current entry took ~1h44m\n';
  const loaded = await loadCounting(source, {
    parseEquivalenceMemo: createParseEquivalenceMemo(failing, 'build-1'),
  });
  expect(failures).toContain('get');
  expect(failures).toContain('put');
  expect(loaded.calls.parse).toBe(1);
  expect(readBridgeAttachment(loaded.document)).toBe('attached');
  expect(loaded.document.getText('source').toString()).toBe(source);
});

test('a verdict an earlier release remembered for a page is still reused', async () => {
  const store = verdictStore();
  store.put('parse-equivalence:v1:q1qpcHTEVKBjIFfnBCINmmZ4-_dzoKWAb8CbgXOwcwk', [
    'rWwmwKRxkAh00D3KsCfwxISo7BHzwScoNDzmcZ57AiA',
  ]);
  const reload = await loadCounting('# Log\n\n- Current entry took ~1h44m\n', {
    parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
  });
  expect(reload.calls.parse).toBe(0);
  expect(readBridgeParseEquivalence(reload.document)).toBe('recalled');
});

async function loadCountingWholePageWork(
  source: string,
  extension: Partial<ServerObserverExtensionOptions>,
  seed: (document: Y.Doc) => void = () => {},
) {
  const parse = vi.spyOn(mdManager, 'parseWithFallback');
  const serialize = vi.spyOn(mdManager, 'serialize');
  const restore = () => {
    parse.mockRestore();
    serialize.mockRestore();
  };
  cleanups.push(async () => restore());
  const loaded = await load(source, source, 'notes', mdManager, extension, (document) => {
    seed(document);
    parse.mockClear();
    serialize.mockClear();
  });
  const work = { parse: parse.mock.calls.length, serialize: serialize.mock.calls.length };
  restore();
  return { ...loaded, work };
}

const NO_FRAGMENT_MATCHES = [
  ['a character no rich text can hold', 'Pasted\u0000output\n'],
  ['that character under frontmatter', '---\ntitle: Log\n---\n\nPasted\u0000output\n'],
] as const;

test.each(NO_FRAGMENT_MATCHES)(
  'a reload of a page with %s, which rebuilding from its source leaves unchanged, parses nothing once a previous load remembered that',
  async (_label, source) => {
    const store = verdictStore();
    const memo = () => createParseEquivalenceMemo(store, 'build-1', 'rebuild-1');
    const first = await loadCountingWholePageWork(source, { parseEquivalenceMemo: memo() });
    expect(readBridgeAttachCheck(first.document)).toBe('rebuilt-no-change');
    expect(readBridgeParseEquivalence(first.document)).toBe('computed');

    const second = await loadCountingWholePageWork(source, { parseEquivalenceMemo: memo() });
    expect(second.work).toEqual({ parse: 0, serialize: 1 });
    expect(readBridgeAttachCheck(second.document)).toBe('rebuilt-no-change');
    expect(readBridgeParseEquivalence(second.document)).toBe('recalled');
    expect(readBridgeAttachment(second.document)).toBe('attached');
    expect(second.updates).toEqual([]);
    expect(second.document.getText('source').toString()).toBe(source);

    const direct = attachDirectly(source);
    const recalledEdit = editEntry(second.document, 'output', 'output, edited');
    const directEdit = editEntry(direct, 'output', 'output, edited');
    expect(recalledEdit).toEqual(directEdit);
    expect(second.document.getText('source').toString()).toBe(direct.getText('source').toString());
    expect(rendered(second.document)).toBe(rendered(direct));
  },
);

test('a page no rich text can match, first loaded with stale rich text, is remembered once rebuilding it changes nothing and then loads without parsing', async () => {
  const source = 'Pasted\u0000output\n';
  const store = verdictStore();
  const memo = () => createParseEquivalenceMemo(store, 'build-1', 'rebuild-1');
  const stale = await load(source, 'Previous output\n', 'notes', mdManager, {
    parseEquivalenceMemo: memo(),
  });
  expect(readBridgeAttachCheck(stale.document)).toBe('rebuilt');
  expect(readBridgeParseEquivalence(stale.document)).toBe('computed');

  const rebuilt = await loadCountingWholePageWork(source, { parseEquivalenceMemo: memo() });
  expect(readBridgeAttachCheck(rebuilt.document)).toBe('rebuilt-no-change');
  expect(readBridgeParseEquivalence(rebuilt.document)).toBe('computed');

  const steady = await loadCountingWholePageWork(source, { parseEquivalenceMemo: memo() });
  expect(steady.work).toEqual({ parse: 0, serialize: 1 });
  expect(readBridgeAttachCheck(steady.document)).toBe('rebuilt-no-change');
  expect(readBridgeParseEquivalence(steady.document)).toBe('recalled');
});

test('a page whose stale rich text a load rebuilt is rebuilt again when the same stale state loads a second time', async () => {
  const source = 'Pasted\u0000output\n';
  const store = verdictStore();
  for (const _load of [1, 2]) {
    const stale = await load(source, 'Previous output\n', 'notes', mdManager, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    });
    expect(readBridgeAttachCheck(stale.document)).toBe('rebuilt');
    expect(rendered(stale.document)).not.toContain('Previous');
  }
});

test('a page whose parse check threw is checked again on its next load instead of being remembered', async () => {
  const source = 'Pasted\u0000output\n';
  const store = verdictStore();
  const failingParse = new Proxy(mdManager, {
    get(target, property) {
      if (property === 'parseWithFallback')
        return () => {
          throw new Error('parser unavailable');
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  for (const _load of [1, 2]) {
    const loaded = await load(source, source, 'notes', failingParse, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    });
    expect(readBridgeAttachment(loaded.document)).toBe('attached');
    expect(readBridgeAttachCheck(loaded.document)).toBe('rebuilt-no-change');
    expect(readBridgeParseEquivalence(loaded.document)).toBe('computed');
  }
});

test.each([
  ['under another rebuild code', 'build-1', 'rebuild-2', 'Pasted\u0000output\n'],
  ['under another parse code', 'build-2', 'rebuild-1', 'Pasted\u0000output\n'],
  ['for other text', 'build-1', 'rebuild-1', 'Pasted\u0000output, edited\n'],
  ['when the reload has no rebuild code', 'build-1', undefined, 'Pasted\u0000output\n'],
])(
  'a remembered verdict that rebuilding a page changes nothing is not reused %s',
  async (_label, build, rebuild, source) => {
    const store = verdictStore();
    await loadCountingWholePageWork('Pasted\u0000output\n', {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    });
    const reload = await loadCountingWholePageWork(source, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, build, rebuild),
    });
    expect(reload.work.parse).toBeGreaterThan(0);
    expect(readBridgeAttachCheck(reload.document)).toBe('rebuilt-no-change');
    expect(readBridgeParseEquivalence(reload.document)).toBe('computed');
  },
);

test('a page no rich text can match whose parse resolves an embed is checked again on every load', async () => {
  const source = 'Pasted\u0000output\n\n![[diagram.png]]\n';
  const store = verdictStore();
  const resolved: string[] = [];
  const resolveEmbed = (basename: string) => {
    resolved.push(basename);
    return `assets/${basename}`;
  };
  const storedThroughTheResolver = (document: Y.Doc) => {
    document.transact(() =>
      deriveFragmentFromYtext(document, { resolveEmbed, sourcePath: 'notes' }),
    );
    resolved.length = 0;
  };
  const first = await loadCountingWholePageWork(
    source,
    {
      resolveEmbed,
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    },
    storedThroughTheResolver,
  );
  expect(resolved).toContain('diagram.png');
  expect(readBridgeAttachCheck(first.document)).toBe('rebuilt-no-change');
  const reload = await loadCountingWholePageWork(
    source,
    {
      resolveEmbed,
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    },
    storedThroughTheResolver,
  );
  expect(reload.work.parse).toBeGreaterThan(0);
  expect(readBridgeAttachCheck(reload.document)).toBe('rebuilt-no-change');
  expect(readBridgeParseEquivalence(reload.document)).toBe('computed');
});

test.each(['__system__', 'diagram.mermaid', 'drawing.excalidraw', 'code.ts'])(
  'attach does not derive a fragment for %s',
  async (name) => {
    const { document, updates } = await load('Current body\n', 'Previous body\n', name);
    expect(rendered(document)).toBe('Previous body\n');
    expect(updates).toEqual([]);
  },
);

test('a failed observer attachment retries under a fresh admission and only for the resident it failed on', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let failures = 2;
    const flaky = new Proxy(mdManager, {
      get(target, property) {
        if (property === 'serialize')
          return (json: Parameters<typeof mdManager.serialize>[0]) => {
            if (failures > 0) {
              failures -= 1;
              throw new Error('serializer unavailable');
            }
            return target.serialize(json);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const admitted = Promise.withResolvers<void>();
    const admissions: string[] = [];
    const exhausted: string[] = [];
    let finished = 0;
    const hocuspocus = new Hocuspocus({
      quiet: true,
      extensions: [
        createServerObserverExtension({
          mdManager: flaky,
          schema,
          admitAttachRetry: async (name) => {
            admissions.push(name);
            await admitted.promise;
            return {
              finish: async () => {
                finished += 1;
              },
            };
          },
          attachExhausted: (name) => exhausted.push(name),
        }),
      ],
    });
    const notes = await hocuspocus.openDirectConnection('notes');
    const replaced = await hocuspocus.openDirectConnection('replaced');
    cleanups.push(async () => {
      await notes.disconnect();
      await replaced.disconnect();
    });
    const { document: notesDocument } = notes;
    const { document: replacedDocument } = replaced;
    assert(notesDocument);
    assert(replacedDocument);
    expect(readBridgeAttachment(notesDocument)).toBe('attach-failed');
    expect(readBridgeAttachment(replacedDocument)).toBe('attach-failed');
    hocuspocus.documents.set('replaced', new Document('replaced'));

    await vi.advanceTimersByTimeAsync(5_000);
    expect(admissions.sort()).toEqual(['notes', 'replaced']);
    expect(readBridgeAttachment(notesDocument)).toBe('attach-failed');

    admitted.resolve();
    await vi.waitFor(() => expect(finished).toBe(2));
    expect(readBridgeAttachment(notesDocument)).toBe('attached');
    expect(readBridgeAttachment(replacedDocument)).toBe('attach-failed');
    expect(exhausted).toEqual([]);
    hocuspocus.documents.set('replaced', replacedDocument);
  } finally {
    vi.useRealTimers();
  }
});

test('an observer attachment retry that admission refuses hands the document to recovery', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let failures = 1;
    const flaky = new Proxy(mdManager, {
      get(target, property) {
        if (property === 'serialize')
          return (json: Parameters<typeof mdManager.serialize>[0]) => {
            if (failures > 0) {
              failures -= 1;
              throw new Error('serializer unavailable');
            }
            return target.serialize(json);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const exhausted: Y.Doc[] = [];
    const hocuspocus = new Hocuspocus({
      quiet: true,
      extensions: [
        createServerObserverExtension({
          mdManager: flaky,
          schema,
          admitAttachRetry: async () => {
            throw new Error('the document is recovering');
          },
          attachExhausted: (_name, document) => exhausted.push(document),
        }),
      ],
    });
    const notes = await hocuspocus.openDirectConnection('notes');
    cleanups.push(() => notes.disconnect());
    const { document } = notes;
    assert(document);
    expect(readBridgeAttachment(document)).toBe('attach-failed');
    expect(exhausted).toEqual([]);

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(exhausted).toEqual([document]));
    expect(reattachBridgeObservers(document)).toBe(true);
    expect(readBridgeAttachment(document)).toBe('attached');
  } finally {
    vi.useRealTimers();
  }
});

test('an observer attachment that fails again on its retry is reported once, holds the save until then, and recovery can attach it later', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let failures = 2;
    const flaky = new Proxy(mdManager, {
      get(target, property) {
        if (property === 'serialize')
          return (json: Parameters<typeof mdManager.serialize>[0]) => {
            if (failures > 0) {
              failures -= 1;
              throw new Error('serializer unavailable');
            }
            return target.serialize(json);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const exhausted: Y.Doc[] = [];
    const held = new Map<string, boolean>();
    const hocuspocus = new Hocuspocus({
      quiet: true,
      extensions: [
        createServerObserverExtension({
          mdManager: flaky,
          schema,
          attachExhausted: (_name, document) => exhausted.push(document),
          onSaveHeld: (name, isHeld) => held.set(name, isHeld),
        }),
      ],
    });
    const notes = await hocuspocus.openDirectConnection('notes');
    cleanups.push(() => notes.disconnect());
    const { document } = notes;
    assert(document);
    expect(readBridgeAttachment(document)).toBe('attach-failed');
    expect(exhausted).toEqual([]);

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(exhausted).toEqual([document]));
    expect(readBridgeAttachment(document)).toBe('attach-failed');
    expect([...held]).toEqual([['notes', true]]);

    expect(reattachBridgeObservers(document)).toBe(true);
    expect(readBridgeAttachment(document)).toBe('attached');
    expect([...held]).toEqual([['notes', false]]);
    expect(reattachBridgeObservers(document)).toBe(true);
    expect(exhausted).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

async function loadEmptyPage(lineage?: { readonly id: string; readonly epoch: string }) {
  const updates: unknown[] = [];
  const hocuspocus = new Hocuspocus({
    quiet: true,
    extensions: [
      {
        async onLoadDocument({ document }) {
          if (lineage)
            document.transact(() => {
              const lifecycle = document.getMap('lifecycle');
              lifecycle.set(LINEAGE_DOC_ID_KEY, lineage.id);
              lifecycle.set(LINEAGE_EPOCH_KEY, lineage.epoch);
            });
          document.on('update', (_update: Uint8Array, origin: unknown) => updates.push(origin));
        },
      },
      createServerObserverExtension({ mdManager, schema }),
    ],
  });
  cleanups.push(() =>
    Promise.all(
      [...hocuspocus.documents.values()].map((document) => hocuspocus.unloadDocument(document)),
    ),
  );
  const connection = await hocuspocus.openDirectConnection('notes');
  cleanups.push(() => connection.disconnect());
  const { document } = connection;
  assert(document);
  return { document, updates };
}

function blocks(document: Y.Doc): unknown[] {
  return document
    .getXmlFragment('default')
    .toArray()
    .map((node) => node.toJSON());
}

function merged(...documents: Y.Doc[]): Y.Doc {
  const target = new Y.Doc();
  for (const document of documents) Y.applyUpdate(target, Y.encodeStateAsUpdate(document));
  return target;
}

test('an empty page loaded with its lineage opens with one empty paragraph and an empty source', async () => {
  const { document, updates } = await loadEmptyPage({ id: 'page', epoch: 'first' });
  expect(blocks(document)).toEqual(['<paragraph></paragraph>']);
  expect(document.getText('source').toString()).toBe('');
  expect(updates).toEqual([EMPTY_FRAGMENT_SEED_ORIGIN]);
});

test('every load of one lineage seeds the same paragraph, so a kept client and a reload merge to one', async () => {
  const first = await loadEmptyPage({ id: 'page', epoch: 'first' });
  const reload = await loadEmptyPage({ id: 'page', epoch: 'first' });
  expect(blocks(merged(first.document, reload.document))).toEqual(['<paragraph></paragraph>']);
});

test('a new epoch of the page seeds a paragraph of its own', async () => {
  const first = await loadEmptyPage({ id: 'page', epoch: 'first' });
  const recreated = await loadEmptyPage({ id: 'page', epoch: 'second' });
  expect(blocks(merged(first.document, recreated.document))).toEqual([
    '<paragraph></paragraph>',
    '<paragraph></paragraph>',
  ]);
});

test('an empty page loaded without its lineage keeps an empty fragment', async () => {
  const { document, updates } = await loadEmptyPage();
  expect(document.getXmlFragment('default').length).toBe(0);
  expect(updates).toEqual([]);
});
