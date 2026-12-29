import { CellSelection } from '@tiptap/pm/tables';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useRef, useState } from 'react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { SelectionPopover } from '@/comments/SelectionPopover';
import { PageListProvider } from '@/components/PageListContext';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { withEmptyFileList } from '../../tests/browser/editor-files.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { publishAskComposerHeight } from './ask-composer-inset';
import { BubbleMenuBar } from './bubble-menu/BubbleMenuBar';
import { placedByTiptap } from './bubble-menu/placed-by-tiptap.test-helper';
import { DOCUMENT_SCROLL_HOST_CLASS } from './document-scrollports';
import { sharedExtensions } from './extensions/shared';
import { getSharedMarkdownManager } from './utils/md-singleton';

withEmptyFileList();

const PANE_TOP = 120;
const PANE_LEFT = 160;
const ASK_BAR = 60;
const NARROW = 240;
const ROOMY = 640;

const LINES = Array.from(
  { length: 40 },
  (_, index) => `Line ${index + 10} of the page, which goes on for a few more words.`,
).join('\n\n');

afterEach(() => {
  publishAskComposerHeight(null);
});

function CommentBox({ editor }: { editor: Editor }) {
  const [{ from, to }] = useState(editor.state.selection);
  return (
    <SelectionPopover
      editor={editor}
      span={{ from, to }}
      boxRef={useRef(null)}
      inputRef={useRef(null)}
      onEscape={() => {}}
      onPressAway={() => {}}
      className="w-88"
      aria-label="Add a comment"
      data-testid="comment-composer"
    >
      <textarea aria-label="Comment" />
    </SelectionPopover>
  );
}

function Page({ width, onEditor }: { width: number; onEditor: (editor: Editor) => void }) {
  const [mounted, setMounted] = useState<Editor | null>(null);
  const [commenting, setCommenting] = useState(false);
  const editor = useEditor({
    extensions: sharedExtensions,
    content: getSharedMarkdownManager().parse(LINES),
    onCreate: ({ editor }) => {
      onEditor(editor);
      setMounted(editor);
    },
  });
  return (
    <CollaborationSessionContext value={null}>
      <PageListProvider enabled={false}>
        <button type="button" onClick={() => setCommenting(true)}>
          Comment
        </button>
        <div
          className={DOCUMENT_SCROLL_HOST_CLASS}
          style={{
            position: 'fixed',
            top: PANE_TOP,
            left: PANE_LEFT,
            width,
            height: 420,
            overflow: 'auto',
          }}
        >
          <EditorContent editor={editor} />
        </div>
        {mounted && <BubbleMenuBar editor={mounted} />}
        {mounted && commenting && <CommentBox editor={mounted} />}
      </PageListProvider>
    </CollaborationSessionContext>
  );
}

async function openPage(width: number): Promise<Editor> {
  await page.viewport(1000, 800);
  publishAskComposerHeight(ASK_BAR);
  const ready = Promise.withResolvers<Editor>();
  renderWithI18n(<Page width={width} onEditor={ready.resolve} />);
  return ready.promise;
}

function pane(): HTMLElement {
  return (
    document.querySelector<HTMLElement>(`.${DOCUMENT_SCROLL_HOST_CLASS}`) ??
    expect.unreachable('no pane')
  );
}

function visiblePart() {
  const { top, right, bottom, left } = pane().getBoundingClientRect();
  return { top, right, bottom: bottom - ASK_BAR, left };
}

function positionOf(editor: Editor, line: number): number {
  let position = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent.startsWith(`Line ${line} `)) position = pos + 1;
  });
  if (position === -1) throw new Error(`Line ${line} is not in the page`);
  return position;
}

async function painted(): Promise<void> {
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
}

async function scrollSoThat(editor: Editor, position: number, top: number): Promise<void> {
  const scrolled = Promise.withResolvers<Event>();
  pane().addEventListener('scroll', scrolled.resolve, { once: true });
  pane().scrollTop += editor.view.coordsAtPos(position).top - top;
  await scrolled.promise;
  await painted();
}

type Box = Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left'>;

function expectInsidePane(box: Box): void {
  const visible = visiblePart();
  const overhang = {
    top: Math.max(0, visible.top - box.top),
    right: Math.max(0, box.right - visible.right),
    bottom: Math.max(0, box.bottom - visible.bottom),
    left: Math.max(0, visible.left - box.left),
  };
  expect(
    Object.entries(overhang).filter(([, pixels]) => pixels > 1),
    `${JSON.stringify(box)} in ${JSON.stringify(visible)}`,
  ).toEqual([]);
}

const toolbar = page.getByTestId('bubble-menu-bar');

function toolbarIsVisible(): boolean {
  return (
    toolbar.query()?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) === true
  );
}

async function selectLines(editor: Editor, first: number, last: number): Promise<void> {
  editor
    .chain()
    .focus()
    .setTextSelection({ from: positionOf(editor, first), to: positionOf(editor, last) + 7 })
    .run();
  await painted();
}

async function toolbarShows(): Promise<void> {
  await expect.poll(toolbarIsVisible).toBe(true);
  await expect.element(toolbar.getByRole('button', { name: 'Ask AI' })).toBeVisible();
  await painted();
}

const PLACES = [
  {
    selection: 'a selection taller than the pane that starts above it',
    width: ROOMY,
    lines: [12, 45],
    show: (editor: Editor) => scrollSoThat(editor, positionOf(editor, 12), PANE_TOP - 40),
  },
  {
    selection: 'a selection taller than the pane that ends just above the Ask AI bar',
    width: ROOMY,
    lines: [12, 45],
    show: (editor: Editor) =>
      scrollSoThat(editor, positionOf(editor, 45), visiblePart().bottom - 30),
  },
  {
    selection: 'a word at the left margin',
    width: ROOMY,
    lines: [25, 25],
    show: (editor: Editor) => scrollSoThat(editor, positionOf(editor, 25), PANE_TOP + 180),
  },
  {
    selection: 'a word in a pane narrower than the toolbar',
    width: NARROW,
    lines: [25, 25],
    show: (editor: Editor) => scrollSoThat(editor, positionOf(editor, 25), PANE_TOP + 240),
  },
] as const;

test.each(PLACES)(
  'the formatting toolbar stays inside the pane for $selection, and does not move when the editor places it again',
  async ({ width, lines: [first, last], show }) => {
    const editor = await openPage(width);
    await selectLines(editor, first, last);
    await show(editor);
    await toolbarShows();

    const placed = toolbar.element().getBoundingClientRect();
    expectInsidePane(placed);

    const again = await placedByTiptap(editor, toolbar);
    expect(Math.abs(again.top - placed.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(again.left - placed.left)).toBeLessThanOrEqual(1);
  },
);

test('the formatting toolbar does not pass under a pointer that rests on the selected words while its rows of buttons come in', async () => {
  const editor = await openPage(NARROW);
  await painted();
  const { left, top } = editor.view.coordsAtPos(positionOf(editor, 14));
  const pointer = browserPoint(left + 12, top + 8);
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pointer });
  const passed: EventTarget[] = [];
  const onMouseOver = ({ target }: MouseEvent) => {
    if (target instanceof Element && toolbar.query()?.contains(target)) passed.push(target);
  };
  document.addEventListener('mouseover', onMouseOver, true);
  onTestFinished(() => document.removeEventListener('mouseover', onMouseOver, true));

  await selectLines(editor, 14, 14);
  await toolbarShows();

  expect(toolbar.element().getBoundingClientRect().height).toBeGreaterThan(60);
  expect(passed).toEqual([]);
});

test('the formatting toolbar hides once its selection has scrolled out of the pane', async () => {
  const editor = await openPage(ROOMY);
  await selectLines(editor, 25, 25);
  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP + 180);
  await toolbarShows();

  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP - 60);

  expect(toolbarIsVisible()).toBe(false);
});

test('the link field stays usable when the selection scrolls out of the pane', async () => {
  const editor = await openPage(ROOMY);
  await selectLines(editor, 25, 25);
  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP + 180);
  await toolbarShows();
  await toolbar.getByRole('button', { name: 'Insert link' }).click();
  const field = page.getByRole('combobox', { name: 'Link URL' });
  await expect.element(field).toHaveFocus();

  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP - 60);

  expect(toolbarIsVisible()).toBe(true);
  expectInsidePane(toolbar.element().getBoundingClientRect());
  expectInsidePane(await placedByTiptap(editor, toolbar));
  await expect.element(field).toHaveFocus();

  await userEvent.keyboard('{Tab}');
  const apply = toolbar.getByRole('button', { name: 'Apply link' });
  await expect.element(apply).toHaveFocus();
  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP - 90);
  expect(toolbarIsVisible()).toBe(true);
  await expect.element(apply).toHaveFocus();
});

test('while an address is typed, only a shorter pane scrolls back to the selection', async () => {
  const editor = await openPage(ROOMY);
  await selectLines(editor, 25, 25);
  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP + 180);
  await toolbarShows();
  await toolbar.getByRole('button', { name: 'Insert link' }).click();
  await expect.element(page.getByRole('combobox', { name: 'Link URL' })).toHaveFocus();
  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP - 60);
  const selectionTop = () => editor.view.coordsAtPos(positionOf(editor, 25)).top;

  pane().style.width = `${ROOMY - 40}px`;
  await painted();
  expect(selectionTop()).toBeLessThan(PANE_TOP);

  pane().style.height = '460px';
  await painted();
  expect(selectionTop()).toBeLessThan(PANE_TOP);

  pane().style.height = '440px';
  await expect.poll(selectionTop).toBeGreaterThanOrEqual(PANE_TOP);
});

test.each([
  ['0.25', '0.08'],
  ['0.08', '0.25'],
])(
  'the formatting toolbar leaves the cells marked from %s to %s free, and does not move when the editor places it again',
  async (first, last) => {
    const editor = await openPage(ROOMY);
    const rows = ['0.25', '0.32', '0.08'].map((value) => `| Probe | ${value} |`).join('\n');
    editor.commands.setContent(
      getSharedMarkdownManager().parse(
        `Before.\n\n${LINES}\n\n| Name | Offset |\n|---|---|\n${rows}`,
      ),
    );
    const cellOf = (value: string) => {
      let cell = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'tableCell' && node.textContent === value) cell = pos;
      });
      return cell;
    };
    await scrollSoThat(editor, cellOf('0.25') + 2, PANE_TOP + 200);

    const { doc, tr } = editor.state;
    editor.view.focus();
    editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cellOf(first), cellOf(last))));
    await toolbarShows();

    const placed = toolbar.element().getBoundingClientRect();
    const { top } = page.getByRole('cell', { name: '0.25' }).element().getBoundingClientRect();
    expect(placed.bottom).toBeLessThanOrEqual(top);

    const again = await placedByTiptap(editor, toolbar);
    expect(Math.abs(again.top - placed.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(again.left - placed.left)).toBeLessThanOrEqual(1);
  },
);

test('the formatting toolbar gets narrower with the pane it is in', async () => {
  const editor = await openPage(ROOMY);
  await selectLines(editor, 25, 25);
  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP + 180);
  await toolbarShows();

  pane().style.width = `${NARROW}px`;

  await expect
    .poll(() => toolbar.element().getBoundingClientRect().right)
    .toBeLessThanOrEqual(visiblePart().right);
});

async function openCommentBox() {
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  const box = page.getByTestId('comment-composer');
  await expect.element(box).toBeVisible();
  await Promise.allSettled(
    box
      .element()
      .getAnimations()
      .map(({ finished }) => finished),
  );
  return box;
}

test.each(PLACES)(
  'the comment box stays inside the pane for $selection',
  async ({ width, lines: [first, last], show }) => {
    const editor = await openPage(width);
    await selectLines(editor, first, last);
    const box = await openCommentBox();

    await show(editor);

    await expect.element(box).toBeVisible();
    expectInsidePane(box.element().getBoundingClientRect());
  },
);

test('the comment box stays on screen when its passage scrolls out of the pane', async () => {
  const editor = await openPage(ROOMY);
  await selectLines(editor, 25, 25);
  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP + 100);
  const box = await openCommentBox();

  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP - 120);

  await expect.element(box).toBeVisible();
  expectInsidePane(box.element().getBoundingClientRect());
});

const PICKERS = [
  { menu: 'slash-command', typed: ' /' },
  { menu: 'wiki-link-suggestion', typed: ' [[A page that is not there yet' },
  { menu: 'document-mention', typed: ' @today' },
  { menu: 'tag-suggestion', typed: ' #a-new-tag' },
] as const;

const picker = (menu: string) =>
  document.querySelector<HTMLElement>(`[data-suggestion-popup="${menu}"]`);

async function openPicker(
  editor: Editor,
  typed: string,
  menu: string,
  after: string,
): Promise<HTMLElement> {
  editor
    .chain()
    .focus()
    .setTextSelection(positionOf(editor, 25) + after.length)
    .run();
  await scrollSoThat(editor, positionOf(editor, 25), PANE_TOP + 180);
  await userEvent.keyboard(typed.replaceAll('[', '[['));
  await expect.element(page.getByRole('option').first()).toBeVisible();
  await painted();
  return picker(menu) ?? expect.unreachable(`no ${menu} menu`);
}

test.each(PICKERS)(
  'the $menu menu, opened mid-line in a small pane, stays inside it with everything it shows, clear of the line being typed',
  async ({ menu, typed }) => {
    const editor = await openPage(NARROW);

    const popup = await openPicker(editor, typed, menu, 'Line 25');

    expectInsidePane(popup.getBoundingClientRect());
    const parts = [...popup.querySelectorAll('*')]
      .map((part) => part.getBoundingClientRect())
      .filter(({ width }) => width > 0);
    const { top, bottom } = popup.getBoundingClientRect();
    expectInsidePane({
      top,
      bottom,
      left: Math.min(...parts.map(({ left }) => left)),
      right: Math.max(...parts.map(({ right }) => right)),
    });
    const option = popup.querySelector('[role="option"]');
    expect(bottom - top).toBeGreaterThan(option?.clientHeight ?? Number.POSITIVE_INFINITY);
    const caret = editor.view.coordsAtPos(editor.state.selection.from);
    expect(bottom <= caret.top || top >= caret.bottom, `${top} to ${bottom}`).toBe(true);
  },
);

test.each([
  { pane: 'roomy', width: ROOMY, shows: true },
  { pane: 'narrow', width: NARROW, shows: false },
])(
  'the slash menu, opened far along a line, stays inside a $pane pane, with its preview beside the list: $shows',
  async ({ width, shows }) => {
    const editor = await openPage(width);

    const popup = await openPicker(
      editor,
      ' /',
      'slash-command',
      'Line 25 of the page, which goes on for a few',
    );

    expectInsidePane(popup.getBoundingClientRect());
    expect(popup.querySelector('.ok-suggestion-preview')?.checkVisibility()).toBe(shows);
  },
);
