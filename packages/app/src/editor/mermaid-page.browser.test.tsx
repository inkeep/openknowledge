import type { HocuspocusProvider } from '@hocuspocus/provider';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { act } from '@testing-library/react';
import { type Editor, isMacOS } from '@tiptap/core';
import type { MermaidCanvasView } from '@visimer/dom';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, type Locator, page, userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { MermaidDocEditor } from '@/components/MermaidDocEditor';
import { getDiagramFind } from '@/editor/active-editor';
import { switchBrainScope } from '@/lib/brain-scope';
import { DIAGRAM_LIMIT_MS, printPageContent } from '@/lib/print-page';
import {
  clickWithPointer,
  dragPressedBlockTo,
  moveHeldPointer,
  pressPointerOn,
} from '../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { scheduleInlineMermaid } from './components/inline-mermaid-admission';
import { loadPanzoom, MermaidView } from './components/Mermaid';
import { pageTab } from './extensions/property-page.test-helper';
import { sharedExtensions } from './extensions/shared';
import { fence, hasRenderedLabel, renderDiagramPage } from './mermaid-page.test-helper';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

let canvas: MermaidCanvasView | undefined;

vi.mock('@visimer/dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@visimer/dom')>();
  return {
    ...actual,
    MermaidCanvasView: class extends actual.MermaidCanvasView {
      constructor(options: ConstructorParameters<typeof actual.MermaidCanvasView>[0]) {
        super(options);
        canvas = this;
      }
    },
  };
});

let onRender: ((code: string, owner: Document) => Promise<void> | void) | undefined;

vi.mock('@/lib/mermaid-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mermaid-renderer')>();
  const observed = (mermaid: Awaited<ReturnType<typeof actual.loadMermaid>>, owner: Document) => ({
    initialize: mermaid.initialize,
    parse: mermaid.parse,
    render: async (id: string, code: string) => {
      await onRender?.(code, owner);
      return mermaid.render(id, code);
    },
  });
  return {
    ...actual,
    loadMermaid: async (doc: Document) => observed(await actual.loadMermaid(doc), doc),
    loadMermaidInstance: async (doc: Document, signal: AbortSignal) =>
      observed(await actual.loadMermaidInstance(doc, signal), doc),
  };
});

function observeRenders(visit: NonNullable<typeof onRender>) {
  onRender = visit;
  onTestFinished(() => {
    onRender = undefined;
  });
}

const OPENING_TEXT = 'Notes from the ridge survey.';
const NEARBY_CHART = 'Trailhead';
const DISTANT_CHART = 'Valley route';

function surveyChart(label: string): string {
  const paths = Array.from({ length: 6 }, (_, index) => [
    `  A[${label}] --> B${index}[Station ${index}]`,
    `  B${index} --> C${index}[Record light level ${index}]`,
    `  C${index} --> Z[File record]`,
  ]);
  return ['flowchart LR', ...paths.flat()].join('\n');
}

test('shows progress for pending diagrams and draws the next fence after malformed source', async () => {
  const { editor } = await renderDiagramPage(
    [
      fence('flowchart LR\nA['),
      'Reading notes',
      fence('flowchart LR\nA[Next station] --> B[Harbor]'),
    ].join('\n\n'),
    '.ProseMirror > p { height: 1200px }',
  );
  const pending = editor.view.dom.querySelectorAll('[data-component-type="mermaid"]');
  const pendingFeedback = pending[0] instanceof HTMLElement ? pending[0].innerText : '';
  await expect
    .element(
      page.getByRole('alert').getByText('Mermaid diagram failed to render.', { exact: true }),
    )
    .toBeVisible();
  await expect.element(page.getByText('Next station', { exact: true })).toBeInTheDocument();
  expect(pending[1]?.querySelector('.mw-svg-host > svg')?.textContent).toContain('Harbor');
  expect(pendingFeedback).toContain('Loading preview');
});

test('Escape cancels a held connection before leaving diagram navigation', async () => {
  const { editor } = await renderDiagramPage(
    fence('flowchart LR\n A[North] --> B[East] --> C[South]'),
  );
  const original = editor.state.doc;
  const enter = page.getByRole('button', { name: 'Pan & zoom' });
  await enter.click();
  const source = page.getByText('North', { exact: true }).element();
  const end = page.getByText('South', { exact: true }).element();
  const release = await pressPointerOn(source, 'left', 1);
  const { left, top, width, height } = end.getBoundingClientRect();
  await moveHeldPointer({ clientX: left + width / 2, clientY: top + height / 2 });
  expect(editor.view.dom.querySelector('.mw-connect-source')).not.toBeNull();
  await userEvent.keyboard('{Escape}');
  expect(editor.view.dom.querySelector('.mw-connect-source')).toBeNull();
  await release(end);
  await expect.element(enter).toHaveFocus();
  expect(editor.state.doc.eq(original)).toBe(true);
});

async function waitForCamera(editor: Editor) {
  await expect.element(page.getByRole('button', { name: 'Pan & zoom' })).toBeEnabled();
  await loadPanzoom();
  await expect
    .poll(() => editor.view.dom.querySelector<SVGSVGElement>('.mw-svg-host > svg')?.style.transform)
    .toBeTruthy();
}

function pageChart(editor: Editor): string {
  let chart = '';
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'jsxComponent') chart = String(node.attrs.props.chart);
  });
  return chart;
}

async function leaveWhileChecking(gesture: () => Promise<void>) {
  const chart = 'flowchart LR\n  A[Harbor] --> B[Road]';
  const tab = pageTab('survey.md');
  const { editor } = await renderDiagramPage(fence(chart), undefined, tab.PageTab);
  await waitForCamera(editor);
  await page.getByText('Road', { exact: true }).click();
  const drawing = Promise.withResolvers<void>();
  onTestFinished(() => drawing.resolve());
  observeRenders(() => drawing.promise);
  await gesture();
  tab.leave();
  expect(pageChart(editor)).toBe(chart);
  return { chart, editor, tab, finishCheck: drawing.resolve };
}

test.each([
  [
    'an added shape and its name',
    async () => {
      await page.getByTitle('Add connected shape').click();
      await userEvent.keyboard('Pier{Enter}');
    },
    '\n  B --> C[Pier]',
    'Pier',
    1,
  ],
  ['a duplicate', () => page.getByTitle(/^Duplicate/).click(), '\n  C[Road]', 'Road', 2],
])(
  '%s still being checked is saved when its tab is left, and is there on return',
  async (_, gesture, added, shown, times) => {
    const { chart, editor, tab, finishCheck } = await leaveWhileChecking(gesture);
    const writes = vi.fn();
    editor.on('update', writes);
    finishCheck();
    await expect.poll(() => pageChart(editor), EDIT_WAIT).toBe(chart + added);
    const saved = writes.mock.calls.length;

    tab.comeBack();
    await expect.element(page.getByRole('button', { name: 'Pan & zoom' })).toBeVisible();
    await expect
      .poll(() => page.getByText(shown, { exact: true }).elements(), EDIT_WAIT)
      .toHaveLength(times);
    expect(pageChart(editor)).toBe(chart + added);
    expect(writes).toHaveBeenCalledTimes(saved);
  },
);

test('a diagram whose tab comes back before a check ends still saves the next change', async () => {
  const { chart, editor, tab, finishCheck } = await leaveWhileChecking(() =>
    page.getByTitle(/^Duplicate/).click(),
  );
  tab.comeBack();
  finishCheck();
  await expect.poll(() => pageChart(editor), EDIT_WAIT).toBe(`${chart}\n  C[Road]`);
  if (!canvas) throw new Error('Missing diagram');
  await canvas.whenWritesSettle();
  canvas.editor.deleteEntities(['node:C']);
  await expect.poll(() => pageChart(editor), EDIT_WAIT).toBe(chart);
});

test('a change checked after its tab was left does not replace what someone else wrote meanwhile', async () => {
  const { chart, editor, finishCheck } = await leaveWhileChecking(() =>
    page.getByTitle(/^Duplicate/).click(),
  );
  const theirs = chart.replace('Harbor', 'Quay');
  const block = editor.state.doc.firstChild;
  if (!block || !canvas) throw new Error('Missing diagram');
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(0, undefined, { ...block.attrs, props: { chart: theirs } }),
  );
  finishCheck();
  expect(await canvas.whenWritesSettle()).toBe(true);
  expect(pageChart(editor)).toBe(theirs);
});

test('dragging an editable diagram background follows the pointer without dragging its block', async () => {
  const { editor } = await renderDiagramPage(fence('flowchart LR\n A[North] --> B[South]'));
  await waitForCamera(editor);
  const canvas = editor.view.dom.querySelector('.mw-svg-host');
  if (!canvas) throw new Error('Missing drawing');
  const drawingX = () => {
    const svg = canvas.querySelector('svg');
    if (!svg?.style.transform) throw new Error('Waiting for the diagram camera');
    return new DOMMatrixReadOnly(svg.style.transform).e;
  };
  const block = canvas.closest('[draggable="true"]');
  if (!block) throw new Error('Expected a draggable block');
  const drag = vi.fn();
  block.addEventListener('dragstart', drag);
  const original = editor.state.doc;
  await expect.poll(drawingX).toBe(0);
  const box = canvas.getBoundingClientRect();
  const from = { x: box.left + 38, y: box.top + 30 };
  for (const dx of [90, -90]) {
    const start = drawingX();
    await commands.mouse([{ to: from }, 'down']);
    try {
      await commands.mouse([{ to: { x: from.x + dx / 2, y: from.y }, steps: 3 }]);
      await expect.poll(drawingX).toBeCloseTo(start + dx / 2, 0);
      await commands.mouse([{ to: { x: from.x + dx, y: from.y }, steps: 3 }]);
      await expect.poll(drawingX).toBeCloseTo(start + dx, 0);
    } finally {
      await commands.mouse(['up']);
    }
    expect(drag).not.toHaveBeenCalled();
    await expect.poll(drawingX).toBeCloseTo(start + dx, 0);
    from.x += dx;
  }
  await expect.element(page.getByRole('button', { name: 'Done' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('button', { name: 'Pan & zoom' })).toBeVisible();
  expect(editor.state.doc.eq(original)).toBe(true);
});

const EDIT_WAIT = { timeout: 10_000 };

const SEQUENCE = [
  'sequenceDiagram',
  '  participant A as Alice',
  '  participant B as Bob',
  '  A->>B: First',
  '  B->>A: Second',
  '  A->>B: Last',
].join('\n');

function middleOf(text: string) {
  const { left, top, width, height } = page
    .getByText(text, { exact: true })
    .first()
    .element()
    .getBoundingClientRect();
  return { x: left + width / 2, y: top + height / 2 };
}

async function renderSequencePage() {
  const { editor } = await renderDiagramPage(
    `Route notes.\n\n${fence(SEQUENCE)}`,
    'section { height: 590px !important; padding-left: 64px }',
  );
  await waitForCamera(editor);
  const blockDrags = vi.fn();
  editor.view.dom.addEventListener('dragstart', (event) => {
    if (!event.defaultPrevented) blockDrags();
  });
  const messages = () => {
    let chart = '';
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'jsxComponent') chart = String(node.attrs.props.chart);
    });
    return chart.split('\n').flatMap((line) => (line.includes('->>') ? [line.trim()] : []));
  };
  return { editor, blockDrags, messages };
}

test('a message dragged down a page diagram moves in the sequence, not the block', async () => {
  const { editor, blockDrags, messages } = await renderSequencePage();
  const from = middleOf('First');
  const below = middleOf('Last').y + 30;
  await commands.mouse([
    { to: from },
    'down',
    { to: { x: from.x, y: from.y + 24 }, steps: 4 },
    { to: { x: from.x, y: below }, steps: 8 },
    'up',
  ]);
  await expect.poll(messages, EDIT_WAIT).toEqual(['B->>A: Second', 'A->>B: Last', 'A->>B: First']);
  expect(blockDrags).not.toHaveBeenCalled();
  expect(editor.state.doc.child(0).textContent).toBe('Route notes.');
  await userEvent.click(page.getByText('Route notes.'));
  await userEvent.keyboard('{End} Done.');
  expect(editor.state.doc.child(0).textContent).toBe('Route notes. Done.');
});

test('the grip still drags the whole block of an editable page diagram', async () => {
  const { editor, messages } = await renderSequencePage();
  const before = messages();
  const block = editor.view.dom.querySelector('[data-component-type="mermaid"]');
  if (!block) throw new Error('Missing the diagram block');
  await commands.mouse([{ to: middleOf('First') }]);
  const grip = await vi.waitUntil(() => {
    const found = document.querySelector('.ok-drag-grip');
    if (!found?.checkVisibility({ visibilityProperty: true })) return null;
    const { top, bottom } = block.getBoundingClientRect();
    const box = found.getBoundingClientRect();
    return box.top + box.height / 2 > top && box.top < bottom ? found : null;
  });
  const { left, top, height } = grip.getBoundingClientRect();
  await pressPointerOn(grip);
  const note = page.getByText('Route notes.').element().getBoundingClientRect();
  await dragPressedBlockTo(
    { clientX: left + 8, clientY: top + height / 2 },
    { clientX: note.left + 1, clientY: note.top + 2 },
  );
  const diagrams = () => editor.state.doc.children.map((node) => node.type.name === 'jsxComponent');
  await expect.poll(diagrams).toEqual([true, false]);
  expect(messages()).toEqual(before);
});

test('a message drawn from a lifeline of a page diagram is added, and the block stays', async () => {
  const { editor, blockDrags, messages } = await renderSequencePage();
  const lifeline = { x: middleOf('Alice').x, y: middleOf('First').y };
  await commands.mouse([{ to: lifeline }, { to: { x: lifeline.x + 3, y: lifeline.y } }]);
  const plus = await vi.waitUntil(() => editor.view.dom.querySelector('.mw-lifeline-plus'));
  const { left, top, width, height } = plus.getBoundingClientRect();
  const from = { x: left + width / 2, y: top + height / 2 };
  await commands.mouse([
    { to: from },
    'down',
    { to: { x: middleOf('Bob').x, y: from.y }, steps: 10 },
    'up',
  ]);
  await expect.poll(messages, EDIT_WAIT).toHaveLength(4);
  expect(messages()).toEqual(expect.arrayContaining(['A->>B: message']));
  expect(blockDrags).not.toHaveBeenCalled();
});

test('the overview follows toolbar zoom, keyboard pan and reset after motion settles', async () => {
  const { innerWidth: width, innerHeight: height } = window;
  onTestFinished(() => page.viewport(width, height));
  await page.viewport(540, 590);
  const { editor } = await renderDiagramPage(
    fence(surveyChart('Creek crossings')),
    'section { height: 590px !important }',
  );
  await waitForCamera(editor);
  await page.getByRole('button', { name: 'Pan & zoom' }).click();
  const overview = page.getByRole('button', { name: 'Diagram overview' });
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await settleAnimations();
  await expect.element(overview).toBeVisible();
  const host = editor.view.dom.querySelector('.ok-mermaid-svg');
  if (!host) throw new Error('Missing the zoomed diagram');
  const marker = overview.element().firstElementChild;
  if (!marker) throw new Error('Missing viewport in overview');
  const map = overview.element();
  const checkMarker = () => {
    const bounds = host.getBoundingClientRect();
    const drawing = host.querySelector('svg')?.getBoundingClientRect();
    if (!drawing) throw new Error('Missing the panned diagram');
    const current = marker.getBoundingClientRect();
    expect(current.width / map.clientWidth).toBeCloseTo(bounds.width / drawing.width, 2);
    expect(
      (current.left - map.getBoundingClientRect().left - map.clientLeft) / map.clientWidth,
    ).toBeCloseTo((bounds.left - drawing.left) / drawing.width, 2);
    return current.left;
  };
  const previous = checkMarker();
  await userEvent.keyboard('{ArrowRight}');
  await settleAnimations();
  expect(checkMarker()).toBeGreaterThan(previous);
  await page.getByRole('button', { name: 'Reset view' }).click();
  await settleAnimations();
  await expect.element(overview).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await settleAnimations();
  await expect.element(overview).toBeVisible();
  map.focus();
  await userEvent.keyboard('0');
  await settleAnimations();
  await expect.element(overview).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Reset view' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('button', { name: 'Pan & zoom' })).toHaveFocus();
});

test('a PDF waits past the image deadline for both a drawing and a diagram error', async () => {
  const { editor } = await renderDiagramPage(
    [
      'Field notes',
      fence('flowchart LR\nA['),
      fence('flowchart LR\nA[West harbor] --> B[East harbor]'),
    ].join('\n\n'),
  );
  expect(editor.view.dom.querySelector('.mermaid-rendering')).not.toBeNull();
  expect(editor.view.dom.querySelector('.mw-svg-host > svg')).toBeNull();
  const printed: Document[] = [];
  const frames = new MutationObserver(() => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-ok-print-frame]');
    if (frame?.contentWindow) {
      const output = frame.contentDocument;
      if (output)
        frame.contentWindow.print = () => {
          printed.push(output);
        };
    }
  });
  frames.observe(document.body, { childList: true });
  onTestFinished(() => {
    frames.disconnect();
    document.querySelector('iframe[data-ok-print-frame]')?.remove();
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const printing = printPageContent(editor.view.dom, 'Field notes', () => null);
  vi.advanceTimersByTime(10_000);
  vi.useRealTimers();
  await printing;
  expect(printed).toHaveLength(1);
  const content = printed[0]?.body;
  expect(
    content?.querySelector('.mw-svg-host > svg')?.textContent ?? '',
    'the PDF snapshot must contain the queued drawing',
  ).toContain('West harbor');
  expect(content?.querySelector('[role="alert"]')?.textContent).toContain(
    'Mermaid diagram failed to render.',
  );
  expect(content?.querySelector('.mermaid-rendering')).toBeNull();
  expect(
    content?.querySelector('[role="toolbar"][aria-label="Mermaid diagram controls"]'),
  ).toBeNull();
});

test('a PDF of a page whose diagram is never drawn ends with an error', async () => {
  const held = Promise.withResolvers<void>();
  const draw = vi.fn(() => held.promise);
  observeRenders(draw);
  const { editor } = await renderDiagramPage(fence('flowchart LR\nA[Map] --> B[Legend]'));
  await expect.poll(() => draw.mock.calls.length, { timeout: 20_000 }).toBeGreaterThan(0);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => void vi.useRealTimers());
  const ended = vi.fn();
  void printPageContent(editor.view.dom, 'Field notes', () => null).then(ended, ended);

  vi.advanceTimersByTime(DIAGRAM_LIMIT_MS);
  vi.useRealTimers();

  await expect.poll(() => ended.mock.calls).toEqual([[new Error('Diagrams not drawn in time: 1')]]);
  held.resolve();
});

test('draws cold inline diagrams outside the editor document', async () => {
  const labels = ['Harbor gate', 'Tide signal'];
  const renders: { code: string; owner: Document }[] = [];
  observeRenders((code, owner) => {
    renders.push({ code, owner });
  });

  const notes = 'Notes from the harbor survey.';
  const waypoints = Array.from({ length: 20 }, (_, index) =>
    ['```text', `Waypoint ${index + 1}: record the tide level and wind direction.`, '```'].join(
      '\n',
    ),
  );
  await renderDiagramPage(
    [
      notes,
      fence('flowchart LR\nA[Harbor gate] --> B[Survey boat]'),
      fence('sequenceDiagram\nObserver->>Recorder: Tide signal'),
      ...waypoints,
    ].join('\n\n'),
  );
  const survey = page.getByRole('region', { name: 'Survey page' });
  await expect.element(survey.getByText(notes, { exact: true })).toBeVisible();
  for (const label of labels) {
    await expect.element(survey.getByText(label, { exact: true })).toBeVisible();
    expect(
      renders.filter(({ code }) => code.includes(label)).map(({ owner }) => owner),
      `where ${label} was drawn`,
    ).toSatisfy((owners: Document[]) => owners.length > 0 && !owners.includes(document));
  }
});

test('a cold inline sequence diagram keeps the dimensions of the ordinary viewer', async () => {
  const chart = 'sequenceDiagram\nGuide->>Reader: Tide signal';
  const style = getComputedStyle(document.body);
  const faces = await document.fonts.load(`${style.fontSize} ${style.fontFamily}`, chart);
  expect(faces.length).toBeGreaterThan(0);
  const viewer = renderWithI18n(
    <section aria-label="Ordinary viewer">
      <MermaidView chart={chart} />
    </section>,
  );
  onTestFinished(() => viewer.unmount());
  const drawing = (name: string) =>
    page.getByRole('region', { name }).getByText('Tide signal', { exact: true });
  const ordinary = drawing('Ordinary viewer');
  await expect.element(ordinary).toBeVisible();
  await document.fonts.ready;
  const expected = ordinary.element().closest('svg')?.getAttribute('viewBox');
  expect(expected).toBeTruthy();
  await renderDiagramPage(fence(chart));
  const inline = drawing('Survey page');
  await expect.element(inline).toBeVisible();
  expect(inline.element().closest('svg')?.getAttribute('viewBox')).toBe(expected);
});

const schedule = `gantt
  section Planning
  Survey readers :2027-01-01, 45d
  Review proposals :2027-03-22, 10d`;

test('a Gantt chart keeps task names readable and dates apart in the page column', async () => {
  await page.viewport(1280, 860);
  const { editor } = await renderDiagramPage(fence(schedule), '.mermaid { width: 525px }');
  const task = page.getByText('Survey readers', { exact: true });
  await expect.element(task).toBeVisible();
  const label = task.element();
  if (!(label instanceof SVGTextElement)) throw new Error('Missing task label');
  expect(
    Number.parseFloat(getComputedStyle(label).fontSize) * (label.getScreenCTM()?.a ?? 0),
  ).toBeGreaterThanOrEqual(10);

  const dates = [...editor.view.dom.querySelectorAll('.tick text')]
    .filter((date) => date.checkVisibility({ visibilityProperty: true }))
    .map((date) => date.getBoundingClientRect());
  expect(dates.length).toBeGreaterThan(2);
  for (const [i, date] of dates.slice(1).entries()) {
    expect(date.left).toBeGreaterThan(dates[i].right);
  }
});

test('a Gantt task name stays inside the page even when it is wider than the column', async () => {
  const name = 'Prepare the complete illustrated field guide for the regional conservation teams';
  await page.viewport(390, 844);
  await renderDiagramPage(
    fence(`gantt
  ${name} :2027-01-01, 2d
  Survey :2027-01-03, 60d`),
    '.mermaid { width: 275px }',
  );
  const task = page.getByText(name, { exact: true });
  await expect.element(task).toBeVisible();
  const label = task.element();
  const chart = label.closest('.mermaid');
  if (!chart) throw new Error('Missing chart');
  const bounds = chart.getBoundingClientRect();
  const text = label.getBoundingClientRect();
  expect(text.left).toBeGreaterThanOrEqual(bounds.left);
  expect(text.right).toBeLessThanOrEqual(bounds.right);
});

const drawnWidth = (element: Element) => element.closest('svg')?.viewBox.baseVal.width ?? 0;

function diagramShells(editor: Editor) {
  return editor.view.dom.querySelectorAll<HTMLElement>('.mermaid');
}

test.each([
  ['a changed', 'Count visitors', 'Count visitors'],
  ['an untouched', '', 'Survey readers'],
])('a Gantt chart follows the column once %s task name is closed', async (_, typed, name) => {
  await page.viewport(1280, 860);
  const { editor } = await renderDiagramPage(
    [fence(schedule), fence('gantt\n  Paint signs :2027-01-01, 45d')].join('\n\n'),
    '.mermaid { width: 525px }',
  );
  const task = page.getByText('Survey readers', { exact: true });
  const neighbour = page.getByText('Paint signs', { exact: true });
  await expect.element(task).toBeVisible();
  await expect.element(neighbour).toBeInTheDocument();
  const label = task.element();
  const original = drawnWidth(label);
  await task.dblClick();
  for (const shell of diagramShells(editor)) shell.style.width = '845px';
  await expect.element(neighbour).toSatisfy((chart) => drawnWidth(chart) > original);
  expect(label.isConnected).toBe(true);
  await userEvent.keyboard(`${typed}{Enter}`);
  await expect
    .element(page.getByText(name, { exact: true }))
    .toSatisfy((chart) => drawnWidth(chart) > original);
  expect(markdown.serialize(editor.getJSON())).toContain(`${name} :2027-01-01`);
});

test('a Gantt chart still follows the column after a mistake in its source is undone', async () => {
  await page.viewport(1280, 860);
  const { editor } = await renderDiagramPage(fence(schedule), '.mermaid { width: 525px }');
  const task = page.getByText('Survey readers', { exact: true });
  await expect.element(task).toBeVisible();
  const original = drawnWidth(task.element());
  const write = (chart: string) =>
    act(() => {
      const block = editor.state.doc.firstChild;
      if (block?.type.name !== 'jsxComponent') throw new Error('Missing fence');
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(0, undefined, { ...block.attrs, props: { chart } }),
      );
    });
  const mistake = page.getByText('render error', { exact: false });
  write(schedule.replace('gantt', 'gant'));
  await expect.element(mistake).toBeInTheDocument();
  write(schedule);
  await expect.element(mistake).not.toBeVisible();
  diagramShells(editor)[0].style.width = '845px';
  await expect.element(task).toSatisfy((chart) => drawnWidth(chart) > original);
});

test('renders the latest source of a pending distant diagram without scrolling to it', async () => {
  const { editor, viewport } = await renderDiagramPage(
    ['Survey notes', fence('flowchart LR\nA[Old route] --> B[Camp]')].join('\n\n'),
    '.ProseMirror > p:first-child { height: 1200px }',
  );
  const paragraph = editor.view.dom.querySelector('p');
  const diagram = editor.view.dom.querySelector('[data-component-type="mermaid"]');
  if (!paragraph || !diagram) throw new Error('Missing survey paragraph or diagram');
  expect(diagram.getBoundingClientRect().top).toBeGreaterThan(
    viewport.getBoundingClientRect().bottom,
  );
  expect(diagram.querySelector('.mw-svg-host > svg')).toBeNull();

  act(() => {
    const pos = editor.state.doc.firstChild?.nodeSize;
    const block = pos === undefined ? null : editor.state.doc.nodeAt(pos);
    if (pos === undefined || block?.type.name !== 'jsxComponent') throw new Error('Missing fence');
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(pos, undefined, {
        ...block.attrs,
        props: { chart: 'flowchart LR\nA[Revised route] --> B[Camp]' },
      }),
    );
  });

  await expect.element(page.getByText('Camp', { exact: true })).toBeInTheDocument();
  const rendered = diagram.querySelector('.mw-svg-host > svg');
  expect(rendered?.textContent).toContain('Revised route');
  expect(rendered?.textContent).not.toContain('Old route');
  expect(viewport.scrollTop).toBe(0);
});

test('processes an edit while an offscreen diagram is still pending', async () => {
  const held = Promise.withResolvers<void>();
  onTestFinished(() => held.resolve());
  let distantRenders = 0;
  observeRenders((code) => {
    if (!code.includes(DISTANT_CHART)) return undefined;
    distantRenders += 1;
    return held.promise;
  });

  const { editor: survey, viewport } = await renderDiagramPage(
    [
      fence(`flowchart LR\nA[${DISTANT_CHART}] --> B[Record light level]`),
      OPENING_TEXT,
      fence(`flowchart LR\nA[${NEARBY_CHART}] --> B[Survey desk]`),
    ].join('\n\n'),
    '.ProseMirror { display: flex; flex-direction: column } .ProseMirror > :first-child { order: 1; margin-top: 2000px }',
  );
  const container = survey.view.dom;
  const distantSection = container.firstElementChild;
  if (!(distantSection instanceof HTMLElement)) throw new Error('Missing distant fence');
  await expect.element(page.getByText(NEARBY_CHART, { exact: true })).toBeVisible();

  const paragraph = page.getByText(OPENING_TEXT, { exact: true }).element();
  const editor = paragraph.closest<HTMLElement>('[contenteditable="true"]');
  const selection = document.getSelection();
  expect(distantSection.getBoundingClientRect().top).toBeGreaterThan(
    viewport.getBoundingClientRect().bottom,
  );
  if (editor === null || selection === null)
    throw new Error('The opening paragraph must be editable');

  await expect.poll(() => distantRenders).toBeGreaterThan(0);
  editor.focus({ preventScroll: true });
  selection.selectAllChildren(paragraph);
  selection.collapseToEnd();
  // oxlint-disable-next-line typescript/no-deprecated -- Runs the browser's own text insertion
  expect(document.execCommand('insertText', false, ' Revised.')).toBe(true);
  await expect.element(page.getByText(`${OPENING_TEXT} Revised.`, { exact: true })).toBeVisible();
  expect(hasRenderedLabel(container, DISTANT_CHART)).toBe(false);

  held.resolve();
  distantSection.scrollIntoView({ block: 'start' });
  await expect.element(page.getByText(DISTANT_CHART, { exact: true })).toBeVisible();
});

test('two Sankey diagrams keep their own painted link gradients', async () => {
  const chart = (from: string) => fence(`sankey-beta\n${from},Coast,2`);
  const diagrams = [];
  for (const shore of ['West', 'East']) {
    const { editor } = await renderDiagramPage(chart(shore));
    await expect.element(page.getByText(`${shore} 2`, { exact: true })).toBeVisible();
    diagrams.push(editor.view.dom);
  }
  const gradients = Array.from(diagrams, (diagram) => {
    const path = diagram.querySelector<SVGPathElement>('.mw-svg-host svg .link path');
    if (!path) throw new Error('Missing Sankey link');
    const id = /#([^)"']+)/.exec(getComputedStyle(path).stroke)?.[1];
    if (!id) throw new Error('Sankey link has no paint reference');
    const gradient = document.getElementById(id);
    expect(gradient?.closest('svg')).toBe(path.ownerSVGElement);
    expect(gradient?.querySelectorAll('stop').length).toBeGreaterThan(1);
    return id;
  });
  expect(new Set(gradients).size).toBe(2);
});

test('removing a stalled chart admits the newly visible chart after scrolling', async () => {
  const scroller = document.createElement('div');
  scroller.style.cssText = 'height: 120px; overflow: auto;';
  const charts = ['Removed', 'Previous', 'Current'].map((label) => {
    const chart = document.createElement('div');
    chart.textContent = label;
    chart.style.height = '60px';
    scroller.append(chart);
    return chart;
  });
  const [removed, previous, current] = charts;
  if (!removed || !previous || !current) throw new Error('Missing chart');
  current.style.marginTop = '300px';
  document.body.append(scroller);
  onTestFinished(() => scroller.remove());
  const started: Element[] = [];
  const first = Promise.withResolvers<void>();
  const cancel = charts.map((chart) =>
    scheduleInlineMermaid(chart, () => {
      started.push(chart);
      first.resolve();
    }),
  );
  onTestFinished(() => {
    for (const release of cancel) release();
  });
  await first.promise;
  expect(started).toEqual([removed]);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  scroller.scrollTop = scroller.scrollHeight;
  expect(previous.getBoundingClientRect().bottom).toBeLessThan(
    scroller.getBoundingClientRect().top,
  );
  expect(current.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    scroller.getBoundingClientRect().bottom,
  );
  removed.remove();
  cancel[0]?.();
  vi.runOnlyPendingTimers();
  expect(started).toEqual([removed, current]);
});

test('Next brings the only match back after a zoom, including without custom highlights', async () => {
  const chart =
    'flowchart LR\nA[Western] --> B[Central] --> C[Waterfront] --> D[Plaza] --> E[Eastern]';
  const viewer = renderWithI18n(
    <div style={{ width: 400, height: 360 }}>
      <MermaidView chart={chart} className="h-full" />
    </div>,
  );
  onTestFinished(() => viewer.unmount());
  const target = page.getByRole('img').getByText('Western', { exact: true });
  await expect.element(target).toBeVisible();
  await loadPanzoom();
  const host = target.element().closest('.ok-mermaid-svg');
  if (!host) throw new Error('Missing diagram viewport');
  await expect.poll(() => host.querySelector('svg')?.style.transform).toBeTruthy();
  const saved = Object.getOwnPropertyDescriptor(CSS, 'highlights');
  Reflect.deleteProperty(CSS, 'highlights');
  expect(CSS.highlights).toBeUndefined();
  onTestFinished(() => {
    if (saved) Object.defineProperty(CSS, 'highlights', saved);
    else Reflect.deleteProperty(CSS, 'highlights');
  });
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  const bar = page.getByTestId('find-replace-bar');
  await bar.getByRole('textbox', { name: 'Find', exact: true }).fill('Western');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  const left = () =>
    target.element().getBoundingClientRect().left - host.getBoundingClientRect().left;
  const zoom = page.getByRole('button', { name: 'Zoom in', exact: true });
  for (let i = 0; i < 4; i++) {
    await zoom.click();
    await settleAnimations();
  }
  expect(left()).toBeLessThan(0);
  await bar.getByRole('button', { name: 'Next match', exact: true }).click();
  await expect.poll(left).toBeGreaterThan(0);
  await expect
    .poll(
      () =>
        viewer.container.querySelector('[data-diagram-find-active]')?.getBoundingClientRect().left,
    )
    .toBeCloseTo(target.element().getBoundingClientRect().left, 0);
});

test('a shorter result set cannot bring back an old diagram position', async () => {
  const viewer = renderWithI18n(
    <MermaidView chart={'flowchart LR\nA[Harbor] --> B[harbor] --> C[harbor]'} />,
  );
  onTestFinished(() => viewer.unmount());
  await expect.element(page.getByText('Harbor', { exact: true })).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  const bar = page.getByTestId('find-replace-bar');
  await bar.getByRole('textbox', { name: 'Find', exact: true }).fill('Harbor');
  await expect.element(bar).toMatchTextContent(/1 \/ 3/);
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  await expect.element(bar).toMatchTextContent(/3 \/ 3/);
  const toggle = bar.getByRole('button', { name: 'Match case' });
  await toggle.click();
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  await bar.getByRole('button', { name: 'Next match', exact: true }).click();
  await toggle.click();
  await expect.element(bar).toMatchTextContent(/1 \/ 3/);
});

test('closing the second diagram search preserves the first highlight', async () => {
  const drawing = renderWithI18n(
    <>
      <section aria-label="Left chart">
        <MermaidView documentPath="left.mmd" chart={'flowchart LR\nA[Travel] --> B[Stop]'} />
      </section>
      <section aria-label="Right chart">
        <MermaidView documentPath="right.mmd" chart={'flowchart LR\nA[Stay] --> B[Rest]'} />
      </section>
    </>,
  );
  onTestFinished(() => drawing.unmount());
  for (const [file, region, word] of [
    ['left.mmd', 'Left chart', 'Travel'],
    ['right.mmd', 'Right chart', 'Stay'],
  ]) {
    const chart = page.getByRole('region', { name: region });
    await expect.element(chart.getByText(word, { exact: true })).toBeVisible();
    act(() => getDiagramFind(file)?.());
    await chart.getByRole('textbox', { name: 'Find', exact: true }).fill(word);
    await expect
      .element(chart.getByTestId('find-replace-bar').getByRole('status'))
      .toMatchTextContent(/1 \/ 1/);
  }
  const marked = () =>
    Array.from(
      CSS.highlights.get('ok-find-active') ?? [],
      (r) => r.startContainer.textContent,
    ).sort();
  expect(marked()).toEqual(['Stay', 'Travel']);
  await userEvent.keyboard('{Escape}');
  expect(marked()).toEqual(['Travel']);
});

describe('a label edited in the diagram', () => {
  beforeEach(() => {
    canvas = undefined;
  });

  const saved = (editor: Editor) => markdown.serialize(editor.getJSON());

  const label = (text: string) =>
    page.getByRole('region', { name: 'Survey page' }).getByText(text, { exact: true });

  const focusedLabel = () =>
    document.activeElement?.closest('.ok-mermaid-svg [contenteditable="true"]');

  async function openLabel(target: Locator): Promise<HTMLElement> {
    await expect.element(target).toBeVisible();
    await target.dblClick();
    await expect.poll(focusedLabel).toBeTruthy();
    const editing = document.activeElement;
    if (!(editing instanceof HTMLElement)) throw new Error('The label did not open for typing');
    return editing;
  }

  const openLabels = (editor: Editor) =>
    editor.view.dom.querySelectorAll('.ok-mermaid-svg [contenteditable="true"]').length;

  test('typing follows a phrase inserted after a space in a diagram label', async () => {
    const { editor } = await renderDiagramPage(fence('sequenceDiagram\nGuide->>Reader: Signal'));
    await openLabel(label('Signal'));
    await userEvent.keyboard('{End} ');
    await cdp().send('Input.insertText', { text: 'from the ' });
    await userEvent.keyboard('dock{Enter}');
    await expect.poll(() => saved(editor)).toContain('Guide->>Reader: Signal from the dock');
  });

  function holdPauses() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  test.each([
    ['flowchart', 'flowchart LR\nA[Harbor] --> B[Road]'],
    ['class', 'classDiagram\nclass Harbor\nHarbor --> Road'],
    ['sequence', 'sequenceDiagram\nGuide->>Reader: Harbor'],
  ])(
    'a %s label still being typed is saved when its tab is hidden, and shown on return',
    async (_, chart) => {
      const tab = pageTab('survey.md');
      const { editor } = await renderDiagramPage(fence(chart), undefined, tab.PageTab);
      await openLabel(label('Harbor'));
      holdPauses();
      await userEvent.keyboard('Pier');
      expect(saved(editor)).toContain(chart);

      tab.leave();
      expect(saved(editor)).toContain(chart.replaceAll('Harbor', 'Pier'));

      vi.useRealTimers();
      tab.comeBack();
      await expect.element(label('Pier')).toBeVisible();
      expect(saved(editor)).toContain(chart.replaceAll('Harbor', 'Pier'));
    },
  );

  test.each([
    ['flowchart', 'flowchart LR\nA[Harbor] --> B[Road]'],
    ['class', 'classDiagram\nclass Harbor\nHarbor --> Road'],
    ['sequence', 'sequenceDiagram\nGuide->>Reader: Harbor'],
  ])(
    'a %s label still being typed is saved when a diagram file changes to its source',
    async (kind, chart) => {
      const document = new Y.Doc();
      const source = document.getText('source');
      source.insert(0, chart);
      const awareness = new Awareness(document);
      const provider = { document, awareness, on() {}, off() {} } as unknown as HocuspocusProvider;
      const file = (isSourceMode: boolean) => (
        <MermaidDocEditor
          documentPath={`${kind}.mmd`}
          provider={provider}
          isSourceMode={isSourceMode}
        />
      );
      const drawing = renderWithI18n(file(false));
      onTestFinished(() => {
        drawing.unmount();
        awareness.destroy();
        document.destroy();
      });
      await openLabel(page.getByText('Harbor', { exact: true }));
      holdPauses();
      await userEvent.keyboard('Pier');
      expect(source.toString()).toBe(chart);

      drawing.rerender(file(true));
      expect(source.toString()).toBe(chart.replaceAll('Harbor', 'Pier'));
      vi.useRealTimers();
      await expect
        .element(page.getByRole('textbox', { name: 'Mermaid diagram' }))
        .toMatchTextContent(/Pier/);
    },
  );

  test('a diagram that someone else empties stays empty beside a label still being typed', async () => {
    const { editor } = await renderDiagramPage(fence('flowchart LR\nA[Harbor] --> B[Road]'));
    await openLabel(label('Harbor'));
    holdPauses();
    await userEvent.keyboard('Pier');

    const block = editor.state.doc.firstChild;
    if (!block) throw new Error('Missing diagram');
    await act(async () => {
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(0, undefined, { ...block.attrs, props: { chart: '' } }),
      );
    });
    expect(focusedLabel()).toBeNull();
    expect(editor.state.doc.firstChild?.attrs).toMatchObject({
      componentName: 'MermaidFence',
      props: { chart: '' },
    });
  });

  async function changeChart(editor: Editor, chart: string) {
    const block = editor.state.doc.firstChild;
    if (!block || !canvas) throw new Error('Missing diagram');
    await act(async () => {
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(0, undefined, { ...block.attrs, props: { chart } }),
      );
    });
    expect(canvas.editor.code).toBe(chart);
    return canvas;
  }

  test.each(['before', 'after'])(
    'saves a label opened %s a teammate leaves a connection unfinished',
    async (when) => {
      const chart = 'flowchart LR\nA[Trail] --> B[Camp]';
      const { editor } = await renderDiagramPage(fence(chart));
      await waitForCamera(editor);
      if (when === 'before') await openLabel(label('Trail'));
      const unfinished = `${chart}\nB -->`;
      const view = await changeChart(editor, unfinished);
      if (when === 'after') {
        await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
        await openLabel(label('Trail'));
      }
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Forest{Enter}');
      await view.whenWritesSettle();
      const renamed = unfinished.replace('Trail', 'Forest');
      expect(pageChart(editor)).toBe(renamed);
      await view.render();
      expect(label('Trail').query()).toBeVisible();
      await label('Trail').dblClick();
      await view.whenWritesSettle();
      expect(focusedLabel()).toBeNull();
      expect(editor.view.dom.querySelector('.mw-canvas [role=status]')?.textContent).toContain(
        'Cannot edit a replaced item safely',
      );
      expect(pageChart(editor)).toBe(renamed);
      await openLabel(label('Camp'));
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Lake{Enter}');
      await view.whenWritesSettle();
      const both = renamed.replace('Camp', 'Lake');
      expect(pageChart(editor)).toBe(both);
      await changeChart(editor, `${both} A`);
      await view.render();
      const reopened = await openLabel(label('Forest'));
      expect(reopened.textContent).toBe('Forest');
    },
  );

  test.each([
    ['quadrantChart\n  title Reach', 'Bay: [0.3, 0.6]', 'Bay: [0.3, ]', 'Bay'],
    ['journey\n  title Trip\n  section Hike', 'Set out: 5: Team', 'Set out 5 Team', 'Set out'],
    ['gitGraph', 'commit id: "Start"', 'commit id: "Start', 'Start'],
  ])('Edit line opens the current source to repair %s', async (header, line, broken, shown) => {
    const chart = `${header}\n  ${line}`;
    const { editor } = await renderDiagramPage(fence(chart));
    await waitForCamera(editor);
    const view = await changeChart(editor, chart.replace(line, broken));
    await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
    await label(shown).first().click();
    await page.getByTitle('Edit line', { exact: true }).click();
    await view.whenWritesSettle();
    expect(focusedLabel()?.textContent).toBe(broken);
    await userEvent.keyboard(
      `{ControlOrMeta>}a{/ControlOrMeta}${line.replaceAll('[', '[[')}{Enter}`,
    );
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(chart);
    await expect.poll(() => view.renderError, EDIT_WAIT).toBeNull();
  });

  test.each([
    [
      'class',
      'classDiagram\n  Track <|-- Road',
      '  class Track {\n    +int length\n  }',
      '  class Path {',
      'Track',
      'Rename class',
    ],
    [
      'entity',
      'erDiagram\n  ROAD ||--o{ TRACK : has',
      '  TRACK {\n    int length\n  }',
      '  PATH {',
      'TRACK',
      'Rename entity',
    ],
    [
      'participant',
      'sequenceDiagram\n  Hiker->>Guide: Hi\n  Guide->>Hiker: Welcome',
      '',
      '  Guide->>',
      'Guide',
      'Rename',
    ],
    [
      'requirement',
      'requirementDiagram\n  requirement Track {\n    id: 1\n    text: Route\n  }\n  element Map {\n    type: file\n  }\n  Map - satisfies -> Track',
      '',
      '  Track -',
      'Track',
      'Edit text',
    ],
  ])(
    'refuses a partial rename when unfinished source refers to the %s',
    async (_, start, end, partial, name, button) => {
      const chart = [start, end].filter(Boolean).join('\n');
      const { editor } = await renderDiagramPage(
        fence(chart),
        'section { height: 700px !important }',
      );
      await waitForCamera(editor);
      const unfinished = [start, partial, end].filter(Boolean).join('\n');
      const view = await changeChart(editor, unfinished);
      await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
      await label(name).first().click();
      await page.getByTitle(button, { exact: true }).click();
      await expect.poll(() => focusedLabel()?.textContent, EDIT_WAIT).toBe(name);
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Forest{Enter}');
      await view.whenWritesSettle();
      expect(pageChart(editor)).toBe(unfinished);
      expect(editor.view.dom.querySelector('.mw-action-status')?.textContent).toContain(
        'Cannot apply this edit safely',
      );
    },
  );

  test('leaving a tab cannot publish a partial class rename before a teammate types again', async () => {
    const tab = pageTab('survey.md');
    const chart = 'classDiagram\n  Track <|-- Road\n  class Track {\n    +int length\n  }';
    const { editor } = await renderDiagramPage(fence(chart), undefined, tab.PageTab);
    await waitForCamera(editor);
    const unfinished = chart.replace('  class Track', '  class Path {\n  class Track');
    const view = await changeChart(editor, unfinished);
    await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
    await label('Track').first().click();
    await page.getByTitle('Rename class', { exact: true }).click();
    await expect.poll(() => focusedLabel()?.textContent, EDIT_WAIT).toBe('Track');
    const drawing = Promise.withResolvers<void>();
    onTestFinished(() => drawing.resolve());
    observeRenders(() => drawing.promise);
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Forest');
    tab.leave();
    const hidden = pageChart(editor);
    const next = (source: string) => source.replace('Path {', 'Path {\n    +');
    const block = editor.state.doc.firstChild;
    if (!block) throw new Error('Missing diagram');
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(0, undefined, {
        ...block.attrs,
        props: { chart: next(hidden) },
      }),
    );
    drawing.resolve();
    await view.whenWritesSettle();
    expect([hidden, pageChart(editor)]).toEqual([unfinished, next(unfinished)]);
  });

  test('a message keeps its identity after a participant moves it down a line', async () => {
    const chart = 'sequenceDiagram\nA->>B: Trail';
    const { editor } = await renderDiagramPage(fence(chart));
    await waitForCamera(editor);
    const moved = chart.replace('A->>', 'participant A\nA->>');
    const view = await changeChart(editor, moved);
    await view.render();
    await openLabel(label('Trail'));
    const unfinished = `${moved}\nB->>`;
    await changeChart(editor, unfinished);
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Forest{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(unfinished.replace('Trail', 'Forest'));
  });

  const classChart = 'classDiagram\nclass Map {\n +int width\n +int height\n}';

  test.each([
    ['class member', classChart, 'X -->', '+int height'],
    [
      'state description',
      'stateDiagram-v2\n state "Building" as L\n Idle --> L\n L : size\n L : height\n L : width',
      'X -->',
      'height',
    ],
    [
      'entity attribute',
      'erDiagram\n  E {\n    int width\n    long height\n  }',
      'X ||--',
      'height',
    ],
  ])('a moved %s can be renamed while a connection is unfinished', async (_, chart, line, name) => {
    const { editor } = await renderDiagramPage(fence(chart));
    await waitForCamera(editor);
    const unfinished = chart.replace('\n', `\n${line}\n`);
    const view = await changeChart(editor, unfinished);
    await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
    const input = await openLabel(label(name));
    expect(input.textContent).toBe(name);
    await userEvent.keyboard('{End}Limit{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(unfinished.replace('height', 'heightLimit'));
  });

  test('a class member follows edits above and below its row', async () => {
    const { editor } = await renderDiagramPage(fence(classChart));
    await waitForCamera(editor);
    const below = `${classChart}\nX -->`;
    const view = await changeChart(editor, below);
    await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
    const both = below.replace('class Map', '%% Dimensions\nclass Map');
    await changeChart(editor, both);
    await view.render();
    await openLabel(label('+int height'));
    await userEvent.keyboard('{End}Limit{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(both.replace('height', 'heightLimit'));
  });

  const erChart = 'erDiagram\n E {\n  int width\n  long height\n }\n F {\n  int length\n }';

  test.each([
    ['class member', classChart, 'X -->', '+int height', classChart.replace('height', 'depth')],
    [
      'duplicate row',
      classChart,
      'X -->',
      '+int height',
      classChart.replace(' +int width', ' +int height\n +int width'),
    ],
    [
      'moved attribute',
      erChart,
      'X ||--',
      'height',
      erChart.replace('  long height\n', '').replace('  int length', '  long height\n  int length'),
    ],
    [
      'node',
      'flowchart LR\nA[Trail] --> B[Camp]',
      'X -->',
      'Trail',
      'flowchart LR\nA[Summit] --> B[Camp]',
    ],
    [
      'pie slice',
      'pie\n "Trail" : 1\n "Camp" : 2',
      ' "B" :',
      'Trail',
      'pie\n "Summit" : 1\n "Camp" : 2',
    ],
  ])(
    'refuses to edit a stale %s on the previous drawing',
    async (kind, chart, line, previous, next) => {
      const { editor } = await renderDiagramPage(fence(chart));
      await waitForCamera(editor);
      const view = await changeChart(editor, `${chart}\n${line}`);
      await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
      const changed = `${next}\n${line}`;
      await changeChart(editor, changed);
      await view.render();
      if (kind === 'pie slice') {
        await label(previous).click();
        await page.getByTitle('Edit label').click();
      } else {
        await label(previous).dblClick();
      }
      await view.whenWritesSettle();
      expect(focusedLabel()).toBeNull();
      expect(editor.view.dom.querySelector('.mw-canvas [role=status]')?.textContent).toContain(
        'Cannot edit',
      );
      expect(pageChart(editor)).toBe(changed);
    },
  );

  test.each([
    ['typed', () => userEvent.keyboard('li'), 'Signal li', () => userEvent.keyboard('ght')],
    [
      'composed',
      () =>
        cdp().send('Input.imeSetComposition', { text: 'li', selectionStart: 2, selectionEnd: 2 }),
      'Signal',
      () => cdp().send('Input.insertText', { text: 'light' }),
    ],
  ])(
    'a half-%s word stays unsaved until its pause when someone else changes the diagram',
    async (_, begin, afterPause, end) => {
      const { editor } = await renderDiagramPage(fence('flowchart LR\nA[Signal] --> B[Reply]'));
      const states: string[] = [];
      editor.on('update', () => states.push(saved(editor)));
      await openLabel(label('Signal'));
      await userEvent.keyboard('{End} ');
      holdPauses();
      await begin();

      const block = editor.state.doc.firstChild;
      if (!block) throw new Error('Missing diagram');
      const chart = String(block.attrs.props.chart).replace('Reply', 'Answer');
      await act(async () => {
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(0, undefined, { ...block.attrs, props: { chart } }),
        );
      });
      if (!canvas) throw new Error('Missing canvas');
      await canvas.whenWritesSettle();
      expect(states.join()).toContain('Answer');
      expect(states.join()).not.toContain('Signal li');
      expect(focusedLabel()?.textContent).toContain('Signal li');

      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
      await canvas.whenWritesSettle();
      expect(saved(editor)).toContain(`A[${afterPause}] --> B[Answer]`);

      await end();
      await userEvent.keyboard('{Enter}');
      await canvas.whenWritesSettle();
      expect(saved(editor)).toContain('A[Signal light] --> B[Answer]');
    },
  );

  test.each([
    ['Gantt', schedule, 'Survey readers', 'ControlOrMeta'],
    ['flowchart', 'flowchart LR\nA[Dock] --> B[Beach]', 'Dock', 'Meta'],
    ['sequence', 'sequenceDiagram\nGuide->>Reader: Tide signal', 'Tide signal', 'ControlOrMeta'],
  ])('Select All replaces just the %s label', async (_, chart, name, modifier) => {
    const source = ['Field notes', fence(chart), 'End of survey'].join('\n\n');
    const { editor } = await renderDiagramPage(source);
    await label(name).dblClick();
    await userEvent.keyboard(`{ArrowRight}{${modifier}>}a{/${modifier}}Harbor{Enter}`);
    await expect.poll(() => saved(editor)).toBe(`${source.replace(name, 'Harbor')}\n`);
  });

  test.each([
    ['node', 'flowchart LR\nA[Harbor] -->|Signal| B[Road]', 'Harbor'],
    ['edge', 'flowchart LR\nA[Harbor] -->|Signal| B[Road]', 'Signal'],
    ['message', 'sequenceDiagram\nGuide->>Reader: Signal', 'Signal'],
  ])('Find searches the live %s without ending the edit', async (_, chart, word) => {
    const { editor } = await renderDiagramPage(fence(chart));
    await label(word).dblClick();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Lighthouse');
    const editing = document.activeElement;
    await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
    const find = page.getByRole('textbox', { name: 'Find', exact: true });
    await expect.element(find).toHaveFocus();
    await find.fill('Lighthouse');
    const bar = page.getByTestId('find-replace-bar');
    await expect.element(bar).toHaveAttribute('data-find-total', '1');
    await find.fill(word);
    await expect.element(bar).toHaveAttribute('data-find-total', '0');
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => document.activeElement).toBe(editing);
    await userEvent.keyboard('{Escape}');
    await expect
      .poll(() =>
        editor.view.dom.querySelector('.mw-inplace-editor, .mw-svg-host [contenteditable="true"]'),
      )
      .toBeNull();
    await expect.element(label(word)).toBeVisible();
    await expect.poll(() => saved(editor)).toContain(chart);
  });

  test('a press inside Find keeps the draft while leaving both commits it', async () => {
    const { editor } = await renderDiagramPage(
      ['Harbor notes', fence('sequenceDiagram\nGuide->>Reader: Signal')].join('\n\n'),
    );
    await label('Signal').dblClick();
    await userEvent.keyboard(
      '{ControlOrMeta>}a{/ControlOrMeta}Bright{ControlOrMeta>}f{/ControlOrMeta}',
    );
    const field = page.getByRole('textbox', { name: 'Find', exact: true });
    await field.fill('Absent');
    const bar = page.getByTestId('find-replace-bar');
    await bar.getByRole('status').click();
    expect(field.element()).toHaveFocus();
    const next = bar.getByRole('button', { name: 'Next match', exact: true });
    await expect.element(next).toBeDisabled();
    await clickWithPointer(next.element());
    expect(field.element()).toHaveFocus();
    expect(saved(editor)).toContain('Reader: Signal');
    await label('Harbor notes').click();
    await expect.element(bar).not.toBeInTheDocument();
    await expect.poll(() => saved(editor)).toContain('Reader: Bright');
  });

  test('closing Find leaves a draft ready for more typing and Enter', async () => {
    const { editor } = await renderDiagramPage(fence('sequenceDiagram\nGuide->>Reader: Signal'));
    await label('Signal').dblClick();
    await userEvent.keyboard(
      '{ControlOrMeta>}a{/ControlOrMeta}Bright{ArrowLeft}{ArrowLeft}{ArrowLeft}{ControlOrMeta>}f{/ControlOrMeta}',
    );
    const field = page.getByRole('textbox', { name: 'Find', exact: true });
    await expect.element(field).toHaveFocus();
    await field.fill('Bright');
    await page.getByRole('button', { name: 'Close find' }).click();
    expect(saved(editor)).toContain('Reader: Signal');
    await userEvent.keyboard('X{Enter}');
    await expect.poll(() => saved(editor)).toContain('Reader: BriXght');
  });

  test('Find in Mermaid source searches the code, not the preview', async () => {
    const { editor } = await renderDiagramPage(
      fence('flowchart LR\n%% Secretmoss\nA[Harbor] --> B[Road]'),
    );
    await expect.element(label('Harbor')).toBeVisible();
    editor.view.dom.querySelector<HTMLElement>('[data-testid="jsx-component-edit-btn"]')?.click();
    const source = page.getByTestId('ok-code-preview-edit-modal-source');
    await expect.element(source.getByRole('textbox')).toBeVisible();
    await expect
      .element(
        page.getByTestId('ok-code-preview-edit-modal-preview').getByText('Harbor', { exact: true }),
      )
      .toBeVisible();
    await source.getByRole('textbox').click();
    await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
    expect(source.element().querySelector('.cm-search')).toBeTruthy();
    expect(document.querySelector('[data-testid="find-replace-bar"]')).toBeNull();
    await userEvent.keyboard('Secretmoss{Enter}');
    expect(source.element().querySelector('.cm-searchMatch')?.textContent).toContain('Secretmoss');
    await userEvent.keyboard('{Escape}');
    await expect.element(source.getByRole('textbox')).toHaveFocus();
    await userEvent.keyboard(isMacOS() ? '{Meta>}{Alt>}f{/Alt}{/Meta}' : '{Control>}h{/Control}');
    await expect.poll(() => document.activeElement?.closest('.cm-search')).toBeTruthy();
    const content = source.element().querySelector<HTMLElement>('.cm-content');
    if (!content) throw new Error('Missing source editor');
    content.focus();
    await userEvent.keyboard('{Escape}');
    await expect.element(source.getByRole('textbox')).toHaveFocus();
    expect(source.element().querySelector('.cm-search')).toBeNull();
  });

  test('Find on the expanded canvas stays inside the dialog', async () => {
    const { editor } = await renderDiagramPage(
      fence('flowchart LR\nA[Harbor] -->|Signal| B[Road]'),
    );
    await expect.element(label('Harbor')).toBeVisible();
    editor.view.dom.querySelector<HTMLElement>('[data-testid="jsx-component-expand-btn"]')?.click();
    const dialog = page.getByRole('dialog', { name: 'Mermaid diagram' });
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText('Signal', { exact: true })).toBeVisible();
    await expect.element(dialog).toSatisfy((shown) => shown.contains(document.activeElement));
    await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
    const query = dialog.getByRole('textbox', { name: 'Find', exact: true });
    await expect.element(query).toHaveFocus();
    await query.fill('Signal');
    await expect
      .element(dialog.getByTestId('find-replace-bar'))
      .toHaveAttribute('data-find-total', '1');
    await userEvent.keyboard('{Escape}');
    await expect.element(query).not.toBeInTheDocument();
    await expect.element(dialog).toBeVisible();
  });

  test('Select All on a Russian keyboard replaces just the label', async () => {
    const source = ['Field notes', fence('flowchart LR\nA[Dock] --> B[Beach]')].join('\n\n');
    const { editor } = await renderDiagramPage(source);
    await label('Dock').dblClick();
    await userEvent.keyboard('{ArrowRight}');
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ф',
        code: 'KeyA',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await userEvent.keyboard('Harbor{Enter}');
    await expect.poll(() => saved(editor)).toBe(`${source.replace('Dock', 'Harbor')}\n`);
  });

  test('writes the text into the fence as it is typed, and Escape puts label and fence back', async () => {
    const source = `${fence('flowchart LR\n  A[Start] --> B["`**Bold** finish`"]')}\n`;
    const { editor } = await renderDiagramPage(source);

    await openLabel(label('Start'));
    await userEvent.keyboard('Cancelled');
    await expect.poll(() => saved(editor)).toContain('A[Cancelled]');
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => openLabels(editor)).toBe(0);
    await expect.element(label('Start')).toBeVisible();
    expect(saved(editor)).toBe(source);

    await openLabel(label('Bold'));
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => openLabels(editor)).toBe(0);
    await expect.element(label('Bold')).toBeVisible();
    expect(label('Bold').element().getAttribute('font-weight')).toBe('bold');
    expect(saved(editor)).toBe(source);
  });

  test('a background drag moves Escape out of the label without reverting the edit', async () => {
    const { editor } = await renderDiagramPage(fence('flowchart LR\n A[Start] --> B[Finish]'));
    await waitForCamera(editor);
    await openLabel(label('Start'));
    await userEvent.keyboard('Revised');
    await expect.poll(() => saved(editor)).toContain('A[Revised]');
    const canvas = editor.view.dom.querySelector('.mw-svg-host');
    if (!canvas) throw new Error('Missing drawing');
    const original = canvas.querySelector('svg');
    const { left, top } = canvas.getBoundingClientRect();
    await commands.mouse([
      { to: { x: left + 38, y: top + 30 } },
      'down',
      { to: { x: left + 98, y: top + 30 }, steps: 4 },
      'up',
    ]);
    await expect.element(page.getByRole('button', { name: 'Done' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => openLabels(editor)).toBe(0);
    expect(saved(editor)).toContain('A[Revised]');
    await expect.element(page.getByRole('button', { name: 'Pan & zoom' })).toHaveFocus();
    await expect
      .poll(() => {
        const svg = canvas.querySelector('svg');
        if (svg === original || !svg?.style.transform) return undefined;
        return new DOMMatrixReadOnly(svg.style.transform).e;
      })
      .toBeCloseTo(60, 0);
  });

  test('closing the enlarged diagram saves the label still being typed', async () => {
    const source = `${fence('flowchart LR\n  A[Start] --> B[Finish]')}\n`;
    const { editor } = await renderDiagramPage(source);
    await expect.element(label('Start')).toBeVisible();
    await page
      .getByRole('toolbar', { name: 'Mermaid diagram controls' })
      .getByRole('button', { name: 'Expand diagram' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Mermaid diagram' });
    await openLabel(dialog.getByText('Start', { exact: true }));
    observeRenders((code) =>
      code.includes('Begin') ? new Promise((resolve) => setTimeout(resolve, 600)) : undefined,
    );
    await userEvent.keyboard('Begin');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.poll(() => saved(editor)).toBe(source.replace('Start', 'Begin'));
  });

  test('closing the enlarged diagram waits once when the typed text cannot be saved', async () => {
    const source = `${fence('flowchart LR\n  A[Start] --> B[Finish]')}\n`;
    const { editor } = await renderDiagramPage(source);
    await expect.element(label('Start')).toBeVisible();
    await page
      .getByRole('toolbar', { name: 'Mermaid diagram controls' })
      .getByRole('button', { name: 'Expand diagram' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Mermaid diagram' });
    await openLabel(dialog.getByText('Start', { exact: true }));
    observeRenders((code) => {
      if (code.includes('Begin')) throw new Error('Cannot draw this text');
    });
    await userEvent.keyboard('Begin');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect
      .poll(() => document.querySelector('[role="dialog"] .mw-action-status')?.textContent)
      .toContain('Cannot apply this edit safely');
    await expect
      .poll(() => document.querySelector('[role="dialog"] [contenteditable="true"]')?.textContent)
      .toContain('Begin');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(saved(editor)).toBe(source);
  });

  test('closing the enlarged diagram from the keyboard goes through once the refusal is on screen', async () => {
    const source = `${fence('flowchart LR\n  A[Start] --> B[Finish]')}\n`;
    const { editor } = await renderDiagramPage(source);
    await expect.element(label('Start')).toBeVisible();
    await page
      .getByRole('toolbar', { name: 'Mermaid diagram controls' })
      .getByRole('button', { name: 'Expand diagram' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Mermaid diagram' });
    await openLabel(dialog.getByText('Start', { exact: true }));
    observeRenders((code) => {
      if (code.includes('Begin')) throw new Error('Cannot draw this text');
    });
    await userEvent.keyboard('Begin{Enter}');
    await expect
      .poll(() => document.querySelector('[role="dialog"] .mw-action-status')?.textContent)
      .toContain('Cannot apply this edit safely');
    const close = dialog.getByRole('button', { name: 'Close' });
    act(() => (close.element() as HTMLElement).focus());
    await expect.element(close).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(dialog).not.toBeInTheDocument();
    expect(saved(editor)).toBe(source);
  });

  test('closing the enlarged diagram waits for a second refused text after the first was corrected', async () => {
    const source = `${fence('flowchart LR\n  A[Start] --> B[Finish]')}\n`;
    const { editor } = await renderDiagramPage(source);
    await expect.element(label('Start')).toBeVisible();
    await page
      .getByRole('toolbar', { name: 'Mermaid diagram controls' })
      .getByRole('button', { name: 'Expand diagram' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Mermaid diagram' });
    const openText = () =>
      document.querySelector('[role="dialog"] [contenteditable="true"]')?.textContent ?? '';
    observeRenders((code) => {
      if (code.includes('Broken')) throw new Error('Cannot draw this text');
    });
    await openLabel(dialog.getByText('Start', { exact: true }));
    await userEvent.keyboard('Broken');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.poll(openText).toContain('Broken');
    act(() => {
      const open = document.querySelector<HTMLElement>('[role="dialog"] [contenteditable="true"]');
      if (!open) throw new Error('the refused label closed');
      open.focus();
      getSelection()?.selectAllChildren(open);
    });
    await userEvent.keyboard('Begin{Enter}');
    await expect.poll(() => saved(editor)).toBe(source.replace('Start', 'Begin'));

    await openLabel(dialog.getByText('Finish', { exact: true }));
    await userEvent.keyboard('Broken');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect
      .poll(() => document.querySelector('[role="dialog"] .mw-action-status')?.textContent)
      .toContain('Cannot apply this edit safely');
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(openText()).toContain('Broken');
    expect(dialog.element().hasAttribute('data-closed')).toBe(false);
  });

  function lines(element: Element): string[] {
    const range = document.createRange();
    const found = [''];
    let top: number | undefined;
    const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node instanceof Text; node = texts.nextNode()) {
      for (let at = 0; at < node.length; at++) {
        range.setStart(node, at);
        range.setEnd(node, at + 1);
        const [box] = range.getClientRects();
        if (box) {
          if (top !== undefined && Math.abs(box.top - top) > 2) found.push('');
          top = box.top;
        }
        found[found.length - 1] += node.data[at];
      }
    }
    return found.map((line) => line.trim());
  }

  test('keeps its line breaks when it opens, and its box grows with the text', async () => {
    const { editor } = await renderDiagramPage(
      [
        fence(
          'flowchart TD\n  A[Ask] --> B{A browser action, a call that leaves the sandbox, or a tool that always asks?}',
        ),
        fence('flowchart LR\n  C[Go] --> D[End]'),
      ].join('\n\n'),
    );
    await expect.element(label('Ask')).toBeVisible();
    const question = editor.view.dom.querySelector('.mw-svg-host g.node[data-id="B"] text');
    if (!question) throw new Error('The wrapped label was not drawn');
    const wrapped = lines(question);
    expect(wrapped.length).toBeGreaterThan(1);
    expect(lines(await openLabel(page.elementLocator(question)))).toEqual(wrapped);
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => openLabels(editor)).toBe(0);

    const text = await openLabel(label('Go'));
    const box = (id: string) => {
      const shape = editor.view.dom.querySelector(`.ok-mermaid-svg g.node[data-id="${id}"] rect`);
      if (!shape) throw new Error(`No box for ${id}`);
      return shape.getBoundingClientRect();
    };
    const before = box('C').height;
    await userEvent.keyboard('{ArrowRight} and a much longer label');
    const range = document.createRange();
    range.selectNodeContents(text);
    await expect
      .poll(() => box('C').right + 1 - range.getBoundingClientRect().right)
      .toBeGreaterThanOrEqual(0);
    await expect.poll(() => box('C').height).toBeGreaterThan(before);
    expect(box('C').right).toBeLessThanOrEqual(box('D').left);
    expect(text.isContentEditable).toBe(true);
  });
});

describe('a diagram renderer that fails to load once', () => {
  async function failRendererRequests() {
    const { url } = await import('../build/mermaid-layout-entry.ts?layout-asset');
    await commands.servePathBytes({
      pathname: new URL(url, location.href).pathname,
      contentType: 'text/javascript',
      status: 404,
      body: '',
    });
    onTestFinished(() => commands.stopServingPathBytes());
  }

  const addDiagram = (editor: Editor, chart: string) =>
    act(async () => {
      editor.commands.insertContentAt(
        editor.state.doc.content.size,
        markdown.parse(fence(chart)).content ?? [],
      );
    });

  const shown = (text: string) => page.getByText(text, { exact: true });
  const reload = page.getByRole('button', { name: 'Reload' });

  test('in the page: that diagram offers Reload and the next one draws', async () => {
    switchBrainScope({ brainPath: '/notes/harbor' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    await failRendererRequests();
    const { editor } = await renderDiagramPage(fence('flowchart LR\nA[First stop] --> B[Dock]'));
    await expect.element(reload).toBeVisible();
    await commands.stopServingPathBytes();

    await addDiagram(editor, 'flowchart LR\nA[Next stop] --> B[Hill]');

    await expect.element(shown('Next stop')).toBeVisible();
    await expect.element(reload).toBeVisible();
    expect(shown('First stop').query()).toBeNull();
  });

  test('in the hidden layout frame: that diagram draws in the page and the next one in a new frame', async () => {
    const drawnInPage = new Set<string>();
    observeRenders((code, owner) => {
      for (const label of ['First harbor', 'Next harbor']) {
        if (owner === document && code.includes(label)) drawnInPage.add(label);
      }
    });
    const { editor } = await renderDiagramPage(fence('flowchart LR\nA[Welcome] --> B[Bay]'));
    await expect.element(shown('Welcome')).toBeVisible();

    await failRendererRequests();
    await addDiagram(editor, 'flowchart LR\nA[First harbor] --> B[Hill]');
    await expect.element(shown('First harbor')).toBeVisible();
    expect(drawnInPage).toEqual(new Set(['First harbor']));
    await commands.stopServingPathBytes();

    await addDiagram(editor, 'sequenceDiagram\nAlice->>Bob: Next harbor');
    await expect.element(shown('Next harbor')).toBeVisible();
    expect(drawnInPage).toEqual(new Set(['First harbor']));
    expect(reload.query()).toBeNull();
  });
});

async function renameTask(target: Locator, to: string) {
  const drawing = target.element().closest('svg');
  await target.dblClick({ position: { x: 4, y: 4 } });
  await userEvent.keyboard(`${to}{Enter}`);
  await expect
    .element(page.getByText(to, { exact: true }))
    .toSatisfy((label) => label.closest('svg') !== drawing);
}

test('a double click on a name in a Gantt chart renames its own task, inside a bar and beside one', async () => {
  await page.viewport(1280, 860);
  const { editor } = await renderDiagramPage(
    fence(`gantt
  section Planning
  Approve the budget :2027-01-01, 3d
  Build :2027-01-05, 60d`),
    '.mermaid { width: 525px }',
  );
  await expect
    .element(page.getByText('Build', { exact: true }))
    .toHaveAttribute('class', expect.stringMatching(/\btaskText\b/));
  await expect
    .element(page.getByText('Approve the budget', { exact: true }))
    .toHaveAttribute('class', expect.stringContaining('taskTextOutside'));
  await renameTask(page.getByText('Build', { exact: true }), 'Paint');
  await renameTask(page.getByText('Approve the budget', { exact: true }), 'Ask the council');
  expect(markdown.serialize(editor.getJSON())).toContain(
    'Ask the council :2027-01-01, 3d\n  Paint :2027-01-05, 60d',
  );
});

test('a double click in a Gantt chart renames the task under it, whatever the order of the source', async () => {
  await page.viewport(1280, 860);
  const { editor } = await renderDiagramPage(
    fence(`gantt
  section Planning
  Approve the budget :crit, 2027-03-01, 3d
  Write brief :draft, 2027-02-10, 30d
  Review :draft-text, 2027-01-20, 30d
  section Building
  Order parts :done, 2027-01-05, 40d
  Review :active, site, 2027-01-01, 60d
  Pack :box, 2027-02-20, 30d
  Ship :box, 2027-01-10, 30d`),
    '.mermaid { width: 845px }',
  );
  const name = (text: string) => page.getByText(text, { exact: true });
  await expect.element(name('Order parts')).toBeVisible();
  await renameTask(name('Order parts'), 'Order tiles');
  await renameTask(name('Write brief'), 'Write report');
  await renameTask(name('Approve the budget'), 'Ask the council');
  await renameTask(name('Pack'), 'Wrap');
  await renameTask(name('Ship'), 'Send');
  await renameTask(name('Review').nth(1), 'Check draft');
  const bar = editor.view.dom.querySelector('rect[data-id="draft-text"]');
  if (!bar) throw new Error('Missing bar');
  await renameTask(page.elementLocator(bar), 'Read draft');
  expect(editor.view.dom.querySelector('rect.mw-selected')).toBe(
    editor.view.dom.querySelector('rect[data-id="draft-text"]'),
  );
  expect(markdown.serialize(editor.getJSON())).toContain(`gantt
  section Planning
  Ask the council :crit, 2027-03-01, 3d
  Write report :draft, 2027-02-10, 30d
  Read draft :draft-text, 2027-01-20, 30d
  section Building
  Order tiles :done, 2027-01-05, 40d
  Review :active, site, 2027-01-01, 60d
  Wrap :box, 2027-02-20, 30d
  Send :box, 2027-01-10, 30d`);
});

test('a double click renames the Gantt task under it when two share both ID and name', async () => {
  await page.viewport(1280, 860);
  const { editor } = await renderDiagramPage(
    fence(`gantt
  Inspect :site, 2027-02-01, 30d
  Inspect :site, 2027-01-01, 30d
  Order parts :2027-01-10, 40d`),
    '.mermaid { width: 845px }',
  );
  const twins = page.getByText('Inspect', { exact: true });
  await expect.element(twins.first()).toBeVisible();
  const [january] = twins
    .elements()
    .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  await renameTask(page.elementLocator(january), 'Check the roof');
  await renameTask(twins, 'Check the yard');
  expect(markdown.serialize(editor.getJSON())).toContain(`gantt
  Check the yard :site, 2027-02-01, 30d
  Check the roof :site, 2027-01-01, 30d
  Order parts :2027-01-10, 40d`);
});
