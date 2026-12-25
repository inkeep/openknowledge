import type { NodeViewProps } from '@tiptap/core';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { afterEach, describe, expect, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { TagView } from './TagView.tsx';

function makeProps(value: string): NodeViewProps {
  const node = {
    attrs: { value },
    type: { name: 'tag' },
  } as unknown as NodeViewProps['node'];
  return {
    node,
    selected: false,
    getPos: () => 0,
    editor: {} as NodeViewProps['editor'],
    decorations: [],
    extension: {} as NodeViewProps['extension'],
    HTMLAttributes: {},
    innerDecorations: [],
    updateAttributes: () => {},
    deleteNode: () => {},
    view: {} as NodeViewProps['view'],
  } as unknown as NodeViewProps;
}

describe('TagView — filled chip', () => {
  afterEach(() => {
    switchBrainScope({ brainPath: null });
    __resetServerCapabilitiesStoreForTests();
  });

  test('a server without a link graph renders tag text without an unavailable tag-browser link', () => {
    setAdvertisedServerCapabilities({ linkGraph: false });
    const html = renderToStaticMarkup(<TagView {...makeProps('typescript')} />);
    expect(html).toContain('data-tag="typescript"');
    expect(html).toContain('#typescript</span>');
    expect(html).not.toContain('href=');
  });

  test.each(['typescript', 'proj/team/2026'])(
    'the tag %s links to its browser, in line with the text',
    (tag) => {
      setBrainRuntime(true);
      setAdvertisedServerCapabilities({ linkGraph: true });
      const html = renderToString(<TagView {...makeProps(tag)} />);
      expect(html).toContain(`data-tag="${tag}"`);
      expect(html).toContain(`href="#tag/${tag}"`);
      expect(html).toContain(`${tag}</a>`);
      expect(html).not.toContain('<input');
      expect(html.startsWith('<span')).toBe(true);
    },
  );
});

test('a tag with nothing written yet is a field and no link', () => {
  const html = renderToString(<TagView {...makeProps('')} />);
  expect(html).toContain('aria-label="Tag value"');
  expect(html).toContain('<input');
  expect(html).not.toContain('data-tag=');
});
