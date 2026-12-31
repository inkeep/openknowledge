import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import type { ReactNode } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { subscribeStartComment } from '@/comments/thread-bus';
import {
  clickWithPointer,
  dragPointer,
  dragPressedBlockTo,
  pressPointerOn,
} from '../../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { JsxComponent } from './jsx-component';
import { openPropertyPage } from './property-page.test-helper';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const manager = new MarkdownManager({ extensions: sharedExtensions });

function mountEditor(source: string): Editor {
  const extensions = sharedExtensions.map((extension) =>
    extension.name === 'jsxComponent' ? JsxComponent : extension,
  );
  const editor = new Editor({
    extensions,
    content: manager.parse(source),
  });
  renderWithI18n(<EditorContent editor={editor} />);
  onTestFinished(() => editor.destroy());
  return editor;
}

function textPosition(editor: Editor, text: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && node.text?.includes(text)) {
      found = pos + node.text.indexOf(text) + text.length;
    }
    return true;
  });
  if (found === -1) throw new Error(`no text "${text}" in the document`);
  return found;
}

const LINES = 'First line\n\nSecond line';
const BOXES_WITH_TEXT = [
  ['a GFM callout', '> [!note] Fair\n> First line\n>\n> Second line'],
  ['an Accordion', `<Accordion title="Fair" defaultOpen>\n\n${LINES}\n\n</Accordion>`],
  ['a Tab', `<Tabs>\n<Tab label="Fair">\n\n${LINES}\n\n</Tab>\n</Tabs>`],
  ['an aligned block', `<div align="center">\n\n${LINES}\n\n</div>`],
  ['a Mirror Source', `<MirrorSource name="fair">\n\n${LINES}\n\n</MirrorSource>`],
  [
    'a callout inside a callout',
    `<Callout title="Outer">\n\nOpening\n\n<Callout title="Inner">\n\n${LINES}\n\n</Callout>\n\n</Callout>`,
  ],
] as const;

async function mountBetweenParagraphs(block: string): Promise<Editor> {
  const editor = mountEditor(`Before\n\n${block}\n\nAfter\n`);
  await vi.waitFor(() => {
    const box = editor.view.dom.querySelector('.jsx-component-wrapper');
    if (!box || box.getBoundingClientRect().height < 4) throw new Error('the block has no box yet');
  });
  await document.fonts.ready;
  return editor;
}

function lineElement(editor: Editor, text: string): HTMLElement {
  const paragraph = [...editor.view.dom.querySelectorAll('p')].find(
    (element) => element.textContent === text,
  );
  if (!paragraph) throw new Error(`no line "${text}"`);
  return paragraph;
}

function lineBox(editor: Editor, text: string): DOMRect {
  const range = document.createRange();
  range.selectNodeContents(lineElement(editor, text));
  return range.getBoundingClientRect();
}

function selectLine(editor: Editor, text: string): void {
  const to = textPosition(editor, text);
  editor.commands.setTextSelection({ from: to - text.length, to });
  editor.view.focus();
}

function selectBoxAround(editor: Editor, text: string, depth = 1): void {
  const $inside = editor.state.doc.resolve(textPosition(editor, text));
  editor.commands.setNodeSelection($inside.before(depth));
  editor.view.focus();
}

function selectedText(editor: Editor): string {
  const { selection, doc } = editor.state;
  if (selection instanceof NodeSelection) return `the whole ${selection.node.type.name}`;
  return doc.textBetween(selection.from, selection.to, '|');
}

const PRESSES_BESIDE_TEXT = [
  [
    'between two lines',
    (first: DOMRect, second: DOMRect) => (first.bottom + second.top) / 2,
    'First line|',
  ],
  [
    'under the last line',
    (_first: DOMRect, second: DOMRect) => second.bottom + 5,
    'First line|Sec',
  ],
] as const;

describe.each(BOXES_WITH_TEXT)('in %s', (_name, block) => {
  test.each(
    PRESSES_BESIDE_TEXT.flatMap(([place, pressY, expected]) => [
      [place, 'its last line selected', pressY, selectLine, expected] as const,
      [place, 'the box selected', pressY, selectBoxAround, expected] as const,
    ]),
  )(
    'a drag that starts %s, with %s, selects text and leaves the box where it is',
    async (_place, _state, pressY, selectBefore, expected) => {
      const editor = await mountBetweenParagraphs(block);
      const written = editor.getJSON();
      const first = lineBox(editor, 'First line');
      const second = lineBox(editor, 'Second line');
      const box = lineElement(editor, 'Second line').closest('.jsx-component-wrapper');
      if (!box) throw new Error('the line is in no block');
      const lowest = box.getBoundingClientRect().bottom - 1;
      const press = {
        clientX: second.left + 40,
        clientY: Math.min(pressY(first, second), lowest),
      };

      selectBefore(editor, 'Second line');

      await dragPointer(
        press,
        { clientX: press.clientX - 3, clientY: press.clientY },
        { clientX: press.clientX - 6, clientY: press.clientY },
        { clientX: first.left + 1, clientY: first.top + first.height / 2 },
      );

      await vi.waitFor(() => expect(selectedText(editor)).toContain(expected));
      expect(editor.getJSON()).toEqual(written);
    },
  );

  test('a drag across the text of a box selects the text when the box right around it is selected', async () => {
    const editor = await mountBetweenParagraphs(block);
    const written = editor.getJSON();
    const line = lineBox(editor, 'First line');
    const clientY = line.top + line.height / 2;
    selectBoxAround(editor, 'First line', -1);

    await dragPointer(
      { clientX: line.right - 1, clientY },
      { clientX: line.right - 4, clientY },
      { clientX: line.right - 12, clientY },
      { clientX: line.left + 1, clientY },
    );

    await vi.waitFor(() => expect(selectedText(editor)).toBe('First line'));
    expect(editor.getJSON()).toEqual(written);
  });
});

test.each([
  ['the caret in another paragraph', (editor: Editor) => selectLine(editor, 'Before')],
  ['the callout selected', (editor: Editor) => selectBoxAround(editor, 'Second line')],
] as const)(
  'a click under the last line of a callout, with %s, puts the caret at the end of that line',
  async (_state, before) => {
    const editor = await mountBetweenParagraphs(BOXES_WITH_TEXT[0][1]);
    before(editor);
    const line = lineBox(editor, 'Second line');
    const box = editor.view.dom.querySelector('.jsx-component-wrapper');
    if (!box) throw new Error('no callout');
    const { left, top } = box.getBoundingClientRect();

    await clickWithPointer(box, { x: line.left + 40 - left, y: line.bottom + 5 - top });
    await userEvent.keyboard('!');

    await vi.waitFor(() => expect(editor.getText()).toContain('Second line!'));
  },
);

test('quick clicks under the last line of a callout count as a double and triple click only at one place', async () => {
  const editor = await mountBetweenParagraphs(BOXES_WITH_TEXT[0][1]);
  const line = lineBox(editor, 'Second line');
  const box = editor.view.dom.querySelector('.jsx-component-wrapper');
  if (!box) throw new Error('no callout');
  const inSidePadding = box.getBoundingClientRect().right - 3;
  const click = (clientX: number) => {
    const point = { clientX, clientY: line.bottom + 5 };
    return dragPointer(point, point);
  };
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  onTestFinished(() => clock.mockRestore());

  await click(line.right + 20);
  await click(inSidePadding);
  expect(editor.state.selection.empty).toBe(true);
  expect(editor.state.selection.head).toBe(textPosition(editor, 'Second line'));

  await click(inSidePadding);
  expect(selectedText(editor)).toBe('line');
  await click(inSidePadding);
  expect(selectedText(editor)).toBe('Second line');
});

test.each([
  ['the icon of a callout', '> [!note] Fair\n> First line', '.callout-icon'],
  ['the arrow of an Accordion', BOXES_WITH_TEXT[1][1], '.accordion-chevron'],
  ['the icon of a callout that holds a callout', BOXES_WITH_TEXT[5][1], '.callout-icon'],
  [
    'a picture',
    `<img src="${PIXEL}" alt="Pixel" width="80" height="80" />`,
    '.jsx-component-wrapper',
  ],
] as const)('dragging %s still moves the whole block', async (_name, block, frame) => {
  const editor = await mountBetweenParagraphs(block);
  const handle = await vi.waitFor(() => {
    const element = editor.view.dom.querySelector(frame);
    if (!element || element.getBoundingClientRect().height < 4) throw new Error('no frame yet');
    return element;
  });
  const [before, box, after] = editor.getJSON().content ?? [];
  const { left, top, width, height } = handle.getBoundingClientRect();
  const target = lineBox(editor, 'After');

  await pressPointerOn(handle);
  await dragPressedBlockTo(
    { clientX: left + width / 2, clientY: top + height / 2 },
    { clientX: target.right - 1, clientY: target.top + target.height / 2 },
  );

  await vi.waitFor(() => expect(editor.getJSON().content).toEqual([before, after, box]));
  expect(editor.state.selection).toBeInstanceOf(NodeSelection);
});

test('a click beside a wrapped line of a callout shows the caret on that line', async () => {
  const words = Array.from({ length: 60 }, (_, index) => `word${index}`).join(' ');
  const editor = await mountBetweenParagraphs(`> [!note] Fair\n> ${words}`);
  editor.commands.setTextSelection(2);
  editor.view.focus();
  const box = editor.view.dom.querySelector('.callout');
  if (!box) throw new Error('no callout');
  const line = lineElement(editor, words).getBoundingClientRect();
  const { left, right, top } = box.getBoundingClientRect();

  await clickWithPointer(box, { x: right - left - 5, y: line.top + 14 - top });

  await vi.waitFor(() => expect(editor.state.selection.from).toBeGreaterThan(8));
  const caret = document.getSelection()?.getRangeAt(0).getBoundingClientRect();
  expect(caret?.top).toBeLessThan(line.top + 14);
  await userEvent.keyboard('{Home}!');
  await vi.waitFor(() => expect(editor.getText()).toContain('!word0'));
});

test('a click in the padding of a selected folded callout keeps it selected', async () => {
  const editor = await mountBetweenParagraphs('> [!note]- Fair\n> Hidden line');
  const box = editor.view.dom.querySelector('.callout');
  if (!box) throw new Error('no callout');
  expect(box).not.toHaveAttribute('open');
  selectBoxAround(editor, 'Hidden line');

  await clickWithPointer(box, { x: 200, y: 4 });

  expect(selectedText(editor)).toBe('the whole jsxComponent');
});

function pagePart(editor: Editor, selector: string): HTMLElement {
  const part = editor.view.dom.querySelector<HTMLElement>(selector);
  if (!part) throw new Error(`the page has no ${selector}`);
  return part;
}

const tabs = (first: string) =>
  `<Tabs>\n<Tab label="A">\n\n${first}\n\n</Tab>\n<Tab label="B">\n\n</Tab>\n</Tabs>`;

const inPane = (content: ReactNode) => (
  <section className="editor-doc-scroll" data-testid="editor-scroll-container" tabIndex={-1}>
    {content}
  </section>
);

const accordion = '<Accordion title="Plans">\n\nSpring\n\n</Accordion>';
const details = '<details>\n<summary>Plans</summary>\n\nSpring\n\n</details>';
const chart = '```mermaid\nflowchart LR\n A[First] --> B[Last]\n```';
const preview = '```html preview h=220\n<p>Itinerary</p>\n```';
const checklist = '| Done | Job |\n| --- | --- |\n| [ ] | Pack |';
const codeAndTabs = `\`\`\`js\nlet a = 1;\nlet b = 2;\n\`\`\`\n\n${tabs('Spring')}`;

test.each([
  ['a line', 'another tab', tabs('Spring'), '[role="tab"][aria-selected="false"]'],
  ['a line', 'the open tab', tabs('Spring'), '[role="tab"][aria-selected="true"]'],
  ['a line', 'a heading link', '## Plans', '.ok-heading-link'],
  ['a line', 'a file', '<File src="plan.zip" />', '.ok-file-attachment'],
  ['a line', 'empty space in a diagram', chart, '.mermaid-ready .ok-mermaid-svg'],
  ['a line', 'the diagram background', chart, '.mermaid-ready svg.mermaid'],
  ['a line', 'a preview resize handle', preview, '.ok-resize-handle--br'],
  ['two cells', 'another tab', tabs('Spring'), '[role="tab"][aria-selected="false"]'],
  ['a block', 'the open tab', tabs('Spring'), '[role="tab"][aria-selected="true"]'],
  ['a table', 'its own checkbox', checklist, 'td input'],
  ['a code line', 'another tab', codeAndTabs, '[role="tab"][aria-selected="false"]'],
  ['the page', 'a folded section arrow', accordion, '.accordion-chevron'],
  ['the page', 'a folded section title', accordion, '.accordion-title'],
  ['the page', 'a details arrow', details, '.accordion-chevron'],
  ['the page', 'a details title', details, '.accordion-title'],
  ['the page', 'a callout icon', '> [!NOTE] Plans\n> Spring', '.callout-icon'],
  ['the page', 'a folded callout arrow', '> [!TIP]- Plans\n> Spring', '.callout-chevron'],
  ['the page', 'a checkbox', '[ ] Ready', '.ok-markdown-checkbox'],
  ['the page', 'a table checkbox', checklist, 'td input'],
  ['the page', 'Copy code', '```js\nlet a = 1;\n```', '[aria-label="Copy code"]'],
])('a key leaves %s intact after clicking %s', async (mark, _, block, target) => {
  const { editor, saved } = openPropertyPage(
    'note.md',
    `Ship on Friday\n\n| Place | Time |\n| --- | --- |\n| Park | Noon |\n\n${block}\n\nEnd\n`,
    inPane,
  );
  const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  onTestFinished(() => copied.mockRestore());
  await expect.element(page.getByText('End', { exact: true })).toBeVisible();
  if (block === chart) await expect.element(page.getByTestId('mermaid-actions')).toBeVisible();
  const cell = (word: string) => editor.state.doc.resolve(textPosition(editor, word)).before(-1);
  if (mark === 'two cells') {
    editor.commands.setCellSelection({ anchorCell: cell('Park'), headCell: cell('Noon') });
  } else if (mark === 'a block') selectBoxAround(editor, 'Noon');
  else if (mark === 'a table') selectBoxAround(editor, 'Pack');
  else if (mark === 'the page') editor.commands.selectAll();
  else if (mark === 'a code line') selectLine(editor, 'let a = 1;');
  else selectLine(editor, 'Ship on Friday');
  editor.view.focus();
  const before = saved();

  if (block === preview) await userEvent.hover(pagePart(editor, '.ok-codeblock-preview'));
  await userEvent.click(
    pagePart(editor, target),
    block === chart ? { position: { x: 24, y: 3 } } : {},
  );
  await userEvent.keyboard(mark === 'a block' || mark === 'a table' ? '{Backspace}' : 'q');

  expect(saved()).toBe(before.replace('[ ]', '[x]'));
  await expect.element(page.getByTestId('editor-scroll-container')).toHaveFocus();
});

test('after Select all, a click ticks the checkbox in the last cell of the page', async () => {
  const { editor, saved } = openPropertyPage(
    'note.md',
    '| Job | Done |\n| --- | --- |\n| Pack | [ ] |\n',
    inPane,
  );
  await expect.element(page.getByText('Pack')).toBeVisible();
  editor.commands.selectAll();
  editor.view.focus();
  const before = saved();

  await userEvent.click(pagePart(editor, 'td input'));
  await userEvent.keyboard('q');

  expect(saved()).toBe(before.replace('[ ]', '[x]'));
});

test('on a page of nothing but Files, a click on the open tab marks only the File it opens', async () => {
  const { editor } = openPropertyPage(
    'note.md',
    '<Tabs>\n<File src="./plan.zip" name="Plan" />\n\n<File src="./notes.zip" name="Notes" />\n</Tabs>\n',
    inPane,
  );
  await expect.element(page.getByRole('tab', { name: 'Tab 1' })).toBeVisible();
  editor.commands.setNodeSelection(1);
  editor.view.focus();

  await userEvent.click(page.getByRole('tab', { name: 'Tab 1' }));

  await expect.element(page.getByRole('dialog', { name: 'File Properties' })).toBeVisible();
  expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  expect(editor.state.selection.from).toBe(1);
});

test.each([
  [
    'a comment gets the marked code line',
    '[data-testid="ok-codeblock-ask-ai-btn"]',
    ['let a = 1;'],
  ],
  ['a preview leaves no code line marked under it', '[aria-label="Show HTML preview"]', []],
])('when a button takes no focus, as in Safari, %s', async (_, button, commentedOn) => {
  const { editor, saved } = openPropertyPage(
    'note.md',
    '```html\nlet a = 1;\nlet b = 2;\n```\n\nEnd\n',
    inPane,
  );
  await expect.element(page.getByText('End', { exact: true })).toBeVisible();
  const comments: string[] = [];
  onTestFinished(subscribeStartComment(editor, () => comments.push(selectedText(editor))));
  selectLine(editor, 'let a = 1;');

  const target = pagePart(editor, button);
  const frame: FrameRequestCallback[] = [];
  const nextFrame = vi
    .spyOn(window, 'requestAnimationFrame')
    .mockImplementation((callback) => frame.push(callback));
  onTestFinished(() => nextFrame.mockRestore());
  for (const type of ['pointerdown', 'mousedown', 'click'])
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 }));
  await new Promise((resolve) => setTimeout(resolve));
  nextFrame.mockRestore();
  for (const callback of frame) callback(performance.now());

  await expect.element(page.getByTestId('editor-scroll-container')).toHaveFocus();
  expect(comments).toEqual(commentedOn);
  await userEvent.keyboard('q');
  expect(saved()).toContain('let a = 1;\nlet b = 2;');
});

test('a line stays intact when somebody else writes above it during the click', async () => {
  const { editor, saved, otherWriter } = openPropertyPage(
    'note.md',
    `Top\n\nShip on Friday\n\n${tabs('Spring')}\n`,
    inPane,
  );
  await expect.element(page.getByText('Spring')).toBeVisible();
  selectLine(editor, 'Ship on Friday');
  const written = saved().replace('Top', 'Top of the page');

  const tab = pagePart(editor, '[role="tab"][aria-selected="false"]');
  const release = await pressPointerOn(tab);
  const { left, top, width, height } = tab.getBoundingClientRect();
  otherWriter(written);
  await expect.poll(() => document.elementFromPoint(left + width / 2, top + height / 2)).toBe(tab);
  await release();
  await userEvent.keyboard('q');

  expect(saved()).toBe(written);
});

test('a line stays intact when a key follows the click before the next frame', async () => {
  const { editor, saved } = openPropertyPage(
    'note.md',
    `Ship on Friday\n\n${tabs('Spring')}\n`,
    inPane,
  );
  await expect.element(page.getByText('Spring')).toBeVisible();
  selectLine(editor, 'Ship on Friday');
  const before = saved();
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  onTestFinished(() => frame.mockRestore());

  await clickWithPointer(pagePart(editor, '[role="tab"][aria-selected="false"]'));
  await userEvent.keyboard('q{Backspace}');

  expect(saved()).toBe(before);
});

test.each([
  ['Select all', 'End', 'En'],
  ['a marked File', 'Plans', 'Plan'],
])(
  'after %s and a click on a heading link, Backspace takes one letter once the text has the keys again',
  async (mark, word, shortened) => {
    const { editor, saved } = openPropertyPage(
      'note.md',
      mark === 'Select all'
        ? '## Plans\n\nEnd\n'
        : '## Plans\n\n<Tabs>\n<File src="./plan.zip" name="Plan" />\n</Tabs>\n',
      inPane,
    );
    const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => copied.mockRestore());
    await expect.element(page.getByText(word, { exact: true })).toBeVisible();
    if (mark === 'Select all') editor.commands.selectAll();
    else editor.commands.setNodeSelection(textPosition(editor, 'Plans') + 2);
    editor.view.focus();
    const before = saved();

    await userEvent.click(pagePart(editor, '.ok-heading-link'));
    await expect.element(page.getByTestId('editor-scroll-container')).toHaveFocus();
    editor.view.focus();
    await userEvent.keyboard('{Backspace}');

    expect(saved()).toBe(before.replace(word, shortened));
  },
);

test.each([
  ['Callout', '.callout-header', '<Callout type="note">\n</Callout>'],
  ['Accordion', '[data-empty-body]', '<Accordion title="One" defaultOpen>\n\n</Accordion>'],
  ['HtmlAlignBlock', '[data-empty-body]', '<div align="center">\n\n</div>'],
  ['Tab', '[data-empty-body]', tabs('First')],
])(
  'a click in an empty %s leaves the page untouched until typing inside it',
  async (name, place, block) => {
    const { editor } = openPropertyPage('note.md', `Top\n\n${block}\n\nBottom\n`);
    await expect.element(page.getByText('Bottom')).toBeVisible();
    if (name === 'Tab') await userEvent.click(page.getByRole('tab', { name: 'B' }));
    const before = editor.state.doc;
    const body = pagePart(editor, '[data-empty-body]');
    await userEvent.click(pagePart(editor, place));
    expect(editor.state.doc.eq(before)).toBe(true);
    await userEvent.keyboard('H');
    expect(body).toHaveTextContent('H');
    expect(editor.state.doc.lastChild?.textContent).toBe('Bottom');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    await expect.poll(() => editor.state.doc.eq(before)).toBe(true);
  },
);

test.each(['callout', 'tab'])('arrowing into an empty %s lets you type inside', async (name) => {
  const block = name === 'tab' ? tabs('') : '> [!NOTE] One';
  const { editor } = openPropertyPage('note.md', `Top\n\n${block}\n\nBottom\n`);
  await expect.element(page.getByText('Bottom')).toBeVisible();
  if (name === 'tab') await userEvent.click(page.getByRole('tab', { name: 'B' }));
  await userEvent.click(page.getByText('Top'));
  await userEvent.keyboard('{End}{ArrowDown}Hello');
  const middle = editor.state.doc.child(1);
  expect((name === 'tab' ? middle.child(1) : middle).textContent).toBe('Hello');
});

test('typing on a selected empty callout puts the letters inside', async () => {
  const { editor } = openPropertyPage('note.md', 'Top\n\n> [!NOTE] One\n\nBottom\n');
  await expect.element(page.getByText('Bottom')).toBeVisible();
  editor.commands.setNodeSelection(editor.state.doc.child(0).nodeSize);
  editor.view.focus();
  await userEvent.keyboard('Hello');
  expect(editor.state.doc.child(1).textContent).toBe('Hello');
});
