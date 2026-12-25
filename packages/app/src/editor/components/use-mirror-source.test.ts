import { describe, expect, test } from 'vitest';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { findMirrorSource, type MdastNodeLike, renderMirrorSubtree } from './use-mirror-source.ts';

function mirrorSourceNode(
  name: string,
  children: MdastNodeLike[] = [],
  attributeName: 'name' | 'id' = 'name',
) {
  return {
    type: 'mdxJsxFlowElement' as const,
    name: 'MirrorSource',
    attributes: [{ type: 'mdxJsxAttribute', name: attributeName, value: name }],
    children,
  };
}

const SOURCE_DOC = 'notes/source.md';

function root(children: MdastNodeLike[]) {
  return { type: 'root' as const, children };
}

describe('findMirrorSource', () => {
  test('returns null when no MirrorSource present', () => {
    expect(
      findMirrorSource(
        root([{ type: 'paragraph', children: [{ type: 'text', value: 'hi' }] }]),
        'x',
      ),
    ).toBeNull();
  });

  test('returns null when no MirrorSource carries the requested name', () => {
    expect(findMirrorSource(root([mirrorSourceNode('a')]), 'b')).toBeNull();
  });

  test('matches by exact name', () => {
    const node = mirrorSourceNode('banner', [{ type: 'paragraph' }]);
    expect(findMirrorSource(root([node]), 'banner')).toBe(node);
  });

  test('reads an older `id` attribute as the name', () => {
    const node = mirrorSourceNode('banner', [{ type: 'paragraph' }], 'id');
    expect(findMirrorSource(root([node]), 'banner')).toBe(node);
  });

  test('`name` wins over an older `id` on the same source', () => {
    const node = {
      type: 'mdxJsxFlowElement' as const,
      name: 'MirrorSource',
      attributes: [
        { type: 'mdxJsxAttribute', name: 'id', value: 'old' },
        { type: 'mdxJsxAttribute', name: 'name', value: 'new' },
      ],
      children: [],
    };
    expect(findMirrorSource(root([node]), 'new')).toBe(node);
    expect(findMirrorSource(root([node]), 'old')).toBeNull();
  });

  test('first match wins when a name appears twice in the same doc', () => {
    const first = mirrorSourceNode('dup', [{ type: 'text', value: 'first' }]);
    const second = mirrorSourceNode('dup', [{ type: 'text', value: 'second' }]);
    expect(findMirrorSource(root([first, second]), 'dup')).toBe(first);
  });

  test('descends into nested children — MirrorSource inside a Callout still resolves', () => {
    const target = mirrorSourceNode('nested', [{ type: 'paragraph' }]);
    const tree = root([
      {
        type: 'mdxJsxFlowElement',
        name: 'Callout',
        attributes: [],
        children: [target],
      },
    ]);
    expect(findMirrorSource(tree, 'nested')).toBe(target);
  });

  test('a MirrorSource without a name matches no requested name', () => {
    const stray = {
      type: 'mdxJsxFlowElement',
      name: 'MirrorSource',
      attributes: [],
      children: [],
    };
    expect(findMirrorSource(root([stray]), 'x')).toBeNull();
  });
});

describe('renderMirrorSubtree', () => {
  function renderSource(
    lines: readonly string[],
    before: readonly string[] = [],
    files: readonly string[] = [],
  ): string {
    const source = [
      ...before,
      '',
      '<MirrorSource name="shared">',
      '',
      ...lines,
      '',
      '</MirrorSource>',
      '',
    ];
    const tree = getSharedMarkdownManager().parseToMdast(source.join('\n'));
    const node = findMirrorSource(tree as MdastNodeLike, 'shared');
    if (node === null) throw new Error('the parsed source holds no MirrorSource named shared');
    return renderMirrorSubtree(node, SOURCE_DOC, tree as MdastNodeLike, new Set(files));
  }

  function elementAttributes(html: string, tagName: string): Array<Record<string, string>> {
    return [...html.matchAll(new RegExp(`<${tagName}\\b([^>]*)>`, 'g'))].map(([, attributes]) =>
      Object.fromEntries(
        [...attributes.matchAll(/\s([^\s=/>]+)(?:="([^"]*)")?/g)].map(([, name, value]) => [
          name,
          value ?? '',
        ]),
      ),
    );
  }

  test('mirrored images, media and highlights carry no author style, class, id, name or Mirror Source name', () => {
    const html = renderSource([
      '<img src="/block.png" alt="Block image" style="color: red" class="note" id="intro" name="intro" />',
      '',
      'Inline <img src="/inline.png" alt="Inline image" style="color: red" class="note" id="lead" /> image.',
      '',
      '<mark style="color: red" class="note" id="summary">',
      '',
      'Highlighted block',
      '',
      '</mark>',
      '',
      'Some <u style="color: red" class="note" id="term">underlined</u> and <ins style="color: red" class="note" id="added">inserted</ins> text.',
      '',
      '<video src="/clip.mp4" style="color: red" class="note" id="clip" name="clip" data-mirror-source-name="plans" />',
      '',
      '<audio src="/sound.mp3" style="color: red" class="note" id="sound" dataMirrorSourceName="plans" />',
      '',
      '<CommonMarkImage src="/compat.png" alt="Compat image" style="color: red" class="note" id="compat" name="compat" />',
      '',
      '<img src="/spelled.png" alt="Other spellings" className="note" Style="color: red" ID="caps" NAME="caps" />',
      '',
      'A note[^1] beside [[Release Plan]].',
      '',
      '[^1]: The footnote.',
    ]);

    expect(elementAttributes(html, 'img')).toEqual([
      { src: '/block.png', alt: 'Block image' },
      { src: '/inline.png', alt: 'Inline image' },
      { src: '/compat.png', alt: 'Compat image' },
      { src: '/spelled.png', alt: 'Other spellings' },
    ]);
    expect(elementAttributes(html, 'video')).toEqual([{ src: '/clip.mp4' }]);
    expect(elementAttributes(html, 'audio')).toEqual([{ src: '/sound.mp3' }]);
    expect(elementAttributes(html, 'mark')).toEqual([{}]);
    expect(elementAttributes(html, 'u')).toEqual([{}]);
    expect(elementAttributes(html, 'ins')).toEqual([{}]);
    expect(html).toContain('Highlighted block');
    expect(elementAttributes(html, 'sup')).toEqual([expect.objectContaining({ id: 'fnref-1' })]);
    expect(elementAttributes(html, 'aside')).toEqual([expect.objectContaining({ id: 'fn-1' })]);
    expect(elementAttributes(html, 'a')).toContainEqual(
      expect.objectContaining({ class: 'wiki-link' }),
    );
  });

  test('mirrored images and posters keep their settings and load from the page that holds them', () => {
    const html = renderSource(
      [
        '![Relative](source.assets/relative.png)',
        '',
        '<img src="/source.assets/uploaded.png" alt="Uploaded" referrerpolicy="no-referrer" />',
        '',
        '![Referenced][shot]',
        '',
        '[shot]: source.assets/a-later-definition.png',
        '',
        '<video src="/clip.mp4" poster="source.assets/poster.png?v=a/../b#t=1" />',
      ],
      ['[shot]: source.assets/referenced.png'],
    );

    expect(elementAttributes(html, 'img')).toEqual([
      { src: '/notes/source.assets/relative.png', alt: 'Relative' },
      { src: '/source.assets/uploaded.png', alt: 'Uploaded', referrerpolicy: 'no-referrer' },
      { src: '/notes/source.assets/referenced.png', alt: 'Referenced' },
    ]);
    expect(elementAttributes(html, 'video')).toEqual([
      { src: '/clip.mp4', poster: '/notes/source.assets/poster.png?v=a/../b#t=1' },
    ]);
  });

  test('embedded pictures show as in the page that holds them, and other embeds stay links', () => {
    const html = renderSource(
      [
        '![[twin.png|A twin]]',
        '',
        'See ![[media/lake.png|200x100]] and ![[absent.png]].',
        '',
        '| a |',
        '| - |',
        '| ![[twin.png\\|60]] |',
        '',
        '![[/twin.png]] ![[/media/lake.png]]',
        '',
        '![[plan.pdf]] and ![[Release Plan]]',
      ],
      [],
      ['zz/twin.png', 'notes/twin.png', 'media/lake.png', 'plan.pdf'],
    );

    expect(elementAttributes(html, 'img')).toEqual([
      { src: '/notes/twin.png', alt: 'A twin' },
      { src: '/media/lake.png', alt: 'media/lake.png', width: '200' },
      { src: '/absent.png', alt: 'absent.png' },
      { src: '/notes/twin.png', alt: 'twin.png', width: '60' },
      { src: '/twin.png', alt: '/twin.png' },
      { src: '/media/lake.png', alt: '/media/lake.png' },
    ]);
    expect(elementAttributes(html, 'a')).toEqual([
      expect.objectContaining({ class: 'wiki-embed', 'data-target': 'plan.pdf' }),
      expect.objectContaining({ class: 'wiki-embed', 'data-target': 'Release Plan' }),
    ]);
  });

  test('a tag with a computed attribute still shows as its source text', () => {
    const html = renderSource(['<img src="/computed.png" style={{ color: "red" }} />']);

    expect(elementAttributes(html, 'img')).toEqual([]);
    expect(html).toContain('img src="/computed.png" style={{ color: "red" }} /');
  });
});
