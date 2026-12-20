import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { getSchema } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { paletteFor } from './clipboard-walker-fallback-palette.ts';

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
