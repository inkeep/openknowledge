import { builtInComponents, MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { expect, test } from 'vitest';
import { sourceFallbackFormFor } from './non-portable-render-source-fallback.ts';

const schema = getSchema(sharedExtensions);
const markdown = new MarkdownManager({ extensions: sharedExtensions });

function copiedSource(source: string): string | undefined {
  return sourceFallbackFormFor(schema.nodeFromJSON(markdown.parse(source)).child(0))?.source;
}

test.each([
  '$$\nE = mc^2\n$$',
  '```mermaid\ngraph TD\nA-->B\n```',
  '```html preview\n<h1>Hi</h1>\n```',
  '```xml preview\n<svg></svg>\n```',
  '````html preview\nbefore\n```\ninner\n```\nafter\n````',
  '~~~html title="a`b`" preview\n<h1>Hi</h1>\n~~~',
  '~~~~html title="a`b`" preview\nbefore\n~~~\ninner\n~~~\nafter\n~~~~',
])('what only this page can draw is copied as the source that draws it again: %j', (source) => {
  expect(copiedSource(source)).toBe(source);
});

test.each([
  '```html\n<h1>Hi</h1>\n```',
  '```js preview\nconsole.log(1)\n```',
  '<Callout type="note">\n\nbody\n\n</Callout>',
  '![photo](photo.png)',
  '# Heading',
])('what another app can show is copied as it looks: %j', (source) => {
  expect(copiedSource(source)).toBeUndefined();
});

test('every component drawn as math or a diagram has a source to copy', () => {
  const drawn = builtInComponents.filter((component) =>
    ['Math', 'MermaidFence'].includes(
      'rendersAs' in component && component.rendersAs ? component.rendersAs : component.name,
    ),
  );

  expect(drawn.length).toBeGreaterThan(2);
  for (const { name } of drawn) {
    const node = schema.nodes.jsxComponent.create({ componentName: name });
    expect(sourceFallbackFormFor(node)?.source, name).toMatch(/^\S+\n\n\S+$/);
  }
});
