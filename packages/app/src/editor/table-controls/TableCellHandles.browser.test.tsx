import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { type Extensions, getSchema } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { PageListProvider } from '@/components/PageListContext';
import {
  advanceTime,
  makeTimeSkippable,
} from '../../../tests/foundation/controlled-time.test-helper';
import { clickWithPointer } from '../../../tests/foundation/native-pointer.test-helper';
import { preferMotion } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BubbleMenuBar } from '../bubble-menu/BubbleMenuBar';
import { createEditorClipboard } from '../clipboard';
import { FrozenTableHeaders } from '../extensions/frozen-table-headers';
import { sharedExtensions } from '../extensions/shared';
import { PageHistory } from '../page-history';
import { undoManagerOf } from '../undo-isolation';
import { TableCellHandles } from './TableCellHandles';
import { buildAxisSelection, selectTableAxis } from './table-axis-selection';

vi.mock('@/lib/brain-listing', async () => {
  const { listingOf } = await import('@/lib/brain-listing.test-helper');
  return { listBrainEntries: vi.fn(async () => listingOf([])) };
});

const SOURCE = [
  '<Accordion title="Control checklist" defaultOpen={true}>',
  '',
  '| Item | State |',
  '| --- | --- |',
  '| Lights | Ready |',
  '',
  '</Accordion>',
  '',
  'A paragraph after the checklist.',
].join('\n');

function parseMarkdown(source: string): object {
  return new MarkdownManager({ extensions: sharedExtensions }).parse(source) as object;
}

function TableEditor({
  onReady,
  source = SOURCE,
  editable = true,
  extensions = [],
}: {
  onReady?: (editor: Editor) => void;
  source?: string | null;
  editable?: boolean;
  extensions?: Extensions;
}) {
  const editor = useEditor({
    extensions: [...sharedExtensions, ...extensions],
    editable,
    immediatelyRender: true,
    content: source === null ? null : parseMarkdown(source),
    onCreate: ({ editor }) => onReady?.(editor),
  });
  return (
    <div className="tiptap-editor" style={{ position: 'relative', width: 700 }}>
      <EditorContent editor={editor} />
      {editor && <TableCellHandles editor={editor} />}
    </div>
  );
}

const TASKS = [
  '| Task | Owner | Status | Due |',
  '| --- | --- | --- | --- |',
  '| Prep | Ada | Open | May |',
  '| Draft | Bo | Done | June |',
  '| Ship | Cy | Next | July |',
  '',
  'A paragraph after the tasks.',
].join('\n');

async function mountTasks(document = new Y.Doc(), source = TASKS): Promise<Editor> {
  prosemirrorJSONToYXmlFragment(
    getSchema(sharedExtensions),
    parseMarkdown(source),
    document.getXmlFragment('default'),
  );
  let mounted: Editor | undefined;
  const view = renderWithI18n(
    <TableEditor
      onReady={(editor) => (mounted = editor)}
      source={null}
      extensions={[Collaboration.configure({ document }), PageHistory]}
    />,
  );
  onTestFinished(() => {
    view.unmount();
    document.destroy();
  });
  await expect.poll(() => mounted).toBeDefined();
  return mounted as Editor;
}

function tableText(editor: Editor): string[] {
  const rows: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.spec.tableRole === 'row')
      rows.push(node.children.map((cell) => cell.textContent).join(' '));
  });
  return rows;
}

function typedAfterAda(rows: readonly string[]): string[] {
  return rows.map((row) => row.replace('Ada', 'Ada!'));
}

const MOVES = [
  {
    axis: 'column',
    to: 'May',
    moved: [
      'Task Status Due Owner',
      'Prep Open May Ada',
      'Draft Done June Bo',
      'Ship Next July Cy',
    ],
    shortened: ['Task Status Owner', 'Prep Open Ada', 'Draft Done Bo', 'Ship Next Cy'],
  },
  {
    axis: 'row',
    to: 'Cy',
    moved: [
      'Task Owner Status Due',
      'Draft Bo Done June',
      'Ship Cy Next July',
      'Prep Ada Open May',
    ],
    shortened: ['Task Owner Status Due', 'Draft Bo Done June', 'Prep Ada Open May'],
  },
] as const;

async function placeCaretAfter(text: string): Promise<void> {
  await userEvent.click(page.getByText(text, { exact: true }));
  await userEvent.keyboard('{End}');
}

function shown(element: Element): boolean {
  return element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

test.each(['Row', 'Column'])(
  'clicking just below %s options puts the cursor in the header cell',
  async (axis) => {
    await resizeForThisTest(1000, 800);
    renderWithI18n(<TableEditor source={'| | Date |\n| --- | --- |\n| Draft | Monday |\n'} />);
    const cells = page.getByRole('table').element().querySelectorAll('th, td');
    await clickWithPointer(cells[axis === 'Row' ? 1 : 2]);
    const options = page.getByRole('button', { name: `${axis} options` });
    await expect.poll(() => shown(options.element())).toBe(true);
    const header = cells[0];
    const { left, top } = header.getBoundingClientRect();
    const button = options.element().getBoundingClientRect();

    await clickWithPointer(header, {
      x: button.left + button.width / 2 - left,
      y: button.bottom - top + 3,
    });
    await userEvent.keyboard('X');

    expect(header.textContent).toBe('X');
  },
);

test('a dragged column keeps its values under its heading when the last two rows are missing cells', async () => {
  let mounted: Editor | undefined;
  const source = [
    '| Task | Owner | Status |',
    '| --- | --- | --- |',
    '| Prep | Ada |',
    '| Draft |',
  ].join('\n');
  const view = renderWithI18n(
    <TableEditor onReady={(editor) => (mounted = editor)} source={source} />,
  );
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).toBeDefined();
  const editor = mounted as Editor;
  await userEvent.click(page.getByText('Task', { exact: true }));
  const handle = page.getByRole('button', { name: 'Column options', exact: true });
  await expect.element(handle).toBeVisible();
  const owner = page.getByText('Owner', { exact: true });
  const { width, height } = owner.element().getBoundingClientRect();
  await userEvent.dragAndDrop(handle, owner, {
    targetPosition: { x: width - 4, y: height / 2 },
    steps: 6,
  });
  const rows: string[][] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.spec.tableRole === 'row')
      rows.push(node.children.map((cell) => cell.textContent));
  });
  expect(rows).toEqual([
    ['Owner', 'Task', 'Status'],
    ['Ada', 'Prep', ''],
    ['', 'Draft', ''],
  ]);
});

const MERGED_BOTH_WAYS =
  '<table><tr><th>Region</th><th>Plan</th><th>Actual</th></tr>' +
  '<tr><td rowspan="2">North</td><td colspan="2">not started</td></tr>' +
  '<tr><td>p</td><td>q</td></tr></table>';

const MERGED_DOWNWARDS =
  '<table><tr><th>Region</th><th>Plan</th></tr>' +
  '<tr><td rowspan="2">North</td><td>p</td></tr><tr><td>q</td></tr></table>';

async function mountMerged(table: string): Promise<Editor> {
  let mounted: Editor | undefined;
  const view = renderWithI18n(
    <TableEditor onReady={(editor) => (mounted = editor)} source="Start" />,
  );
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).toBeDefined();
  const editor = mounted as Editor;
  editor.commands.setContent(table);
  return editor;
}

test.each([
  { handleName: 'Column options', merged: 'both ways', table: MERGED_BOTH_WAYS, to: 'Region' },
  { handleName: 'Row options', merged: 'both ways', table: MERGED_BOTH_WAYS, to: 'Region' },
  { handleName: 'Row options', merged: 'only downwards', table: MERGED_DOWNWARDS, to: 'Region' },
])(
  '$handleName does not drag in a table with cells merged $merged, and still opens its menu',
  async ({ handleName, table, to }) => {
    const editor = await mountMerged(table);
    const pasted = editor.getJSON();
    await userEvent.click(page.getByText('q', { exact: true }));
    const handle = page.getByRole('button', { name: handleName, exact: true });
    await expect.element(handle).toBeVisible();
    const cursors = new Set<string>();
    const recordCursor = () => cursors.add(document.body.style.cursor);
    document.addEventListener('pointermove', recordCursor);
    onTestFinished(() => document.removeEventListener('pointermove', recordCursor));

    await userEvent.dragAndDrop(handle, page.getByText(to, { exact: true }), {
      targetPosition: { x: 2, y: 2 },
      steps: 6,
    });
    expect([...cursors]).toEqual(['']);
    expect(editor.getJSON()).toEqual(pasted);

    await userEvent.click(handle);
    await expect.element(page.getByRole('menu')).toBeVisible();
  },
);

test('a quick drag in a table with merged cells opens no menu, neither before the button is released nor after', async () => {
  await mountMerged(MERGED_BOTH_WAYS);
  await userEvent.click(page.getByText('q', { exact: true }));
  const handle = page.getByRole('button', { name: 'Column options', exact: true });
  await expect.element(handle).toBeVisible();
  const mouse = (type: string, clientX: number) => {
    const init = { bubbles: true, cancelable: true, clientX, clientY: 0 };
    handle.element().dispatchEvent(new PointerEvent(`pointer${type}`, init));
    handle.element().dispatchEvent(new MouseEvent(`mouse${type}`, init));
  };
  const expectNoMenu = async () => {
    for (let frame = 0; frame < 3; frame++) await nextAnimationFrame();
    expect(page.getByRole('menu').elements()).toHaveLength(0);
  };

  mouse('down', 0);
  mouse('move', 40);
  await expectNoMenu();
  mouse('up', 40);
  await expectNoMenu();
});

describe.each(MOVES)('a table $axis dragged by its handle', ({ axis, to, moved, shortened }) => {
  const name = axis === 'column' ? 'Column options' : 'Row options';

  async function drag(): Promise<void> {
    const target = page.getByText(to, { exact: true });
    const { width, height } = target.element().getBoundingClientRect();
    await userEvent.dragAndDrop(page.getByRole('button', { name, exact: true }), target, {
      targetPosition: { x: width - 2, y: height - 2 },
      steps: 6,
    });
  }

  function pointerOnHandle(pointerType: 'mouse' | 'touch') {
    const handle = page.getByRole('button', { name, exact: true }).element() as HTMLElement;
    const { right, bottom } = page.getByText(to, { exact: true }).element().getBoundingClientRect();
    handle.focus();
    return (type: 'down' | 'move' | 'up' | 'cancel') => {
      const [clientX, clientY] = type === 'down' ? [0, 0] : [right - 2, bottom - 2];
      handle.dispatchEvent(
        new PointerEvent(`pointer${type}`, { bubbles: true, pointerType, clientX, clientY }),
      );
    };
  }

  test('goes back with Undo, without a click into the page', async () => {
    const editor = await mountTasks();
    const before = tableText(editor);
    await placeCaretAfter('Ada');
    await drag();
    expect(tableText(editor)).toEqual(moved);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(tableText(editor)).toEqual(before);
  });

  test('keeps what a colleague has written since when Undo takes it back', async () => {
    const document = new Y.Doc();
    const editor = await mountTasks(document);
    const before = tableText(editor);
    await placeCaretAfter('Ada');
    await drag();
    const colleague = new Y.Doc();
    Y.applyUpdate(colleague, Y.encodeStateAsUpdate(document));
    const isIt = (type: unknown) => type instanceof Y.XmlText && type.toString() === 'Ada';
    const [name] = colleague.getXmlFragment('default').createTreeWalker(isIt);
    assert(name instanceof Y.XmlText);
    name.insert('Ada'.length, '!');
    Y.applyUpdate(document, Y.encodeStateAsUpdate(colleague), 'peer');
    expect(tableText(editor)).toEqual(typedAfterAda(moved));
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(tableText(editor)).toEqual(typedAfterAda(before));
  });

  test('keeps the cursor in its cell for the next letter', async () => {
    const editor = await mountTasks();
    await placeCaretAfter('Ada');
    await drag();
    await userEvent.keyboard('!');
    expect(tableText(editor)).toEqual(typedAfterAda(moved));
  });

  test('does not focus the page after a drag by touch', async () => {
    const editor = await mountTasks();
    await placeCaretAfter('Ada');
    const pointer = pointerOnHandle('touch');
    pointer('down');
    pointer('move');
    pointer('up');
    expect(tableText(editor)).toEqual(moved);
    expect(editor.view.hasFocus()).toBe(false);
  });

  test(`moves to the end when somebody else deletes the last ${axis} during the drag`, async () => {
    const document = new Y.Doc();
    const editor = await mountTasks(document);
    await placeCaretAfter('Ada');
    await expect.poll(() => editor.state.selection.$from.parentOffset).toBe('Ada'.length);
    const pointer = pointerOnHandle('mouse');
    pointer('down');
    pointer('move');
    const table = document.getXmlFragment('default').get(0) as Y.XmlElement;
    const parents = axis === 'row' ? [table] : (table.toArray() as Y.XmlElement[]);
    document.transact(() => {
      for (const parent of parents) parent.delete(parent.length - 1);
    });
    pointer('up');
    expect(tableText(editor)).toEqual(shortened);
    await userEvent.keyboard('!');
    expect(tableText(editor)).toEqual(typedAfterAda(shortened));
  });

  test('stays where it is when the system cancels the gesture', async () => {
    const editor = await mountTasks();
    const before = tableText(editor);
    await placeCaretAfter('Ada');
    const pointer = pointerOnHandle('touch');
    const line = () => document.querySelectorAll('.ok-table-cell-handle-layer > [aria-hidden]');
    pointer('down');
    pointer('move');
    await expect.poll(line).toHaveLength(1);
    expect(document.body.style.cursor).toBe('grabbing');
    pointer('cancel');
    await expect.poll(line).toHaveLength(0);
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
    expect(tableText(editor)).toEqual(before);
  });

  test('opens its menu for a press, not for a press the system cancels', async () => {
    await mountTasks();
    await placeCaretAfter('Ada');
    const pointer = pointerOnHandle('touch');
    pointer('down');
    pointer('cancel');
    await nextAnimationFrame();
    expect(page.getByRole('menu').elements()).toHaveLength(0);
    pointer('down');
    pointer('up');
    await expect.element(page.getByRole('menu')).toBeVisible();
  });
});

test('the row and column options step aside only while find has a match selected', async () => {
  const editor = await mountTasks();
  editor.commands.setFindQuery('Done');
  await userEvent.click(page.getByText('Ada', { exact: true }));
  const handles = page.getByRole('button', { name: /^(Row|Column) options$/ });
  await expect.poll(() => handles.elements().filter(shown)).toHaveLength(2);

  editor.commands.selectNextFindMatch();
  await expect.poll(() => handles.elements()).toHaveLength(0);

  editor.commands.clearFindMatches();
  await expect.poll(() => handles.elements().filter(shown)).toHaveLength(2);

  editor.commands.setFindQuery('Done');
  editor.commands.selectNextFindMatch();
  await expect.poll(() => handles.elements()).toHaveLength(0);
});

test('the column options stay on the pinned header in every frame of a scroll', async () => {
  const rows = Array.from({ length: 60 }, (_, index) => `| Item ${index + 1} | ${index} |`);
  let mounted: Editor | undefined;
  const view = renderWithI18n(
    <div
      data-testid="editor-scroll-container"
      style={{ position: 'relative', height: 300, overflowY: 'auto' }}
    >
      <TableEditor
        onReady={(editor) => (mounted = editor)}
        source={['| Name | Count |', '| --- | --- |', ...rows].join('\n')}
        extensions={[FrozenTableHeaders]}
      />
    </div>,
  );
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).toBeDefined();
  await userEvent.click(page.getByText('Item 2', { exact: true }));
  const scroller = page.getByTestId('editor-scroll-container').element();
  const heading = page.getByText('Name', { exact: true }).element().closest('th') as HTMLElement;
  const handle = page.getByRole('button', { name: 'Column options', includeHidden: true });
  await expect.poll(() => heading.getAnimations().length).toBeGreaterThan(0);
  await expect.poll(() => shown(handle.element())).toBe(true);
  const gap = () =>
    Math.round(handle.element().getBoundingClientRect().top - heading.getBoundingClientRect().top);
  const settledGap = gap();

  const gaps: number[] = [];
  for (let step = 0; step < 10; step++) {
    scroller.scrollTop += 40;
    await nextAnimationFrame();
    await new Promise((resolve) => setTimeout(resolve, 0));
    gaps.push(gap());
  }

  const pinnedOffset = heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  expect(Math.abs(pinnedOffset)).toBeLessThan(2);
  expect(gaps).toEqual(Array(10).fill(settledGap));
});

test('closing an Accordion hides the row and column options of the selected cell in its table, and opening it shows them again', async () => {
  let mounted: Editor | undefined;
  const view = renderWithI18n(<TableEditor onReady={(editor) => (mounted = editor)} />);
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).toBeDefined();
  const editor = mounted as Editor;
  const accordion = await vi.waitFor(() => {
    const details = editor.view.dom.querySelector('details');
    expect(details?.open).toBe(true);
    return details as HTMLDetailsElement;
  });
  const ready = Array.from(editor.view.dom.querySelectorAll('td')).find(
    (cell) => cell.textContent === 'Ready',
  );
  if (!ready) throw new Error('The table did not render');
  await userEvent.click(ready);
  const rowOptions = page.getByRole('button', { name: 'Row options', includeHidden: true });
  const columnOptions = page.getByRole('button', { name: 'Column options', includeHidden: true });
  await expect.poll(() => shown(rowOptions.element())).toBe(true);
  await expect.poll(() => shown(columnOptions.element())).toBe(true);

  const summary = accordion.querySelector('summary') as HTMLElement;
  const toggle = () =>
    userEvent.click(summary, {
      position: {
        x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
        y: summary.getBoundingClientRect().height / 2,
      },
    });
  await toggle();
  await expect.poll(() => accordion.open).toBe(false);
  await expect.poll(() => shown(rowOptions.element())).toBe(false);
  await expect.poll(() => shown(columnOptions.element())).toBe(false);
  const handle = rowOptions.element().getBoundingClientRect();
  expect(
    document
      .elementFromPoint(handle.left + handle.width / 2, handle.top + handle.height / 2)
      ?.closest('[data-testid="table-cell-handle"]') ?? null,
  ).toBeNull();

  await toggle();
  await expect.poll(() => accordion.open).toBe(true);
  await expect.poll(() => shown(rowOptions.element())).toBe(true);
  await expect.poll(() => shown(columnOptions.element())).toBe(true);
});

test('reopening an outer disclosure shows handles for a nested table without a hidden-anchor retry', async () => {
  const source = [
    '<Accordion title="Outer" defaultOpen={true}>',
    '',
    '<Callout type="note" title="Inner" collapsible defaultOpen={true}>',
    '',
    '| Item | State |',
    '| --- | --- |',
    '| Lights | Ready |',
    '',
    '</Callout>',
    '',
    '</Accordion>',
  ].join('\n');
  let mounted: Editor | undefined;
  const view = renderWithI18n(
    <TableEditor onReady={(editor) => (mounted = editor)} source={source} />,
  );
  onTestFinished(() => {
    view.unmount();
    vi.useRealTimers();
  });
  await expect.poll(() => mounted).toBeDefined();
  const editor = mounted as Editor;
  const disclosures = Array.from(
    editor.view.dom.querySelectorAll('details'),
  ) as HTMLDetailsElement[];
  const outer = disclosures[0];
  const ready = Array.from(editor.view.dom.querySelectorAll('td')).find(
    (cell) => cell.textContent === 'Ready',
  );
  if (!outer || !ready) throw new Error('The nested table did not render');
  await userEvent.click(ready);
  const rowOptions = page.getByRole('button', { name: 'Row options', includeHidden: true });
  const columnOptions = page.getByRole('button', { name: 'Column options', includeHidden: true });
  await expect.poll(() => shown(rowOptions.element()) && shown(columnOptions.element())).toBe(true);

  const summary = outer.querySelector('summary') as HTMLElement;
  const toggle = () =>
    clickWithPointer(summary, {
      x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
      y: summary.getBoundingClientRect().height / 2,
    });
  const waitForToggle = (open: boolean) =>
    new Promise<void>((resolve) => {
      const onToggle = () => {
        if (outer.open !== open) return;
        outer.removeEventListener('toggle', onToggle);
        resolve();
      };
      outer.addEventListener('toggle', onToggle);
    });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const closed = waitForToggle(false);
  await toggle();
  await closed;
  expect(shown(rowOptions.element())).toBe(false);
  expect(shown(columnOptions.element())).toBe(false);

  const reopened = waitForToggle(true);
  await toggle();
  await reopened;
  await Promise.resolve();
  expect(shown(rowOptions.element())).toBe(true);
  expect(shown(columnOptions.element())).toBe(true);
});

const UNEVEN_TASKS = [
  '| Task | Owner | Status |',
  '| --- | --- | --- |',
  '| Plan | Ada | Done |',
  '| Build | Dima |',
  '| Ship | Lee | Next |',
].join('\n');

async function choose(cell: string, options: string, item: string) {
  await userEvent.click(page.getByText(cell, { exact: true }));
  await page.getByRole('button', { name: options, exact: true }).click();
  const menu = page.getByRole('menu', { name: options, exact: true });
  await menu.getByRole('menuitem', { name: item, exact: true }).click();
  await expect.element(menu).not.toBeInTheDocument();
}

async function openTasks() {
  await preferMotion('reduce');
  let mounted: Editor | undefined;
  const view = renderWithI18n(
    <TableEditor onReady={(editor) => (mounted = editor)} source={UNEVEN_TASKS} />,
  );
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).toBeDefined();
  const editor = mounted as Editor;
  const rows = () =>
    Array.from(editor.view.dom.querySelectorAll('tr'), (row) =>
      Array.from(
        row.querySelectorAll('th, td:not(.ok-table-row-edge)'),
        (cell) => cell.textContent,
      ),
    );
  const drag = async (
    cell: string,
    options: string,
    to: { x: number; y: number },
    line?: { x: number } | { y: number },
  ) => {
    await userEvent.click(page.getByText(cell, { exact: true }));
    const handle = page.getByRole('button', { name: options, exact: true });
    await expect.element(handle).toBeVisible();
    const box = handle.element().getBoundingClientRect();
    await commands.mouse([
      { to: { x: box.left + box.width / 2, y: box.top + box.height / 2 } },
      'down',
      { to, steps: 2 },
    ]);
    if (line)
      await expect
        .poll(
          () => {
            const box = view.container
              .querySelector('.fixed[aria-hidden="true"]')
              ?.getBoundingClientRect();
            if (!box) return Infinity;
            return 'x' in line
              ? Math.abs((box.left + box.right) / 2 - line.x)
              : Math.abs((box.top + box.bottom) / 2 - line.y);
          },
          { message: 'a line shows where it lands' },
        )
        .toBeLessThan(2);
    await commands.mouse(['up']);
  };
  const tableBox = () => {
    const table = editor.view.dom.querySelector('table');
    if (!table) throw new Error('The table is gone');
    return table.getBoundingClientRect();
  };
  return { editor, rows, drag, tableBox };
}

test('clicking the padding of the first cell in the active row puts typing in that cell', async () => {
  await mountTasks();
  await placeCaretAfter('Ada');
  await expect.element(page.getByRole('button', { name: 'Row options' })).toBeVisible();
  const first = page.getByRole('cell', { name: 'Prep' }).element();
  await clickWithPointer(first, { x: 8, y: first.getBoundingClientRect().height / 2 });
  await userEvent.keyboard('!');
  expect(first.textContent).toBe('!Prep');
});

test('with a mouse the handle of the header row takes no clicks 8 px to its left', async () => {
  await mountTasks();
  await placeCaretAfter('Owner');
  const handle = page.getByRole('button', { name: 'Row options' });
  await expect.element(handle).toBeVisible();

  const { left, top, height } = handle.element().getBoundingClientRect();
  const besideHandle = document.elementFromPoint(left - 8, top + height / 2);
  expect(handle.element().contains(besideHandle)).toBe(false);
});

test('with a mouse the column button of the header leaves the line above the table to the text', async () => {
  await resizeForThisTest(1000, 800);
  renderWithI18n(
    <TableEditor source={'Line above\n\n| Task | Date |\n| --- | --- |\n| Draft | Monday |\n'} />,
  );
  await placeCaretAfter('Task');
  const handle = page.getByRole('button', { name: 'Column options' });
  await expect.poll(() => shown(handle.element())).toBe(true);

  const { left, top, width } = handle.element().getBoundingClientRect();
  expect(document.elementFromPoint(left + width / 2, top - 8)).toBe(
    page.getByText('Line above').element(),
  );
});

async function resizeForThisTest(width: number, height: number): Promise<void> {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, height);
}

const MERGED_ACROSS =
  '<table><tr><th colspan="2">Plan</th><th>Status</th></tr>' +
  '<tr><td>p</td><td>q</td><td>r</td></tr></table>';

const INSERTS = [
  {
    item: 'Insert row above',
    options: 'Row options',
    selected: 'column',
    besideOne: [
      'Task Owner Status Due',
      'Prep Ada Open May',
      '   ',
      'Draft Bo Done June',
      'Ship Cy Next July',
    ],
    besideAll: [
      '   ',
      'Task Owner Status Due',
      'Prep Ada Open May',
      'Draft Bo Done June',
      'Ship Cy Next July',
    ],
    typedBesideAll: 'x   ',
    merged: MERGED_DOWNWARDS,
    caretIn: 'q',
    pressedFrom: 'q',
    throughMerged: ['Region Plan', 'North p', 'x', 'q'],
    besideMerged: ['Region Plan', 'x ', 'North p', 'q'],
  },
  {
    item: 'Insert row below',
    options: 'Row options',
    selected: 'column',
    besideOne: [
      'Task Owner Status Due',
      'Prep Ada Open May',
      'Draft Bo Done June',
      '   ',
      'Ship Cy Next July',
    ],
    besideAll: [
      'Task Owner Status Due',
      'Prep Ada Open May',
      'Draft Bo Done June',
      'Ship Cy Next July',
      '   ',
    ],
    typedBesideAll: 'x   ',
    merged: MERGED_DOWNWARDS,
    caretIn: 'p',
    pressedFrom: 'p',
    throughMerged: ['Region Plan', 'North p', 'x', 'q'],
    besideMerged: ['Region Plan', 'North p', 'q', 'x '],
  },
  {
    item: 'Insert column left',
    options: 'Column options',
    selected: 'row',
    besideOne: [
      'Task  Owner Status Due',
      'Prep  Ada Open May',
      'Draft  Bo Done June',
      'Ship  Cy Next July',
    ],
    besideAll: [
      ' Task Owner Status Due',
      ' Prep Ada Open May',
      ' Draft Bo Done June',
      ' Ship Cy Next July',
    ],
    typedBesideAll: 'x Task Owner Status Due',
    merged: MERGED_ACROSS,
    caretIn: 'q',
    pressedFrom: 'p',
    throughMerged: ['Plan Status', 'p x q r'],
    besideMerged: ['x Plan Status', ' p q r'],
  },
  {
    item: 'Insert column right',
    options: 'Column options',
    selected: 'row',
    besideOne: [
      'Task Owner  Status Due',
      'Prep Ada  Open May',
      'Draft Bo  Done June',
      'Ship Cy  Next July',
    ],
    besideAll: [
      'Task Owner Status Due ',
      'Prep Ada Open May ',
      'Draft Bo Done June ',
      'Ship Cy Next July ',
    ],
    typedBesideAll: 'Task Owner Status Due x',
    merged: MERGED_ACROSS,
    caretIn: 'p',
    pressedFrom: 'p',
    throughMerged: ['Plan Status', 'p x q r'],
    besideMerged: ['Plan x Status', 'p q  r'],
  },
] as const;

function headings(editor: Editor): (string | null)[] {
  return Array.from(editor.view.dom.querySelectorAll('th'), (cell) => cell.textContent);
}

test.each([
  ['a table', TASKS, ['', '', '', '']],
  ['a table that is only a header', '| Task | Owner |\n| --- | --- |', ['', '']],
  [
    'a table with a short header',
    '| Task | Owner |\n| --- | --- |\n| Prep | Ada | Open |',
    ['', '', ''],
  ],
])(
  'Insert row above the header of %s makes the new row the header',
  async (_what, source, expected) => {
    const editor = await mountTasks(new Y.Doc(), source);
    const before = [headings(editor), tableText(editor)];
    await choose('Owner', 'Row options', 'Insert row above');
    expect(headings(editor)).toEqual(expected);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect([headings(editor), tableText(editor)]).toEqual(before);
  },
);

test('inserting above the headings keeps the first column marked until it is toggled off', async () => {
  const editor = await mountTasks();
  await choose('Prep', 'Column options', 'Toggle header column');
  await choose('Owner', 'Row options', 'Insert row above');
  expect(headings(editor)).toEqual(['', '', '', '', 'Task', 'Prep', 'Draft', 'Ship']);
  await choose('Prep', 'Column options', 'Toggle header column');
  expect(headings(editor)).toEqual(['', '', '', '']);
});

async function chooseFromTheKeyboard(editor: Editor, options: string, item: string) {
  page.getByRole('button', { name: options, exact: true }).element().focus();
  await userEvent.keyboard('{Enter}');
  const choice = page.getByRole('menuitem', { name: item, exact: true });
  await expect.element(choice).toBeVisible();
  choice.element().focus();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
}

test.each([
  {
    item: 'Insert row above',
    beside: 'City',
    rows: ['| City | Cost |', '| :--- | ---: |', '| Lima | 40 |'],
    saved: ['| Rome | 55 |', '| :--- | ---: |', '| City | Cost |', '| Lima | 40 |'],
  },
  {
    item: 'Insert row below',
    beside: 'Lima',
    rows: ['| City | Cost |', '| :--- | ---: |', '| Lima |'],
    saved: ['| City | Cost |', '| :--- | ---: |', '| Lima |  |', '| Rome | 55 |'],
  },
])(
  '$item at "$beside" gives the new cells the alignment of their columns',
  async ({ item, beside, rows, saved }) => {
    const ready = Promise.withResolvers<Editor>();
    renderWithI18n(<TableEditor onReady={ready.resolve} source={rows.join('\n')} />);
    const editor = await ready.promise;
    await placeCaretAfter(beside);
    await chooseFromTheKeyboard(editor, 'Row options', item);
    await userEvent.keyboard('Rome{Tab}55');

    await expect.element(page.getByText('55', { exact: true })).toHaveStyle('text-align: right');
    const markdown = new MarkdownManager({ extensions: sharedExtensions });
    expect(markdown.serialize(editor.getJSON()).trimEnd().split('\n')).toEqual(saved);
  },
);

test('Insert row above adds a row beside a cell that spans rows and columns', async () => {
  const editor = await mountMerged(
    '<table><tr><th colspan="2" rowspan="2">Plan</th><th>May</th></tr>' +
      '<tr><td>June</td></tr><tr><td>a</td><td>b</td><td>c</td></tr></table>',
  );
  await userEvent.click(page.getByText('June', { exact: true }));
  await chooseFromTheKeyboard(editor, 'Row options', 'Insert row above');
  expect(tableText(editor)).toHaveLength(4);
});

describe.each(INSERTS)('$item', (insert) => {
  const { item, options } = insert;

  test('leaves the new cells clear for typing, and goes back with one Undo', async () => {
    await resizeForThisTest(1000, 600);
    const editor = await mountTasks();
    const before = tableText(editor);
    makeTimeSkippable();
    const bar = renderWithI18n(
      <PageListProvider enabled={false}>
        <BubbleMenuBar editor={editor} />
      </PageListProvider>,
    );
    onTestFinished(() => bar.unmount());
    await choose('Bo', options, item);
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    await advanceTime(250);
    expect.soft(page.getByTestId('bubble-menu-bar').query()).toBeNull();
    await userEvent.keyboard('!');
    expect(tableText(editor).join().match(/!/g)).toHaveLength(1);
    expect(tableText(editor).map((row) => row.replace('!', ''))).toEqual(insert.besideOne);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(tableText(editor)).toEqual(insert.besideOne);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(tableText(editor)).toEqual(before);
  });

  test('goes beside all the selected cells from the keyboard', async () => {
    const editor = await mountTasks();
    await userEvent.click(page.getByText('Bo', { exact: true }));
    const { doc, selection, tr } = editor.state;
    const line = buildAxisSelection(doc, selection.from, insert.selected);
    assert(line);
    editor.view.dispatch(tr.setSelection(line));
    await chooseFromTheKeyboard(editor, options, item);
    expect(tableText(editor)).toEqual(insert.besideAll);
    await userEvent.keyboard('x');
    expect(tableText(editor)).toContain(insert.typedBesideAll);
  });

  test('puts the cursor past a merged cell that grows across the new cells', async () => {
    const editor = await mountMerged(insert.merged);
    await userEvent.click(page.getByText(insert.caretIn, { exact: true }));
    await chooseFromTheKeyboard(editor, options, item);
    await userEvent.keyboard('x');
    expect(tableText(editor)).toEqual(insert.throughMerged);
  });

  test('goes beside the whole of a merged cell that its button selects', async () => {
    const editor = await mountMerged(insert.merged);
    await choose(insert.pressedFrom, options, item);
    await userEvent.keyboard('x');
    expect(tableText(editor)).toEqual(insert.besideMerged);
  });
});

test.each([
  ['Row options', 'Prep\tAda\tOpen\tMay'],
  ['Column options', 'Owner\nAda\nBo\nCy'],
] as const)(
  'after Escape from %s a letter leaves the marked cells as they are, Copy leaves the page where it was scrolled, and Undo brings back what Cut took out',
  async (name, cells) => {
    const slowExit = document.head.appendChild(document.createElement('style'));
    slowExit.textContent = '[role="menu"][data-closed] { animation-duration: 400ms !important; }';
    onTestFinished(() => slowExit.remove());
    const editor = await mountTasks();
    const clipboard = createEditorClipboard({});
    clipboard.attach(editor.view);
    editor.view.setProps(clipboard.editorProps);
    await userEvent.click(page.getByText('Ada', { exact: true }));
    const handle = page.getByRole('button', { name });
    const menu = page.getByRole('menu', { name });
    const table = tableText(editor);
    await handle.click();
    await expect.element(menu).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(menu).not.toBeInTheDocument();
    await expect.element(handle).toHaveFocus();
    await userEvent.keyboard('x');
    expect(tableText(editor)).toEqual(table);

    const taken: string[] = [];
    const take = ({ type, clipboardData }: ClipboardEvent) =>
      taken.push(`${type}: ${clipboardData?.getData('text/plain')}`);
    editor.view.dom.addEventListener('copy', take);
    editor.view.dom.addEventListener('cut', take);
    editor.view.dom.style.paddingBottom = '200vh';
    window.scrollTo(0, window.innerHeight);
    const place = window.scrollY;
    expect(handle.element().getBoundingClientRect().bottom).toBeLessThan(0);
    await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
    expect(taken).toEqual([`copy: ${cells}`]);
    await expect.element(handle).toHaveFocus();
    expect(window.scrollY).toBe(place);
    await userEvent.keyboard('x{Backspace}');
    expect(tableText(editor)).toEqual(table);

    await userEvent.keyboard('{ControlOrMeta>}{Shift>}x{/Shift}{/ControlOrMeta}');
    await expect.element(handle).toHaveFocus();
    await userEvent.keyboard('{ControlOrMeta>}x{/ControlOrMeta}');
    expect(taken).toEqual([`copy: ${cells}`, `cut: ${cells}`]);
    expect(tableText(editor).join(' ')).not.toContain('Ada');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(tableText(editor)).toEqual(table);
    await userEvent.keyboard('x');
    const [firstCell] = cells.split(/[\t\n]/);
    expect(tableText(editor)).toEqual(table.map((row) => row.replace(firstCell, `x${firstCell}`)));
  },
);

test.each(['Row options', 'Column options'])(
  'a second click on %s closes its menu, and the button goes once the keyboard is elsewhere',
  async (name) => {
    await mountTasks();
    await userEvent.click(page.getByText('Ada', { exact: true }));
    const handle = page.getByRole('button', { name });
    const menu = page.getByRole('menu', { name });
    await handle.click();
    await expect.element(menu).toHaveFocus();
    await commands.mouse(['down']);
    await expect.element(menu).not.toBeInTheDocument();
    await commands.mouse(['up']);
    await expect.element(menu).not.toBeInTheDocument();
    await expect.element(handle).toHaveFocus();
    (handle.element() as HTMLElement).blur();
    await expect.element(handle).not.toBeInTheDocument();
  },
);

test.each([
  ['Row options', 'Prep\tAda\tOpen\tMay'],
  ['Column options', 'Owner\nAda\nBo\nCy'],
] as const)('Copy and Cut take the marked cells while %s are open', async (name, cells) => {
  const editor = await mountTasks();
  const clipboard = createEditorClipboard({});
  clipboard.attach(editor.view);
  editor.view.setProps(clipboard.editorProps);
  await userEvent.click(page.getByText('Ada', { exact: true }));
  await page.getByRole('button', { name }).click();
  const menu = page.getByRole('menu', { name });
  await expect.poll(() => menu.element().contains(document.activeElement)).toBe(true);
  const taken: string[] = [];
  const take = ({ type, clipboardData }: ClipboardEvent) =>
    taken.push(`${type}: ${clipboardData?.getData('text/plain')}`);
  editor.view.dom.addEventListener('copy', take);
  editor.view.dom.addEventListener('cut', take);
  await userEvent.keyboard('{ArrowDown}');
  const item = document.activeElement;
  expect(item?.role).toBe('menuitem');

  await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
  expect(taken).toEqual([`copy: ${cells}`]);
  expect(document.activeElement).toBe(item);
  await expect.element(menu).toBeVisible();

  await userEvent.keyboard('{ControlOrMeta>}x{/ControlOrMeta}');
  expect(taken).toEqual([`copy: ${cells}`, `cut: ${cells}`]);
  await expect.element(menu).not.toBeInTheDocument();
  expect(editor.view.hasFocus()).toBe(true);
  expect(tableText(editor).join(' ')).not.toContain('Ada');
});

test.each([
  ['Column options', 'Delete column', 'Task Ownerx Status Due'],
  ['Column options', 'Insert column right', 'Task Ownerx Status Due'],
  ['Row options', 'Insert row below', 'Draftx Bo Done June'],
])(
  'after Undo of %s, %s, a letter goes into the first cell alone, and cells marked by hand come back marked',
  async (axis, item, changed) => {
    const editor = await mountTasks();
    const before = tableText(editor);
    await choose('Bo', axis, item);
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    expect(tableText(editor)).not.toEqual(before);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(tableText(editor)).toEqual(before);
    await userEvent.keyboard('{End}x');
    expect(tableText(editor)).toEqual(
      before.map((row) => (row === changed.replace('x', '') ? changed : row)),
    );

    const { doc, selection, tr } = editor.state;
    const line = buildAxisSelection(doc, selection.from, 'row');
    assert(line);
    editor.view.dispatch(tr.setSelection(line));
    for (let i = 0; i < 2; i++) {
      undoManagerOf(editor.state)?.stopCapturing();
      await userEvent.keyboard('{Delete}');
      expect(tableText(editor)).not.toContain(changed);
      const heading = editor.view.dom.querySelector('th');
      assert(heading);
      selectTableAxis(editor, heading, 'column');
      await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
      expect(tableText(editor)).toContain(changed);
      expect(line.eq(editor.state.selection)).toBe(true);
    }
  },
);

test.each([
  ['Column options', 'Toggle header column'],
  ['Row options', 'Toggle header row'],
])('after %s, %s, a letter goes into the first heading alone', async (axis, item) => {
  const editor = await mountTasks();
  const before = tableText(editor);
  await choose('Task', axis, item);
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard('x');
  expect(tableText(editor)).toEqual([`x${before[0]}`, ...before.slice(1)]);
});

test('Toggle header row chosen further down the page shows its cursor', async () => {
  const editor = await mountTasks();
  editor.view.dom.style.paddingBottom = '300vh';
  await userEvent.click(page.getByText('Task', { exact: true }));
  await page.getByRole('button', { name: 'Row options', exact: true }).click();
  const item = page.getByRole('menuitem', { name: 'Toggle header row', exact: true });
  await expect.element(item).toBeVisible();
  const top = () => page.getByText('Task', { exact: true }).element().getBoundingClientRect().top;
  window.scrollTo(0, 2 * window.innerHeight);
  expect(top()).toBeLessThan(0);
  item.element().dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  expect(top()).toBeGreaterThanOrEqual(0);
});

test('Delete column on the last column left gives the page the keyboard back', async () => {
  const editor = await mountMerged('<table><tr><th>Name</th></tr><tr><td>Ada</td></tr></table>');
  await choose('Ada', 'Column options', 'Delete column');
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  expect(tableText(editor)).toEqual(['Name', 'Ada']);
});

test('Delete column beside a merged column leaves a cursor in its heading', async () => {
  const editor = await mountMerged(
    '<table><tr><th colspan="2">Plan</th><th>May</th></tr>' +
      '<tr><td colspan="2">Rent</td><td>June</td></tr></table>',
  );
  await choose('June', 'Column options', 'Delete column');
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard('x');
  expect(tableText(editor)).toEqual(['xPlan', 'Rent']);
});

test.each([
  ['Bo', ['Task xStatus Due', 'Prep Open May', 'Draft Done June', 'Ship Next July']],
  ['June', ['Task Owner xStatus', 'Prep Ada Open', 'Draft Bo Done', 'Ship Cy Next']],
])(
  'after Delete column at %s a letter goes into the column beside it alone',
  async (cell, typed) => {
    const editor = await mountTasks();
    await choose(cell, 'Column options', 'Delete column');
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    await userEvent.keyboard('x');
    expect(tableText(editor)).toEqual(typed);

    const undo = '{ControlOrMeta>}z{/ControlOrMeta}';
    await userEvent.keyboard(`${undo}${undo}{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}x`);
    expect(tableText(editor)).toEqual(typed);
  },
);

test('each row and column option changes the table beside the cell in use', async () => {
  const { editor, rows } = await openTasks();
  const selected = () =>
    Array.from(editor.view.dom.querySelectorAll('.selectedCell'), (cell) => cell.textContent);
  await userEvent.click(page.getByText('Ada', { exact: true }));
  await page.getByRole('button', { name: 'Column options', exact: true }).click();
  expect(selected()).toEqual(['Owner', 'Ada', 'Dima', 'Lee']);
  await userEvent.keyboard('{Escape}');

  await choose('Ada', 'Row options', 'Insert row above');
  expect(rows()[1]).toEqual(['', '', '']);
  await choose('Ada', 'Row options', 'Insert row below');
  expect(rows().map(([first]) => first)).toEqual(['Task', '', 'Plan', '', 'Build', 'Ship']);
  await choose('Ada', 'Row options', 'Delete row');
  expect(rows().map(([first]) => first)).toEqual(['Task', '', '', 'Build', 'Ship']);

  await choose('Lee', 'Column options', 'Insert column left');
  expect(rows()[0]).toEqual(['Task', '', 'Owner', 'Status']);
  await choose('Lee', 'Column options', 'Insert column right');
  expect(rows()[0]).toEqual(['Task', '', 'Owner', '', 'Status']);
  await choose('Lee', 'Column options', 'Delete column');
  expect(rows()[0]).toEqual(['Task', '', '', 'Status']);
  expect(rows().at(-1)).toEqual(['Ship', '', '', 'Next']);

  await choose('Status', 'Row options', 'Toggle header row');
  expect(editor.view.dom.querySelectorAll('th')).toHaveLength(0);
  await choose('Ship', 'Column options', 'Toggle header column');
  expect(Array.from(editor.view.dom.querySelectorAll('th'), (th) => th.textContent)).toEqual([
    'Task',
    '',
    '',
    'Build',
    'Ship',
  ]);
  await choose('Next', 'Row options', 'Delete table');
  expect(editor.view.dom.querySelector('table')).toBeNull();
});

test('a dragged row or column lands where it is let go, and the header row stays first', async () => {
  const { rows, drag, tableBox } = await openTasks();
  const first = () => rows().map(([cell]) => cell);
  const { left, right, top, bottom } = tableBox();

  const boxAround = (text: string, tag: 'tr' | 'th') => {
    const found = page.getByText(text, { exact: true }).element().closest(tag);
    if (!found) throw new Error(`${text} is gone`);
    return found.getBoundingClientRect();
  };

  const underHeader = { y: boxAround('Task', 'tr').bottom };
  await drag('Ship', 'Row options', { x: left + 20, y: top - 10 }, underHeader);
  expect(first()).toEqual(['Task', 'Ship', 'Plan', 'Build']);
  await drag('Ship', 'Row options', { x: left + 20, y: bottom + 10 }, { y: bottom });
  expect(first()).toEqual(['Task', 'Plan', 'Build', 'Ship']);
  const underBuild = boxAround('Build', 'tr').bottom;
  await drag('Plan', 'Row options', { x: left + 20, y: underBuild - 4 }, { y: underBuild });
  expect(first()).toEqual(['Task', 'Build', 'Plan', 'Ship']);
  await drag('Plan', 'Row options', { x: left + 20, y: top + 4 }, underHeader);
  expect(first()).toEqual(['Task', 'Plan', 'Build', 'Ship']);

  const besideOwner = boxAround('Owner', 'th').right;
  await drag('Task', 'Column options', { x: besideOwner - 4, y: top + 10 }, { x: besideOwner });
  expect(rows()[0]).toEqual(['Owner', 'Task', 'Status']);
  await drag('Task', 'Column options', { x: left - 10, y: top + 10 });

  await drag('Status', 'Column options', { x: left - 10, y: top + 10 });
  expect(rows()[0]).toEqual(['Status', 'Task', 'Owner']);
  expect(rows().at(-1)).toEqual(['Next', 'Ship', 'Lee']);
  await drag('Status', 'Column options', { x: right + 10, y: top + 10 });
  expect(rows()[0]).toEqual(['Task', 'Owner', 'Status']);
  expect(rows().at(-1)).toEqual(['Ship', 'Lee', 'Next']);
});

const WIDE_TABLE = [
  '| Setting | Home | Status | API | UX | Open questions | API owner | UX owner | In flight | Next step |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  '| Theme | Account | Ready | Open | Open | Which colors? | Example | Example | `appearance.theme` follows the account profile | Review preferences |',
  '| Links | Project | Draft | Open | Open | Where to show links? | Example | Example | Update the internal navigation in the next release | Review the checklist |',
].join('\n');

function hitByPointer(element: Element): boolean {
  const { left, top, width, height } = element.getBoundingClientRect();
  return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

function textStaysInside(cell: Element): boolean {
  const text = document.createRange();
  text.selectNodeContents(cell);
  const right = cell.getBoundingClientRect().right + 1;
  const boxes = [...text.getClientRects()];
  return boxes.length > 0 && boxes.every((box) => box.right <= right);
}

async function readWideTable(editable: boolean) {
  const view = renderWithI18n(<TableEditor source={WIDE_TABLE} editable={editable} />);
  try {
    await expect
      .element(page.getByRole('textbox'))
      .toHaveAttribute('contenteditable', String(editable));
    const table = page.getByRole('table');
    await expect.element(table).toBeVisible();
    const frame = view.container.querySelector<HTMLElement>('.tiptap-editor');
    if (!frame) throw new Error('The editor has no frame');
    frame.style.width = '1600px';
    await document.fonts.ready;
    const headers = [...view.container.querySelectorAll('th')];
    const last = headers.at(-1);
    if (!last) throw new Error('The wide table has no columns');
    const columnWidths = headers.map((header) => Math.round(header.getBoundingClientRect().width));
    frame.style.width = '700px';
    const codeCell = page.getByRole('cell', { name: /appearance\.theme/ }).element();
    const codeStaysInItsCell = textStaysInside(codeCell);
    expect(hitByPointer(last), 'the last column starts out of reach').toBe(false);
    await userEvent.wheel(table, { delta: { x: 2_000 } });
    await expect
      .poll(() => hitByPointer(last), { message: 'scrolling sideways reaches the last column' })
      .toBe(true);
    return { columnWidths, codeStaysInItsCell };
  } finally {
    view.unmount();
  }
}

test('a page that takes no edits gives a wide table the columns an editor sees and scrolls to its last one', async () => {
  await resizeForThisTest(1700, 600);
  const editor = await readWideTable(true);
  expect(editor).toEqual({ columnWidths: expect.any(Array), codeStaysInItsCell: true });
  expect(
    new Set(editor.columnWidths).size,
    'columns are as wide as what they hold',
  ).toBeGreaterThan(2);
  expect(await readWideTable(false)).toEqual(editor);
});
