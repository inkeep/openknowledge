import { findCommentThreadRanges, setCommentThreadMark } from '@inkeep/openknowledge-core';
import { unregisteredComponentReason } from '@inkeep/openknowledge-core/registry';
import { NodeSelection, type Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import type { Editor } from '@tiptap/react';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page as browserPage, commands, type Locator, userEvent } from 'vitest/browser';
import { documentThread } from '@/comments/cached-comments.test-helper';
import { V1CommentAnchorLayer } from '@/comments/v1-anchor-decorations';
import { listCommentThreads } from '@/comments/v1-client';
import {
  currentCommentsScope,
  getCommentsSnapshot,
  refreshCommentThreads,
} from '@/comments/v1-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { textPosition } from '../editor-rig.test-helper';
import { layOutEveryBlock } from '../lay-out-every-block.test-helper';
import { getRegisteredDescriptors } from '../registry';
import { createChildNode } from '../slash-command/component-items';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';
import { convertCssColors } from './clipboard-sanitize';
import { CLOUD_BRAIN_ADDRESS, openCloudBrain } from './cloud-brain.test-helper';
import {
  OK_COPY_NAME_MIME,
  OK_INTERNAL_CLIPBOARD_MIME,
  OK_INTERNAL_TEXT_MIME,
} from './comment-scrub';
import { COPY_NAME_ATTRIBUTE } from './own-clipboard-text';

const listedThreads = vi.hoisted(() => ({ value: [] as ReturnType<typeof documentThread>[] }));
vi.mock('@/comments/v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/v1-client')>()),
  listCommentThreads: vi.fn(async () => ({ ok: true, value: listedThreads.value })),
}));

const PUBLIC_FORMATS = ['text/html', 'text/plain'];
const PRIVATE_FORMAT = OK_INTERNAL_CLIPBOARD_MIME;

const EVERY_WAY = [
  ['Select all', (editor: Editor) => editor.commands.selectAll()],
  [
    'a drag across all the text',
    (editor: Editor) => {
      const { doc } = editor.state;
      select(editor, TextSelection.between(doc.resolve(0), doc.resolve(doc.content.size)));
    },
  ],
] as const;

const nextFrame = () => new Promise(requestAnimationFrame);

function select(editor: Editor, selection: Selection): void {
  editor.view.dispatch(editor.state.tr.setSelection(selection));
}

function selectSpan(editor: Editor, from: string, to: string): void {
  const end = textPosition(editor, to) + to.length;
  select(editor, TextSelection.create(editor.state.doc, textPosition(editor, from), end));
}

function take(editor: Editor, kind: 'copy' | 'cut' = 'copy'): DataTransfer {
  editor.view.focus();
  expect(editor.state.selection.empty).toBe(false);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, kind, clipboard);
  return clipboard;
}

function drag(editor: Editor, dragged = editor.state.selection): DataTransfer {
  const { dom, text } = editor.view.serializeForClipboard(dragged.content());
  const clipboard = new DataTransfer();
  clipboard.setData('text/html', dom.innerHTML);
  clipboard.setData('text/plain', text);
  return clipboard;
}

function lastPositionOf(editor: Editor, type: string): number {
  const positions: number[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === type && node.textContent !== 'below') positions.push(pos);
  });
  const last = positions.at(-1);
  if (last === undefined) throw new Error(`The page has no ${type}`);
  return last;
}

async function mountWithPicture(source: string) {
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes({
    pathname: new URL('./x.svg', document.baseURI).pathname,
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"/>',
  });
  const editor = await mountClipboardEditor(source);
  const picture = browserPage.getByRole('img', { name: 'hidden note' });
  await expect.element(picture).toHaveProperty('naturalWidth', 80);
  return { editor, picture };
}

async function offeredWhenDraggedTo(text: string, picture: Locator) {
  let offered: [string, string][] | undefined;
  const onDragStart = ({ dataTransfer }: DragEvent) => {
    offered = [...(dataTransfer?.types ?? [])]
      .sort()
      .map((type): [string, string] => [type, dataTransfer?.getData(type).trim() ?? '']);
  };
  window.addEventListener('dragstart', onDragStart);
  onTestFinished(() => window.removeEventListener('dragstart', onDragStart));
  await picture.dropTo(browserPage.getByText(text));
  return offered;
}

function formats(clipboard: DataTransfer): string[] {
  return [...clipboard.types].sort();
}

const OWN_NAME = new RegExp(` ${COPY_NAME_ATTRIBUTE}="[^"]+"`);

function withoutItsName(clipboard: DataTransfer, format: string): string {
  return clipboard.getData(format).replace(OWN_NAME, '');
}

function pageOf(clipboard: DataTransfer): HTMLElement {
  const page = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => page.remove());
  page.innerHTML = clipboard.getData('text/html');
  return page;
}

function mailOf(clipboard: DataTransfer): ShadowRoot {
  const host = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => host.remove());
  host.style.cssText = 'color: black; color-scheme: light';
  const mail = host.attachShadow({ mode: 'open' });
  mail.innerHTML = clipboard.getData('text/html');
  return mail;
}

function ancestorsOf({ parentElement }: Element): Element[] {
  return parentElement ? [parentElement, ...ancestorsOf(parentElement)] : [];
}

function lightOf(color: string): number {
  const [red, green, blue] = (color.match(/[\d.]+/g) ?? []).map((part) => Number(part) / 255);
  return 0.299 * red + 0.587 * green + 0.114 * blue;
}

function linesWithoutOurStyles(clipboard: DataTransfer): string[] {
  const page = pageOf(clipboard);
  for (const element of page.querySelectorAll('[style]')) element.removeAttribute('style');
  return page.innerText.split('\n').filter((line) => line.trim() !== '');
}

async function pasteInto(
  source: string,
  clipboard: DataTransfer,
  place: (editor: Editor) => void,
): Promise<string> {
  const editor = await mountClipboardEditor(source);
  editor.view.focus();
  place(editor);
  dispatchClipboardEvent(editor, 'paste', clipboard);
  return markdown.serialize(editor.getJSON());
}

test('pasting a type with nested brackets replaces the selected word', async () => {
  const editor = await mountClipboardEditor('Use this type.');
  selectSpan(editor, 'this', 'this');
  const clipboard = new DataTransfer();
  clipboard.setData('text/plain', 'List<Set<T>>');
  dispatchClipboardEvent(editor, 'paste', clipboard);
  expect(editor.state.doc.children.map((block) => block.textContent)).toEqual([
    'Use List<Set<T>> type.',
  ]);
});

test('a footnote copied as a block gets a free number where its own stands for another note', async () => {
  const clipboard = new DataTransfer();
  clipboard.setData('text/plain', '[^1]: Count.');
  clipboard.setData(
    'text/html',
    '<aside data-pm-slice="0 0 []" data-footnote-def data-footnote-id="1" identifier="1" label="1"><p>Count.</p></aside>',
  );
  const page = 'Ice[^1].\n\n[^1]: Forecast.\n\nHere';
  const pasted = await pasteInto(page, clipboard, (editor) => selectSpan(editor, 'Here', 'Here'));
  expect(pasted).toContain('[^2]: Count.');
});

describe.each(EVERY_WAY)('line breaks copied with %s', (_way, selectEverything) => {
  test.each([
    ['a paragraph', 'alpha\nbeta'],
    ['a quote', '> alpha\n> beta'],
    ['a list item', '- alpha\n  beta'],
    ['a paragraph with <br>', 'alpha<br>beta'],
    ['a paragraph with <br/>', 'alpha<br/>beta'],
    ['a code block', '```\nalpha\nbeta\n```'],
  ])('%s still shows its lines apart in an app that drops our styles', async (_where, source) => {
    const editor = await mountClipboardEditor(source);
    selectEverything(editor);

    expect(linesWithoutOurStyles(take(editor))).toEqual(['alpha', 'beta']);
  });

  test('two lines pasted back into a page stay two lines', async () => {
    const editor = await mountClipboardEditor('alpha\nbeta');
    selectEverything(editor);

    const pasted = await pasteInto('replace me', take(editor), (target) =>
      target.commands.selectAll(),
    );

    expect(pasted).toMatch(/^alpha\\?\nbeta\n$/);
  });
});

describe('typing goes on behind a whole note copied with Select all', () => {
  test.each([
    [
      'two paragraphs, on an empty line',
      'red\n\nblue',
      'one\n\n@\n\ntwo',
      'one\n\nred\n\nblue!\n\ntwo\n',
    ],
    ['one paragraph, on an empty line', 'blue', 'one\n\n@\n\ntwo', 'one\n\nblue!\n\ntwo\n'],
    [
      'two paragraphs, in a table cell',
      'red\n\nblue',
      '| @ | two |\n| --- | --- |',
      '| red<br />blue! | two |\n| --- | --- |\n',
    ],
  ])('%s', async (_what, note, target, typed) => {
    const source = await mountClipboardEditor(note);
    source.commands.selectAll();
    const clipboard = take(source);
    const editor = await mountClipboardEditor(target);
    selectSpan(editor, '@', '@');
    editor.commands.deleteSelection();
    editor.view.focus();

    dispatchClipboardEvent(editor, 'paste', clipboard);
    editor.view.dispatch(editor.state.tr.insertText('!'));

    expect(markdown.serialize(editor.getJSON())).toBe(typed);
  });
});

test.each([
  ['a table', '<table><tr><th>red</th></tr><tr><td>blue</td></tr></table>', 'redblue'],
  ['a rule', '<p>red</p><hr>', 'red'],
])(
  'keys pressed after %s pasted above the first heading go into the heading',
  async (_what, html, words) => {
    const editor = await mountClipboardEditor('# Title');
    editor.view.focus();
    editor.commands.setTextSelection(1);
    await nextFrame();
    const clipboard = new DataTransfer();
    clipboard.setData('text/html', html);

    dispatchClipboardEvent(editor, 'paste', clipboard);
    await nextFrame();
    await userEvent.keyboard('new ');

    expect(editor.state.doc.firstChild?.textContent).toBe(words);
    expect(editor.state.doc.lastChild?.type.name).toBe('heading');
    expect(editor.state.doc.lastChild?.textContent).toBe('new Title');
  },
);

test('ordinary text in a copied page follows the destination color', async () => {
  const editor = await mountClipboardEditor(
    '# Harvest\n\nPick **beans**, `pods` and [peas](https://example.org/).\n\n| Crop | Count |\n| --- | --- |\n| Peas | 5 |\n\n***\n\n> [!NOTE]\n> Bring a basket.\n\n<Tabs>\n<Tab label="North">\n\nBring a map.\n\n</Tab>\n</Tabs>',
  );
  editor.view.dom.style.color = 'white';
  editor.view.dom.style.setProperty('--foreground', 'snow');
  editor.view.dom.style.setProperty('--border', 'oklch(1 0 0 / 10%)');
  editor.view.dom.style.setProperty('--muted', 'navy');
  editor.view.dom.style.setProperty('--syntax-bg', 'maroon');
  editor.view.dom.style.setProperty('--link-color', 'teal');
  await expect
    .poll(() => editor.view.dom.querySelector('[role="tab"]'))
    .toHaveStyle({ color: 'snow' });
  editor.commands.selectAll();

  const mail = mailOf(take(editor));

  expect(mail.querySelector('h1')).toHaveStyle({ color: 'black' });
  expect(mail.querySelector('strong')).toHaveStyle({ color: 'black' });
  expect(mail.querySelector('strong')?.style.backgroundColor).toBe('transparent');
  expect(mail.querySelector('td:last-child p')).toHaveStyle({ color: 'black' });
  expect(mail.querySelector('td:last-child')).toHaveStyle('border-top-color: black');
  expect(mail.querySelector('hr')).toHaveStyle('border-top-color: black');
  expect(mail.querySelector('.callout p')).toHaveStyle({ color: 'black' });
  expect(mail.querySelector('th')).toHaveStyle({ backgroundColor: 'navy' });
  expect(mail.querySelector('th p')).toHaveStyle({ color: 'white' });
  expect(mail.querySelector('code')).toHaveStyle({ backgroundColor: 'maroon', color: 'white' });
  expect(mail.querySelector('a')).toHaveStyle({ color: 'teal' });
  const [name, text] = mail.querySelectorAll('.tab-panel p');
  expect(name).toHaveStyle({ color: getComputedStyle(text).color });
});

test('a title on a ground of its own keeps its color where the text around it has another', async () => {
  const editor = await mountClipboardEditor(
    '> Before\n>\n> <Accordion title="Details">\n>\n> folded\n>\n> </Accordion>',
  );
  editor.view.dom.style.color = 'white';
  editor.view.dom.style.setProperty('--foreground', 'white');
  editor.view.dom.style.setProperty('--muted-foreground', 'gray');
  editor.view.dom.style.setProperty('--background', 'navy');
  await expect
    .poll(() => editor.view.dom.querySelector('.accordion-title'))
    .toHaveStyle({ color: 'white' });
  editor.commands.selectAll();

  const mail = mailOf(take(editor));

  expect(mail.querySelector('blockquote')).toHaveStyle({ color: 'gray' });
  expect(mail.querySelector('.accordion')).toHaveStyle({ backgroundColor: 'navy' });
  expect(mail.querySelector('.accordion-title')).toHaveStyle({ color: 'white' });
});

test('a copied table keeps the two lines of a cell inside that cell', async () => {
  const editor = await mountClipboardEditor('| a |\n| - |\n| left<br>right |');
  editor.commands.selectAll();

  const cell = pageOf(take(editor)).querySelector('td');

  expect(cell?.innerText).toBe('left\nright');
});

test('a picture in copied table cells is pasted with the file and width it had on screen', async () => {
  const table = (cell: string) => `| a | b |\n| --- | --- |\n| ${cell} | d |\n`;
  const editor = await mountClipboardEditor(table('![[old.png\\|200]]'));
  editor.state.doc.descendants((node, at) => {
    if (node.type.name !== 'jsxInline') return;
    const props = { ...node.attrs.props, src: '/new.png', target: 'new.png', alias: '300' };
    const attrs = { ...node.attrs, sourceDirty: true, props };
    editor.view.dispatch(editor.state.tr.setNodeMarkup(at, null, attrs));
  });
  const last = editor.state.doc.resolve(textPosition(editor, 'd')).before(-1);
  const first = last - (editor.state.doc.resolve(last).nodeBefore?.nodeSize ?? 0);
  select(editor, CellSelection.create(editor.state.doc, first, last));
  const copied = take(editor);

  const target = await mountClipboardEditor(table('c'));
  target.view.focus();
  target.commands.setTextSelection(textPosition(target, 'c'));
  dispatchClipboardEvent(target, 'paste', copied);

  expect(markdown.serialize(target.getJSON())).toBe(table('![[new.png\\|300]]'));
  await expect
    .poll(() => target.view.dom.querySelector<HTMLImageElement>('[data-jsx-inline] img')?.width)
    .toBe(300);
});

test.each([
  ['a page named by a number', '[[2026]]'],
  ['a name that begins with zeros', '[[007]]'],
  ['a page named true', '[[true]]'],
  ['a heading named by a number', '[[plan#1.50]]'],
  ['a number for its words', '[[plan\\|007]]'],
])('a link to %s is read from the HTML of copied table cells as it was', async (_what, link) => {
  const table = (cell: string) => `| a | b |\n| --- | --- |\n| ${cell} | d |\n`;
  const editor = await mountClipboardEditor(table(link));
  const last = editor.state.doc.resolve(textPosition(editor, 'd')).before(-1);
  const first = last - (editor.state.doc.resolve(last).nodeBefore?.nodeSize ?? 0);
  select(editor, CellSelection.create(editor.state.doc, first, last));

  const onlyHtml = new DataTransfer();
  const copied = pageOf(take(editor));
  expect(copied.querySelector(`[${COPY_NAME_ATTRIBUTE}]`)).not.toBeNull();
  copied.querySelector(`[${COPY_NAME_ATTRIBUTE}]`)?.removeAttribute(COPY_NAME_ATTRIBUTE);
  onlyHtml.setData('text/html', copied.innerHTML);

  const pasted = await pasteInto(table('c'), onlyHtml, (target) =>
    target.commands.setTextSelection(textPosition(target, 'c')),
  );

  expect(pasted).toBe(table(link));
});

test('a copied code block keeps its newlines as text, for an app that reads it as code', async () => {
  const editor = await mountClipboardEditor('```\nalpha\nbeta\n```');
  editor.commands.selectAll();

  expect(pageOf(take(editor)).querySelector('pre')?.textContent).toBe('alpha\nbeta');
});

test('a ticked task is copied ticked and an open one open', async () => {
  const editor = await mountClipboardEditor('- [x] done\n- [ ] todo');
  editor.commands.selectAll();

  const boxes = pageOf(take(editor)).querySelectorAll('input');

  expect(Array.from(boxes, (box) => box.checked)).toEqual([true, false]);
});

function boxOfWords(mail: ParentNode, words: string): DOMRect {
  const texts = document.createTreeWalker(mail, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const at = texts.currentNode.textContent?.indexOf(words) ?? -1;
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(texts.currentNode, at);
    range.setEnd(texts.currentNode, at + words.length);
    return range.getBoundingClientRect();
  }
  throw new Error(`The mail has no ${words}`);
}

test('the box of a copied task stands before its words, and a task under another one further in', async () => {
  const editor = await mountClipboardEditor('- [x] Book\n- [ ] Buy\n  - [ ] Pears\n');
  editor.commands.selectAll();

  const mail = mailOf(take(editor));

  const boxes = Array.from(mail.querySelectorAll('input'), (box) => box.getBoundingClientRect());
  const words = ['Book', 'Buy', 'Pears'].map((task) => boxOfWords(mail, task));
  expect(boxes).toHaveLength(3);
  for (const [index, box] of boxes.entries()) {
    const { left, top, bottom } = words[index];
    expect(box.right).toBeLessThan(left);
    expect(box.top).toBeLessThan(bottom);
    expect(box.bottom).toBeGreaterThan(top);
  }
  expect(boxes[2].left).toBeGreaterThan(boxes[1].left);
});

test('in a Hebrew list they stand on the right, and the task under another one further left', async () => {
  const editor = await mountClipboardEditor('- [ ] לקנות\n  - [ ] אגסים\n');
  editor.commands.selectAll();

  const mail = mailOf(take(editor));

  const [outer, inner] = Array.from(mail.querySelectorAll('input'), (box) =>
    box.getBoundingClientRect(),
  );
  expect(outer.left).toBeGreaterThan(boxOfWords(mail, 'לקנות').right);
  expect(inner.left).toBeGreaterThan(boxOfWords(mail, 'אגסים').right);
  expect(inner.right).toBeLessThan(outer.right);
});

test('a page copied in dark mode can be read on the white ground of a mail', async () => {
  document.documentElement.classList.add('dark');
  onTestFinished(() => document.documentElement.classList.remove('dark'));
  const editor = await mountClipboardEditor(
    '[Pier two](https://example.org) by `noon`.\n\n> Nobody waits.\n\n- [x] Boat\n\n> [!warning] Tide\n> The path floods.\n\nOld.[^1]\n\n[^1]: Since 1907.\n',
  );
  const quote = editor.view.dom.querySelector('blockquote');
  assert(quote);
  expect(lightOf(convertCssColors(getComputedStyle(quote).color))).toBeGreaterThan(0.5);
  editor.commands.selectAll();

  const mail = mailOf(take(editor));
  expect(mail.querySelector('code')?.style.color).not.toBe('');

  const words = ['Pier two', 'noon', 'Nobody waits.', 'Boat', 'Tide', 'Old.', 'Since 1907.'];
  for (const text of words) {
    const element = Array.from(mail.querySelectorAll('*')).findLast(({ textContent }) =>
      textContent?.includes(text),
    );
    assert(element);
    const grounds = [element, ...ancestorsOf(element)].map(
      (each) => getComputedStyle(each).backgroundColor,
    );
    const ground = grounds.find((color) => color.startsWith('rgb(')) ?? 'rgb(255, 255, 255)';
    const { color } = getComputedStyle(element);
    expect(Math.abs(lightOf(color) - lightOf(ground)), `${text}: ${color}`).toBeGreaterThan(0.45);
  }
});

test('copied tabs stand below one another, each under its name', async () => {
  const source =
    '<Tabs>\n<Tab label="Bus">\n\nLine 5.\n\n</Tab>\n<Tab label="Boat">\n\nPier two.\n\n</Tab>\n</Tabs>';
  const editor = await mountClipboardEditor(`Travel\n\n${source}\n`);
  editor.commands.selectAll();

  const clipboard = take(editor);

  expect(linesWithoutOurStyles(clipboard)).toEqual([
    'Travel',
    'Bus',
    'Line 5.',
    'Boat',
    'Pier two.',
  ]);
  expect(pageOf(clipboard).querySelector('[role="tabpanel"], [aria-labelledby]')).toBeNull();
});

test('a closed section of a copied page arrives as its title, its description and its text', async () => {
  const section =
    '<Accordion title="Getting there" description="From the city">\n\nTake bus 5.\n\n</Accordion>';
  const editor = await mountClipboardEditor(`${section}\n`);
  editor.commands.selectAll();

  const mail = mailOf(take(editor));

  const shown = mail.firstElementChild;
  assert(shown instanceof HTMLElement);
  expect(shown.innerText.split('\n').filter(Boolean)).toEqual([
    'Getting there',
    'From the city',
    'Take bus 5.',
  ]);
  expect(mail.querySelector('details')).toBeNull();
});

test('a copied picture leaves the button that shows it large behind', async () => {
  const { editor } = await mountWithPicture('![hidden note](./x.svg)');
  await expect
    .element(browserPage.getByRole('button', { name: /^Expand image/ }))
    .toBeInTheDocument();
  editor.commands.selectAll();

  const page = pageOf(take(editor));

  expect(page.textContent).toBe('![hidden note](./x.svg)');
  expect(page.querySelector('button, svg')).toBeNull();
});

test('a tag is copied as its words, since its address opens nothing elsewhere', async () => {
  const editor = await mountClipboardEditor('Ask in #harbor today.');
  editor.commands.selectAll();

  const mail = pageOf(take(editor));

  expect(mail.textContent).toBe('Ask in #harbor today.');
  expect(mail.querySelector('a[href]')).toBeNull();
});

test('some whole tasks and steps are copied as tasks and steps in the rich format', async () => {
  const tasks = await mountClipboardEditor('- [ ] one\n- [x] two\n- [ ] three');
  selectSpan(tasks, 'two', 'three');
  const steps = await mountClipboardEditor('1. one\n2. two\n3. three');
  selectSpan(steps, 'two', 'three');

  const boxes = pageOf(take(tasks)).querySelectorAll('li input');
  const numbered = pageOf(take(steps)).querySelector('ol');

  expect(Array.from(boxes, (box) => (box as HTMLInputElement).checked)).toEqual([true, false]);
  expect(numbered?.start).toBe(2);
  expect(numbered?.children).toHaveLength(2);
});

const expressionReason = unregisteredComponentReason('');

async function pageWithSource(source: string, container = 'Box') {
  const editor = await mountClipboardEditor(`# Before\n\n${container}\n\nAfter.`);
  const box = editor.state.doc.resolve(textPosition(editor, 'Box'));
  editor.commands.insertContentAt(
    { from: box.before(), to: box.after() },
    {
      type: 'rawMdxFallback',
      attrs: { reason: expressionReason },
      content: [{ type: 'text', text: source }],
    },
  );
  editor.view.focus();
  return editor;
}

test('copying a page with a JSON source box gives a rich draft the source once without controls', async () => {
  const source = '{\n  "booking": "Tea",\n  "seats": 4\n}';
  const editor = await pageWithSource(source);
  expect(editor.state.doc.child(1).type.name).toBe('rawMdxFallback');
  await expect.element(browserPage.getByRole('button', { name: 'Delete block' })).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');

  const clipboard = take(editor);
  expect(clipboard.getData('text/plain').trim()).toBe(`# Before\n\n${source}\n\nAfter.`);
  const mail = mailOf(clipboard);
  expect(mail.textContent).toBe(`Before${source}After.`);
  expect(mail.querySelector('button, svg')).toBeNull();
});

test('a copied source box pastes back with its reason and line breaks after another copy', async () => {
  const source = '\n{\n  "booking": "Tea",\n  "seats": 4\n}';
  const editor = await pageWithSource(source);
  const { doc } = editor.state;
  select(editor, NodeSelection.create(doc, doc.child(0).nodeSize));
  const copied = take(editor);
  const external = new DataTransfer();
  for (const format of PUBLIC_FORMATS) external.setData(format, withoutItsName(copied, format));
  editor.commands.selectAll();
  take(editor);

  const target = await mountClipboardEditor('');
  target.view.focus();
  dispatchClipboardEvent(target, 'paste', external);
  expect(target.state.doc.firstChild?.type.name).toBe('rawMdxFallback');
  expect(target.state.doc.firstChild?.attrs.reason).toBe(expressionReason);
  expect(target.state.doc.firstChild?.textContent).toBe(source);
  expect(markdown.serialize(target.getJSON()).trim()).toBe(source.trim());
  expect(target.state.doc.firstChild?.content.toJSON()).toEqual(doc.child(1).content.toJSON());
});

test.each([
  ['list', '- Item\n\n  Box'],
  ['quote', '> Quoted\n>\n> Box'],
  ['callout', '<Callout type="note">\n\nBox\n\n</Callout>'],
])('a source box inside a %s copies once without its controls', async (_place, container) => {
  const editor = await pageWithSource('{"booking": "Tea"}', container);
  await expect.element(browserPage.getByRole('button', { name: 'Delete block' })).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');

  const mail = mailOf(take(editor));
  expect(mail.textContent?.match(/booking/g)).toHaveLength(1);
  const box = mail.querySelector('[data-raw-mdx-fallback]');
  expect(box?.textContent).toBe('{"booking": "Tea"}');
  expect(box?.getAttribute('data-reason')).toBe(expressionReason);
  expect(mail.querySelector('button, svg')).toBeNull();
});

test('a code block showing its live preview is copied as its source, without the preview', async () => {
  const source = '```html preview\n<h1>Hi</h1>\n<script>document.title="x"</script>\n```\n';
  const editor = await mountClipboardEditor(source);
  await expect.poll(() => editor.view.dom.querySelector('iframe')).not.toBeNull();
  editor.commands.selectAll();

  const page = pageOf(take(editor));

  expect(page.querySelector('iframe, button')).toBeNull();
  expect(page.innerHTML).not.toContain('preview-frame');
  expect(page.innerText.trim()).toBe(source.trim());
});

describe('what another app receives for something it could not load or draw', () => {
  const COPIED_AS_ITS_SOURCE = 'pre.mdx-component, span.mdx-inline';

  test.each([
    ['an image file of the brain', '![chart](./q3.png)', '![chart](./q3.png)'],
    [
      'an image with one address that is a file of the brain',
      '<img src="ftp://files.example/a.png" srcset="ftp://files.example/a.png 1x, ./a2.png 2x" alt="a" />',
      '<img src="ftp://files.example/a.png" srcset="ftp://files.example/a.png 1x, ./a2.png 2x" alt="a" />',
    ],
    [
      'an image inside a callout',
      '<Callout type="note">\n\n![shot](./shot.png)\n\n</Callout>',
      '![shot](./shot.png)',
    ],
    ['an embedded image', '![[photo.png]]', '![[photo.png]]'],
    ['an embedded file', '![[report.pdf#page=3|Page 3]]', '![[report.pdf#page=3|Page 3]]'],
    ['a video', '<video src="./clip.mp4" />', '<video src="./clip.mp4" />'],
    ['a recording', '<audio src="./clip.mp3" />', '<audio src="./clip.mp3" />'],
    ['a formula between dollar signs', '$$\nE = mc^2\n$$', '$$\nE = mc^2\n$$'],
    ['a formula in a math block', '```math\na^2\n```', '$$\na^2\n$$'],
    ['a diagram', '```mermaid\ngraph TD\nA-->B\n```', '```mermaid\ngraph TD\nA-->B\n```'],
  ])('%s arrives as its source, in a block', async (_what, source, copied) => {
    const editor = await mountClipboardEditor(`Before.\n\n${source}\n\nAfter.`);
    editor.commands.selectAll();

    const page = pageOf(take(editor));

    const shown = page.querySelectorAll(COPIED_AS_ITS_SOURCE);
    expect(Array.from(shown, (element) => [element.localName, element.textContent])).toEqual([
      ['pre', copied],
    ]);
    expect(page.querySelector('img, video, audio, iframe, .katex')).toBeNull();
    expect(page.textContent?.replace('ℹ', '')).toBe(`Before.${copied}After.`);
  });

  test('an embedded file inside a sentence arrives as its source on that line', async () => {
    const editor = await mountClipboardEditor('');
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            {
              type: 'wikiLinkEmbed',
              attrs: { target: 'report.pdf', anchor: 'page=3', alias: 'Page 3' },
            },
            { type: 'text', text: ' and ' },
            { type: 'wikiLinkEmbed', attrs: { target: 'plan.pdf' } },
            { type: 'text', text: ' first.' },
          ],
        },
      ],
    });
    editor.commands.selectAll();

    expect(pageOf(take(editor)).textContent).toBe(
      'See ![[report.pdf#page=3|Page 3]] and ![[plan.pdf]] first.',
    );
  });

  test('an image from the web stays an image, though it does not load here', async () => {
    const editor = await mountClipboardEditor('![remote](ftp://files.example/missing.png)');
    await expect.poll(() => editor.view.dom.querySelector('[data-image-error]')).not.toBeNull();
    editor.commands.selectAll();

    const page = pageOf(take(editor));

    const image = page.querySelector('img[src="ftp://files.example/missing.png"]');
    expect(image?.hasAttribute('hidden')).toBe(false);
    expect(image?.getAttribute('alt')).toBe('remote');
    expect(page.textContent).toBe('');
    expect(page.innerHTML).not.toContain('data-image-error');
    expect(page.querySelector(COPIED_AS_ITS_SOURCE)).toBeNull();
  });

  test('an image whose address is not one does not cost the rest of the page its look', async () => {
    const editor = await mountClipboardEditor(
      'Before.\n\n![one](./a.png)\n\n![bad](http://)\n\n![two](./b.png)\n\nAfter.',
    );
    editor.commands.selectAll();

    const page = pageOf(take(editor));

    expect(page.querySelector('p')?.style.fontSize).toMatch(/px$/);
    expect(page.textContent).toBe('Before.![one](./a.png)![two](./b.png)After.');
  });
});

test('a wiki link is copied with its name and what it points to', async () => {
  const source =
    'See [[Page|Alias]], [[Other Doc#Section Name]] and [[Café Menu]], [[#Early trains]].';
  const editor = await mountClipboardEditor(source);
  editor.commands.selectAll();

  const clipboard = take(editor);

  expect(clipboard.getData('text/plain')).toBe(`${source}\n`);
  const links = pageOf(clipboard).querySelectorAll<HTMLElement>('a.wiki-link');
  expect(
    Array.from(links, (link) => [link.textContent, link.getAttribute('href'), link.dataset.target]),
  ).toEqual([
    ['Alias', '#page', 'Page'],
    ['Other Doc#Section Name', '#other-doc-section-name', 'Other Doc'],
    ['Café Menu', '#cafe-menu', 'Café Menu'],
    ['Early trains', '#early-trains', ''],
  ]);
  expect(links[0]?.getAttributeNames().join()).not.toContain('resolved');
});

describe('a link in copied text', () => {
  const LINKS = [
    '[[Plan#Week%201|goals]]',
    '[**outline**](Plan.md)',
    '[details](./Plan.md#Next%20steps)',
    '[script](./tide.py)',
    '[times](./times.pdf)',
    '[[times.pdf|timetable]]',
    '[below](#Goals)',
    '[[#Fares%20now|fares]]',
    '![[Old#Winter|history]]',
    '![[times.pdf|departures]]',
    '[[https://example.org/pier|pier]]',
    '[site](https://example.org)',
    '[mail](mailto:a@example.org)',
    '[[http://localhost:3000|preview]]',
    '[[Missing]]',
    '[elsewhere](./Old.md)',
  ].join(' ');
  const LISTED = {
    pages: ['notes/From.md', 'notes/Plan.md', 'notes/tide.py', 'archive/Old.md'],
    files: ['notes/times.pdf'],
  };

  const linksIn = (clipboard: DataTransfer) =>
    Object.fromEntries(
      Array.from(pageOf(clipboard).querySelectorAll('a[href]'), (link) => [
        link.textContent,
        link.getAttribute('href'),
      ]),
    );

  const copyOtherWords = async () => {
    const editor = await mountClipboardEditor('other words');
    editor.commands.selectAll();
    take(editor);
  };

  const inTable = (words: string) =>
    `| A | B |\n| - | - |\n| start ${words.replaceAll('|', '\\|')} | end |\n`;

  const wholePage = (editor: Editor) => editor.commands.selectAll();
  const part = (editor: Editor) => selectSpan(editor, 'start', 'end');
  const cells = (editor: Editor) => {
    const cellOf = (word: string) =>
      editor.state.doc.resolve(textPosition(editor, word)).before(-1);
    select(editor, CellSelection.create(editor.state.doc, cellOf('start'), cellOf('end')));
  };

  test.each([
    { from: 'a whole page', source: `start ${LINKS} end\n`, mark: wholePage },
    { from: 'a part of a line', source: `Before start ${LINKS} end after.\n`, mark: part },
    { from: 'table cells', source: inTable(LINKS), mark: cells },
  ])(
    'from $from in a Cloud brain leads where a click leads, and is words when that is nowhere',
    async ({ source, mark }) => {
      const editor = await mountClipboardEditor(source, 'notes/From.md');
      openCloudBrain(LISTED);
      mark(editor);

      const clipboard = take(editor);

      expect(linksIn(clipboard)).toEqual({
        goals: `${CLOUD_BRAIN_ADDRESS}/~/notes/Plan.md#Week%25201`,
        outline: `${CLOUD_BRAIN_ADDRESS}/~/notes/Plan.md`,
        details: `${CLOUD_BRAIN_ADDRESS}/~/notes/Plan.md#Next%20steps`,
        script: `${CLOUD_BRAIN_ADDRESS}/~/notes/tide.py`,
        times: `${CLOUD_BRAIN_ADDRESS}/~/notes/times.pdf`,
        timetable: `${CLOUD_BRAIN_ADDRESS}/~/notes/times.pdf`,
        below: `${CLOUD_BRAIN_ADDRESS}/~/notes/From.md#Goals`,
        fares: `${CLOUD_BRAIN_ADDRESS}/~/notes/From.md#Fares%2520now`,
        history: `${CLOUD_BRAIN_ADDRESS}/~/archive/Old.md#Winter`,
        departures: `${CLOUD_BRAIN_ADDRESS}/~/notes/times.pdf`,
        pier: 'https://example.org/pier',
        site: 'https://example.org',
        mail: 'mailto:a@example.org',
      });
      expect(pageOf(clipboard).textContent).toContain('mail preview Missing elsewhere');
    },
  );

  test('to a website keeps its address while the pages of a Cloud brain are still loading', async () => {
    const editor = await mountClipboardEditor(
      '[[https://example.org/pier|pier]] and [[Plan|plan]] and [outline](Plan.md)\n',
      'notes/From.md',
    );
    openCloudBrain({ ...LISTED, confirmed: false });
    editor.commands.selectAll();

    expect(linksIn(take(editor))).toEqual({ pier: 'https://example.org/pier' });
  });

  test('to a page on this computer, or to no real address, is words in a part of a line', async () => {
    const editor = await mountClipboardEditor(
      'Before start [the **plan**](Plan.md) and [typo](http:) end.\n',
      'From.md',
    );
    part(editor);

    const clipboard = take(editor);

    expect(linksIn(clipboard)).toEqual({});
    expect(pageOf(clipboard).textContent).toBe('start the plan and typo end');
    expect(pageOf(clipboard).querySelector('strong')?.textContent).toBe('plan');
  });

  test.each([
    { where: 'on this computer', open: () => {} },
    { where: 'in a Cloud brain', open: () => openCloudBrain(LISTED) },
  ])(
    'from table cells $where is read back as it was written, by a page that never heard of the copy',
    async ({ open }) => {
      const words =
        '[outline](Plan.md) [details](./Plan.md#Next%20steps) [board](http://localhost:3000/d) [index](#tag/garden)';
      const editor = await mountClipboardEditor(inTable(words), 'notes/From.md');
      open();
      cells(editor);
      const clipboard = take(editor);
      await copyOtherWords();

      const pasted = await pasteInto(inTable('old'), clipboard, (target) =>
        target.commands.setTextSelection(textPosition(target, 'start')),
      );

      expect(pasted).toContain(words);
    },
  );

  test('pasted with an address in our own mark that could run code keeps the one it shows', async () => {
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', 'our site');
    clipboard.setData(
      'text/html',
      '<p data-pm-slice="1 1 []">our <a href="https://example.org" data-ok-href="javascript:alert(1)">site</a></p>',
    );

    const pasted = await pasteInto('replace me', clipboard, (target) =>
      target.commands.selectAll(),
    );

    expect(pasted).toBe('our [site](https://example.org)\n');
  });
});

test('an address that could run code or read this computer leaves in no copied HTML', async () => {
  const editor = await mountClipboardEditor(
    '[run](javascript:alert(1)) [data](data:text/html,x) [vb](vbscript:x) [file](file:///etc/passwd) [tip](https://example.com "javascript:alert(1)")',
  );
  editor.commands.selectAll();

  const page = pageOf(take(editor));

  expect(page.textContent).toBe('run data vb file tip');
  expect(page.innerHTML).not.toMatch(/javascript:|data:text|vbscript:|file:/i);
});

test('components are copied as they look, without the tools around them', async () => {
  const callouts = ['tip', 'important', 'warning', 'caution'].map(
    (type) => `<Callout type="${type}">\n\n${type}\n\n</Callout>`,
  );
  const editor = await mountClipboardEditor(
    `<Callout type="note" title="Hi" collapsible defaultOpen>\n\nbody\n\n</Callout>\n\n${callouts.join('\n\n')}\n\n<Accordion title="More" defaultOpen>\n\nrest\n\n</Accordion>`,
  );
  editor.commands.setNodeSelection(0);
  await expect
    .poll(() => editor.view.dom.querySelector('[data-clipboard-omit="true"] button'))
    .not.toBeNull();
  editor.commands.selectAll();

  const page = pageOf(take(editor));

  expect(page.innerText.split(/\s+/).filter(Boolean).join(' ')).toBe(
    'ℹ Hi body 💡 tip ❗ important ⚠ warning ⛔ caution More rest',
  );
  expect(page.querySelector('svg, button')).toBeNull();
  const styles = Array.from(page.querySelectorAll('[style]'), (el) => el.getAttribute('style'));
  expect(styles.join()).toMatch(/background-color: rgba?\(/);
  expect(styles.join()).not.toMatch(/okl(ch|ab)\(|(^|[\s;])(position|transform|display|animation)/);
  expect(page.innerHTML).not.toMatch(/jsx-component-(wrapper|chrome)|ProseMirror-|contenteditable/);
});

test('table cells are copied as a table with its web links, and as text a spreadsheet splits into the same cells', async () => {
  const editor = await mountClipboardEditor(
    '| Region | Total |\n| - | - |\n| [North](https://example.com/north) | 12 |\n| South | say "hi" |',
  );
  const cellAt = (text: string) => editor.state.doc.resolve(textPosition(editor, text)).before(-1);
  select(editor, CellSelection.create(editor.state.doc, cellAt('North'), cellAt('say')));

  const clipboard = take(editor);

  expect(clipboard.getData('text/plain')).toBe('North\t12\nSouth\t"say ""hi"""');
  const rows = pageOf(clipboard).querySelectorAll('table tr');
  expect(Array.from(rows, (row) => Array.from(row.children, (cell) => cell.textContent))).toEqual([
    ['North', '12'],
    ['South', 'say "hi"'],
  ]);
  expect(rows[0].querySelector('a')?.href).toBe('https://example.com/north');
});

test.each([
  [
    'a page',
    '## Target\n\nSee [[Page|Alias]] and [[Thing]], **bold** here.\n\n<img src="x.png" alt="x" />\n',
  ],
  [
    'a sentence whose text alone does not read as Markdown',
    'Prefix [[Thing]], [[Page|Alias]] and [[Doc#Part]] suffix.\n',
  ],
])(
  '%s copied from one editor and pasted into another keeps its Markdown',
  async (_what, source) => {
    const editor = await mountClipboardEditor(source);
    editor.commands.selectAll();

    const pasted = await pasteInto('replace me', take(editor), (target) =>
      target.commands.selectAll(),
    );

    expect(pasted).toBe(source);
  },
);

test('a page dropped in from another app is converted and lands where it is dropped', async () => {
  const editor = await mountClipboardEditor('First.\n\nLast.');
  const last = editor.view.coordsAtPos(textPosition(editor, 'Last'));
  const dropped = new DataTransfer();
  dropped.setData('text/plain', 'without its form');
  dropped.setData(
    'text/html',
    '<p>Some <b>bold</b> words <span class="c-timestamp__label">11:24 AM</span></p>',
  );
  editor.commands.setTextSelection(textPosition(editor, 'Last'));
  const event = new DragEvent('drop', {
    dataTransfer: dropped,
    bubbles: true,
    cancelable: true,
    clientX: last.left,
    clientY: (last.top + last.bottom) / 2,
  });

  editor.view.dom.dispatchEvent(event);

  expect(event.defaultPrevented).toBe(true);
  expect(markdown.serialize(editor.getJSON())).toBe('First.\n\nSome **bold** wordsLast.\n');
});

test('words dragged to another place in the page move there with their formatting', async () => {
  layOutEveryBlock();
  const editor = await mountClipboardEditor('Take **this** away.\n\nLast.');
  const at = (text: string) => {
    const { left, top, bottom } = editor.view.coordsAtPos(textPosition(editor, text));
    return { bubbles: true, cancelable: true, clientX: left + 1, clientY: (top + bottom) / 2 };
  };
  editor.view.focus();
  selectSpan(editor, 'this', 'this');
  const dataTransfer = new DataTransfer();

  editor.view.dom.dispatchEvent(new DragEvent('dragstart', { dataTransfer, ...at('this') }));
  editor.view.dom.dispatchEvent(new DragEvent('drop', { dataTransfer, ...at('Last') }));

  expect(markdown.serialize(editor.getJSON())).toBe('Take  away.\n\n**this**Last.\n');
});

test('a component the app does not know is pasted as one box with its source, and what one types next stands below it', async () => {
  const widget = '<UnknownWidget>\n\nnote\n\n</UnknownWidget>';
  const clipboard = new DataTransfer();
  clipboard.setData('text/plain', widget);
  const editor = await mountClipboardEditor('Above.');
  editor.view.focus();
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);

  dispatchClipboardEvent(editor, 'paste', clipboard);

  expect(
    editor.state.doc.children.map(({ type, textContent }) => [type.name, textContent]),
  ).toEqual([
    ['paragraph', 'Above.'],
    ['rawMdxFallback', widget],
  ]);

  await userEvent.keyboard('OK');
  expect(markdown.serialize(editor.getJSON())).toBe(`Above.\n\n${widget}\n\nOK\n`);
});

test('text dragged out carries what a copy carries', async () => {
  const editor = await mountClipboardEditor('# Drag me\n\nProse.');
  editor.commands.selectAll();
  const copied = take(editor);
  const dragged = new DataTransfer();

  editor.view.dom.dispatchEvent(
    new DragEvent('dragstart', { dataTransfer: dragged, bubbles: true, cancelable: true }),
  );

  expect(copied.getData('text/plain')).toBe('# Drag me\n\nProse.\n');
  for (const format of PUBLIC_FORMATS)
    expect(dragged.getData(format)).toBe(withoutItsName(copied, format));
});

test('a copy still carries the words and their formatting when a block has nothing drawn', async () => {
  const editor = await mountClipboardEditor('Some **bold** words.\n\nLast.');
  editor.commands.selectAll();
  editor.view.focus();
  const clipboard = new DataTransfer();
  const unreadable = vi.spyOn(editor.view, 'nodeDOM').mockReturnValueOnce(null);

  dispatchClipboardEvent(editor, 'copy', clipboard);
  expect(unreadable).toHaveReturnedWith(null);
  unreadable.mockRestore();

  expect(clipboard.getData('text/plain')).toBe('Some **bold** words.\n\nLast.\n');
  const page = pageOf(clipboard);
  expect(page.querySelector('strong')?.textContent).toBe('bold');
  expect(page.innerText.split(/\n+/)).toEqual(['Some bold words.', 'Last.']);
});

const FAR_BELOW = 'line\n\n'.repeat(300);

function wordsOf(text: string): string[] {
  return text
    .replace(/[\\*]/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== 'line' && !/^<\/?Callout/.test(line));
}

describe('an image file in a copied sentence', () => {
  async function expectKeptInPlace(editor: Editor, source: string, bold: number): Promise<void> {
    editor.commands.selectAll();

    const clipboard = take(editor);

    expect(clipboard.getData('text/plain')).toBe(source);
    const copied = pageOf(clipboard).querySelectorAll('p:has(.mdx-inline)');
    expect(copied).toHaveLength(1);
    expect(copied[0]?.querySelector('img, pre, br')).toBeNull();
    expect(copied[0]?.querySelectorAll('strong')).toHaveLength(bold);
    expect(wordsOf(copied[0]?.textContent ?? '')).toEqual(wordsOf(source).slice(-1));
    const pasted = await pasteInto('replace me', clipboard, (target) =>
      target.commands.selectAll(),
    );
    expect(wordsOf(pasted)).toEqual(wordsOf(source));
  }

  test.each([
    ['in a paragraph', 'See the ![alt](./x.jpg) image.\n', 0],
    ['between bold words', '**bold ![alt](./x.jpg) tail** end.\n', 1],
    [
      'in a callout',
      '<Callout type="note">\n\nFirst words.\n\nSee the ![alt](./x.jpg) image.\n\n</Callout>\n',
      0,
    ],
  ])(
    'not yet loaded %s, keeps its place in another app and in another page',
    async (_where, sentence, bold) => {
      window.scrollTo(0, 0);
      const source = `${FAR_BELOW}${sentence}`;
      const editor = await mountClipboardEditor(source);
      await expect
        .element(browserPage.getByRole('status', { name: 'Loading image' }))
        .toBeInTheDocument();

      await expectKeptInPlace(editor, source, bold);
    },
  );

  test('that did not load, keeps its place in another app and in another page', async () => {
    onTestFinished(() => commands.stopServingPathBytes());
    await commands.servePathBytes({
      pathname: new URL('./x.jpg', document.baseURI).pathname,
      contentType: 'image/jpeg',
      body: 'Undecodable image',
    });
    const source = 'See the ![alt](./x.jpg) image.\n';
    const editor = await mountClipboardEditor(source);
    await expect
      .element(browserPage.getByTestId('image-slot'))
      .toHaveAttribute('data-image-error', 'true');

    await expectKeptInPlace(editor, source, 0);
  });
});

test('a callout is copied with its icon as a character, which stays out of a page it is pasted into', async () => {
  const editor = await mountClipboardEditor(
    FAR_BELOW +
      ['warning', 'caution']
        .map((type) => `<Callout type="${type}">\n\n${type}\n\n</Callout>`)
        .join('\n\n'),
  );
  editor.commands.selectAll();

  const clipboard = take(editor);

  const page = pageOf(clipboard);
  expect(wordsOf(page.innerText.replace(/\s+/g, '\n'))).toEqual(['⚠', 'warning', '⛔', 'caution']);
  expect(page.querySelector('svg')).toBeNull();
  const pasted = await pasteInto('replace me', clipboard, (target) => target.commands.selectAll());
  expect(wordsOf(pasted)).toEqual(['warning', 'caution']);
});

test.each([
  ['a page', false],
  ['a read-only page', true],
])(
  'the type that a folded callout on %s shows in place of a title stays out of its copy',
  async (_where, readOnly) => {
    const editor = await mountClipboardEditor(
      `${FAR_BELOW}<Callout type="warning" collapsible>\n\nRinse before use.\n\n</Callout>`,
      null,
      { readOnly },
    );
    const type = browserPage.getByText('Warning', { exact: true });
    await expect.poll(() => type.element().hasAttribute('data-inline-text-edit')).toBe(!readOnly);
    editor.commands.selectAll();

    const copied = pageOf(take(editor)).textContent;
    expect(copied).toContain('Rinse before use.');
    expect(copied).not.toContain('Warning');
  },
);

const CODE_IN_NOTE = '%%\n\n```sh\nhidden note\nls\n```\n\n%%';
const NOTE_BYTES = /hidden.note|%%|<!--|&lt;!--|&#x3C;!--/;

test('a component is copied without the empty image that holds the cursor beside it, and pictures behind it stay themselves', async () => {
  const pictures = '![One](one.png) and ![Two](two.png)';
  const editor = await mountClipboardEditor(`<Callout /> stands before ${pictures}.`);
  expect(editor.view.dom.querySelector('img:not([src])')).not.toBeNull();
  editor.commands.selectAll();

  const page = pageOf(take(editor));

  expect(page.textContent).toContain(`stands before ${pictures}.`);
  expect(page.querySelector('img')).toBeNull();
});

test.each([
  ['at the end of its line', 'Before <Callout />', 'Before <Callout />pasted\n', 0],
  ['left alone on its line by a deletion', 'A<Callout />', '<Callout />pasted\n', 1],
])('text pasted behind a component %s is saved there', async (_where, source, saved, deleted) => {
  const clipboard = new DataTransfer();
  clipboard.setData('text/plain', 'pasted');

  const pasted = await pasteInto(source, clipboard, (target) => {
    target.commands.deleteRange({ from: 1, to: 1 + deleted });
    target.commands.focus('end');
  });

  expect(pasted).toBe(saved);
});

describe('a link definition', () => {
  const page = '[x]: https://e.com/a?b=1 "The title"\n\n[1]: ../notes.md\n\n[the *x*]: <>\n';

  test.each(['copy', 'cut'] as const)('keeps its name, address and title in a %s', async (kind) => {
    const editor = await mountClipboardEditor(page);
    editor.commands.selectAll();

    const pasted = await pasteInto('replace me', take(editor, kind), (target) =>
      target.commands.selectAll(),
    );

    expect(pasted).toBe(page);
  });

  test.each([
    [
      'an address no link may have',
      'data-label="x" data-href="javascript:alert(1)" href="/x"',
      '[x]: javascript:alert(1)',
    ],
    [
      'the same address in angle brackets',
      'data-label="x" data-href="&lt;javascript:alert(1)&gt;"',
      '[x]: javascript:alert(1)',
    ],
    ['no name', 'label="x" href="javascript:alert(1)"', '[x]: https://e.com'],
  ])('from elsewhere with %s stays the text it shows', async (_what, attributes, text) => {
    const clipboard = new DataTransfer();
    clipboard.setData(
      'text/html',
      `<p data-pm-slice="0 0 []">Before</p><div data-link-ref-def="" ${attributes}>${text}</div>`,
    );
    const editor = await mountClipboardEditor('replace me');
    editor.view.focus();
    editor.commands.selectAll();
    dispatchClipboardEvent(editor, 'paste', clipboard);

    expect(editor.state.doc.children.map((node) => [node.type.name, node.textContent])).toEqual([
      ['paragraph', 'Before'],
      ['paragraph', text],
    ]);
  });
});

describe('a private note in copied text', () => {
  const FORMS = [
    ['a %%…%% note', 'Prose before %%hidden note%% and after.', 'Prose before  and after.'],
    ['an HTML comment', 'Prose before <!-- hidden note --> and after.', 'Prose before  and after.'],
    [
      'a note with a link',
      'Prose before %%See [R&amp;D \\#1](hidden-note.md "hidden note")%% and after.',
      'Prose before  and after.',
    ],
    ['a %% block', 'Visible paragraph.\n\n%%\n\nhidden note\n\n%%', 'Visible paragraph.'],
    ['nothing but a note', '%%hidden note%%', ''],
    ['nothing but code in a note', CODE_IN_NOTE, ''],
    ['a %% block first', '%%\n\nhidden note\n\n%%\n\nVisible paragraph.', 'Visible paragraph.'],
    [
      'code in a note and text above it',
      `Visible paragraph.\n\n${CODE_IN_NOTE}`,
      'Visible paragraph.',
    ],
  ] as const;

  test.each(
    FORMS.flatMap(([form, source, visible]) =>
      EVERY_WAY.map(([way, selectEverything]) => ({
        form,
        source,
        visible,
        way,
        selectEverything,
      })),
    ),
  )(
    '$form, copied with $way, reaches other apps in no format and comes back when pasted here',
    async ({ source, visible, selectEverything }) => {
      const editor = await mountClipboardEditor(source);
      selectEverything(editor);

      const clipboard = take(editor);

      const isName = (format: string) => format === OK_COPY_NAME_MIME;
      expect(formats(clipboard).filter((format) => !isName(format))).toEqual([
        PRIVATE_FORMAT,
        ...PUBLIC_FORMATS,
      ]);
      for (const format of [OK_COPY_NAME_MIME, ...PUBLIC_FORMATS])
        expect(clipboard.getData(format), format).not.toMatch(NOTE_BYTES);
      expect(clipboard.getData('text/plain').trimEnd()).toBe(visible);
      expect(pageOf(clipboard).textContent?.trim()).toBe(visible);
      expect(clipboard.getData(PRIVATE_FORMAT).trimEnd()).toBe(source);
      expect(clipboard.getData(OK_INTERNAL_TEXT_MIME)).toBe('');

      const pasted = await pasteInto('replace me', clipboard, (target) =>
        target.commands.selectAll(),
      );
      expect(pasted).toBe(`${source}\n`);
    },
  );

  test.each(['copy', 'cut'] as const)(
    'one line of the code in a note reaches other apps in no format after a %s',
    async (kind) => {
      const editor = await mountClipboardEditor(CODE_IN_NOTE);
      selectSpan(editor, 'hidden note', 'hidden note');

      const clipboard = take(editor, kind);

      for (const format of PUBLIC_FORMATS) expect(clipboard.getData(format), format).toBe('');
      expect(clipboard.getData(PRIVATE_FORMAT)).toContain('hidden note');
    },
  );

  test.each([
    ['code in a note', CODE_IN_NOTE, 'hidden note', 'ls'],
    ['a paragraph in a note', '%%\n\nhidden note\n\n%%', 'hidden', 'note'],
    ['a note in a sentence', 'Prose before %%hidden note%% and after.', 'hidden', 'note'],
  ])('%s reaches other apps in no format when it is dragged', async (_what, source, from, to) => {
    const editor = await mountClipboardEditor(source);
    selectSpan(editor, from, to);

    const dragged = drag(editor);

    for (const format of PUBLIC_FORMATS) expect(dragged.getData(format).trim(), format).toBe('');
  });

  test('a drag over a note carries the words around it', async () => {
    const editor = await mountClipboardEditor('Prose before %%hidden note%% and after.');
    editor.commands.selectAll();

    const dragged = drag(editor);

    expect(dragged.getData('text/plain').trim()).toBe('Prose before  and after.');
    expect(pageOf(dragged).textContent).toBe('Prose before  and after.');
  });

  test('a cut carries what a copy carries, and removes the note with its text', async () => {
    const editor = await mountClipboardEditor('Prose before %%hidden note%% and after.');
    editor.commands.selectAll();
    const copied = take(editor);

    const cut = take(editor, 'cut');

    expect(formats(cut)).toEqual(formats(copied));
    for (const format of formats(copied))
      expect(withoutItsName(cut, format)).toBe(withoutItsName(copied, format));
    expect(markdown.serialize(editor.getJSON()).trim()).toBe('');
  });

  test.each(['%%hidden note%%', '<!-- hidden note -->'])(
    'only a to-do that holds %s is copied with a checkbox without a name of its own',
    async (note) => {
      const editor = await mountClipboardEditor(`- [ ] Pay the baker ${note}\n- [ ] Add salt`);
      editor.commands.selectAll();

      const clipboard = take(editor);

      expect(clipboard.getData('text/html')).not.toMatch(NOTE_BYTES);
      const copied = [...pageOf(clipboard).querySelectorAll('li')].map((item) => [
        item.textContent?.trim(),
        item.querySelector('input')?.getAttribute('aria-label'),
      ]);
      expect(copied).toEqual([
        ['Pay the baker', null],
        ['Add salt', 'Add salt'],
      ]);
    },
  );

  test('goes into a table cell as a note, with the words around it', async () => {
    const editor = await mountClipboardEditor(
      'Before.\n\n%%\nhidden\nnote\n%%\n\nAfter.\n\n| a |\n| --- |\n| Eat |',
    );
    selectSpan(editor, 'Before.', 'After.');
    const clipboard = take(editor);

    editor.commands.setTextSelection(textPosition(editor, 'Eat') + 'Eat'.length);
    dispatchClipboardEvent(editor, 'paste', clipboard);

    expect(markdown.serialize(editor.getJSON())).toContain(
      '| Eat<br />Before.<br />%% hidden %%<br />%% note %%<br />After. |',
    );
  });

  test('table cells leave it out of both public formats and offer no private one', async () => {
    const editor = await mountClipboardEditor(
      '| a | b |\n| --- | --- |\n| %%hidden note%% x | d |',
    );
    const cell = editor.state.doc.resolve(textPosition(editor, ' x')).before(-1);
    select(editor, CellSelection.create(editor.state.doc, cell));

    const clipboard = take(editor);

    expect(formats(clipboard)).toEqual(PUBLIC_FORMATS);
    for (const format of PUBLIC_FORMATS) {
      expect(clipboard.getData(format), format).toContain('x');
      expect(clipboard.getData(format), format).not.toMatch(NOTE_BYTES);
    }
  });

  test.each([
    [
      'a list item',
      '- one\n- [x] hidden note\n  - below',
      'listItem',
      '- [x] hidden note\n  - below\n',
    ],
    [
      'a callout',
      'one\n\n<Callout type="note">\n\nhidden note\n\n</Callout>',
      'jsxComponent',
      '<Callout type="note">\n\nhidden note\n\n</Callout>\n',
    ],
    ['a picture', 'one\n\n![hidden note](./x.jpg)', 'jsxComponent', '![hidden note](./x.jpg)\n'],
    ['a page link', 'one [[hidden note]]', 'wikiLink', '[[hidden note]]\n'],
  ])(
    '%s taken on its own out of a note block reaches other apps in no format and comes back whole when pasted here',
    async (_what, inside, type, piece) => {
      const editor = await mountClipboardEditor(`%%\n\n${inside}\n\n%%`);
      select(editor, NodeSelection.create(editor.state.doc, lastPositionOf(editor, type)));

      const dragged = drag(editor);
      const copied = take(editor);
      const cut = take(editor, 'cut');

      for (const format of PUBLIC_FORMATS) {
        expect(dragged.getData(format).trim(), `dragged ${format}`).toBe('');
        expect(copied.getData(format), `copied ${format}`).toBe('');
        expect(cut.getData(format), `cut ${format}`).toBe('');
      }
      expect(markdown.serialize(editor.getJSON())).not.toContain('hidden note');
      for (const clipboard of [copied, cut])
        expect(await pasteInto('', clipboard, () => {})).toBe(piece);
    },
  );

  test('a list item cut out of a note block arrives as its words in code and when pasted as plain text', async () => {
    const editor = await mountClipboardEditor('%%\n\n- one\n- hidden note\n\n%%');
    select(editor, NodeSelection.create(editor.state.doc, lastPositionOf(editor, 'listItem')));
    const cut = take(editor, 'cut');
    const placeBefore = (word: string) => (target: Editor) =>
      target.commands.setTextSelection(textPosition(target, word));

    expect(await pasteInto('```\nlet a;\n```', cut, placeBefore('let'))).toBe(
      '```\nhidden notelet a;\n```\n',
    );
    await userEvent.keyboard('{Shift>}');
    const line = await pasteInto('some text', cut, placeBefore('text'));
    await userEvent.keyboard('{/Shift}');
    expect(line).toBe('some hidden notetext\n');
  });

  test.each([
    [
      'a note block',
      '%%\n\n![hidden note](./x.svg)\n\nend\n\n%%',
      PUBLIC_FORMATS.map((format) => [format, '']),
      'first\n\n%%\n\nend\n\n%%\n\nlast\n\n![hidden note](./x.svg)\n',
    ],
    [
      'a note in a sentence',
      'see %%this ![hidden note](./x.svg) here%%',
      [],
      'first\n\nsee %%this  here%%\n\nlast%%![hidden note](./x.svg)%%\n',
    ],
  ])(
    'a picture dragged out of %s with the mouse moves on the page and offers other apps no words, address or file',
    async (_where, source, left, page) => {
      const { editor, picture } = await mountWithPicture(`first\n\n${source}\n\nlast`);
      const offered = await offeredWhenDraggedTo('last', picture);

      expect(offered).toEqual(left);
      expect(markdown.serialize(editor.getJSON())).toBe(page);
    },
  );

  test('a picture dragged out of a page beside a note still offers its file and address', async () => {
    const { picture } = await mountWithPicture(
      '%%\n\nnote\n\n%%\n\n![hidden note](./x.svg)\n\nlast',
    );

    const offered = new Map(await offeredWhenDraggedTo('last', picture));

    expect([...offered.keys()]).toEqual(['Files', ...PUBLIC_FORMATS].sort());
    expect(offered.get('text/plain')).toBe('![hidden note](./x.svg)');
  });

  test('table cells taken out of a note block reach other apps in no format and come back when pasted here', async () => {
    const editor = await mountClipboardEditor(
      '%%\n\n| hidden | two |\n| --- | --- |\n| three | note |\n\n%%',
    );
    const from = editor.state.doc.resolve(textPosition(editor, 'hidden')).before(-1);
    const to = editor.state.doc.resolve(textPosition(editor, 'note')).before(-1);
    select(editor, CellSelection.create(editor.state.doc, from, to));

    const dragged = drag(editor);
    const clipboard = take(editor);

    for (const format of PUBLIC_FORMATS) {
      expect(dragged.getData(format).trim(), `dragged ${format}`).toBe('');
      expect(clipboard.getData(format), format).toBe('');
    }
    expect(clipboard.getData(OK_INTERNAL_TEXT_MIME)).toBe('hidden\ttwo\nthree\tnote');
    expect(await pasteInto('', clipboard, () => {})).toBe(
      '| hidden | two |\n| --- | --- |\n| three | note |\n',
    );
  });

  test('words pasted into the note block they came from go into its line, and so does what is typed next', async () => {
    const editor = await mountClipboardEditor('%%\n\nfirst\n\nhidden note\n\n%%\n\nvisible');
    selectSpan(editor, 'hidden note', 'hidden note');
    const clipboard = take(editor);

    editor.commands.setTextSelection(textPosition(editor, 'first') + 'first'.length);
    dispatchClipboardEvent(editor, 'paste', clipboard);
    editor.view.dispatch(editor.state.tr.insertText('!'));

    expect(markdown.serialize(editor.getJSON())).toBe(
      '%%\n\nfirsthidden note!\n\nhidden note\n\n%%\n\nvisible\n',
    );
  });

  test('two note blocks pasted into a third become part of it', async () => {
    const source = await mountClipboardEditor('%%\n\none\n\n%%\n\n%%\n\ntwo\n\n%%');
    source.commands.selectAll();

    const pasted = await pasteInto('%%\n\nfirst\n\nlast\n\n%%\n\nvisible', take(source), (editor) =>
      editor.commands.setTextSelection(textPosition(editor, 'first') + 'first'.length),
    );

    expect(pasted).toBe('%%\n\nfirst\n\none\n\ntwo\n\nlast\n\n%%\n\nvisible\n');
  });

  test('part of a quote keeps it in the private format without the quote mark', async () => {
    const editor = await mountClipboardEditor('> Quoted %%hidden note%% text tail');
    selectSpan(editor, 'oted ', ' text');

    const clipboard = take(editor);

    expect(clipboard.getData(PRIVATE_FORMAT)).toBe('oted %%hidden note%% text');
    expect(clipboard.getData('text/plain')).toBe('oted  text');
  });
});

describe('words put into a private note from a page', () => {
  const NOTE = 'Price. %%ask Ana about it%% end.';

  test('stay in it when they were copied on another page', async () => {
    const source = await mountClipboardEditor('new *words* here');
    selectSpan(source, 'words', 'words');

    const pasted = await pasteInto(NOTE, take(source), (target) => {
      target.commands.setTextSelection(textPosition(target, 'about'));
    });

    expect(pasted).toBe('Price. %%ask Ana *words*about it%% end.\n');
  });

  test.each([
    [
      'words',
      ['new', 'new'],
      'Some **new** words.',
      `Some  words.\n\nPrice. %%ask Ana **new**about it%% end.\n`,
    ],
    [
      'lines with code between them, which cannot stand in it and stay where they are,',
      ['Some', 'words'],
      'Some\n\n```\nnew\n```\n\nwords.',
      `Some\n\n\`\`\`\nnew\n\`\`\`\n\nwords.\n\n${NOTE}\n`,
    ],
  ])('%s dragged there leave nothing visible in it', async (_what, [first, last], above, page) => {
    layOutEveryBlock();
    const editor = await mountClipboardEditor(`${above}\n\n${NOTE}`);
    selectSpan(editor, first, last);
    const dataTransfer = new DataTransfer();
    const drag = (type: string, at: number) => {
      const { left, top, bottom } = editor.view.coordsAtPos(at);
      const point = { clientX: left, clientY: (top + bottom) / 2 };
      editor.view.dom.dispatchEvent(
        new DragEvent(type, { ...point, bubbles: true, cancelable: true, dataTransfer }),
      );
    };

    drag('dragstart', textPosition(editor, first) + 1);
    drag('drop', textPosition(editor, 'about'));

    expect(markdown.serialize(editor.getJSON())).toBe(page);
  });
});

test('a picture block dropped onto a line with a private note moves behind the line', async () => {
  const line = 'This line has a private note %%ask Ana%%';
  const { editor, picture } = await mountWithPicture(`![hidden note](./x.svg)\n\n${line}`);

  await picture.dropTo(browserPage.getByText('ask Ana'));

  expect(markdown.serialize(editor.getJSON())).toBe(`${line}\n\n![hidden note](./x.svg)\n`);
});

describe('comment markers on copied words', () => {
  const THREAD_ID = 'thread-zigzag';
  const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et073';

  async function markedPage(source: string, words: string[]) {
    const editor = await mountClipboardEditor(source);
    listedThreads.value = words.map((word, index) => {
      const id = `${THREAD_ID}-${index}`;
      selectSpan(editor, word, word);
      setCommentThreadMark(id)(editor.state, editor.view.dispatch);
      return {
        ...documentThread(DOC_ID, id),
        target: { kind: 'text' as const, quote: word, prefix: null, suffix: null },
      };
    });
    renderWithI18n(<V1CommentAnchorLayer editor={editor} docId={DOC_ID} />);
    await expect
      .poll(() => editor.view.dom.querySelectorAll('[data-comment-thread]').length)
      .toBe(words.length);
    return editor;
  }

  function markedWords(editor: Editor) {
    const { doc } = editor.state;
    return findCommentThreadRanges(doc).map(({ threadId, from, to }) => [
      threadId,
      doc.textBetween(from, to),
    ]);
  }

  test.each(['status', ' now'])(
    'a comment on "%s" leaves the command before " now" ready to run',
    async (commented) => {
      const editor = await markedPage('Run `git status` now.', [commented]);
      const end = textPosition(editor, ' now') + 1;
      select(editor, TextSelection.create(editor.state.doc, textPosition(editor, 'git'), end));
      expect(take(editor).getData('text/plain')).toBe('git status');
    },
  );

  test('a comment on a command leaves its characters alone on the clipboard', async () => {
    const editor = await markedPage('Run cp "\\$SRC" "\\$DST" now.', ['SRC']);
    selectSpan(editor, 'cp', 'DST"');
    expect(take(editor).getData('text/plain')).toBe('cp "$SRC" "$DST"');
  });

  test.each([
    ['a paragraph', 'Pack spare socks.', 'Pack spare socks.'],
    ['code', '```\nPack spare socks.\n```', 'socks'],
    ['one word', 'Pack spare socks.', 'socks'],
    ['a list item', '- Pack spare socks.', 'socks'],
    ['formatted words', 'Pack **spare** socks.', 'socks'],
  ])('moves a comment on %s, and a second paste adds none', async (_what, source, word) => {
    const editor = await markedPage(`${source}\n\nLast.`, [word]);
    const start = editor.state.doc.resolve(textPosition(editor, 'Pack'));
    select(editor, new TextSelection(start, editor.state.doc.resolve(start.end())));
    const cut = take(editor, 'cut');
    editor.commands.setTextSelection(textPosition(editor, 'Last.') + 5);
    dispatchClipboardEvent(editor, 'paste', cut);
    const first = findCommentThreadRanges(editor.state.doc);
    dispatchClipboardEvent(editor, 'paste', cut);
    expect(editor.state.doc.textContent.split(word)).toHaveLength(3);
    expect(findCommentThreadRanges(editor.state.doc)).toEqual(first);
    expect(markedWords(editor)).toEqual([[`${THREAD_ID}-0`, word]]);
  });

  test.each([
    { word: 'spare', breaksBefore: 0, breaksAfter: 1 },
    { word: 'socks', breaksBefore: 1, breaksAfter: 0 },
  ])('moves a comment on $word and the line break beside it', async (marked) => {
    const { word, breaksBefore, breaksAfter } = marked;
    const editor = await markedPage('Pack spare\\\nsocks.\n\nLast.', [word]);
    const at = textPosition(editor, word);
    const from = at - breaksBefore;
    const to = at + word.length + breaksAfter;
    select(editor, TextSelection.create(editor.state.doc, from, to));
    setCommentThreadMark(`${THREAD_ID}-0`)(editor.state, editor.view.dispatch);
    selectSpan(editor, 'Pack', 'socks');
    const cut = take(editor, 'cut');
    editor.commands.setTextSelection(textPosition(editor, 'Last.') + 5);
    dispatchClipboardEvent(editor, 'paste', cut);
    expect(markedWords(editor)).toEqual([[`${THREAD_ID}-0`, word]]);
  });

  test('the comment goes along once more when the words are taken back and pasted elsewhere', async () => {
    const editor = await markedPage('take coral here\n\nlast', ['coral']);
    selectSpan(editor, 'coral', 'coral');
    const cut = take(editor, 'cut');
    editor.commands.setTextSelection(1);
    dispatchClipboardEvent(editor, 'paste', cut);
    selectSpan(editor, 'coral', 'coral');
    editor.commands.deleteSelection();
    expect(markedWords(editor)).toEqual([]);
    editor.commands.setTextSelection(textPosition(editor, 'last'));
    dispatchClipboardEvent(editor, 'paste', cut);
    expect(markedWords(editor)).toEqual([[`${THREAD_ID}-0`, 'coral']]);
    expect(editor.state.doc.lastChild?.textContent).toBe('corallast');
  });

  test('a copy of the same words with a different clipboard name is not the cut', async () => {
    const editor = await markedPage('keep coral here', ['coral']);
    selectSpan(editor, 'coral', 'coral');
    const cut = take(editor, 'cut');
    const html = cut.getData('text/html');
    expect(html).toMatch(OWN_NAME);
    cut.setData('text/html', html.replace(OWN_NAME, ' data-ok-copy="another"'));
    dispatchClipboardEvent(editor, 'paste', cut);
    expect(editor.state.doc.textContent).toContain('coral');
    expect(markedWords(editor)).toEqual([]);
  });

  test('a later copy of the same word replaces the cut', async () => {
    const editor = await markedPage('ruby and ruby', ['ruby']);
    selectSpan(editor, 'ruby', 'ruby');
    const cut = take(editor, 'cut');
    selectSpan(editor, 'ruby', 'ruby');
    const copy = take(editor);
    editor.commands.setTextSelection(1);
    dispatchClipboardEvent(editor, 'paste', copy);
    dispatchClipboardEvent(editor, 'paste', cut);
    expect(editor.state.doc.textContent.split('ruby')).toHaveLength(4);
    expect(markedWords(editor)).toEqual([]);
  });

  test('a failed refresh leaves the paste alone even with an older copy of the thread', async () => {
    const editor = await markedPage('keep violet here', ['violet']);
    selectSpan(editor, 'violet', 'violet');
    const cut = take(editor, 'cut');
    vi.mocked(listCommentThreads).mockResolvedValueOnce({
      ok: false,
      reason: 'unavailable',
      status: 503,
      source: 'api',
    });
    await refreshCommentThreads(currentCommentsScope(DOC_ID));
    editor.commands.setTextSelection(1);
    dispatchClipboardEvent(editor, 'paste', cut);
    expect(editor.state.doc.textContent).toContain('violet');
    expect(markedWords(editor)).toEqual([]);
  });

  test('only the still open, unplaced comment follows the cut', async () => {
    const editor = await markedPage('oak elm ash fir\n\ncedar', ['oak', 'elm', 'ash', 'fir']);
    selectSpan(editor, 'oak', 'fir');
    const cut = take(editor, 'cut');
    const [oak, elm, ash] = listedThreads.value;
    listedThreads.value = [oak, { ...elm, status: 'resolved' }, ash];
    await refreshCommentThreads(currentCommentsScope(DOC_ID));
    selectSpan(editor, 'cedar', 'cedar');
    setCommentThreadMark(`${THREAD_ID}-2`)(editor.state, editor.view.dispatch);
    editor.commands.setTextSelection(textPosition(editor, 'cedar') + 5);
    dispatchClipboardEvent(editor, 'paste', cut);
    expect(markedWords(editor)).toEqual([
      [`${THREAD_ID}-2`, 'cedar'],
      [`${THREAD_ID}-0`, 'oak'],
    ]);
  });

  test('a cut word can return to its page after being pasted on another page', async () => {
    const editor = await markedPage('take coral here', ['coral']);
    selectSpan(editor, 'coral', 'coral');
    const cut = take(editor, 'cut');
    const other = await mountClipboardEditor('elsewhere');
    renderWithI18n(<V1CommentAnchorLayer editor={other} docId="another-page" />);
    await expect
      .poll(() => getCommentsSnapshot(currentCommentsScope('another-page')).status)
      .toBe('ready');
    dispatchClipboardEvent(other, 'paste', cut);
    expect(other.state.doc.textContent).toContain('coral');
    expect(markedWords(other)).toEqual([]);
    editor.commands.setTextSelection(1);
    dispatchClipboardEvent(editor, 'paste', cut);
    expect(markedWords(editor)).toEqual([[`${THREAD_ID}-0`, 'coral']]);
  });

  test('moves two comments in a table cell, and keeps them when the same cell is pasted again', async () => {
    const editor = await markedPage('| a | b |\n| --- | --- |\n| red and blue | green |', [
      'red',
      'blue',
    ]);
    const cell = editor.state.doc.resolve(textPosition(editor, 'red')).before(-1);
    select(editor, CellSelection.create(editor.state.doc, cell));
    const cut = take(editor, 'cut');
    editor.commands.setTextSelection(textPosition(editor, 'green'));
    for (const paste of ['first', 'second']) {
      dispatchClipboardEvent(editor, 'paste', cut);
      expect(markedWords(editor), paste).toEqual([
        [`${THREAD_ID}-0`, 'red'],
        [`${THREAD_ID}-1`, 'blue'],
      ]);
    }
    expect(editor.state.doc.textContent).toBe('abred and blue');
  });

  test('moves the comments of two rows that are pasted past the last one', async () => {
    const editor = await markedPage('| a |\n| --- |\n| red |\n| blue |\n| last |', ['red', 'blue']);
    const { doc } = editor.state;
    const cellOf = (word: string) => doc.resolve(textPosition(editor, word)).before(-1);
    select(editor, CellSelection.create(doc, cellOf('red'), cellOf('blue')));
    const cut = take(editor, 'cut');
    editor.commands.setTextSelection(textPosition(editor, 'last'));
    dispatchClipboardEvent(editor, 'paste', cut);
    expect(markedWords(editor)).toEqual([
      [`${THREAD_ID}-0`, 'red'],
      [`${THREAD_ID}-1`, 'blue'],
    ]);
  });

  test.each(
    EVERY_WAY.flatMap(([way, selectEverything]) =>
      (['copy', 'cut'] as const).map((kind) => ({ kind, way, selectEverything })),
    ),
  )('stay out of every format of a $kind made with $way', async ({ kind, selectEverything }) => {
    const editor = await mountClipboardEditor(
      'Before the commented words and %%hidden note%% after.',
    );
    selectSpan(editor, 'commented words', 'commented words');
    expect(setCommentThreadMark(THREAD_ID)(editor.state, editor.view.dispatch)).toBe(true);
    listedThreads.value = [
      {
        ...documentThread(DOC_ID, THREAD_ID),
        target: { kind: 'text', quote: 'commented words', prefix: null, suffix: null },
      },
    ];
    renderWithI18n(<V1CommentAnchorLayer editor={editor} docId={DOC_ID} />);
    await expect
      .poll(() => editor.view.dom.querySelector(`[data-comment-thread="${THREAD_ID}"]`))
      .not.toBeNull();
    selectEverything(editor);

    const clipboard = take(editor, kind);

    expect(formats(clipboard)).toEqual([PRIVATE_FORMAT, ...PUBLIC_FORMATS]);
    for (const format of formats(clipboard)) {
      expect(clipboard.getData(format), format).toContain('commented words');
      expect(clipboard.getData(format), format).not.toMatch(
        /zigzag|thread|data-comment|ok-comment-hue|background-color: (?!transparent)/i,
      );
    }
  });
});

describe('a word or two copied out of a block', () => {
  test.each([
    {
      block: 'a heading',
      source: '# run command now',
      span: ['command', 'command'],
      wrapper: 'h1',
      pasted: 'target commandparagraph here\n',
    },
    {
      block: 'a quote',
      source: '> alpha here\n>\n> beta there',
      span: ['alpha', 'beta'],
      wrapper: 'blockquote',
      pasted: 'target alpha here\n\nbetaparagraph here\n',
    },
    {
      block: 'a table cell',
      source: '| run command now |\n| --- |',
      span: ['command', 'command'],
      wrapper: 'table',
      pasted: 'target commandparagraph here\n',
    },
  ] as const)(
    'leaves $block behind, in the rich format and when pasted into a sentence',
    async ({ source, span, wrapper, pasted }) => {
      const editor = await mountClipboardEditor(source);
      expect(editor.view.dom.querySelector(wrapper)).not.toBeNull();
      selectSpan(editor, span[0], span[1]);

      const clipboard = take(editor);

      const page = pageOf(clipboard);
      expect(page.querySelector(wrapper)).toBeNull();
      expect(page.querySelector('[data-pm-slice]')).not.toBeNull();
      expect(
        await pasteInto('target paragraph here', clipboard, (target) => {
          target.commands.setTextSelection(textPosition(target, 'paragraph'));
        }),
      ).toBe(pasted);
    },
  );
});

test('an image dragged while code is selected is written as the image in both formats', async () => {
  const editor = await mountClipboardEditor('```\ncode\n```\n\n![a](./x.jpg)');
  selectSpan(editor, 'code', 'code');

  const { doc } = editor.state;
  const dragged = drag(editor, NodeSelection.create(doc, doc.child(0).nodeSize));

  expect(dragged.getData('text/plain')).toBe('![a](./x.jpg)\n');
  const page = pageOf(dragged);
  expect(page.querySelector('img')?.alt).toBe('a');
  expect(page.textContent).toBe('');
});

test('an image dragged while the caret is in a hidden note is written as the image in both formats', async () => {
  const editor = await mountClipboardEditor(
    '%%\n\nhidden note\n\n%%\n\n![a](ftp://files.example/x.jpg)',
  );
  editor.commands.setTextSelection(textPosition(editor, 'hidden note'));

  const { doc } = editor.state;
  const dragged = drag(editor, NodeSelection.create(doc, doc.child(0).nodeSize));

  expect(dragged.getData('text/plain')).toBe('![a](ftp://files.example/x.jpg)\n');
  expect(pageOf(dragged).querySelector('img')?.alt).toBe('a');
});

test('a formula copied on its own comes back as a formula', async () => {
  const source = '$$\nx^2\n$$\n';
  const editor = await mountClipboardEditor(source);
  editor.commands.selectAll();

  expect(await pasteInto('', take(editor), () => {})).toBe(source);
});

describe('lines copied out of a code block', () => {
  const CODE = '# install {all}\n  - run: *.log';
  const FENCE = `\`\`\`sh\n  set -e\n${CODE}\n\`\`\``;

  async function takeCode(source: string, kind: 'copy' | 'cut' = 'copy') {
    const editor = await mountClipboardEditor(source);
    selectSpan(editor, '# install', '*.log');
    return { editor, clipboard: take(editor, kind) };
  }

  test.each([
    ['copy', `  set -e\n${CODE}`],
    ['cut', '  set -e\n'],
  ] as const)('are code with every space and line end after a %s', async (kind, left) => {
    const { editor, clipboard } = await takeCode(FENCE, kind);

    const page = pageOf(clipboard);
    expect(page.querySelector('pre > code')?.textContent).toBe(CODE);
    expect(page.textContent).toBe(CODE);
    expect(clipboard.getData('text/plain')).toBe(CODE);
    expect(editor.state.doc.textContent).toBe(left);
  });

  test.each([
    [
      'a sentence',
      'target paragraph here',
      'paragraph',
      'paragraph',
      `target ${CODE}paragraph here`,
    ],
    [
      'the start of a sentence',
      'target paragraph here',
      'target',
      'paragraph',
      `${CODE}target paragraph here`,
    ],
    [
      'the start of a sentence with bold words',
      '**target** paragraph here',
      'target',
      'paragraph',
      `${CODE}target paragraph here`,
    ],
    ['a code block', '```\nold\n```', 'old', 'codeBlock', `${CODE}old`],
  ])(
    'stay the same characters when pasted into %s',
    async (_where, source, before, block, text) => {
      const { clipboard } = await takeCode(FENCE);

      const target = await mountClipboardEditor(source);
      target.view.focus();
      target.commands.setTextSelection(textPosition(target, before));
      dispatchClipboardEvent(target, 'paste', clipboard);

      expect(target.state.doc.children.map(({ type }) => type.name)).toEqual([block]);
      expect(target.state.doc.textContent).toBe(text);
    },
  );

  test.each([
    ['a heading', '## Title', '## # install {all}<br />  - run: \\*.logTitle\n'],
    [
      'a table cell',
      '| Title |\n| --- |',
      '| # install {all}<br />  - run: \\*.logTitle |\n| --- |\n',
    ],
  ])('stay in %s, also once the page is saved', async (_where, source, saved) => {
    const { clipboard } = await takeCode(FENCE);
    const target = await mountClipboardEditor(source);
    target.view.focus();
    target.commands.setTextSelection(textPosition(target, 'Title'));
    dispatchClipboardEvent(target, 'paste', clipboard);

    const written = markdown.serialize(target.getJSON());
    expect(written).toBe(saved);
    const reopened = await mountClipboardEditor(written);
    const linesOf = ({ state }: Editor) =>
      state.doc.textBetween(0, state.doc.content.size, '|', '\n');
    expect(linesOf(reopened)).toBe(linesOf(target));
    expect(reopened.state.doc.childCount).toBe(1);
  });

  test.each([
    ['the page itself', FENCE, true],
    ['a list', `- step\n\n${FENCE.replace(/^/gm, '  ')}`, true],
    ['a list on a read-only page', `- step\n\n${FENCE.replace(/^/gm, '  ')}`, false],
    ['a quote', FENCE.replace(/^/gm, '> '), true],
    ['a callout', `<Callout type="note">\n\n${FENCE}\n\n</Callout>`, true],
  ])(
    'out of %s are a code block of their own on an empty line',
    async (_where, source, editable) => {
      const { editor } = await takeCode(source);
      editor.setEditable(editable);

      const pasted = await pasteInto('', take(editor), () => {});

      expect(pasted).toBe(`\`\`\`sh\n${CODE}\n\`\`\`\n`);
    },
  );
});

describe('a component in a marked part of a page', () => {
  const FIRST = 'Read this first.';
  const LAST = 'Then go on.';
  const between = (body: string) => `${FIRST}\n\n${body}\n\n${LAST}\n`;

  async function takePart(source: string, from: string, to: string, editable = true) {
    const editor = await mountClipboardEditor(source);
    editor.setEditable(editable);
    selectSpan(editor, from, to);
    return take(editor);
  }

  test.each(getRegisteredDescriptors().filter(({ surface }) => surface === 'canonical'))(
    '$name brings its words to another app',
    async ({ name, props, hasChildren }) => {
      const isShown = (prop: (typeof props)[number]) =>
        prop.type === 'string' &&
        (hasChildren ? prop.shownAsText || prop.name === 'label' : prop.required);
      const words = Object.fromEntries(
        props.filter(isShown).map(({ name }) => [name, `${location.origin}/kumquat-${name}`]),
      );
      const editor = await mountClipboardEditor(`${FIRST}\n\n${LAST}\n`);
      const inserted = createChildNode(name);
      const body = { type: 'paragraph', content: [{ type: 'text', text: 'kumquat-body' }] };
      editor.commands.insertContentAt(FIRST.length + 2, {
        ...inserted,
        attrs: { ...(inserted.attrs as object), props: words },
        ...(hasChildren && { content: [body] }),
      });
      selectSpan(editor, 'this', 'go');

      const html = take(editor).getData('text/html');

      const expected = [...Object.values(words), ...(hasChildren ? ['kumquat-body'] : [])];
      expect(expected).not.toEqual([]);
      expect(expected.filter((word) => !html.includes(word))).toEqual([]);
    },
  );

  test.each([
    [
      'a callout, with its formatting',
      '<Callout type="warning" title="Ice">\n\nDrive **slowly**.\n\n- one\n- two\n\n</Callout>',
      '<p><strong>Ice</strong></p><p>Drive <strong>slowly</strong>.</p><ul><li>one</li><li>two</li></ul>',
    ],
    [
      'tabs, each under its label if it has one',
      '<Tabs>\n<Tab label="Ice">\n\none\n\n</Tab>\n<Tab label="">\n\ntwo\n\n</Tab>\n</Tabs>',
      '<p><strong>Ice</strong></p><p>one</p><p>two</p>',
    ],
    [
      'an accordion in a callout',
      '<Callout title="Ice">\n\none\n\n<Accordion title="Snow" description="Winter">\n\ntwo\n\n</Accordion>\n\n</Callout>',
      '<p><strong>Ice</strong></p><p>one</p><p><strong>Snow</strong></p><p>Winter</p><p>two</p>',
    ],
    [
      'an accordion in an alert',
      '> [!NOTE]\n> one\n>\n> <Accordion title="Snow">\n>\n> two\n>\n> </Accordion>',
      '<blockquote><p>[!NOTE]<br>one</p><p><strong>Snow</strong></p><p>two</p></blockquote>',
    ],
    [
      'a callout in a list',
      '- one\n\n  <Callout title="Ice">\n\n  two\n\n  </Callout>',
      '<ul><li><p>one</p><p><strong>Ice</strong></p><p>two</p></li></ul>',
    ],
    ['an aligned block, without its tags', '<div align="center">\n\none\n\n</div>', '<p>one</p>'],
  ])('%s arrives as its words', async (_what, component, arrives) => {
    const clipboard = await takePart(between(component), FIRST, LAST);

    const page = pageOf(clipboard);
    const first = page.querySelector('[data-pm-slice]');
    for (const ours of ['data-pm-slice', COPY_NAME_ATTRIBUTE]) first?.removeAttribute(ours);
    expect(page.innerHTML.replace(/\n/g, '')).toBe(`<p>${FIRST}</p>${arrives}<p>${LAST}</p>`);
  });

  const NESTED =
    '<Callout title="Ice">\n\nalpha beta\n\n<Accordion title="Snow">\n\ngamma delta\n\n</Accordion>\n\n</Callout>';

  test.each([
    ['ends inside it', 'first', 'alpha', true, ['first.', 'Ice', 'alpha']],
    ['begins inside it', 'beta', 'go', true, ['beta', 'Snow', 'gamma delta', 'Then go']],
    ['begins inside one in it', 'delta', 'go', true, ['delta', 'Then go']],
    ['stays inside it', 'beta', 'gamma', true, ['beta', 'Snow', 'gamma']],
    ['stays inside it on a read-only page', 'beta', 'gamma', false, ['beta', 'Snow', 'gamma']],
  ])(
    'brings only what was marked when the selection %s',
    async (_where, from, to, editable, lines) => {
      const clipboard = await takePart(between(NESTED), from, to, editable);

      expect(linesWithoutOurStyles(clipboard)).toEqual(lines);
    },
  );

  const ALERT =
    '> [!NOTE] Ice\n> alpha beta\n>\n> gamma\n>\n> <Accordion title="Snow">\n>\n> delta\n>\n> </Accordion>';

  test.each([
    [
      'ends',
      'first',
      'alpha',
      ['first.', '[!NOTE] Ice', 'alpha'],
      'first.\n\n> [!NOTE] Ice\n> alpha\n',
    ],
    ['begins', 'gamma', 'go', ['gamma', 'Snow', 'delta', 'Then go'], 'gamma\n'],
  ])(
    'brings only the marked part of an alert when the selection %s inside it',
    async (_how, from, to, lines, text) => {
      const clipboard = await takePart(between(ALERT), from, to);

      expect(linesWithoutOurStyles(clipboard)).toEqual(lines);
      expect(clipboard.getData('text/plain')).toContain(text);
      expect(clipboard.getData('text/plain')).not.toContain('beta');
    },
  );

  test.each([
    ['a %% note', 'one %%hidden note%% two', ['one two']],
    ['an HTML comment', 'one <!-- hidden note --> two', ['one two']],
    ['a %% block', 'one\n\n%%\n\nhidden note\n\n%%\n\ntwo', ['one', 'two']],
  ])('keeps %s in it out of another app', async (_what, body, lines) => {
    const component = `<Callout title="Ice">\n\n${body}\n\n</Callout>`;

    const clipboard = await takePart(between(component), FIRST, LAST);

    expect(clipboard.getData('text/html')).not.toMatch(NOTE_BYTES);
    expect(linesWithoutOurStyles(clipboard)).toEqual([FIRST, 'Ice', ...lines, LAST]);
  });

  test.each(['%%hidden note%%', '<!-- hidden note -->'])(
    'keeps %s in it out of the plain text',
    async (note) => {
      const component = `<Callout title="Ice">\n\none ${note} two\n\n</Callout>`;

      const clipboard = await takePart(between(component), FIRST, LAST);

      expect(clipboard.getData('text/plain')).toContain('one  two');
      expect(clipboard.getData('text/plain')).not.toMatch(NOTE_BYTES);
    },
  );
});

test('an English list and quote take the direction of the mail they are pasted into', async () => {
  const editor = await mountClipboardEditor('- Beans\n- [ ] Peas\n\n> Harvest');
  editor.commands.selectAll();
  const mail = mailOf(take(editor));
  expect(
    [...mail.querySelectorAll('li, blockquote')].map((element) => element.getAttribute('dir')),
  ).toEqual([null, null, null]);
});

test('a nested English item stays on the left when pasted below a Hebrew item', async () => {
  const editor = await mountClipboardEditor('- שלום\n  - Hello');
  editor.commands.selectAll();
  const mail = mailOf(take(editor));
  expect([...mail.querySelectorAll('li')].map((item) => getComputedStyle(item).direction)).toEqual([
    'rtl',
    'ltr',
  ]);
});
