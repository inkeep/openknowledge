import { MarkdownManager, sharedExtensions, stripFrontmatter } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { Fragment, type Node as PmNode, Slice } from '@tiptap/pm/model';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { blockRangeToPositions } from './block-spans.ts';
import {
  buildSourceLandingNav,
  buildWysiwygLandingNav,
  resolveSourceLandingTarget,
  resolveWysiwygLandingTarget,
} from './mode-switch-landing.ts';
import { createApproxResolver } from './mode-switch-position-resolver.ts';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);
const resolver = createApproxResolver(md);

function openPage(markdown: string) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, markdown);
  return {
    ydoc,
    ytext,
    source: () => ytext.toString(),
    doc: () => schema.nodeFromJSON(md.parse(stripFrontmatter(ytext.toString()).body)),
  };
}

type OpenPage = ReturnType<typeof openPage>;

function startInDoc(doc: PmNode, text: string): number {
  const index = doc.children.findIndex((block) => block.textContent === text);
  const range = blockRangeToPositions(doc, index, index + 1);
  if (range === null) throw new Error(`The page has no block ${JSON.stringify(text)}`);
  return range.from;
}

const WAYS = [
  {
    way: 'from the visual editor to Markdown',
    leave: (page: OpenPage, reading: string) =>
      buildSourceLandingNav(
        page.doc(),
        reading === '' ? 0 : startInDoc(page.doc(), reading) + 1,
        page.ytext,
        resolver,
      ),
    land: resolveSourceLandingTarget,
    startOf: (page: OpenPage, text: string) => page.source().indexOf(text),
  },
  {
    way: 'from Markdown to the visual editor',
    leave: (page: OpenPage, reading: string) =>
      buildWysiwygLandingNav(
        page.source(),
        page.source().indexOf(reading),
        page.ytext,
        resolver,
        page.doc(),
      ),
    land: resolveWysiwygLandingTarget,
    startOf: (page: OpenPage, text: string) => startInDoc(page.doc(), text),
  },
];

describe.each(WAYS)('switching $way', ({ leave, land, startOf }) => {
  test.each([
    { meanwhile: 'nothing changed', edit: () => {}, landsOn: 'target para', confidence: 'exact' },
    {
      meanwhile: 'someone added a paragraph above it',
      edit: ({ ytext, source }: OpenPage) =>
        ytext.insert(source().indexOf('first para'), 'inserted para\n\n'),
      landsOn: 'target para',
      confidence: 'exact',
    },
    {
      meanwhile: 'someone deleted it',
      edit: ({ ytext, source }: OpenPage) => {
        const start = source().indexOf('\n\ntarget para');
        ytext.delete(start, ytext.length - start);
      },
      landsOn: 'first para',
      confidence: 'clamped',
    },
  ])(
    'lands on "$landsOn" when "target para" was being read and $meanwhile',
    ({ edit, landsOn, confidence }) => {
      const page = openPage('# Title\n\nfirst para\n\ntarget para');
      const navigation = leave(page, 'target para');
      if (navigation === null) throw new Error('The place that was read was not kept');

      edit(page);

      const target = land(navigation, {
        source: page.source(),
        pmDoc: page.doc(),
        ydoc: page.ydoc,
        resolver,
      });
      expect(target).toMatchObject({ blockStart: startOf(page, landsOn), confidence });
    },
  );

  test('lands nowhere once someone emptied the page', () => {
    const page = openPage('# Title\n\ntarget para');
    const navigation = leave(page, 'target para');
    if (navigation === null) throw new Error('The place that was read was not kept');

    page.ytext.delete(0, page.ytext.length);

    expect(
      land(navigation, { source: '', pmDoc: page.doc(), ydoc: page.ydoc, resolver }),
    ).toBeNull();
  });

  test('lands nowhere on an empty page', () => {
    const page = openPage('');
    const navigation = leave(page, '');

    expect(
      navigation && land(navigation, { source: '', pmDoc: page.doc(), ydoc: page.ydoc, resolver }),
    ).toBeNull();
  });
});

test.each([
  { reading: 'the properties', at: 'title', visualEditorOpen: true, landsOn: 'Heading' },
  { reading: 'a paragraph', at: 'target', visualEditorOpen: false, landsOn: 'target para' },
])(
  'switching to the visual editor from $reading lands on "$landsOn" (visual editor already open: $visualEditorOpen)',
  ({ at, visualEditorOpen, landsOn }) => {
    const page = openPage('---\ntitle: hi\n---\n\n# Heading\n\ntarget para');
    const navigation = buildWysiwygLandingNav(
      page.source(),
      page.source().indexOf(at),
      page.ytext,
      resolver,
      visualEditorOpen ? page.doc() : undefined,
    );
    if (navigation === null) throw new Error('The place that was read was not kept');

    const target = resolveWysiwygLandingTarget(navigation, {
      source: page.source(),
      pmDoc: page.doc(),
      ydoc: page.ydoc,
      resolver,
    });
    expect(target?.blockStart).toBe(startInDoc(page.doc(), landsOn));
  },
);

test.each([
  { block: 'table', source: '| City |\n| --- |\n| Berlin |\n| München |\n' },
  { block: 'list', source: '- Berlin\n- München\n' },
])('keeps the place inside a $block in both directions and on View in source', ({ source }) => {
  const { doc, ydoc, ytext } = openPage(source);
  const pmDoc = doc();
  let city = -1;
  let endOfBerlin = -1;
  pmDoc.descendants((node, pos) => {
    if (node.text === 'München') city = pos;
    if (node.text === 'Berlin') endOfBerlin = pos + node.nodeSize;
  });
  expect(city).toBeGreaterThan(0);
  expect(endOfBerlin).toBeGreaterThan(0);
  const offset = source.indexOf('München');
  const ctx = { source, pmDoc, ydoc, resolver };
  for (const intent of ['jump', 'toggle'] as const) {
    const nav = buildSourceLandingNav(pmDoc, city, ytext, resolver, intent);
    expect.soft(nav && resolveSourceLandingTarget(nav, ctx), intent).toMatchObject({
      point: offset,
      confidence: 'exact',
    });
  }
  const end = buildSourceLandingNav(pmDoc, endOfBerlin, ytext, resolver, 'jump');
  expect(end && resolveSourceLandingTarget(end, ctx)?.point).toBe(
    source.indexOf('Berlin') + 'Berlin'.length,
  );
  const back = buildWysiwygLandingNav(source, offset, ytext, resolver, pmDoc);
  expect(back && resolveWysiwygLandingTarget(back, ctx)).toMatchObject({
    point: city,
    confidence: 'exact',
  });
});

function placeOf(doc: PmNode, text: string): number {
  let place = -1;
  doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent.includes(text))
      place = pos + 1 + node.textContent.indexOf(text);
  });
  expect(place, `the page shows ${text}`).toBeGreaterThan(0);
  return place;
}

test.each([
  { reading: 'an item with an escaped character', source: '- Berlin\n- 2 \\* Paris\n- Rome\n' },
  { reading: 'a later line of a wrapped quote', source: '> Berlin\n> Paris\n> Rome\n' },
])('keeps $reading in both directions', ({ source }) => {
  const { doc, ydoc, ytext } = openPage(source);
  const pmDoc = doc();
  const ctx = { source, pmDoc, ydoc, resolver };
  const inMarkdown = source.indexOf('Paris');
  const inEditor = placeOf(pmDoc, 'Paris');

  const nav = buildSourceLandingNav(pmDoc, inEditor, ytext, resolver);
  expect(nav && resolveSourceLandingTarget(nav, ctx)?.point).toBe(inMarkdown);
  const back = buildWysiwygLandingNav(source, inMarkdown, ytext, resolver, pmDoc);
  expect(back && resolveWysiwygLandingTarget(back, ctx)?.point).toBe(inEditor);
});

test.each([
  {
    reading: 'a table row whose first cell is empty',
    source: '| City | When |\n| --- | --- |\n| Berlin | noon |\n|  | dusk |\n',
    at: (doc: PmNode) => {
      let empty = -1;
      doc.descendants((node, pos) => {
        if (node.isTextblock && node.childCount === 0) empty = pos + 1;
      });
      return empty;
    },
    landsOn: '|  | dusk',
    after: '|',
  },
  {
    reading: 'an item that ends in an image',
    source: '- Berlin\n- Paris ![](pic.png)\n- Rome\n',
    at: (doc: PmNode) => doc.resolve(placeOf(doc, 'Paris')).end(),
    landsOn: '![](pic.png)',
    after: '![](pic.png)',
  },
])('switching to Markdown keeps $reading', ({ source, at, landsOn, after }) => {
  const { doc, ydoc, ytext } = openPage(source);
  const pmDoc = doc();
  const nav = buildSourceLandingNav(pmDoc, at(pmDoc), ytext, resolver);
  expect(nav && resolveSourceLandingTarget(nav, { source, pmDoc, ydoc, resolver })?.point).toBe(
    source.indexOf(landsOn) + after.length,
  );
});

test('switching to the visual editor from a blank line between items lands on the next item', () => {
  const source = '- Berlin\n\n- Paris\n\n- Rome\n';
  const { doc, ydoc, ytext } = openPage(source);
  const pmDoc = doc();
  const nav = buildWysiwygLandingNav(source, source.indexOf('\n- Rome'), ytext, resolver, pmDoc);
  expect(nav && resolveWysiwygLandingTarget(nav, { source, pmDoc, ydoc, resolver })?.point).toBe(
    placeOf(pmDoc, 'Rome'),
  );
});

test('switching to the visual editor keeps the item on a page with Windows line endings', () => {
  const shown = `${Array.from({ length: 40 }, (_, i) => `intro ${i}`).join('\n\n')}\n\n- Berlin\n- Paris\n`;
  const { doc, ydoc, ytext, source } = openPage(shown.replaceAll('\n', '\r\n'));
  const pmDoc = doc();
  const nav = buildWysiwygLandingNav(shown, shown.indexOf('Paris'), ytext, resolver, pmDoc);
  expect(
    nav && resolveWysiwygLandingTarget(nav, { source: source(), pmDoc, ydoc, resolver })?.point,
  ).toBe(placeOf(pmDoc, 'Paris'));
});

test('switching to Markdown stays on the paragraph after two lists that become one', () => {
  const source = '- a\n\n- b\n\nX\n\nY\n';
  const { ydoc, ytext } = openPage(source);
  const pmDoc = schema.topNodeType.create(null, [
    ...openPage('- a').doc().children,
    ...openPage('- b\n\nX\n\nY').doc().children,
  ]);
  const nav = buildSourceLandingNav(pmDoc, startInDoc(pmDoc, 'X') + 1, ytext, resolver);
  expect(nav && resolveSourceLandingTarget(nav, { source, pmDoc, ydoc, resolver })).toMatchObject({
    blockStart: source.indexOf('X'),
  });
});

test('View in source stays on the line of an item whose last blank is not in the Markdown yet, when someone splits an item above it', () => {
  const page = openPage('- [[Home]]\n- AB\n- Last');
  const saved = page.doc();
  const end = placeOf(saved, 'Last') + 'Last'.length;
  const typed = saved.replace(end, end, new Slice(Fragment.from(schema.text(' ')), 0, 0));
  const nav = buildSourceLandingNav(typed, end + 1, page.ytext, resolver, 'jump');
  if (!nav) throw new Error('No source destination');
  page.ytext.insert(page.source().indexOf('B\n'), '\n- ');
  const source = page.source();
  expect(source).toBe('- [[Home]]\n- A\n- B\n- Last');
  const target = resolveSourceLandingTarget(nav, {
    source,
    pmDoc: page.doc(),
    ydoc: page.ydoc,
    resolver,
  });
  expect(target?.point).toBe(source.indexOf('- Last'));
});

test('View in source from an empty item that ends the page stands behind its sign', () => {
  const page = openPage('- First\n- ');
  const pmDoc = page.doc();
  const nav = buildSourceLandingNav(pmDoc, pmDoc.content.size - 3, page.ytext, resolver, 'jump');
  if (!nav) throw new Error('No source destination');
  const target = resolveSourceLandingTarget(nav, {
    source: page.source(),
    pmDoc,
    ydoc: page.ydoc,
    resolver,
  });
  expect(target?.point).toBe(page.source().length);
});

test('View in source finds the line of an item once a paragraph typed below its list reaches the Markdown', () => {
  const shown = openPage('- First\n- Last\n\nNew').doc();
  const end = placeOf(shown, 'Last') + 'Last'.length;
  const pmDoc = shown.replace(end, end, new Slice(Fragment.from(schema.text(' ')), 0, 0));
  const saved = openPage('- First\n- Last');
  const nav = buildSourceLandingNav(pmDoc, end + 1, saved.ytext, resolver, 'jump');
  if (!nav) throw new Error('No source destination');
  saved.ytext.insert(saved.source().length, '\n\nNew');
  const source = saved.source();
  const target = resolveSourceLandingTarget(nav, { source, pmDoc, ydoc: saved.ydoc, resolver });
  expect(target?.point).toBe(source.indexOf('- Last'));
});

test('View in source follows the selected item when someone adds text above it', () => {
  const page = openPage('- First\n- Second');
  const doc = page.doc();
  const nav = buildSourceLandingNav(doc, placeOf(doc, 'Second'), page.ytext, resolver, 'jump');
  if (!nav) throw new Error('No source destination');
  page.ytext.insert(0, '- New\n');
  const source = page.source();
  const target = resolveSourceLandingTarget(nav, {
    source,
    pmDoc: page.doc(),
    ydoc: page.ydoc,
    resolver,
  });
  expect(target?.point).toBe(source.indexOf('Second'));
});
