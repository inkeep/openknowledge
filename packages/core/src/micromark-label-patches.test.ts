import { realpathSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, postprocess, preprocess } from 'micromark';
import type { Construct, Event, Extension } from 'micromark-util-types';
import { assert, describe, expect, test } from 'vitest';
import { readWithinHangLimit } from '../../../test-support/hang-limit.test-helper.ts';
import { startWorkProfiler } from '../../../test-support/work-growth.vitest.test-helper.ts';

const BUILDS = ['index.js', 'dev/index.js'] as const;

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
const GFM_FOOTNOTE = manifestOf(
  'micromark-extension-gfm-footnote',
  manifestOf('micromark-extension-gfm', manifestOf('remark-gfm', import.meta.url)),
);

async function loadBuild(build: (typeof BUILDS)[number]): Promise<(source: string) => Event[]> {
  const load = (manifest: string) => import(pathToFileURL(join(dirname(manifest), build)).href);
  const {
    labelEnd,
    labelStartImage,
    labelStartLink,
  }: Record<'labelEnd' | 'labelStartImage' | 'labelStartLink', Construct> =
    await load(CORE_COMMONMARK);
  const { gfmFootnote }: { gfmFootnote: () => Extension } = await load(GFM_FOOTNOTE);
  const labels: Extension = {
    disable: { null: ['labelEnd', 'labelStartImage', 'labelStartLink'] },
    text: {
      ['!'.charCodeAt(0)]: { ...labelStartImage, name: 'labelStartImageOfBuild' },
      ['['.charCodeAt(0)]: { ...labelStartLink, name: 'labelStartLinkOfBuild' },
      [']'.charCodeAt(0)]: { ...labelEnd, name: 'labelEndOfBuild' },
    },
  };
  return (source) =>
    postprocess(
      parse({ extensions: [labels, gfmFootnote()] })
        .document()
        .write(preprocess()(source, undefined, true)),
    );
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
    const read = await loadBuild(build);
    const events = readWithinHangLimit(() => read(source));
    expect(slicesOf(events, 'gfmFootnoteDefinitionLabelString')).toEqual(['a']);
    expect(slicesOf(events, 'gfmFootnoteCall')).toEqual([]);
  });

  test.each([
    ['without an image marker', '[^a]:[^a]', '[^a]', 'a'],
    ['after an image marker', '[^a]:![^a]', '[^a]', 'a'],
    ['whose label is a replaced null character', '[^\0]:![^\0]', '[^\uFFFD]', '\uFFFD'],
  ])('keep a footnote call %s', async (_shape, source, call, label) => {
    const read = await loadBuild(build);
    const events = readWithinHangLimit(() => read(source));
    expect(slicesOf(events, 'gfmFootnoteCall')).toEqual([call]);
    expect(slicesOf(events, 'gfmFootnoteCallMarker')).toEqual(['^']);
    expect(slicesOf(events, 'gfmFootnoteCallString')).toEqual([label]);
  });

  test('closes nested image and link labels in order', async () => {
    const read = await loadBuild(build);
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
    const read = await loadBuild(build);
    const small = await measureWork(() => read(source(250)));
    const large = await measureWork(() => read(source(1_000)));
    expect(large.ran).toContain('tokenizeLabelEnd');
    expect(large.ran).toContain('tokenizePotentialGfmFootnoteCall');
    expect(large.work).toBeGreaterThan(small.work);
    expect(large.work / small.work).toBeLessThanOrEqual((1_000 / 250) ** 1.5);
  });
});
