import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { expect, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { failedToRender, noteRenderFailure } from './render-failed-sources';

const schema = getSchema(sharedExtensions);

function fallback(source: string) {
  return schema.nodes.rawMdxFallback.create({ reason: 'Render error' }, schema.text(source));
}

test('a source is reported as failed to render only once it has been noted', () => {
  const source = '<Callout type="broken-prop">\n\nbody\n\n</Callout>';
  const node = fallback(source);
  expect(failedToRender(source, node)).toBe(false);
  noteRenderFailure(source, node);
  expect(failedToRender(source, fallback(source))).toBe(true);
  expect(failedToRender(`${source}\n`, node)).toBe(false);
});

test('eviction lets a recreated block retry without retrying an unchanged open block', () => {
  const source = '<Broken />';
  const node = fallback(source);
  noteRenderFailure(source, node);
  for (let i = 0; i < 200; i += 1) {
    const other = `<Broken value="${i}" />`;
    noteRenderFailure(other, fallback(other));
  }
  expect(failedToRender(source, fallback(source))).toBe(false);
  expect(failedToRender(source, node)).toBe(true);
});

test('a large failure is remembered only by its open block, not the source cache', () => {
  const source = `<Broken>${'x'.repeat(32_768)}</Broken>`;
  const node = fallback(source);
  noteRenderFailure(source, node);
  expect(failedToRender(source, node)).toBe(true);
  expect(failedToRender(source, fallback(source))).toBe(false);
  const revised = fallback(`${source}!`);
  expect(failedToRender(revised.textContent, revised, node)).toBe(false);
  expect(failedToRender(source, fallback(source), node)).toBe(true);
  expect(failedToRender(source.slice(1), node)).toBe(false);
});

test('switching brain forgets the sources that failed to render', () => {
  const source = '<Callout type="other-project">\n\nbody\n\n</Callout>';
  const node = fallback(source);
  noteRenderFailure(source, node);
  switchBrainScope({ brainPath: '/p/other' });
  expect(failedToRender(source, node)).toBe(false);
});
