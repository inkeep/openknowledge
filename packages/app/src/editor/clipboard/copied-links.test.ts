import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { getSchema } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { expect, test } from 'vitest';
import { documentIndexOf } from '../document-index';
import type { PageListCacheSnapshot } from '../page-list-cache';
import { linksForPaste } from './copied-links';

const md = new MarkdownManager({
  extensions: sharedExtensions,
  unknownComponents: 'source',
  deriveStructuralFreshness: true,
});
const schema = getSchema(sharedExtensions);
const from = { scope: 'notes', id: 'start', path: 'Field/Notes.md' };
const pages = createTargetNamespace('document', [
  from.path,
  'Field/Birds.md',
  'Field/Map.md',
  'Review/Map.md',
  'Field/atlas/index.md',
  'Field/guide/index.md',
  'Field/guide.md',
  'Field/preview.md',
  'Field/board.excalidraw',
]);
const listing: PageListCacheSnapshot = {
  pages,
  folderPaths: new Set(['Field', 'Field/atlas', 'Field/guide', 'Field/more', 'Review']),
  assetPaths: new Set([
    'Field/cover.png',
    'Field/robin.png',
    'Review/robin.png',
    'Field/demo.mp4',
    'Field/song.ogg',
    'Field/info.pdf',
    'Field/big.png',
  ]),
  filePaths: new Set(['Field/counts.csv', 'Field/other.csv', 'Field/x']),
  pageExtensions: new Map([['Field/board.excalidraw', '']]),
  pagesByDocId: new Map([[from.id, from.path]]),
  pagesBySlug: new Map(),
  scope: from.scope,
  confirmed: true,
  documentIndex: documentIndexOf(new Set([...pages].map(storedDocumentPath)), true),
};

function pasted(markdown: string, cache = listing, to = 'Review/New.md') {
  const doc = schema.nodeFromJSON(md.parse(markdown, { sourcePath: from.path }));
  const rebase = linksForPaste(from, to, cache);
  return rebase ? doc.copy(rebase(doc.content)) : doc;
}

function saved(doc: Node) {
  return md.serialize(doc.toJSON()).trimEnd();
}

test.each([
  [
    'spaced image set',
    `<img srcset='cover.png   1x,big.png  2x'>`,
    `<img srcset='../Field/cover.png   1x,../Field/big.png  2x'>`,
  ],
  [
    'srcset file named like part of a descriptor',
    '<img srcset="cover.png 1x, x 2x" />',
    '<img srcset="../Field/cover.png 1x, ../Field/x 2x" />',
  ],
  ['code', '`<img src="cover.png">`', '`<img src="cover.png">`'],
  ['unlisted target', '[Listen](Absent.md)', '[Listen](Absent.md)'],
  ['unchanged destination', '[Listen](../Field/./Birds.md)', '[Listen](../Field/./Birds.md)'],
  ['page with a namesake in Review', '[Map](Map.md)', '[Map](../Field/Map.md)'],
  ['picture with a namesake in Review', '![Bird](robin.png)', '![Bird](../Field/robin.png)'],
  ['page and heading', '[Listen](Birds.md#song)', '[Listen](../Field/Birds.md#song)'],
  ['file', '[Counts](counts.csv)', '[Counts](../Field/counts.csv)'],
  [
    'inline picture with a string expression',
    'See <img src={"cover.png"} /> here.',
    'See <img src={"../Field/cover.png"} /> here.',
  ],
  ['inline picture', 'See ![Bird](cover.png).', 'See ![Bird](../Field/cover.png).'],
  ['block picture', '![Bird](cover.png)', '![Bird](../Field/cover.png)'],
  ['definition', '[Listen][one]\n\n[one]: Birds.md', '[Listen][one]\n\n[one]: ../Field/Birds.md'],
  [
    'picture candidates',
    '<img src="cover.png" srcset="big.png 2x" />',
    '<img src="../Field/cover.png" srcset="../Field/big.png 2x" />',
  ],
  [
    'literal text in a tag',
    `<img alt='The src="big.png" example' src="cover.png">`,
    `<img alt='The src="big.png" example' src="../Field/cover.png">`,
  ],
  [
    'component link',
    '<File src="counts.csv" href="Birds.md" />',
    '<File src="../Field/counts.csv" href="../Field/Birds.md" />',
  ],
  ['page with a trailing slash', '[Preview](preview/)', '[Preview](../Field/preview/)'],
  ['folder index', '[Atlas](atlas/)', '[Atlas](../Field/atlas/)'],
  [
    'page beside a folder with a trailing slash',
    '[Guide](./guide/#start)',
    '[Guide](../Field/guide/#start)',
  ],
  ['page beside a folder', '[About](./guide)', '[About](../Field/guide)'],
  ['folder without an index', '[All](more/)', '[All](../Field/more/)'],
  ['missing picture with a namesake page', '![Missing](preview)', '![Missing](preview)'],
  ['audio', '<audio src="./song.ogg" />', '<audio src="../Field/song.ogg" />'],
  ['PDF', '<Pdf src="info.pdf" />', '<Pdf src="../Field/info.pdf" />'],
  [
    'board',
    '<Excalidraw src="board.excalidraw" />',
    '<Excalidraw src="../Field/board.excalidraw" />',
  ],
  [
    'file beside an authored sourceUrl',
    '<File src="counts.csv" sourceUrl="other.csv" />',
    '<File src="../Field/counts.csv" sourceUrl="other.csv" />',
  ],
  ['file card', '<File src="counts.csv" />', '<File src="../Field/counts.csv" />'],
  [
    'HTML link',
    'See <a href="./Birds.md#song">it</a>.',
    'See <a href="../Field/Birds.md#song">it</a>.',
  ],
  [
    'bare picture',
    `<img alt='Birds & "bees"'  src = "cover.png?a=1&b=2">`,
    `<img alt='Birds & "bees"'  src = "../Field/cover.png?a=1&b=2">`,
  ],
  [
    'self-closing picture',
    `<img alt='Birds & "bees"'  src="cover.png?a=1&b=2" />`,
    `<img alt='Birds & "bees"'  src="../Field/cover.png?a=1&b=2" />`,
  ],
  [
    'srcset',
    '<source srcset="cover.png 1x, big.png 2x, /extra.png 3x">',
    '<source srcset="../Field/cover.png 1x, ../Field/big.png 2x, /extra.png 3x">',
  ],
  [
    'HTML video',
    '<video src="demo.mp4" poster="cover.png"></video>',
    '<video src="../Field/demo.mp4" poster="../Field/cover.png"></video>',
  ],
  [
    'video',
    '<video src="./demo.mp4" poster="cover.png" />',
    '<video src="../Field/demo.mp4" poster="../Field/cover.png" />',
  ],
])('a paste into a new page keeps the original %s', (_, markdown, expected) => {
  expect(saved(pasted(markdown))).toBe(expected);
});

test.each([
  ['another brain', { scope: 'other' }],
  ['a moved source', { pagesByDocId: new Map([[from.id, 'Elsewhere/Notes.md']]) }],
  ['an unconfirmed listing', { confirmed: false }],
  ['a failed listing', { documentIndex: documentIndexOf(new Set(), false) }],
] as const)('keeps the written address for %s', (_, changes) => {
  const link = '[Listen](Birds.md)';
  expect(saved(pasted(link, { ...listing, ...changes }))).toBe(link);
});

test('a link naming the destination folder keeps its final path segment', () => {
  expect(saved(pasted('[Guide](guide/)', listing, 'Field/guide/New.md'))).toBe(
    '[Guide](../guide/)',
  );
});

test('an inline picture uses its written src even beside a sourceUrl', () => {
  const doc = pasted('See <CommonMarkImage src="cover.png" sourceUrl="big.png" /> here.');
  expect(doc.child(0).child(1).attrs.props).toMatchObject({
    src: '../Field/cover.png',
    sourceUrl: 'big.png',
  });
});
