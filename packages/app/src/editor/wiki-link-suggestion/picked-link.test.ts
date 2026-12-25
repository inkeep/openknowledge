import type { JSONContent } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { savedReferences } from '../sidebar-drop-saved-references.test-helper';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import { markdownLinkUnlessWikiLinkHolds, type PickedWikiLink } from './picked-link';

const page = (target: string): PickedWikiLink => ({ target, alias: null, anchor: null });
const file = (path: string): PickedWikiLink => ({
  target: `/${path}`,
  alias: path.slice(path.lastIndexOf('/') + 1),
  anchor: null,
});

function saved(link: PickedWikiLink, path: string, from: string): string {
  const kind = link.alias === null ? 'page' : 'file';
  const content: JSONContent = markdownLinkUnlessWikiLinkHolds(link, { kind, path }, from) ?? {
    type: 'wikiLink',
    attrs: link,
  };
  return getSharedMarkdownManager()
    .serialize({ type: 'doc', content: [{ type: 'paragraph', content: [content] }] })
    .trimEnd();
}

describe('a pick whose name a wiki link cannot hold', () => {
  test('is saved as a Markdown link relative to the page', () => {
    expect(saved(page('C# notes'), 'C# notes.md', 'today.md')).toBe(
      '[C# notes](./C%23%20notes.md)',
    );
    expect(saved(page('C# notes'), 'C# notes.md', 'work/today.md')).toBe(
      '[C# notes](../C%23%20notes.md)',
    );
  });

  test.each([
    { name: 'C# notes', from: 'today.md' },
    { name: 'C# notes', from: 'work/today.md' },
    { name: 'a|b', from: 'work/today.md' },
    { name: 'a[b', from: 'work/today.md' },
    { name: 'a]b', from: 'work/today.md' },
    { name: 'a]]b', from: 'work/today.md' },
    { name: ' a', from: 'work/today.md' },
    { name: 'mailto:me', from: 'work/today.md' },
  ])('$name, from $from, links the page and the file of that name', ({ name, from }) => {
    const documentPath = `${name}.md`;
    expect(savedReferences(saved(page(name), documentPath, from), from)).toEqual([
      { target: documentPath, text: name },
    ]);
    expect(savedReferences(saved(page(documentPath), documentPath, from), from)).toEqual([
      { target: documentPath, text: name },
    ]);
  });

  test.each(['a|b.png', 'work/a#b.pdf', 'C#/a.pdf', 'a]b.json', 'Why?.pdf'])(
    'an uploaded file %s is linked by its title, not embedded',
    (path) => {
      const from = 'work/today.md';
      const link = file(path);
      expect(savedReferences(saved(link, path, from), from)).toEqual([
        { target: path, text: link.alias },
      ]);
    },
  );

  test('a heading keeps its section', () => {
    expect(saved({ ...page('a|b'), anchor: 'first-part' }, 'a|b.md', 'work/today.md')).toBe(
      '[a|b#first-part](../a%7Cb.md#first-part)',
    );
  });
});

test.each([
  { link: page('guides/setup'), path: 'guides/setup.md', source: '[[guides/setup]]' },
  { link: page('guides/setup.md'), path: 'guides/setup.md', source: '[[guides/setup.md]]' },
  {
    link: { ...page('guides/setup'), anchor: 'install' },
    path: 'guides/setup.md',
    source: '[[guides/setup#install]]',
  },
  { link: page('Why?'), path: 'Why?.md', source: '[[Why?]]' },
  { link: page('Re: Plan'), path: 'Re: Plan.md', source: '[[Re: Plan]]' },
  { link: file('Re: plan.pdf'), path: 'Re: plan.pdf', source: '[[/Re: plan.pdf|Re: plan.pdf]]' },
])('$source stays a wiki link', ({ link, path, source }) => {
  expect(saved(link, path, 'work/today.md')).toBe(source);
});
