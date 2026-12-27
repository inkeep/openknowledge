import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { Editor } from '@tiptap/core';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { documentIndexOf } from '../document-index';
import { textPosition } from '../editor-rig.test-helper';
import {
  resetLinkValidationPolicyForTest,
  setLinkValidationVisible,
} from '../link-validation-policy';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';

const PAGE = 'notes/source.md';

function openPage(source: string): Editor {
  const host = document.body.appendChild(document.createElement('div'));
  const extensions = scopeExtensionsToDocument(sharedExtensions, PAGE);
  const editor = new Editor({
    element: host,
    extensions,
    content: new MarkdownManager({ extensions }).parse(source, { sourcePath: PAGE }),
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  return editor;
}

const TO_A_PAGE = 'Before [**Target** doc](../target.md) after';

test.each([
  [
    'Backspace right after a page link removes all of it',
    TO_A_PAGE,
    ' after',
    '{Backspace}',
    'Before  after',
  ],
  [
    'Delete right before a page link removes all of it',
    TO_A_PAGE,
    'Target',
    '{Delete}',
    'Before  after',
  ],
  [
    'Backspace right after a web link removes one letter',
    'Before [Target](https://example.com) after',
    ' after',
    '{Backspace}',
    'Before Targe after',
  ],
])('%s', async (_name, source, caretBefore, key, left) => {
  const editor = openPage(source);
  editor.commands.setTextSelection(textPosition(editor, caretBefore));

  await userEvent.keyboard(key);

  expect(editor.getText()).toBe(left);
});

test('a link is named by its text and says its title and target after it, with hidden direction marks spelled out', async () => {
  const target = 'drop\u202Efdp.exe';
  openPage(
    `[file](${target}), [Q7\\_samples.xlsx](manual.md "PDF, 20 MB"), [[plan|the plan]] and [[${target}|a \u202Efile]]`,
  );

  const link = page.getByRole('link', { name: 'file', exact: true });
  await expect.element(link).toHaveAttribute('href', target);
  await expect.element(link).toHaveAccessibleDescription('drop\\u202efdp.exe');
  await expect
    .element(page.getByRole('link', { name: 'Q7_samples.xlsx', exact: true }))
    .toHaveAccessibleDescription('PDF, 20 MB, manual.md');
  await expect
    .element(page.getByRole('button', { name: 'Wiki link: the plan', exact: true }))
    .toHaveAccessibleDescription('plan');
  await expect
    .element(page.getByRole('button', { name: 'Wiki link: a \\u202efile', exact: true }))
    .toHaveAccessibleDescription('drop\\u202efdp.exe');
});

test('wiki links, also pasted ones, and an embedded file are announced in the language of the app, and follow it while their page is open', async () => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  const editor = openPage('[[plan|the plan]], [[budget#q3]] and [[2026]]');
  editor.commands.setContent(editor.getHTML());
  editor.commands.insertContent({ type: 'wikiLinkEmbed', attrs: { target: 'plan.pdf' } });
  const announced = async (...names: string[]) => {
    for (const name of names)
      await expect.element(page.getByRole('button', { name, exact: true })).toBeVisible();
  };
  await announced(
    'Enlace wiki: the plan',
    'Enlace wiki: budget#q3',
    'Enlace wiki: 2026',
    'Contenido insertado: plan.pdf',
  );

  const edits = new Map([
    ['plan', { target: 'roadmap', alias: 'the roadmap', anchor: 'costs' }],
    ['plan.pdf', { target: 'roadmap.pdf', alias: null, anchor: 'costs' }],
  ]);
  editor.commands.command(({ tr }) => {
    tr.doc.descendants((node, pos) => {
      const edit = edits.get(node.attrs.target);
      if (edit) tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...edit });
    });
    return true;
  });
  await dynamicActivate('en');

  const inEnglish = [
    'Embed: roadmap.pdf#costs',
    'Wiki link: 2026',
    'Wiki link: budget#q3',
    'Wiki link: the roadmap',
  ];
  await announced(...inEnglish);
  const chips = page.getByRole('button').elements();
  await expect
    .element(page.getByRole('button', { name: 'Wiki link: the roadmap', exact: true }))
    .toHaveAccessibleDescription('roadmap#costs');

  const names = () => chips.map((chip) => chip.getAttribute('aria-label')).sort();
  editor.destroy();
  await dynamicActivate('es');
  expect(names()).toEqual(inEnglish);
});

test('a bare address goes on naming its target when somebody types into its text', async () => {
  const editor = openPage('Ask at <https://example.com>.');
  editor.commands.setTextSelection(textPosition(editor, '://example.com'));

  await userEvent.keyboard('X');

  const link = page.getByRole('link', { name: 'https://example.com', exact: true });
  await expect.element(link).toMatchTextContent('httpsX://example.com');
  await expect.element(link).toHaveAttribute('href', 'https://example.com');
});

test('a link to a missing page looks broken, unless broken links are not shown, until the page appears, and a closed page stops following the list', () => {
  const listPages = (...paths: string[]) =>
    setPageListCache({
      pages: createTargetNamespace('document', paths),
      folderPaths: createTargetNamespace('folder', []),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(new Set(paths.map(storedDocumentPath)), true),
    });
  onTestFinished(__resetPageListCacheForTests);
  onTestFinished(resetLinkValidationPolicyForTest);
  listPages(PAGE);
  const editor = openPage('See [the plan](./plan.md), [[notes/plan]] and [[No such page]].');
  const { view } = editor;
  const states = () =>
    Array.from(view.dom.querySelectorAll('[data-mark-id], [data-wiki-link]'), (link) =>
      link.getAttribute('data-resolution-state'),
    );
  const broken = ['unresolved', 'unresolved', 'unresolved'];
  expect(states()).toEqual(broken);

  setLinkValidationVisible(false);
  expect(states(), 'the links are still there, and not marked').toEqual([null, null, null]);

  setLinkValidationVisible(true);
  expect(states()).toEqual(broken);
  const redrawn = vi.spyOn(view, 'dispatch');
  listPages(PAGE, 'notes/plan.md');
  expect(states()).toEqual(['resolved', 'resolved', 'unresolved']);
  expect(redrawn).toHaveBeenCalled();

  editor.destroy();
  redrawn.mockClear();
  listPages(PAGE);
  expect(redrawn).not.toHaveBeenCalled();
});

describe('the arrow after a link that leaves the app', () => {
  function shownWithArrows(paragraph: Element): string {
    const arrow = (element: Element) => {
      const style = getComputedStyle(element, '::after');
      return style.visibility === 'visible' && style.content.includes('↗') ? '↗' : '';
    };
    const read = (node: Node): string => {
      if (node instanceof Text) return node.data;
      if (node instanceof HTMLBRElement) return '⏎';
      if (!(node instanceof HTMLElement)) return '';
      return Array.from(node.childNodes, read).join('') + arrow(node);
    };
    return read(paragraph);
  }

  test('comes once, at the end of each link, however the link is written', () => {
    const rows = [
      ['[Sample sheet](https://example.org/plain)', 'Sample sheet↗'],
      ['[Orchard **sample** sheet](https://example.org/mixed)', 'Orchard sample sheet↗'],
      [String.raw`[**Q7\_samples.xlsx**](https://example.org/escape)`, 'Q7_samples.xlsx↗'],
      ['[Read more<br />](https://example.org)', 'Read more↗⏎'],
      ['[**Read more**<br />](https://example.org)', 'Read more↗⏎'],
      ['[Read<br />more](https://example.org)', 'Read⏎more↗'],
      ['[Red](https://example.org/red)[Blue](https://example.org/blue)', 'Red↗Blue↗'],
      ['[Red](https://a.example "one")[**Blue**](https://a.example "one")', 'RedBlue↗'],
      [`[Red](https://a.example "one")[**Blue**](https://a.example 'one')`, 'Red↗Blue↗'],
      ['[Red](https://a.example "one")[**Blue**](https://a.example "two")', 'Red↗Blue↗'],
      ['[[https://example.org/a|Alpha]][[https://example.org/b|Beta]]', 'Alpha↗Beta↗'],
    ] as const;
    const editor = openPage(rows.map(([source]) => `Row: ${source}.`).join('\n\n'));

    expect(Array.from(editor.view.dom.querySelectorAll('p'), shownWithArrows)).toEqual(
      rows.map(([, shown]) => `Row: ${shown}.`),
    );
  });

  test('comes once where a search match splits the link', () => {
    const editor = openPage('[https://nextra.site](https://nextra.site)');

    editor.commands.setFindQuery('nextra');

    const pieces = editor.view.dom.querySelectorAll('[data-resolution-state="external"]');
    expect(Array.from(pieces, shownWithArrows)).toEqual(['https://', 'nextra', '.site↗']);
  });

  async function openWebLink(label: string): Promise<{ link: HTMLElement; text: Text }> {
    const editor = openPage(`Open [${label}](https://example.org/visible) today.`);
    const link = editor.view.dom.querySelector<HTMLElement>('[data-resolution-state="external"]');
    const text = link?.lastChild;
    if (!link || !(text instanceof Text)) throw new Error('setup: no web link in the page');
    await document.fonts.ready;
    return { link, text };
  }

  function boxOf(text: Text, from: number, to: number): DOMRect {
    const range = document.createRange();
    range.setStart(text, from);
    range.setEnd(text, to);
    return range.getBoundingClientRect();
  }

  async function brightnessIn({ x, y, width, height }: DOMRect): Promise<number[][]> {
    const shot = await page.screenshot({ element: document.body, scale: 'css', save: false });
    const png = await createImageBitmap(
      await (await fetch(`data:image/png;base64,${shot}`)).blob(),
    );
    const canvas = new OffscreenCanvas(png.width, png.height).getContext('2d');
    if (canvas === null) throw new Error('setup: no canvas to read the screenshot');
    canvas.drawImage(png, 0, 0);
    const body = document.body.getBoundingClientRect();
    const { data } = canvas.getImageData(x - body.x, y - body.y, width, height);
    return Array.from({ length: height }, (_, row) =>
      Array.from({ length: width }, (_, column) => {
        const at = (row * width + column) * 4;
        return ((data[at] ?? 0) + (data[at + 1] ?? 0) + (data[at + 2] ?? 0)) / 3;
      }),
    );
  }

  function hideUnderlines(): void {
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = '.ProseMirror [data-link] { text-decoration-line: none !important; }';
    onTestFinished(() => style.remove());
  }

  const strip = (from: number, to: number, box: DOMRect) =>
    new DOMRect(
      Math.ceil(from),
      Math.floor(box.top),
      Math.floor(to) - Math.ceil(from),
      Math.ceil(box.height) + 4,
    );

  test('is drawn after the text, in forced colors too, and the underline runs on under it', async () => {
    const { link, text } = await openWebLink('Linear');
    const box = link.getBoundingClientRect();
    const textEnd = boxOf(text, 0, text.length).right;
    const underText = strip(textEnd - 14, textEnd - 4, box);
    const underArrow = strip(textEnd, box.right - 2, box);
    const underlined = [await brightnessIn(underText), await brightnessIn(underArrow)] as const;
    hideUnderlines();
    const bare = [await brightnessIn(underText), await brightnessIn(underArrow)] as const;

    const contrast = (pixels: number[][]) =>
      Math.max(...pixels.flat()) - Math.min(...pixels.flat());
    expect(contrast(bare[1]), 'the arrow without its underline').toBeGreaterThan(40);
    const lineIn = (which: 0 | 1) =>
      underlined[which].map((row, y) =>
        row.map((value, x) => Math.abs(value - (bare[which][y]?.[x] ?? value))),
      );
    const lineRows = (line: number[][], full: number) =>
      line.flatMap((row, y) => (row.every((value) => value > full * 0.9) ? [y] : []));
    const full = Math.max(...lineIn(0).flat());
    expect(full, 'the underline under the text').toBeGreaterThan(40);
    expect(lineRows(lineIn(0), full)).not.toEqual([]);
    expect(lineRows(lineIn(1), full), 'unbroken, on the rows of the text underline').toEqual(
      lineRows(lineIn(0), full),
    );

    await emulateForcedColors('light');
    const forcedEnd = boxOf(text, 0, text.length).right;
    const forced = link.getBoundingClientRect();
    expect(
      contrast(await brightnessIn(strip(forcedEnd, forced.right, forced))),
      'the arrow in forced colors',
    ).toBeGreaterThan(40);
  });

  test.each(['PRD 15346', 'release-', 'v2–'])(
    'wraps to the next line together with the end of "%s"',
    async (label) => {
      const { link, text } = await openWebLink(label);
      const paragraph = link.closest('p');
      if (paragraph === null) throw new Error('setup: the link has no paragraph');
      const lines = () => ({
        text: boxOf(text, text.length - 1, text.length),
        arrow: [...link.getClientRects()].at(-1),
      });
      const oneLine = lines().text;
      const left = paragraph.getBoundingClientRect().left;

      paragraph.style.inlineSize = `${link.getBoundingClientRect().right - left - 2}px`;

      const wrapped = lines();
      expect(wrapped.text.top, 'the last character moves down').toBeGreaterThan(oneLine.top);
      expect(wrapped.arrow?.top, 'the arrow is on its line').toBeLessThan(wrapped.text.bottom);
      expect(wrapped.arrow?.bottom).toBeGreaterThan(wrapped.text.top);
    },
  );
});
