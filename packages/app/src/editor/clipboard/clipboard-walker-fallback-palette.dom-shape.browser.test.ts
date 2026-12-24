import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { getSchema } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { paletteFor } from './clipboard-walker-fallback-palette.ts';
import { nonPortableDescriptorNames } from './non-portable-descriptors.test-helper.ts';

const schema = getSchema(sharedExtensions);

describe('paletteFor — block-math authored forms', () => {
  test.each([
    ['Math', 'E = mc^2'],
    ['DollarMath', 'E = mc^2'],
    ['MathFence', 'a^2 + b^2 = c^2'],
  ])('%s copies its formula as block math in the source fallback', (componentName, formula) => {
    const node = schema.nodes.jsxComponent.create({ componentName, props: { formula } });
    const el = paletteFor(node);
    expect(el?.tagName).toBe('PRE');
    expect(el?.classList.contains('mdx-component')).toBe(true);
    expect(el?.querySelector('code')?.textContent).toBe(`$$\n${formula}\n$$`);
  });
});

test('every component that draws math or a diagram has a copied form', () => {
  const names = nonPortableDescriptorNames();
  const formless = names.filter(
    (componentName) => paletteFor(schema.nodes.jsxComponent.create({ componentName })) === null,
  );

  expect(names).toContain('MermaidFence');
  expect(formless).toEqual([]);
});

describe('paletteFor — an HTML code block', () => {
  const html = '<h1>Hi</h1>';
  const htmlBlock = (meta: string | null) =>
    schema.nodes.codeBlock.create({ language: 'html', meta }, schema.text(html));

  test('copies its source while it shows a preview', () => {
    const copied = paletteFor(htmlBlock('preview'));
    expect(copied?.textContent).toBe(`\`\`\`html preview\n${html}\n\`\`\``);
    expect(copied?.querySelector('iframe, h1')).toBeNull();
  });

  test('is left to the plain copy without a preview', () => {
    expect(paletteFor(htmlBlock(null))).toBeNull();
  });
});

test('an image on this computer copies as its source, which nobody else could load', () => {
  const src = 'http://localhost:5173/photo.png';
  const copied = paletteFor(
    schema.nodes.jsxComponent.create({ componentName: 'img', props: { src, alt: 'A' } }),
  );
  expect(copied?.tagName).toBe('PRE');
  expect(copied?.textContent).toBe(`![A](${src})`);
});
