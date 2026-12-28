import { realpathSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, postprocess, preprocess } from 'micromark';
import type { Construct, Event, Extension } from 'micromark-util-types';
import { assert, describe, expect, test } from 'vitest';
import { readWithinHangLimit } from '../../../test-support/hang-limit.test-helper.ts';
import {
  cpuTimeGrowth,
  startWorkProfiler,
} from '../../../test-support/work-growth.vitest.test-helper.ts';

const BUILDS = ['index.js', 'dev/index.js'] as const;
type Build = (typeof BUILDS)[number];

const measureWork = await startWorkProfiler(Session, (url) =>
  url.includes('/node_modules/micromark'),
);

function manifestOf(name: string, from: string): string {
  const manifest = findPackageJSON(name, from);
  assert.isDefined(manifest);
  return realpathSync(manifest);
}

const CORE_COMMONMARK = manifestOf(
  'micromark-core-commonmark',
  manifestOf('micromark', import.meta.url),
);
const GFM = manifestOf('micromark-extension-gfm', manifestOf('remark-gfm', import.meta.url));
const MDAST_GFM = manifestOf('mdast-util-gfm', manifestOf('remark-gfm', import.meta.url));
const GFM_FOOTNOTE = manifestOf('micromark-extension-gfm-footnote', GFM);
const GFM_AUTOLINK_LITERAL = manifestOf('micromark-extension-gfm-autolink-literal', GFM);
const GFM_STRIKETHROUGH = manifestOf('micromark-extension-gfm-strikethrough', GFM);
const MDAST_GFM_AUTOLINK_LITERAL = manifestOf('mdast-util-gfm-autolink-literal', MDAST_GFM);

const importBuild = (manifest: string, build: Build) =>
  import(pathToFileURL(join(dirname(manifest), build)).href);

function eventReader(extensions: Extension[]): (source: string) => Event[] {
  return (source) =>
    postprocess(
      parse({ extensions })
        .document()
        .write(preprocess()(source, undefined, true)),
    );
}

async function loadLabels(build: Build): Promise<(source: string) => Event[]> {
  const {
    labelEnd,
    labelStartImage,
    labelStartLink,
  }: Record<'labelEnd' | 'labelStartImage' | 'labelStartLink', Construct> = await importBuild(
    CORE_COMMONMARK,
    build,
  );
  const { gfmFootnote }: { gfmFootnote: () => Extension } = await importBuild(GFM_FOOTNOTE, build);
  const labels: Extension = {
    disable: { null: ['labelEnd', 'labelStartImage', 'labelStartLink'] },
    text: {
      ['!'.charCodeAt(0)]: { ...labelStartImage, name: 'labelStartImageOfBuild' },
      ['['.charCodeAt(0)]: { ...labelStartLink, name: 'labelStartLinkOfBuild' },
      [']'.charCodeAt(0)]: { ...labelEnd, name: 'labelEndOfBuild' },
    },
  };
  return eventReader([labels, gfmFootnote()]);
}

async function loadAutolinks(build: Build): Promise<(source: string) => Event[]> {
  const { gfmAutolinkLiteral }: { gfmAutolinkLiteral: () => Extension } = await importBuild(
    GFM_AUTOLINK_LITERAL,
    build,
  );
  return eventReader([gfmAutolinkLiteral()]);
}

async function loadStrikethrough(build: Build): Promise<(source: string) => Event[]> {
  const { gfmStrikethrough }: { gfmStrikethrough: () => Extension } = await importBuild(
    GFM_STRIKETHROUGH,
    build,
  );
  return eventReader([gfmStrikethrough()]);
}

function slicesOf(events: readonly Event[], type: string): string[] {
  return events.flatMap(([kind, token, context]) =>
    kind === 'enter' && token.type === type ? [context.sliceSerialize(token)] : [],
  );
}

describe.each(BUILDS)('the patched label tokenizers in %s', (build) => {
  test.each([
    ['a space and a line feed', '[^a]:![ \n^a]'],
    ['a space and a carriage return line feed', '[^a]:![ \r\n^a]'],
    ['a line feed', '[^a]:![\n^a]'],
    ['a carriage return line feed', '[^a]:![\r\n^a]'],
    ['a space', '[^a]:![ ^a]'],
    ['a tab', '[^a]:![\t^a]'],
  ])('make no footnote call when %s comes before the caret', async (_between, source) => {
    const read = await loadLabels(build);
    const events = readWithinHangLimit(() => read(source));
    expect(slicesOf(events, 'gfmFootnoteDefinitionLabelString')).toEqual(['a']);
    expect(slicesOf(events, 'gfmFootnoteCall')).toEqual([]);
  });

  test.each([
    ['without an image marker', '[^a]:[^a]', '[^a]', 'a'],
    ['after an image marker', '[^a]:![^a]', '[^a]', 'a'],
    ['whose label is a replaced null character', '[^\0]:![^\0]', '[^\uFFFD]', '\uFFFD'],
  ])('keep a footnote call %s', async (_shape, source, call, label) => {
    const read = await loadLabels(build);
    const events = readWithinHangLimit(() => read(source));
    expect(slicesOf(events, 'gfmFootnoteCall')).toEqual([call]);
    expect(slicesOf(events, 'gfmFootnoteCallMarker')).toEqual(['^']);
    expect(slicesOf(events, 'gfmFootnoteCallString')).toEqual([label]);
  });

  test('closes nested image and link labels in order', async () => {
    const read = await loadLabels(build);
    const events = readWithinHangLimit(() => read('[![badge](a.png)](/b)'));
    expect(slicesOf(events, 'image')).toEqual(['![badge](a.png)']);
    expect(slicesOf(events, 'resourceDestinationString')).toEqual(['a.png', '/b']);
    expect(slicesOf(events, 'link')).toEqual(['[![badge](a.png)](/b)']);
  });

  test.each([
    ['no opener', (count: number) => ']'.repeat(count)],
    ['one image opener', (count: number) => `![${']'.repeat(count)}`],
    ['one footnote call', (count: number) => `[^a]: b\n\n![^a]${']'.repeat(count)}`],
    [
      'as many link openers and a definition',
      (count: number) => `[d]: /u\n\n${'[x\n'.repeat(count)}${']'.repeat(count)}`,
    ],
    [
      'as many image openers and a footnote',
      (count: number) => `[^d]: b\n\n${'![x\n'.repeat(count)}${']'.repeat(count)}`,
    ],
  ])('read closing brackets after %s in linear work', async (_opener, source) => {
    const read = await loadLabels(build);
    const small = await measureWork(() => read(source(250)));
    const large = await measureWork(() => read(source(1_000)));
    expect(large.ran).toContain('tokenizeLabelEnd');
    expect(large.ran).toContain('tokenizePotentialGfmFootnoteCall');
    expect(large.work).toBeGreaterThan(small.work);
    expect(large.work / small.work).toBeLessThanOrEqual((1_000 / 250) ** 1.5);
  });
});

describe.each(BUILDS)('the patched autolink tokenizers in %s', (build) => {
  test('leave out a final period that comes after an ampersand and letters', async () => {
    const read = await loadAutolinks(build);
    const events = readWithinHangLimit(() => read('https://a.b/?q=1&flag.'));
    expect(slicesOf(events, 'literalAutolinkHttp')).toEqual(['https://a.b/?q=1&flag']);
  });

  test.each([
    ['path', (count: number) => `https://a.b/${'.'.repeat(count)}c`],
    ['domain', (count: number) => `www.a${'.'.repeat(count)}b`],
  ])('read a run of dots inside the %s in linear work', async (_part, source) => {
    const read = await loadAutolinks(build);
    const small = await measureWork(() => read(source(250)));
    const large = await measureWork(() => read(source(1_000)));
    expect(slicesOf(large.result, 'literalAutolink')).toEqual([source(1_000)]);
    expect(large.work).toBeGreaterThan(small.work);
    expect(large.work / small.work).toBeLessThanOrEqual((1_000 / 250) ** 1.5);
  });

  test.each([
    ['trailing www link after underscore domain', 'www._www.a', ['www.a']],
    ['trailing www link after repeated underscore domains', 'www._www._www.a', ['www.a']],
    ['trailing www link after rejected protocol domain', 'http://a_www.b', ['www.b']],
    [
      'protocol link immediately after rejected underscore domain',
      'www._http://a.b',
      ['http://a.b'],
    ],
    [
      'protocol link after a resolved link label',
      '[(b)](https://e.com)https://example.com/a]> ',
      ['https://example.com/a]>'],
    ],
    ['unclosed link label suppresses autolinks', '[ www.example.com https://example.com a@b.c', []],
    [
      'unclosed image label suppresses autolinks',
      '![ www.example.com https://example.com a@b.c',
      [],
    ],
  ])('preserve autolink boundaries for %s', async (_label, source, expected) => {
    const read = await loadAutolinks(build);
    const events = readWithinHangLimit(() => read(source));
    expect(slicesOf(events, 'literalAutolink')).toEqual(expected);
  });

  test.each([
    ['repeated underscore domains', (count: number) => 'www._'.repeat(count), ['www']],
    [
      'repeated underscore domains before a valid link',
      (count: number) => `${'www._'.repeat(count)}www.a`,
      ['www.a'],
    ],
    ['words after an unclosed bracket', (count: number) => `[ ${'ab '.repeat(count)}`, []],
  ])('read %s in linear work', async (_label, source, expectedLinks) => {
    const read = await loadAutolinks(build);
    const small = await measureWork(() => read(source(250)));
    const large = await measureWork(() => read(source(1_000)));
    expect(slicesOf(large.result, 'literalAutolink')).toEqual(expectedLinks);
    expect(large.work).toBeGreaterThan(small.work);
    expect(large.work / small.work).toBeLessThanOrEqual((1_000 / 250) ** 1.5);
  });
});

describe.each(BUILDS)('the patched strikethrough tokenizer in %s', (build) => {
  test.each([
    ['two ranges', '10~20 people, 5~6 tables', []],
    ['a range before a tilde behind a word', 'Use 10~20 and append name~', []],
    ['a tilde before a word, then a range', 'about ~10, or 20~30', []],
    ['a word between single tildes', 'this is ~old~ now', ['~old~']],
    ['a word behind a sign that is put aside', '\uE000~old~ y', ['~old~']],
    ['a word in front of a sign that is put aside', 'x ~old~\uE000y', ['~old~']],
    ['part of a word between double tildes', 'x~~old~~y', ['~~old~~']],
  ])('reads %s', async (_what, source, struck) => {
    const read = await loadStrikethrough(build);
    const events = readWithinHangLimit(() => read(source));
    expect(slicesOf(events, 'strikethrough')).toEqual(struck);
  });
});

type MdastNode =
  | { type: 'text'; value: string }
  | { type: 'link'; url: string; children: MdastNode[] }
  | { type: 'paragraph' | 'root'; children: MdastNode[] };

function textWithLinks(node: MdastNode): string {
  if (node.type === 'text') return node.value;
  const text = node.children.map(textWithLinks).join('');
  return node.type === 'link' ? `[${text}](${node.url})` : text;
}

describe('the patched mdast autolink transform', () => {
  async function loadTransform(): Promise<(source: string) => string> {
    const {
      gfmAutolinkLiteralFromMarkdown,
    }: {
      gfmAutolinkLiteralFromMarkdown: () => {
        transforms: Array<(tree: MdastNode) => void>;
      };
    } = await importBuild(MDAST_GFM_AUTOLINK_LITERAL, 'index.js');
    const transforms = gfmAutolinkLiteralFromMarkdown().transforms;
    return (source: string) => {
      const tree: MdastNode = {
        type: 'root',
        children: [{ type: 'paragraph', children: [{ type: 'text', value: source }] }],
      };
      for (const transform of transforms) {
        transform(tree);
      }
      return textWithLinks(tree);
    };
  }

  test.each([
    ['www link after a rejected domain', 'www._www.a', 'www._[www.a](http://www.a)'],
    [
      'https link right after a rejected domain',
      'www._https://a.b',
      'www._[https://a.b](https://a.b)',
    ],
    [
      'www link inside a rejected https domain',
      'https://a_www.b',
      'https://a_[www.b](http://www.b)',
    ],
    ['www link after one that follows a letter', 'éwww._www.a', 'éwww._[www.a](http://www.a)'],
    ['www link before a final dot', 'www.a_www.', 'www.a_[www](http://www).'],
    [
      'email address that starts after a slash and a dot',
      '/a.b@c.d then',
      '/a.[b@c.d](mailto:b@c.d) then',
    ],
    ['email address after one that ends in a digit', 'a@b.c1@d.e', 'a@[b.c1@d.e](mailto:b.c1@d.e)'],
    [
      'email address right after another',
      'a@b.c+d@e.f',
      '[a@b.c](mailto:a@b.c)+[d@e.f](mailto:d@e.f)',
    ],
  ])('keep the %s', async (_label, source, expected) => {
    const read = await loadTransform();
    expect(readWithinHangLimit(() => read(source))).toBe(expected);
  });

  test.each([
    [
      'rejected underscore domains',
      (count: number) => `${'www._'.repeat(count)}www.a`,
      (source: string) => source.replace(/www\.a$/, '[www.a](http://www.a)'),
    ],
    [
      'rejected dash domains',
      (count: number) => 'www.-/'.repeat(count),
      (source: string) => source,
    ],
    [
      'dots inside a link',
      (count: number) => `https://a.b/${'.'.repeat(count)}c`,
      (source: string) => `[${source}](${source})`,
    ],
    ['dotted words', (count: number) => 'a.'.repeat(count), (source: string) => source],
    [
      'dotted words before a rejected email domain',
      (count: number) => `${'a.'.repeat(count)}a@b.c1`,
      (source: string) => source,
    ],
    [
      'letters that cannot start an address',
      (count: number) => `é${'aaaa'.repeat(count)}@b.co`,
      (source: string) => source,
    ],
  ])('read %s in linear time', async (_label, source, expected) => {
    const read = await loadTransform();
    const [small, large] = [source(500), source(4_000)];
    expect(read(large)).toBe(expected(large));
    const growth = cpuTimeGrowth(
      () => read(small),
      () => read(large),
      8,
    );
    expect(growth).toBeLessThanOrEqual((4_000 / 500) ** 1.5);
  });
});
