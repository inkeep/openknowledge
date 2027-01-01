import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { attributeOnTag } from '@inkeep/openknowledge-core/registry';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { getSchema } from '@tiptap/core';
import { Fragment, type Node } from '@tiptap/pm/model';
import { AllSelection, EditorState } from '@tiptap/pm/state';
import { assert, expect, test } from 'vitest';
import { documentIndexOf } from '../document-index';
import type { PageListCacheSnapshot } from '../page-list-cache';
import { headingNamesKept } from './copied-headings';
import { linksForPaste } from './copied-links';
import { contentHtmlWouldChange } from './page-independent-content';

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
  return pastedOnto('', markdown, 0, cache, to);
}

function pastedOnto(
  destination: string,
  source: string,
  firstBlock = 0,
  cache = listing,
  path = 'Review/New.md',
  at?: number,
) {
  const parse = (markdown: string, sourcePath: string) =>
    schema.nodeFromJSON(md.parse(markdown, { sourcePath }));
  const doc = parse(source, from.path);
  const copied = Fragment.fromArray(doc.content.content.slice(firstBlock));
  const rebase = linksForPaste(
    { ...from, headings: headingNamesKept(copied, doc) },
    { path, page: parse(destination, path), at },
    cache,
  );
  return doc.copy(rebase ? rebase(copied) : copied);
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
  [
    'wiki pictures, qualifying only the name that would open another file',
    '![[robin.png|240]]\n\nSee ![[robin.png|Red breast]] and ![[cover.png]].',
    '![[/Field/robin.png|240]]\n\nSee ![[/Field/robin.png|Red breast]] and ![[cover.png]].',
  ],
  ['heading on the source page', '[Listen](#song)', '[Listen](../Field/Notes.md#song)'],
  [
    'heading that is copied along',
    '[Songs](#songs-at-dawn), [Fish](#fish)\n\n## Songs at dawn',
    '[Songs](#songs-at-dawn), [Fish](../Field/Notes.md#fish)\n\n## Songs at dawn',
  ],
  [
    'heading that is copied along, named as it reads',
    '[Songs](#Songs%20at%20dawn)\n\n## Songs at dawn',
    '[Songs](#Songs%20at%20dawn)\n\n## Songs at dawn',
  ],
  [
    'heading that is copied along, named as on GitHub',
    '[New](#v21)\n\n## v2.1',
    '[New](#v21)\n\n## v2.1',
  ],
  [
    'headings of one name that are copied along',
    '## Song\n\n## Song\n\n[Second](#song-1)',
    '## Song\n\n## Song\n\n[Second](#song-1)',
  ],
  [
    'wiki links to a heading on the source page and to one that is copied along',
    '[[#Dusk]], [[#Fish|the fish]], [[#Songs at dawn]]\n\n## Songs at dawn',
    '[[Field/Notes#Dusk]], [[Field/Notes#Fish|the fish]], [[#Songs at dawn]]\n\n## Songs at dawn',
  ],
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
  ['a short name', 'Field', 'robin.png', '/Field/robin.png'],
  ['a file found already', 'Field', '/Field/robin.png', '/Field/robin.png'],
  ['a folder with brackets', 'Field [1]', 'robin.png', '/Field%20%5B1%5D/robin.png'],
])(
  'a pasted wiki picture, copied with %s, shows and saves the same file',
  (_, folder, src, target) => {
    const path = `${folder}/Notes.md`;
    const doc = schema.nodeFromJSON(md.parse('![[robin.png|240]]', { sourcePath: path }));
    const [picture] = doc.children;
    assert(picture);
    const copied = Fragment.from(
      picture.type.create({ ...picture.attrs, props: { ...picture.attrs.props, src } }),
    );
    const rebase = linksForPaste(
      { ...from, path, headings: headingNamesKept(copied, doc) },
      { path: 'Review/New.md', page: schema.nodeFromJSON(md.parse('')) },
      {
        ...listing,
        assetPaths: new Set([`${folder}/robin.png`, 'Review/robin.png']),
        pagesByDocId: new Map([[from.id, path]]),
      },
    );
    assert(rebase);
    expect(rebase(copied).firstChild?.attrs.props).toMatchObject({
      src: `/${folder}/robin.png`,
      target,
    });
  },
);

test('an inline wiki picture that came back from a copied cell keeps its file, too', () => {
  const doc = pasted('See ![[robin.png|Red breast]].');
  const line = doc.firstChild;
  assert(line);
  const cell = line.children.map((node) => {
    const { sourceTarget: _, ...props } = node.attrs.props ?? {};
    const sourceRaw = '![[robin.png|Red breast]]';
    return node.isText
      ? node
      : node.type.create({
          ...node.attrs,
          sourceRaw,
          props: { ...props, src: 'robin.png', target: 'robin.png' },
        });
  });
  const copied = Fragment.from(line.copy(Fragment.from(cell)));
  const rebase = linksForPaste(
    { ...from, headings: headingNamesKept(copied, doc) },
    { path: 'Review/New.md', page: doc },
    listing,
  );
  assert(rebase);
  const kept = doc.copy(rebase(copied));
  expect(saved(kept)).toBe('See ![[/Field/robin.png|Red breast]].');
  expect(kept.firstChild?.child(1).attrs.props.src).toBe('/Field/robin.png');
});

test('copying a pasted inline file again keeps the wiki embed and its page number', () => {
  const doc = pasted('See ![[info.pdf#page=3]].', {
    ...listing,
    assetPaths: new Set(['Field/info.pdf', 'Review/info.pdf']),
  });
  expect(doc.firstChild?.child(1).marks[0]?.attrs.href).toBe('/Field/info.pdf');
  const state = EditorState.create({ doc, selection: new AllSelection(doc) });
  const copied = contentHtmlWouldChange(state.selection.content(), state);
  expect(copied && saved(doc.copy(copied.content))).toBe(
    'See ![[/Field/info.pdf#page=3|info.pdf#page=3]].',
  );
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

test('a picture whose address was edited to hold quotes is pasted with its new address', () => {
  const src = 'cover.png?crop="wide"';
  const picture = schema.nodeFromJSON(md.parse('<img src="big.png" />')).child(0);
  const edited = picture.type.create({
    ...picture.attrs,
    props: { ...picture.attrs.props, src },
    attributes: [attributeOnTag('img', 'src', src)],
    sourceDirty: true,
  });
  const page = schema.topNodeType.create(null, edited);
  expect(saved(page)).toBe(`<img src='${src}' />`);

  const rebase = linksForPaste(
    { ...from, headings: headingNamesKept(page.content, page) },
    { path: 'Review/New.md', page: schema.nodeFromJSON(md.parse('')) },
    listing,
  );
  expect(rebase && saved(page.copy(rebase(page.content)))).toBe(`<img src='../Field/${src}' />`);
});

test('a heading link still opens the source page from a page beside it', () => {
  expect(saved(pasted('[Listen](#song)', listing, 'Field/Birds.md'))).toBe(
    '[Listen](./Notes.md#song)',
  );
});

test('a wiki link to a heading on a page whose name it cannot hold stays bold as a Markdown link', () => {
  const path = 'Field/C# notes.md';
  const doc = schema.nodeFromJSON(md.parse('**[[#Dusk|the dusk]]** and **[[#Dusk]]**'));
  const cache = {
    ...listing,
    pages: createTargetNamespace('document', [...pages, path]),
    pagesByDocId: new Map([[from.id, path]]),
  };
  const rebase = linksForPaste(
    { ...from, path },
    { path: 'Review/New.md', page: schema.nodeFromJSON(md.parse('')) },
    cache,
  );
  assert(rebase);
  expect(saved(doc.copy(rebase(doc.content)))).toBe(
    '**[the dusk](../Field/C%23%20notes.md#Dusk)** and **[C# notes#Dusk](../Field/C%23%20notes.md#Dusk)**',
  );
});

test.each([
  ['the first of that name', '[Song](#song)', '[Song](../Field/Notes.md#song)'],
  ['the copied one, by its name there', '[Song](#song-1)', '[Song](../Field/Notes.md#song-1)'],
])(
  'beside the second of two headings of one name, a link to %s opens the source page',
  (_, link, expected) => {
    const copied = pastedOnto(
      '',
      `## Song\n\nDawn.\n\n## Song\n\n## Fish\n\n${link}, [Fish](#fish)`,
      2,
    );
    expect(saved(copied)).toBe(`## Song\n\n## Fish\n\n${expected}, [Fish](#fish)`);
  },
);

test.each([
  ['the same', '../Field/Notes.md#song', '# Trip\n\n## Song'],
  ['another', '#song', '# Trip'],
])(
  'a link to a heading that is copied into a page with %s heading leads to %s',
  (_, href, page) => {
    expect(saved(pastedOnto(page, '[Song](#song)\n\n## Song'))).toBe(`[Song](${href})\n\n## Song`);
  },
);

test.each(['[Song](#song)', '[[#Song]]'])(
  '%s keeps leading to the heading that is copied along, put in above one of the same name',
  (link) => {
    const section = `${link}\n\n## Song`;
    expect(saved(pastedOnto('Trip\n\n## Song', section, 0, listing, 'Review/New.md', 0))).toBe(
      section,
    );
  },
);

test('a link by the words of a heading with a note opens the source page where another heading has them', () => {
  const copied = pastedOnto('Trip\n\n## Song', '[[#Song]]\n\n## Song %%ask Ana%%');
  expect(saved(copied)).toBe('[[Field/Notes#Song]]\n\n## Song %%ask Ana%%');
});

test('a link by the words of a heading keeps leading to it beside its note when both are copied', () => {
  const section = '[[#Song]], [Song](#song)\n\n## Song %%ask Ana%%';
  expect(saved(pastedOnto('Trip', section))).toBe(section);
});

test.each([
  ['another address', '[key]: Other.md', '[a map](../Field/Birds.md)'],
  ['the same address', '[KEY]: ../Field/Birds.md', '[a map][key]\n\n[key]: ../Field/Birds.md'],
])('a copied link and its definition, in a page where the label has %s', (_, page, expected) => {
  expect(saved(pastedOnto(page, '[a map][key]\n\n[key]: Birds.md'))).toBe(expected);
});

test('a definition stays when only a picture or nothing that is copied uses it', () => {
  const page = '[key]: Other.md\n\n[free]: Other.md';
  const source = '![Bird][key], [a map][key]\n\n[key]: Birds.md\n\n[free]: Birds.md';
  expect(saved(pastedOnto(page, source))).toBe(
    '![Bird][key], [a map](../Field/Birds.md)\n\n[key]: ../Field/Birds.md\n\n[free]: ../Field/Birds.md',
  );
});

test('a paragraph copied without its link definition carries the resolved address', () => {
  const doc = schema.nodeFromJSON(md.parse('See [a map][key].\n\n[key]: Map.md "Route"'));
  const rebase = linksForPaste(
    from,
    { path: 'Review/New.md', page: schema.nodeFromJSON(md.parse('')) },
    listing,
  );
  const paragraph = doc.content.cut(0, doc.child(0).nodeSize);
  expect(saved(doc.copy(rebase?.(paragraph) ?? paragraph))).toBe(
    'See [a map](../Field/Map.md "Route").',
  );
});
