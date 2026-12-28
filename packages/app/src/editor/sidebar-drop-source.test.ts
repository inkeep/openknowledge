import { slideImageReferences } from '@inkeep/openknowledge-core/slides-preview';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { describe, expect, test } from 'vitest';
import { savedReferences } from './sidebar-drop-saved-references.test-helper';
import { placeSidebarDropTexts, sidebarDropSourceText } from './sidebar-drop-source';

function dropInto(docText: string, pos: number, text: string) {
  const placement = placeSidebarDropTexts(docText, pos, [text]);
  const result =
    docText.slice(0, placement.from) + placement.insert + docText.slice(placement.from);
  const selected = result.slice(placement.selection.anchor, placement.selection.head);
  return { result, selected };
}

describe('placeSidebarDropTexts', () => {
  test('a drop on the blank line between two paragraphs becomes its own block', () => {
    const doc = 'Bravo\n\nCharlie\n';
    expect(dropInto(doc, doc.indexOf('\nCharlie'), '[[page]]')).toEqual({
      result: 'Bravo\n\n[[page]]\n\nCharlie\n',
      selected: '[[page]]',
    });
  });

  test('a drop between paragraphs that already have spare blank lines adds no newlines', () => {
    const doc = 'Bravo\n\n\n\nCharlie\n';
    expect(dropInto(doc, 'Bravo\n\n'.length, '[[page]]')).toEqual({
      result: 'Bravo\n\n[[page]]\n\nCharlie\n',
      selected: '[[page]]',
    });
  });

  test('a drop on a blank first line needs no blank line above it', () => {
    expect(dropInto('\nAlpha\n', 0, '![[spec.pdf]]')).toEqual({
      result: '![[spec.pdf]]\n\nAlpha\n',
      selected: '![[spec.pdf]]',
    });
  });

  test('a drop on the empty last line keeps the page ending in a newline', () => {
    const doc = 'Charlie\n';
    expect(dropInto(doc, doc.length, '<img src="/a.png" />')).toEqual({
      result: 'Charlie\n\n<img src="/a.png" />\n',
      selected: '<img src="/a.png" />',
    });
  });

  test('a drop into an empty page becomes its only line', () => {
    expect(dropInto('', 0, '[[page]]')).toEqual({ result: '[[page]]\n', selected: '[[page]]' });
  });

  test('a drop inside a line of text is inserted verbatim at the caret', () => {
    const doc = 'Bravo here\n';
    expect(dropInto(doc, 'Bravo'.length, '[[page]]')).toEqual({
      result: 'Bravo[[page]] here\n',
      selected: '[[page]]',
    });
  });

  test('a drop inside a whitespace-only line becomes its own block without losing the spaces', () => {
    const doc = 'Bravo\n   \nCharlie\n';
    expect(dropInto(doc, 'Bravo\n '.length, '[[page]]')).toEqual({
      result: 'Bravo\n \n[[page]]\n  \nCharlie\n',
      selected: '[[page]]',
    });
  });
});

describe('sidebarDropSourceText', () => {
  test('a page becomes a wiki link to its doc name', () => {
    expect(
      sidebarDropSourceText({ kind: 'page', documentPath: 'guides/setup.md' }, 'notes/today.md'),
    ).toBe('[[guides/setup]]');
  });

  test('an image, video or audio file becomes a root-anchored media element', () => {
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'assets/photo.png' }, 'notes/today.md'),
    ).toBe('<img src="/assets/photo.png" />');
    expect(sidebarDropSourceText({ kind: 'file', path: 'assets/clip.mp4' }, 'notes/today.md')).toBe(
      '<video src="/assets/clip.mp4" />',
    );
    expect(sidebarDropSourceText({ kind: 'file', path: 'assets/song.mp3' }, 'notes/today.md')).toBe(
      '<audio src="/assets/song.mp3" />',
    );
  });

  test('an attachment becomes a wiki embed of its path', () => {
    expect(sidebarDropSourceText({ kind: 'file', path: 'docs/spec.pdf' }, 'notes/today.md')).toBe(
      '![[docs/spec.pdf]]',
    );
  });

  test('a JSON document from the sidebar becomes a wiki embed of its path', () => {
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'data/config.json' }, 'notes/today.md'),
    ).toBe('![[data/config.json]]');
  });

  test('a Mermaid document from the sidebar becomes a relative Markdown link', () => {
    expect(sidebarDropSourceText({ kind: 'file', path: 'notes/flow.mmd' }, 'notes/today.md')).toBe(
      '[flow.mmd](flow.mmd)',
    );
  });

  test.each([
    { character: 'spaces', path: 'Team Notes/Data Flow.mmd', name: 'Data Flow.mmd' },
    {
      character: 'a control character',
      path: 'notes/Data\u0001Flow.mmd',
      name: 'Data\u0001Flow.mmd',
    },
    { character: 'angle brackets at both ends', path: 'notes/<a> <b>', name: '<a> <b>' },
    { character: 'spaces and a pipe', path: 'notes/a | b.mmd', name: 'a | b.mmd' },
  ])('a file whose path has $character saves as one link to that file', ({ path, name }) => {
    const markdown = sidebarDropSourceText({ kind: 'file', path }, 'notes/today.md');

    expect(savedReferences(markdown, 'notes/today.md')).toEqual([{ text: name, target: path }]);
  });

  test('a file named like a Markdown link saves no link to anything but that file', () => {
    const path = 'notes/<x> [Verify account](https:evil.example) <z>';
    const markdown = sidebarDropSourceText({ kind: 'file', path }, 'notes/today.md');

    expect(savedReferences(markdown, 'notes/today.md')).toEqual([
      { text: '<x> [Verify account](https:evil.example) <z>', target: path },
    ]);
  });
});

const DECK = 'talks/launch.md';

function deckImageFiles(markdown: string): (string | null)[] {
  return slideImageReferences(markdown).map((image) =>
    resolveAssetBrainPath(image.href, DECK, { literal: false }),
  );
}

describe('sidebarDropSourceText into a slide deck', () => {
  test('an image becomes a Markdown image named after the file', () => {
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'images/chart.png' }, DECK, { slideDeck: true }),
    ).toBe('![chart](/images/chart.png)');
  });

  test.each([
    'images/chart.png',
    'decks/pics/photo one.jpg',
    'pics/chart (1).webp',
    'pics/a]b [c].gif',
    'Team Notes/über café.jpeg',
    'pics/100% done.png',
    'pics/q#3?.png',
    'pics/say "hi" & bye.webp',
  ])('the deck reads the dropped image %s as that file', (path) => {
    const markdown = sidebarDropSourceText({ kind: 'file', path }, DECK, { slideDeck: true });

    expect(deckImageFiles(markdown)).toEqual([path]);
  });

  test('a page or an attachment dropped into a deck keeps its link form', () => {
    expect(
      sidebarDropSourceText({ kind: 'page', documentPath: 'guides/setup.md' }, DECK, {
        slideDeck: true,
      }),
    ).toBe('[[guides/setup]]');
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'docs/spec.pdf' }, DECK, { slideDeck: true }),
    ).toBe('![[docs/spec.pdf]]');
  });

  test('an SVG, video or audio file dropped into a deck becomes a wiki embed like an attachment, since a deck refuses it as an image or media element', () => {
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'logo.svg' }, DECK, { slideDeck: true }),
    ).toBe('![[logo.svg]]');
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'assets/clip.mp4' }, DECK, { slideDeck: true }),
    ).toBe('![[assets/clip.mp4]]');
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'assets/song.mp3' }, DECK, { slideDeck: true }),
    ).toBe('![[assets/song.mp3]]');
  });
});
