import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { classifyMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { createElement, Fragment } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { anchorFromHash, hashFromMirrorSource } from '@/lib/doc-hash';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { findAnchorTarget, findLinkedAnchor, shownLinkNamer } from './anchor-target';
import { MirrorSource } from './components/MirrorSource';
import { headingAnchorTargets } from './extensions/heading-anchors';
import { sharedExtensions } from './extensions/shared';
import { toMarkdownTargetHashHref } from './internal-link-helpers';
import { showSoleDocument } from './page-list-cache';
import { getEditorContentMarkdownManager } from './utils/md-singleton';

let hideListedPage = () => {};

beforeEach(() => {
  hideListedPage = showSoleDocument(storedDocumentPath('notes/p.md'));
});

afterEach(() => {
  cleanup();
  hideListedPage();
  document.body.replaceChildren();
});

function mountHeading(id: string, text: string): HTMLElement {
  const heading = document.createElement('h2');
  heading.id = id;
  heading.textContent = text;
  document.body.append(heading);
  return heading;
}

function landingFor(href: string): HTMLElement | null {
  const target = classifyMarkdownHref(href, 'notes/index.md');
  if (target?.kind !== 'doc') throw new Error(`not a page link: ${href}`);
  const hash = toMarkdownTargetHashHref(target);
  if (hash === null) throw new Error(`no address for the listed page: ${href}`);
  return findAnchorTarget(document, anchorFromHash(hash) ?? '');
}

test('a markdown link with an encoded anchor lands on its heading, not the page top', () => {
  const heading = mountHeading('my-heading', 'My heading');
  expect(landingFor('./p.md#my%20heading')).toBe(heading);
});

test('a markdown link with a plain slug anchor still lands on its heading', () => {
  const heading = mountHeading('my-heading', 'My heading');
  expect(landingFor('./p.md#my-heading')).toBe(heading);
});

test('a link from another page uses the GitHub address only when no local address matches', () => {
  const dotted = mountHeading('v2-1', 'v2.1');
  expect(landingFor('./p.md#v21')).toBe(dotted);
  const plain = mountHeading('v21', 'v21');
  expect(landingFor('./p.md#v21')).toBe(plain);
});

test('a GitHub link lands on a heading whose apostrophe is written as a character reference', () => {
  const heading = mountHeading('what-rsquo-s-new', 'What&rsquo;s new?');
  expect(landingFor('./p.md#whats-new')).toBe(heading);
});

function mount(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

describe('findAnchorTarget', () => {
  test('finds a heading by its exact id', () => {
    const root = mount('<h2 id="data-model-v2">Data model: v2</h2>');
    expect(findAnchorTarget(root, 'data-model-v2')?.textContent).toBe('Data model: v2');
  });

  test('finds a rendered Mirror Source block by its name', () => {
    const root = mount('');
    renderWithI18n(createElement(MirrorSource, { name: 'block-1' }, 'Mirrored'), {
      container: root,
    });
    expect(findAnchorTarget(root, 'block-1')?.textContent).toContain('Mirrored');
  });

  test('a Mirror link lands on its source block even where a heading has the same id', () => {
    const root = mount('');
    renderWithI18n(
      createElement(
        Fragment,
        null,
        createElement('h2', { id: 'plans' }, 'Plans'),
        createElement(MirrorSource, { name: 'plans' }, 'First source'),
        createElement(MirrorSource, { name: 'plans-1' }, 'Second source'),
        createElement('h2', { id: 'plans-1' }, 'Plans'),
      ),
      { container: root },
    );
    const mirrorLinkAnchor = (name: string) =>
      anchorFromHash(hashFromMirrorSource(storedDocumentPath('pricing.md'), name)) ?? '';

    expect(findAnchorTarget(root, mirrorLinkAnchor('plans'))?.textContent).toContain(
      'First source',
    );
    expect(findAnchorTarget(root, mirrorLinkAnchor('plans-1'))?.textContent).toContain(
      'Second source',
    );
    expect(findAnchorTarget(root, 'plans')?.tagName).toBe('H2');
    expect(findAnchorTarget(root, 'plans-1')?.tagName).toBe('H2');
  });

  test('a heading anchor that happens to start with `source:` still finds the heading', () => {
    const root = mount('<h2 id="source-notes">Source: notes</h2>');
    expect(findAnchorTarget(root, 'source: notes')?.textContent).toBe('Source: notes');
  });

  test('finds a Korean heading from an anchor written as decomposed jamo', () => {
    const root = mount('<h2 id="한국어">한국어</h2>');
    expect(findAnchorTarget(root, '한국어'.normalize('NFD'))?.textContent).toBe('한국어');
  });

  test('finds a heading from an anchor that spells its text instead of its slug', () => {
    const root = mount('<h2 id="data-model-v2">Data model: v2</h2><h2 id="ガラス">ガラス</h2>');
    expect(findAnchorTarget(root, 'Data model: v2')?.textContent).toBe('Data model: v2');
    expect(findAnchorTarget(root, 'ガラス'.normalize('NFD'))?.textContent).toBe('ガラス');
  });

  test('an exact id wins over a slug match, and a missing anchor finds nothing', () => {
    const root = mount('<h2 id="Notes">Exact</h2><h2 id="notes">Slugged</h2>');
    expect(findAnchorTarget(root, 'Notes')?.textContent).toBe('Exact');
    expect(findAnchorTarget(root, 'missing')).toBeNull();
    expect(findAnchorTarget(root, '!!!')).toBeNull();
  });
});

function openPage(source: string) {
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: sharedExtensions,
    content: getEditorContentMarkdownManager().parse(source),
  });
  onTestFinished(() => editor.destroy());
  return {
    editor,
    headings: [...editor.view.dom.querySelectorAll<HTMLElement>('h2')],
    nameOf: (nth: number) =>
      shownLinkNamer(editor.view)(headingAnchorTargets(editor.state.doc)[nth]),
  };
}

test.each([
  ['costs-ask-ana', 0],
  ['Costs ask Ana', 0],
  ['costs', 1],
  ['dates-old', 2],
  ['dates', 2],
  ['Dates', 2],
  ['paid', 3],
  ['map', 4],
  ['trip-plans', 5],
  ['rail', 6],
  ['rail-ask-ana-or-bo', 6],
  ['old', -1],
  ['%%', -1],
])(
  '#%s opens the heading with that name, and only then one that shows these words',
  (anchor, nth) => {
    const page =
      '## Costs %%ask Ana%%\n\n## Costs\n\n## Dates %%old%%\n\n## Paid %%$5%% #tag\n\n## ![Map %%new%%](map.png)\n\n## [[Trip|Trip %%my%% plans]]\n\n## Rail %%ask **Ana** or [Bo](bo.md)%%\n\n## Dates %%new%%\n';
    const { editor, headings } = openPage(page);

    const opened = findLinkedAnchor(editor.view, anchor);

    expect(opened === null ? -1 : headings.indexOf(opened)).toBe(nth);
  },
);

test('a note just typed into a heading, still standing there in letters, is no part of its name', () => {
  const { editor, headings, nameOf } = openPage('## Costs\n\n## `%%each%%` sign\n');
  editor.commands.insertContentAt(1 + 'Costs'.length, { type: 'text', text: ' %%ask Ana%%' });
  expect(headings[0].textContent).toBe('Costs %%ask Ana%%');

  expect(nameOf(0)).toBe('costs');
  expect(findLinkedAnchor(editor.view, 'costs')).toBe(headings[0]);
  expect(nameOf(1)).toBeNull();
  expect(findLinkedAnchor(editor.view, 'each-sign')).toBe(headings[1]);
  expect(findLinkedAnchor(editor.view, 'sign')).toBeNull();
});

test('headings that show the same words keep the names they have', () => {
  const { editor, headings, nameOf } = openPage(
    '## Costs %%ask Ana%%\n\n## Costs %%ask Bo%%\n\n## Dates %%old%% #trip\n\n## Dates: trip %%new%%\n\n## Fares ![Map](map.png) #rail\n\n## Fares: rail %%new%%\n\n## Install [[Guide#Windows]]\n\n## Install Guide: Windows %%new%%\n\n## <a href="u.md">Rail</a>\n\n## Rail %%new%%\n',
  );

  expect(headings.map((_, at) => nameOf(at))).toEqual([
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  ]);
  expect(findLinkedAnchor(editor.view, 'costs')).toBe(headings[0]);
});

test.each(['costs', 'Costs'])(
  'the id "%s" of a block that is not drawn yet leads to no heading',
  (id) => {
    const { editor, headings, nameOf } = openPage(
      `<Accordion title="More" id="${id}">\n\nFerry\n\n</Accordion>\n\n## Costs %%ask Ana%%\n`,
    );
    expect(editor.view.dom.querySelector(`#${id}`)).toBeNull();

    expect(findLinkedAnchor(editor.view, 'costs')).toBeNull();
    expect(findLinkedAnchor(editor.view, 'Costs')).toBeNull();
    expect(nameOf(0)).toBeNull();
    expect(findLinkedAnchor(editor.view, 'costs-ask-ana')).toBe(headings[0]);
  },
);

test('an id written on a block that takes none leaves the name to the heading', () => {
  const { editor, headings, nameOf } = openPage(
    '<Callout type="note" id="costs">\n\nFerry\n\n</Callout>\n\n## Costs %%ask Ana%%\n',
  );

  expect(nameOf(0)).toBe('costs');
  expect(findLinkedAnchor(editor.view, 'costs')).toBe(headings[0]);
});
