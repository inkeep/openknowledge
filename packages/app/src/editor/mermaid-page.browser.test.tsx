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
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { switchBrainScope } from '@/lib/brain-scope';
import { lightDrawings } from '@/lib/pdf-print-picture';
import { DIAGRAM_LIMIT_MS, printPageContent } from '@/lib/print-page';
import { applyTheme } from '../../tests/foundation/color-contrast.test-helper';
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

let onRender: ((code: string, owner: Document, id: string) => Promise<void> | void) | undefined;

vi.mock('@/lib/mermaid-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mermaid-renderer')>();
  const observed = (mermaid: Awaited<ReturnType<typeof actual.loadMermaid>>, owner: Document) => ({
    initialize: mermaid.initialize,
    parse: mermaid.parse,
    render: async (id: string, code: string) => {
      await onRender?.(code, owner, id);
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
  await expect.element(page.getByRole('alert').getByText('UNCLOSED')).toBeVisible();
  await expect.element(page.getByRole('alert').getByText('Line 2, column 2')).toBeVisible();
  await expect.element(page.getByText('Next station', { exact: true })).toBeInTheDocument();
  expect(pending[1]?.querySelector('.mw-svg-host > svg')?.textContent).toContain('Harbor');
  expect(pendingFeedback).toContain('Loading preview');
});

test('a pending editor does not hold up unrelated diagrams on the page', async () => {
  const { DiagramEditor } = await import('@visimer/core/base');
  const pending = Promise.withResolvers<boolean>();
  const firstStarted = Promise.withResolvers<void>();
  const nextStarted = Promise.withResolvers<Document>();
  const firstLayout = Promise.withResolvers<void>();
  const nextLayout = Promise.withResolvers<void>();
  const prepare = vi.spyOn(DiagramEditor.prototype, 'prepare').mockReturnValueOnce(pending.promise);
  onTestFinished(() => {
    prepare.mockRestore();
    pending.resolve(false);
    firstLayout.resolve();
    nextLayout.resolve();
  });
  const owners: Document[] = [];
  observeRenders((chart, owner) => {
    if (chart.includes('Harbor')) {
      firstStarted.resolve();
      return firstLayout.promise;
    }
    owners.push(owner);
    nextStarted.resolve(owner);
    return nextLayout.promise;
  });
  const { editor } = await renderDiagramPage(fence('flowchart LR\nA[Harbor]'));
  await firstStarted.promise;
  await renderDiagramPage(fence('sequenceDiagram\nA->>B: Signal'));
  firstLayout.resolve();
  const frame = await nextStarted.promise;
  expect(frame).not.toBe(document);
  const first = editor.state.doc.firstChild;
  if (!first) throw new Error('Missing first diagram');
  await act(async () => {
    editor.view.dispatch(editor.state.tr.delete(0, first.nodeSize));
  });
  expect(editor.view.dom.querySelector('.mermaid')).toBeNull();
  expect(frame.defaultView?.frameElement?.isConnected).toBe(true);
  nextLayout.resolve();
  await expect.element(page.getByText('Signal', { exact: true })).toBeVisible();
  expect(owners).not.toContain(document);
});

test.each([true, false])(
  'a failed editor download keeps the drawing and offers Reload (initially editable: %s)',
  async (canEdit) => {
    const { DiagramEditor } = await import('@visimer/core/base');
    const pending = Promise.withResolvers<boolean>();
    const prepare = vi
      .spyOn(DiagramEditor.prototype, 'prepare')
      .mockReturnValueOnce(pending.promise);
    onTestFinished(() => {
      prepare.mockRestore();
      pending.resolve(false);
    });
    const file = (canEdit: boolean) => (
      <MermaidView
        chart="flowchart LR; A[Harbor]"
        editBinding={{ canEdit, commitChart: (next) => next }}
      />
    );
    const preview = renderWithI18n(file(canEdit));
    onTestFinished(() => preview.unmount());
    await expect.poll(() => prepare.mock.calls.length).toBe(1);
    if (!canEdit) {
      await expect.element(page.getByText('Harbor', { exact: true })).toBeVisible();
      preview.rerender(file(true));
    }
    pending.reject(new Error('Failed to fetch dynamically imported module'));
    await expect.element(page.getByText('Harbor', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Reload' })).toBeVisible();
    await cdp().send('Emulation.setEmulatedMedia', { media: 'print' });
    try {
      await expect.element(page.getByText('Harbor', { exact: true })).toBeVisible();
      await expect.element(page.getByText("Couldn't load part of the app")).not.toBeVisible();
    } finally {
      await cdp().send('Emulation.setEmulatedMedia', { media: '' });
    }
  },
);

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

const VENN = fence('venn-beta\n  title Teams\n  set Frontend\n  set Backend');

function readable(viewport: HTMLElement) {
  viewport.classList.add(DOCUMENT_SCROLL_HOST_CLASS);
  viewport.tabIndex = -1;
}

test.each([
  ['click', 'the text'],
  ['dblClick', 'the text'],
  ['click', 'a list beside the page'],
] as const)(
  'a %s on a diagram title with no field takes the keys from %s to the page',
  async (press, from) => {
    const { editor, viewport } = await renderDiagramPage(
      `Monday coverage.\n\n${VENN}\n\nReview Friday.`,
    );
    readable(viewport);
    await waitForCamera(editor);
    if (from === 'the text') {
      await page.getByText('Review Friday.', { exact: true }).click();
      await expect.element(editor.view.dom).toHaveFocus();
    } else {
      const row = document.body.appendChild(document.createElement('button'));
      onTestFinished(() => row.remove());
      row.focus();
    }
    const original = editor.state.doc;

    const title = editor.view.dom.querySelector('svg text.venn-title');
    if (!title) throw new Error('Missing Venn diagram title');
    await page.elementLocator(title)[press]();
    await expect.element(viewport).toHaveFocus();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Trains');

    expect(editor.state.doc.eq(original)).toBe(true);
  },
);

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

  expectSeparatedDates(editor);
});

function expectSeparatedDates(editor: Editor) {
  const dates = [...editor.view.dom.querySelectorAll('.tick text')]
    .filter((date) => date.checkVisibility({ visibilityProperty: true }))
    .map((date) => date.getBoundingClientRect());
  expect(dates.length).toBeGreaterThan(2);
  for (const [i, date] of dates.slice(1).entries()) {
    expect(date.left).toBeGreaterThan(dates[i].right);
  }
}

test('a read-only Gantt spaces dates and follows its column before editing loads', async () => {
  const { DiagramEditor } = await import('@visimer/core/base');
  const loading = Promise.withResolvers<boolean>();
  const prepare = vi.spyOn(DiagramEditor.prototype, 'prepare').mockReturnValue(loading.promise);
  onTestFinished(() => {
    prepare.mockRestore();
    loading.resolve(false);
  });
  await page.viewport(1280, 860);
  const { editor } = await renderDiagramPage(
    fence(schedule),
    '.mermaid { width: 275px }',
    undefined,
    false,
  );
  const task = page.getByText('Survey readers', { exact: true });
  await expect.element(task).toBeVisible();
  expectSeparatedDates(editor);
  const original = drawnWidth(task.element());
  for (const shell of diagramShells(editor)) shell.style.width = '845px';
  await expect.element(task).toSatisfy((chart) => drawnWidth(chart) > original);
  expectSeparatedDates(editor);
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

  test.each([
    ['Wardley', 'wardley-beta\n component API [0.5, 0.4]', 'API', 'Cache'],
    ['ZenUML', 'zenuml\nAlice\nBob\nAlice->Bob: Hello\nBob->Alice: Reply', 'Hello', 'Draft'],
    [
      'C4 beta',
      'c4-beta context\nperson user "Customer"\nsoftwareSystem app "App"\nuser --> app',
      'Customer',
      'Editor',
    ],
    ['JSON', 'json\n{"note":"Harbor"}', 'Harbor', '   '],
    ['YAML', "yaml\nnote: 'Harbor'", 'Harbor', '   '],
  ])(
    'a conflicting %s rename leaves the draft available to copy',
    async (_, chart, original, typed) => {
      const { editor } = await renderDiagramPage(fence(chart));
      await waitForCamera(editor);
      const input = await openLabel(label(original));
      await cdp().send('Input.insertText', { text: typed });
      const before = input.textContent;
      const peer = chart.replace(original, 'Park');
      await changeChart(editor, peer);
      expect(draft()).toBe(input);
      expect(input.textContent).toBe(before);
      expect(statusText()).toContain('Someone else changed this label');
      await userEvent.keyboard('{Escape}');
      expect(pageChart(editor)).toBe(peer);
    },
  );

  test.each(['json', 'yaml'])(
    'a restored %s string does not swallow a draft with a literal escape',
    async (kind) => {
      const chart = kind === 'json' ? 'json\n{"note":"a\\tb"}' : 'yaml\nnote: "a\\tb"';
      const { editor } = await renderDiagramPage(fence(chart));
      await waitForCamera(editor);
      const value = editor.view.dom.querySelector('text.json-value');
      if (!value) throw new Error('Missing JSON value');
      await openLabel(page.elementLocator(value));
      await cdp().send('Input.insertText', { text: 'a\\\\tb' });
      await changeChart(editor, chart.replace('a\\tb', 'changed'));
      await changeChart(editor, chart);
      await userEvent.keyboard('{Enter}');
      await expect.poll(() => pageChart(editor)).toBe(chart.replace('a\\tb', 'a\\\\tb'));
    },
  );

  test('shows Mermaid warnings and errors for the current source without losing the drawing', async () => {
    const clean = 'flowchart LR\n A[Harbor] --> B[Road]';
    const warning = `${clean}\n click A callback`;
    const { editor } = await renderDiagramPage(fence(warning));
    await expect.element(label('Harbor')).toBeVisible();
    await expect.element(page.getByText('CALLBACK_IGNORED')).toBeVisible();
    await expect.element(page.getByText('Line 3, column 2')).toBeVisible();
    await expect.element(page.getByText('Warning', { exact: true })).toBeVisible();
    await expect.element(page.getByText(/are ignored: install/)).toBeVisible();

    await changeChart(editor, 'flowchart LR\n  A[Draft');
    await expect.element(page.getByText('UNCLOSED')).toBeVisible();
    await expect.element(page.getByText('Line 2, column 4')).toBeVisible();
    await expect.element(label('Harbor')).toBeVisible();
    const failed = page.getByText('Mermaid diagram failed to render.', { exact: true });
    await expect.element(failed).toBeVisible();
    await expect.element(page.getByText('render error:', { exact: false })).not.toBeVisible();
    await cdp().send('Emulation.setEmulatedMedia', { media: 'print' });
    try {
      await expect.element(failed).toBeVisible();
      await expect.element(label('Harbor')).not.toBeVisible();
    } finally {
      await cdp().send('Emulation.setEmulatedMedia', { media: '' });
    }
    await expect.element(page.getByText('CALLBACK_IGNORED')).not.toBeInTheDocument();

    const pending = Promise.withResolvers<void>();
    onTestFinished(() => pending.resolve());
    const incomplete = 'flowchart LR\n  A[Draft route';
    const started = Promise.withResolvers<void>();
    observeRenders((code) => {
      if (code !== incomplete) return;
      started.resolve();
      return pending.promise;
    });
    await changeChart(editor, incomplete);
    await started.promise;
    await expect.element(page.getByText('UNCLOSED')).toBeVisible();
    await expect.element(page.getByText('render error:', { exact: false })).not.toBeVisible();
    pending.resolve();

    await changeChart(editor, warning);
    await expect.element(page.getByText('CALLBACK_IGNORED')).toBeVisible();
    await expect.element(page.getByText('UNCLOSED')).not.toBeInTheDocument();
    const list = page.getByRole('list', { name: 'Mermaid diagram' });
    const notices = list.element();
    if (!(notices instanceof HTMLElement)) throw new Error('No diagram notices');
    notices.focus();
    await expect.element(list).toHaveFocus();
    await changeChart(editor, clean);
    await expect.element(page.getByText('CALLBACK_IGNORED')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(editor.view.dom.querySelector('.mw-canvas'));
  });

  test('the printed preview uses a corrected drawing while the new editor is still loading', async () => {
    const { editor } = await renderDiagramPage(fence('flowchart LR\nA[Harbor]'));
    await waitForCamera(editor);
    await changeChart(editor, 'flowchart LR\nA[Broken');
    await expect.element(page.getByText('UNCLOSED')).toBeVisible();
    const { DiagramEditor } = await import('@visimer/core/base');
    const pending = Promise.withResolvers<boolean>();
    const prepare = vi
      .spyOn(DiagramEditor.prototype, 'prepare')
      .mockReturnValueOnce(pending.promise);
    onTestFinished(() => {
      prepare.mockRestore();
      pending.resolve(false);
    });
    await changeChart(editor, 'json\n{"north":17}');
    await expect.element(label('17')).toBeVisible();
    await cdp().send('Emulation.setEmulatedMedia', { media: 'print' });
    try {
      await expect.element(label('17')).toBeVisible();
      await expect.element(page.getByText('UNCLOSED')).not.toBeVisible();
    } finally {
      await cdp().send('Emulation.setEmulatedMedia', { media: '' });
    }
  });

  test.each([
    ['gitGraph\n  commit id: "Launch"', '{Enter}', 'Return'],
    ['gitGraph\n  commit id: "Launch"', '{Escape}', 'Launch'],
    ['sequenceDiagram\n  Dock->>Boat: Launch', '{Enter}', 'Return'],
  ])(
    'a PDF from the dark look gets the accepted name while %s is drawn again after %s',
    async (chart, end, name) => {
      applyTheme('dark');
      onTestFinished(() => applyTheme('light'));
      const { editor } = await renderDiagramPage(fence(chart));
      await waitForCamera(editor);
      const texts = () =>
        Array.from(
          editor.view.dom.querySelectorAll('.mw-svg-host > svg text'),
          (text) => text.textContent,
        );
      const redraw = Promise.withResolvers<void>();
      onTestFinished(() => redraw.resolve());
      let isAccepted = false;
      observeRenders((_code, _owner, id) => {
        const isOpen = document.querySelector('.ok-mermaid-svg [contenteditable="true"]');
        if (isAccepted && !isOpen && id.startsWith('mw-render-')) return redraw.promise;
      });
      await openLabel(label('Launch'));
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Re');
      await expect.poll(texts).toContain('Re');
      await userEvent.keyboard('turn');
      await expect.poll(texts).toContain('Return');
      isAccepted = true;
      await userEvent.keyboard(end);
      await expect.poll(texts).toContain(name);
      await expect.poll(() => pageChart(editor)).toContain(name);
      const diagram = editor.view.dom.querySelector('.ok-mermaid-svg');
      const inLight = diagram && (await lightDrawings.get(diagram)?.());
      expect(inLight?.textContent).toContain(name);
    },
  );

  test('typing in a Venn label changes the set name without replacing the page text', async () => {
    const { editor } = await renderDiagramPage(`Monday coverage.\n\n${VENN}\n\nReview Friday.`);
    await waitForCamera(editor);
    await page.getByText('Review Friday.', { exact: true }).click();
    await openLabel(label('Frontend'));
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Trains{Enter}');
    await expect.poll(() => pageChart(editor)).toContain('set Frontend["Trains"]');
    expect(editor.state.doc.firstChild?.textContent).toBe('Monday coverage.');
    expect(editor.state.doc.lastChild?.textContent).toBe('Review Friday.');
  });

  test('switches a page diagram from a flowchart to JSON and edits just the chosen value', async () => {
    const { editor } = await renderDiagramPage(fence('flowchart LR\n A[Harbor] --> B'));
    await expect.element(label('Harbor')).toBeVisible();
    const chart = 'json\n{"north":17, "south":21}';
    await changeChart(editor, chart);
    await expect.element(label('17')).toHaveAttribute('data-mw-entity', 'json:north');
    await openLabel(label('17'));
    await userEvent.keyboard('42{Enter}');
    await expect.poll(() => pageChart(editor)).toBe('json\n{"north":42, "south":21}');
  });

  test('typing follows a phrase inserted after a space in a diagram label', async () => {
    const { editor } = await renderDiagramPage(fence('sequenceDiagram\nGuide->>Reader: Signal'));
    await openLabel(label('Signal'));
    await userEvent.keyboard('{End} ');
    await cdp().send('Input.insertText', { text: 'from the ' });
    await userEvent.keyboard('dock{Enter}');
    await expect.poll(() => saved(editor)).toContain('Guide->>Reader: Signal from the dock');
  });

  test.each([
    ['beside its drawing', 0],
    ['on another diagram', 1],
  ])(
    'a label that cannot be left empty keeps the keyboard after a click %s',
    async (_where, at) => {
      const { editor, viewport } = await renderDiagramPage(
        `${fence('flowchart LR\nA[Trail] --> B[Camp]')}\n\n${VENN}`,
      );
      readable(viewport);
      const drawings = () => [...editor.view.dom.querySelectorAll('.mw-svg-host > svg')];
      await expect
        .poll(() => drawings().filter((svg) => getComputedStyle(svg).transform !== 'none').length)
        .toBe(2);
      await openLabel(label('Trail'));
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}{Enter}');
      await expect.poll(statusText).toContain("can't be empty");
      const drawing = editor.view.dom.querySelectorAll('.mw-svg-host')[at];
      drawing.scrollIntoView();
      const { left, top } = drawing.getBoundingClientRect();
      await commands.mouse([{ to: { x: left + 12, y: top + 12 } }, 'down', 'up']);

      await userEvent.keyboard('Forest{Enter}');

      await expect.poll(() => saved(editor), EDIT_WAIT).toContain('A[Forest] --> B[Camp]');
    },
  );

  function holdPauses() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  function diagramFile(chart: string) {
    const document = new Y.Doc();
    const source = document.getText('source');
    source.insert(0, chart);
    const awareness = new Awareness(document);
    const provider = { document, awareness, on() {}, off() {} } as unknown as HocuspocusProvider;
    onTestFinished(() => {
      awareness.destroy();
      document.destroy();
    });
    return { source, provider };
  }

  test.each([
    ['flowchart', 'flowchart LR\nA[Harbor] --> B[Road]'],
    ['class', 'classDiagram\nclass Harbor\nHarbor --> Road'],
    ['sequence', 'sequenceDiagram\nGuide->>Reader: Harbor'],
    ['TreeView', 'treeView\n  Harbor/\n    notes.md'],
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
    ['YAML', "yaml\nlocation: 'Harbor' # keep"],
  ])(
    'a %s label still being typed is saved when a diagram file changes to its source',
    async (kind, chart) => {
      const { source, provider } = diagramFile(chart);
      const file = (isSourceMode: boolean) => (
        <MermaidDocEditor
          documentPath={`${kind}.mmd`}
          provider={provider}
          isSourceMode={isSourceMode}
        />
      );
      const drawing = renderWithI18n(file(false));
      onTestFinished(() => drawing.unmount());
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

  async function setPageChart(editor: Editor, chart: string) {
    const block = editor.state.doc.firstChild;
    if (!block || !canvas) throw new Error('Missing diagram');
    await act(async () => {
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(0, undefined, { ...block.attrs, props: { chart } }),
      );
    });
  }

  async function changeChart(editor: Editor, chart: string) {
    await setPageChart(editor, chart);
    if (!canvas) throw new Error('Missing diagram');
    expect(canvas.editor.code).toBe(chart);
    return canvas;
  }

  const draft = () =>
    document.querySelector<HTMLElement>('.ok-mermaid-svg [contenteditable="true"]');
  const statusText = () => document.querySelector('.ok-mermaid-svg .mw-action-status')?.textContent;

  test.each([
    ['Escape', 'Quote', 'Price'],
    ['Enter', 'Bid', 'Bid'],
    ['source', 'Quote', 'Price'],
  ])('after a sequence is restored, %s affects only the reply', async (exit, first, reply) => {
    const request = `  Shop->>Desk: ${first}\n`;
    const chart = `sequenceDiagram\n${request}  Desk->>Shop: ${reply}\n  Shop->>Desk: Close`;
    const { source, provider } = diagramFile(chart);
    const file = (isSourceMode: boolean) => (
      <MermaidDocEditor documentPath="order.mmd" provider={provider} isSourceMode={isSourceMode} />
    );
    const drawing = renderWithI18n(file(false));
    onTestFinished(() => drawing.unmount());
    await openLabel(page.getByText(reply, { exact: true }).nth(first === reply ? 1 : 0));
    const view = canvas;
    if (!view) throw new Error('Missing diagram');
    holdPauses();
    await userEvent.keyboard('Total');
    const change = (code: string) =>
      act(async () => {
        provider.document.transact(() => {
          source.delete(0, source.length);
          source.insert(0, code);
        });
      });
    const revised = chart.replace(`Shop: ${reply}`, 'Shop: Cost');
    await change(revised);
    await change(revised.replace(request, ''));
    await change(chart);
    expect(source.toString()).toBe(chart);
    if (exit === 'source') drawing.rerender(file(true));
    vi.useRealTimers();
    if (exit !== 'source') await userEvent.keyboard(`{${exit}}`);
    await view.whenWritesSettle();
    expect(source.toString()).toBe(
      exit === 'Escape' ? chart : chart.replace(`Shop: ${reply}`, 'Shop: Total'),
    );
  });

  test('returning to a diagram file restores focus so Escape can close its draft', async () => {
    const tab = pageTab('route.mmd');
    const chart = 'flowchart LR\nA[Oak] --> B[Pond]';
    const { source, provider } = diagramFile(chart);
    const drawing = renderWithI18n(
      <>
        <tab.PageTab>
          <MermaidDocEditor documentPath="route.mmd" provider={provider} isSourceMode={false} />
        </tab.PageTab>
        <button type="button">Notes</button>
      </>,
    );
    onTestFinished(() => drawing.unmount());
    const input = await openLabel(page.getByText('Oak', { exact: true }));
    holdPauses();
    await userEvent.keyboard('Elm');
    await act(async () => source.insert(chart.indexOf('Oak') + 3, 's'));
    vi.useRealTimers();
    await expect.poll(statusText).toContain('Someone else changed this label');
    tab.leave();
    await page.getByRole('button', { name: 'Notes' }).click();
    tab.comeBack();
    await expect.element(page.elementLocator(input)).toBeVisible();
    expect(document.activeElement).toBe(input);
    await userEvent.keyboard('{Escape}');
    expect(draft()).toBeNull();
    expect(source.toString()).toBe(chart.replace('Oak', 'Oaks'));
  });

  test('returning to a tab leaves focus off a draft when the writer moved to the page', async () => {
    const tab = pageTab('survey.md');
    const chart = 'flowchart LR\nA[Oak] --> B[Pond]';
    const { editor } = await renderDiagramPage(`${fence(chart)}\n\nNotes`, undefined, tab.PageTab);
    await openLabel(label('Oak'));
    holdPauses();
    await userEvent.keyboard('Elm');
    const latest = chart.replace('Oak', 'Oaks');
    await changeChart(editor, latest);
    vi.useRealTimers();
    await label('Notes').click();
    expect(focusedLabel()).toBeNull();
    tab.leave();
    tab.comeBack();
    await expect.element(label('Notes')).toBeVisible();
    expect(focusedLabel()).toBeNull();
    expect(draft()?.textContent).toBe('Elm');
  });

  test('a deleted node cannot follow another node that uses its ID', async () => {
    const chart = 'flowchart LR\nA[Oak] --> B[Pond]';
    const { editor } = await renderDiagramPage(fence(chart));
    await openLabel(label('Oak'));
    holdPauses();
    await userEvent.keyboard('Elm');
    await changeChart(editor, 'flowchart LR\nB[Pond]');
    const latest = 'flowchart LR\nB[Pond] --> A[Oak]';
    const view = await changeChart(editor, latest);
    vi.useRealTimers();
    await userEvent.keyboard('{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(latest);
    expect(draft()?.textContent).toBe('Elm');
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Oak{Enter}');
    expect(draft()?.textContent).toBe('Oak');
    await userEvent.keyboard('{Escape}');
    expect(draft()).toBeNull();
    expect(pageChart(editor)).toBe(latest);
  });

  test.each([
    {
      item: 'attribute type',
      chart: 'erDiagram\n  E {\n    int depth\n    int length\n    int height\n  }',
      remove: '    int length\n',
      text: 'int',
      index: 1,
      typed: 'long',
    },
    {
      item: 'message followed by an identical one',
      chart: 'sequenceDiagram\n  Shop->>Desk: Price\n  Shop->>Desk: Price\n  Desk->>Shop: Total',
      remove: '  Shop->>Desk: Price\n',
      text: 'Price',
      index: 0,
      typed: 'Cost',
    },
    {
      item: 'branch beside an identical one with a child',
      chart: 'mindmap\n  root((Plans))\n    Walk\n    Walk\n      Park\n    Ride',
      remove: '    Walk\n',
      text: 'Walk',
      index: 0,
      typed: 'Hike',
    },
    {
      item: 'attribute whose name starts the next one',
      chart: 'erDiagram\n  E {\n    int size\n    int sizeLimit\n  }',
      remove: '    int size\n',
      text: 'int',
      index: 0,
      typed: 'long',
    },
    ...[0, 1].map((index) => ({
      item: `repeated description ${index + 1}`,
      chart:
        'stateDiagram-v2\n  Open --> Closed\n  Open : status\n  Open : ready\n  Open : ready\n  Open : done',
      remove: '  Open : ready\n',
      text: 'ready',
      index,
      typed: 'later',
    })),
    {
      item: 'state title supplied by the first description',
      chart: 'stateDiagram-v2\n  Hot --> Cold\n  Hot : warm\n  Hot : warm\n  Hot : bake',
      remove: '  Hot : warm\n',
      text: 'warm',
      index: 0,
      typed: 'toast',
    },
    {
      item: 'last state description',
      chart: 'stateDiagram-v2\n  Open --> Closed\n  Open : status\n  Open : size\n  Open : size',
      remove: '\n  Open : size',
      text: 'size',
      index: 1,
      typed: 'count',
    },
    {
      item: 'mindmap item',
      chart: 'mindmap\n  root((Plan))\n    Call\n    Call\n    Visit',
      remove: '    Call\n',
      text: 'Call',
      index: 1,
      typed: 'Write',
    },
    {
      item: 'sequence message',
      chart: 'sequenceDiagram\n  A->>B: Ping\n  B->>A: Ping\n  A->>B: End',
      remove: '  A->>B: Ping\n',
      text: 'Ping',
      index: 0,
      typed: 'Send',
    },
  ])(
    'a deleted $item cannot write to a neighbour on the next change',
    async ({ chart, remove, text, index, typed }) => {
      const { editor } = await renderDiagramPage(fence(chart));
      await waitForCamera(editor);
      await openLabel(label(text).nth(index));
      holdPauses();
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
      await userEvent.keyboard(typed);
      const removed = chart.replace(remove, '');
      await changeChart(editor, removed);
      const latest = `${removed}\n%% Updated`;
      const view = await changeChart(editor, latest);
      vi.useRealTimers();
      await userEvent.keyboard('{Enter}');
      await view.whenWritesSettle();
      expect(pageChart(editor)).toBe(latest);
      expect(draft()?.textContent).toBe(typed);
      expect(statusText()).toContain('Someone else changed this label');
    },
  );

  test('a typing pause cannot rename the remaining arrow after a matching arrow is deleted', async () => {
    const arrow = '  A -->|Wait| B\n';
    const chart = `flowchart TD\n${arrow.repeat(2)}  B --> C`;
    const { editor } = await renderDiagramPage(fence(chart));
    await openLabel(label('Wait').first());
    holdPauses();
    await userEvent.keyboard('Hold');
    const latest = chart.replace(arrow, '');
    const view = await changeChart(editor, latest);
    await vi.advanceTimersByTimeAsync(550);
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(latest);
    expect(draft()?.textContent).toBe('Hold');
    expect(statusText()).toContain('Someone else changed this label');
  });

  test.each(['above', 'below'])(
    'a new branch %s that reads like mine for a moment leaves my draft alone',
    async (side) => {
      const mine = '    Call\n';
      const chart = `mindmap\n  root((Plan))\n    Visit\n${mine}    Rest`;
      const beside = (text: string, own = mine) =>
        chart.replace(mine, side === 'above' ? `    ${text}\n${own}` : `${own}    ${text}\n`);
      const { editor } = await renderDiagramPage(fence(chart));
      await openLabel(label('Call').first());
      holdPauses();
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Write');
      for (const text of ['Cal', 'Call']) await changeChart(editor, beside(text));
      const view = await changeChart(editor, beside('Call back'));
      vi.useRealTimers();
      await userEvent.keyboard('{Enter}');
      await view.whenWritesSettle();
      expect(pageChart(editor)).toBe(beside('Call back', '    Write\n'));
    },
  );

  test.each([
    [
      'a transition',
      'stateDiagram-v2\n  Hot --> Cold',
      'note right of Hot: Cook',
      'Cold --> Hot: Cook',
    ],
    [
      'a different state',
      'stateDiagram-v2\n  Hot --> Cold',
      'note right of Hot: Cook',
      'note right of Cold: Cook',
    ],
    [
      'the other side',
      'stateDiagram-v2\n  Hot --> Cold',
      'note right of Hot: Cook',
      'note left of Hot: Cook',
    ],
    ['a note', 'sequenceDiagram\n  A->>B: Begin', 'A->>B: Cook', 'Note over A: Cook'],
    ['a different sender', 'sequenceDiagram\n  A->>B: Begin', 'A->>B: Cook', 'B->>A: Cook'],
    [
      'a different participant',
      'sequenceDiagram\n  A->>B: Begin',
      'Note over A: Cook',
      'Note over B: Cook',
    ],
    ['another task', 'gantt', 'Cook :prep, 2027-03-01, 2d', 'Cook :meal, 2027-03-01, 2d'],
    ['another branch', 'mindmap\n  root((Plan))', '  a[Cook]', '  b[Cook]'],
  ])('a draft cannot move to %s with the same caption', async (_, header, from, to) => {
    const chart = `${header}\n  ${from}`;
    const { editor } = await renderDiagramPage(fence(chart));
    await openLabel(label('Cook').first());
    holdPauses();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Bake');
    const latest = chart.replace(from, to);
    await changeChart(editor, latest.replace('Cook', 'Mix'));
    const view = await changeChart(editor, latest);
    vi.useRealTimers();
    await userEvent.keyboard('{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(latest);
    expect(draft()?.textContent).toBe('Bake');
    expect(statusText()).toContain('Someone else changed this label');
  });

  test('a branch whose ID matches its name cannot return as a different branch', async () => {
    const chart = 'mindmap\n  root((Plan))\n    Shop[Shop]\n    Walk';
    const { editor } = await renderDiagramPage(fence(chart));
    await openLabel(label('Shop').first());
    holdPauses();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Visit');
    await changeChart(editor, chart.replaceAll('Shop', 'Park'));
    await changeChart(editor, chart.replaceAll('Shop', 'Park').replace('Walk', 'Stroll'));
    const latest = chart.replace('Walk', 'Stroll');
    const ref = await changeChart(editor, latest);
    vi.useRealTimers();
    await userEvent.keyboard('{Enter}');
    await ref.whenWritesSettle();
    expect(pageChart(editor)).toBe(latest);
    expect(draft()?.textContent).toBe('Visit');
  });

  test.each([
    ['table', 'erDiagram', 'Book', 'Author', 'string title', 'title', 'name'],
    [
      'class',
      'classDiagram',
      'class Book',
      'class Author',
      '+String title',
      '+String title',
      '+String name',
    ],
  ])(
    'a matching row deleted in another %s leaves the rename on its own row',
    async (_, type, first, second, row, text, typed) => {
      const body = `${type}\n  ${first} {\n    ${row}\n  }`;
      const other = `\n  ${second} {\n    int key\n  }`;
      const chart = body + other.replace('    int', `    ${row}\n    int`);
      const { editor } = await renderDiagramPage(fence(chart));
      await openLabel(label(text).first());
      holdPauses();
      await userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${typed}`);
      const view = await changeChart(editor, body + other);
      vi.useRealTimers();
      await userEvent.keyboard('{Enter}');
      await view.whenWritesSettle();
      expect(pageChart(editor)).toBe(body.replace(text, typed) + other);
      expect(draft()).toBeNull();
      expect(statusText()).toBe('');
    },
  );

  test('deleting another table with the same row leaves the open cell ready for typing', async () => {
    const table = 'erDiagram\n  Book {\n    string title\n  }';
    const { editor } = await renderDiagramPage(fence(table + '\n  Shelf {\n    string title\n  }'));
    await openLabel(label('title').first());
    const view = await changeChart(editor, table);
    await userEvent.keyboard('name{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(table.replace('title', 'name'));
  });

  test('removing two lines and changing a third keeps a draft off a matching description', async () => {
    const chart =
      'stateDiagram-v2\n  Hot --> Cold\n  Hot : oven\n  Hot : bake\n  Hot : rest\n  Hot : bake\n  Hot : cool';
    const { editor } = await renderDiagramPage(fence(chart));
    await openLabel(label('bake').first());
    holdPauses();
    await userEvent.keyboard('toast');
    const latest = chart.replace('  Hot : bake\n  Hot : rest\n', '').replace('cool', 'serve');
    const view = await changeChart(editor, latest);
    vi.useRealTimers();
    await userEvent.keyboard('{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(latest);
    expect(draft()?.textContent).toBe('toast');
    expect(statusText()).toContain('Someone else changed this label');
  });

  test.each(['above', 'below'])(
    'deleting a repeated description while changing a line %s keeps both copies safe',
    async (where) => {
      const chart =
        'stateDiagram-v2\n  Idle --> Open\n  Open : waiting\n  Open : ready\n  Open : ready\n  Open : done';
      const { editor } = await renderDiagramPage(fence(chart));
      await openLabel(label('ready').nth(where === 'above' ? 1 : 0));
      holdPauses();
      await userEvent.keyboard('later');
      const latest = chart
        .replace('  Open : ready\n', '')
        .replace(where === 'above' ? 'waiting' : 'done', 'next');
      const view = await changeChart(editor, latest);
      vi.useRealTimers();
      await userEvent.keyboard('{Enter}');
      await view.whenWritesSettle();
      expect(pageChart(editor)).toBe(latest);
      expect(draft()?.textContent).toBe('later');
      expect(statusText()).toContain('Someone else changed this label');
    },
  );

  test.each([
    ['class relation', 'classDiagram\n  Oak --> Pond : visits'],
    ['mindmap item', 'mindmap\n  root((Plan))\n    visits\n    calls'],
  ])('a conflicting %s stays visible as typing continues', async (_, chart) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now());
    onTestFinished(() => {
      clock.mockRestore();
    });
    const { editor } = await renderDiagramPage(fence(chart));
    await waitForCamera(editor);
    clock.mockRestore();
    const input = await openLabel(label('visits'));
    holdPauses();
    const drawing = Promise.withResolvers<void>();
    onTestFinished(() => drawing.resolve());
    observeRenders(() => drawing.promise);
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}se');
    expect(getComputedStyle(input).opacity).toBe('0');
    const latest = chart.replace('visits', 'invites');
    const view = await changeChart(editor, latest);
    expect(getComputedStyle(input).opacity).toBe('1');
    await userEvent.keyboard('es');
    vi.useRealTimers();
    drawing.resolve();
    expect(input.textContent).toBe('sees');
    expect(getComputedStyle(input).opacity).toBe('1');
    await userEvent.keyboard('{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(latest);
  });

  test('Done in the enlarged diagram leaves a new conflict open once', async () => {
    const chart = 'flowchart LR\n  A[Oak] --> B[Pond]';
    const { editor } = await renderDiagramPage(fence(chart));
    await expect.element(label('Oak')).toBeVisible();
    await page
      .getByRole('toolbar', { name: 'Mermaid diagram controls' })
      .getByRole('button', { name: 'Expand diagram' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Mermaid diagram' });
    const input = await openLabel(dialog.getByText('Oak', { exact: true }));
    holdPauses();
    await userEvent.keyboard('El');
    const latest = chart.replace('Oak', 'Oaks');
    await changeChart(editor, latest);
    vi.useRealTimers();
    await userEvent.keyboard('m');
    const done = dialog.getByRole('button', { name: 'Done' });
    await done.click();
    await settleAnimations();
    expect(input.isConnected).toBe(true);
    expect(input.textContent).toBe('Elm');
    await expect.element(dialog.getByText(/Someone else changed this label/)).toBeVisible();
    await done.click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(pageChart(editor)).toBe(latest);
  });

  test.each([
    ['flowchart', 'flowchart LR\nA[Hill] --> B[Camp]'],
    ['class', 'classDiagram\n  class Hill\n  Hill --> Camp'],
    ['only class', 'classDiagram\n  class Hill'],
    ['entity', 'erDiagram\n  CAMP ||--o{ Hill : has'],
    ['participant', 'sequenceDiagram\n  Hill->>Camp: Hello'],
    ['message', 'sequenceDiagram\n  Guide->>Reader: Hill'],
    [
      'task',
      'gantt\n  dateFormat YYYY-MM-DD\n  Hill :a, 2025-01-01, 2d\n  Camp :b, 2025-01-08, 5d',
    ],
    ['pie', 'pie\n  "Hill" : 20\n  "Camp" : 30'],
  ])('keeps a conflicting %s draft through a tab change', async (kind, chart) => {
    const tab = pageTab('survey.md');
    const { editor } = await renderDiagramPage(fence(chart), undefined, tab.PageTab);
    await waitForCamera(editor);
    if (kind === 'pie') {
      await label('Hill').click();
      await page.getByTitle('Edit label', { exact: true }).click();
    } else await openLabel(label('Hill').first());
    await expect.poll(() => focusedLabel()?.textContent, EDIT_WAIT).toBe('Hill');
    holdPauses();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Riv');
    const theirs = chart.replaceAll('Hill', 'Park');
    await changeChart(editor, theirs);
    expect(focusedLabel()?.textContent).toBe('Riv');
    await userEvent.keyboard('er');
    const latest = chart.replaceAll('Hill', 'Parks');
    vi.useRealTimers();
    const view = await changeChart(editor, latest);
    expect(focusedLabel()?.textContent).toBe('River');
    tab.leave();
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(latest);
    tab.comeBack();
    await expect.element(page.getByRole('region', { name: 'Survey page' })).toBeVisible();
    expect(draft()?.textContent).toBe('River');
    await expect.poll(statusText).toContain('Someone else changed this label');
    expect(focusedLabel()).toBe(draft());
    await userEvent.keyboard('{Escape}');
    await expect.element(label('Parks').first()).toBeVisible();
    expect(pageChart(editor)).toBe(latest);
    expect(draft()).toBeNull();
  });

  test.each([
    ['class member', 'classDiagram\nclass Box {\n +int width\n +int height\n}', '+int height'],
    [
      'state description',
      'stateDiagram-v2\n state "Building" as L\n Idle --> L\n L : size\n L : height\n L : width',
      'height',
    ],
    ['entity attribute', 'erDiagram\n  E {\n    int width\n    long height\n  }', 'height'],
  ])('a conflicting %s draft survives a new line elsewhere', async (_, chart, name) => {
    const { editor } = await renderDiagramPage(fence(chart));
    await waitForCamera(editor);
    await openLabel(label(name));
    holdPauses();
    await userEvent.keyboard('{End}Max');
    const theirs = chart.replace('height', 'heights');
    await changeChart(editor, theirs);
    expect(focusedLabel()?.textContent).toBe(`${name}Max`);
    await userEvent.keyboard('imum');
    vi.useRealTimers();
    const view = await changeChart(editor, `${theirs}\n`);
    await userEvent.keyboard('{Enter}');
    await view.whenWritesSettle();
    expect(draft()?.textContent).toBe(`${name}Maximum`);
    expect(statusText()).toContain('Someone else changed this label');
    expect(pageChart(editor)).toBe(`${theirs}\n`);
  });

  test.each([
    ['class', 'classDiagram\n class Oak\n Oak --> Pond'],
    ['entity', 'erDiagram\n  Pond ||--o{ Oak : has'],
    ['participant', 'sequenceDiagram\n  Oak->>Pond: Hello'],
  ])('keeps the %s draft when a rename arrives with another change', async (_, chart) => {
    const tab = pageTab('survey.md');
    const { editor } = await renderDiagramPage(fence(chart), undefined, tab.PageTab);
    await waitForCamera(editor);
    await openLabel(label('Oak').first());
    holdPauses();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Elm');
    await changeChart(editor, chart.replaceAll('Oak', 'Oaks'));
    tab.leave();
    vi.useRealTimers();
    const latest = `${chart.replaceAll('Oak', 'Oakswood')}\n%% Water`;
    await setPageChart(editor, latest);
    tab.comeBack();
    await expect.poll(() => canvas?.editor.code).toBe(latest);
    expect(draft()?.textContent).toBe('Elm');
    expect(statusText()).toContain('Someone else changed this label');
    expect(pageChart(editor)).toBe(latest);
  });

  test.each(['click', 'Enter then click'])(
    'a conflicting draft survives %s on a different shape',
    async (action) => {
      const chart = 'flowchart LR\nA[Oak] --> B[Pond]';
      const { editor } = await renderDiagramPage(fence(chart));
      await openLabel(label('Oak'));
      holdPauses();
      await userEvent.keyboard('El');
      const latest = chart.replace('Oak', 'Oaks');
      const view = await changeChart(editor, latest);
      vi.useRealTimers();
      await userEvent.keyboard(action === 'click' ? 'm' : 'm{Enter}');
      await label('Pond').click();
      await view.whenWritesSettle();
      expect(focusedLabel()?.textContent).toBe('Elm');
      expect(statusText()).toContain('Someone else changed this label');
      await userEvent.keyboard('{Escape}');
      expect(draft()).toBeNull();
      expect(pageChart(editor)).toBe(latest);
    },
  );

  test('a conflicting draft survives adding letters to two occurrences of a class name', async () => {
    let chart = 'classDiagram\n Oak --> Pond\n class Oak {\n +int width\n }';
    const { editor } = await renderDiagramPage(fence(chart));
    await waitForCamera(editor);
    await openLabel(label('Oak').first());
    holdPauses();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Elm');
    for (const start of [' Oak', 'class Oak']) {
      let name = start;
      for (const letter of 'tree') {
        chart = chart.replace(name, name + letter);
        name += letter;
        await changeChart(editor, chart);
        expect(focusedLabel()?.textContent).toBe('Elm');
      }
    }
    vi.useRealTimers();
    await userEvent.keyboard('{Enter}');
    expect(statusText()).toContain('Someone else changed this label');
    expect(pageChart(editor)).toBe(
      'classDiagram\n Oaktree --> Pond\n class Oaktree {\n +int width\n }',
    );
  });

  test.each([
    ['shape', 'flowchart LR\nA[Oak] --> B[Pond]', 'Oak', 'Oak', 'Oaks', 'Elm'],
    ['class', 'classDiagram\n class Oak\n Oak --> Pond', 'Oak', 'Oak', 'Oaks', 'Elm'],
    [
      'member',
      'classDiagram\n class Tree {\n  +int age\n  +int width\n }',
      '+int width',
      '+int age\n  +int width',
      '+int years\n  +int size',
      '+int depth',
    ],
  ])(
    'a conflicting %s draft can save after a teammate undoes the change',
    async (_, chart, name, from, to, typed) => {
      const { editor } = await renderDiagramPage(fence(chart));
      await openLabel(label(name).first());
      holdPauses();
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
      await userEvent.keyboard(typed);
      await changeChart(editor, chart.replaceAll(from, to));
      await userEvent.keyboard('{Enter}');
      expect(statusText()).toContain('Someone else changed this label');
      vi.useRealTimers();
      const view = await changeChart(editor, chart);
      await userEvent.keyboard('{Enter}');
      await view.whenWritesSettle();
      expect(pageChart(editor)).toBe(chart.replaceAll(name, typed));
      expect(statusText()).toBe('');
      expect(draft()).toBeNull();
    },
  );

  test.each([
    [
      'a row inserted above',
      '    int width\n    int depth\n    int size\n    int span',
      '    int width\n    int depth\n    long size\n    int span',
    ],
    ['the previous row deleted', '    int size\n    int span', '    long size\n    int span'],
    [
      'a move to the preceding row',
      '    int size\n    int width\n    int span',
      '    long size\n    int width\n    int span',
    ],
    [
      'a different cell edited',
      '    int width\n    int sizeLimit\n    int span',
      '    int width\n    long sizeLimit\n    int span',
    ],
  ])('an attribute type follows its own row with %s', async (_, rows, saved) => {
    const diagram = (body: string) => `erDiagram\n  E {\n${body}\n  }`;
    const chart = diagram('    int width\n    int size\n    int span');
    const { editor } = await renderDiagramPage(fence(chart));
    await openLabel(label('int').nth(1));
    holdPauses();
    await userEvent.keyboard('long');
    const view = await changeChart(editor, diagram(rows));
    vi.useRealTimers();
    await userEvent.keyboard('{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(diagram(saved));
    expect(draft()).toBeNull();
  });

  test.each(['remove', 'replace', 'unparseable'])(
    'a conflicting draft stays open after %s',
    async (change) => {
      const chart = 'flowchart LR\nA[Oak] --> B[Pond]';
      const { editor } = await renderDiagramPage(fence(chart));
      await openLabel(label('Oak'));
      holdPauses();
      await userEvent.keyboard('Elm');
      const latest =
        change === 'remove'
          ? 'flowchart LR\n B[Pond]'
          : change === 'replace'
            ? 'sequenceDiagram\n A->>B: Hi'
            : 'flowchart LR\n A[';
      vi.useRealTimers();
      const view = await changeChart(editor, latest);
      await userEvent.keyboard('{Enter}');
      await view.whenWritesSettle();
      expect(focusedLabel()?.textContent).toBe('Elm');
      expect(statusText()).toContain('Someone else changed this label');
      await userEvent.keyboard('{Escape}');
      expect(draft()).toBeNull();
      expect(pageChart(editor)).toBe(latest);
    },
  );

  test('a replacement diagram appears immediately when the open label is untouched', async () => {
    const { editor } = await renderDiagramPage(fence('flowchart LR\nA[Oak] --> B[Pond]'));
    await openLabel(label('Oak'));
    const latest = 'sequenceDiagram\nA->>B: Welcome';
    await changeChart(editor, latest);
    expect(draft()).toBeNull();
    await expect.element(label('Welcome')).toBeVisible();
    expect(statusText()).toBe('');
    expect(pageChart(editor)).toBe(latest);
  });

  test.each([
    ['arrow', 'flowchart LR\n  A[Path] -->|walk| B[Park]', ''],
    ['transition', 'stateDiagram-v2\n  Parked --> Moving : walk', ''],
    ['arrow with more typing', 'flowchart LR\n  A[Path] -->|walk| B[Park]', ' home'],
  ])(
    'Escape quietly restores the previous %s label after a typing pause',
    async (_, chart, extra) => {
      const { editor } = await renderDiagramPage(fence(chart));
      await openLabel(label('walk'));
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}ride');
      await expect.poll(() => pageChart(editor), EDIT_WAIT).toBe(chart.replace('walk', 'ride'));
      if (extra) await userEvent.keyboard(extra);
      await userEvent.keyboard('{Escape}');
      await expect.poll(() => pageChart(editor), EDIT_WAIT).toBe(chart);
      expect(draft()).toBeNull();
      expect(statusText()).toBe('');
    },
  );

  test('a rewritten diagram appears when it already includes the saved label', async () => {
    const chart = 'flowchart TD\n A[Oak] --> B[Pond]';
    const { editor } = await renderDiagramPage(fence(chart));
    await openLabel(label('Oak'));
    await userEvent.keyboard('Elm');
    await expect.poll(() => pageChart(editor), EDIT_WAIT).toBe(chart.replace('Oak', 'Elm'));
    const latest = 'flowchart LR\n subgraph Park\n C[Path] --> D[Gate]\n end\n A[Elm] --> C';
    await changeChart(editor, latest);
    expect(draft()).toBeNull();
    await expect.element(label('Path')).toBeVisible();
    await expect.element(label('Elm')).toBeVisible();
    expect(statusText()).toBe('');
    expect(pageChart(editor)).toBe(latest);
  });

  test('a teammate restoring an earlier live label keeps the newer draft open', async () => {
    const chart = 'flowchart LR\nA[Oak] --> B[Pond]';
    const { editor } = await renderDiagramPage(fence(chart));
    await openLabel(label('Oak'));
    holdPauses();
    await userEvent.keyboard('Elm');
    await vi.advanceTimersByTimeAsync(550);
    await canvas?.whenWritesSettle();
    expect(pageChart(editor)).toBe(chart.replace('Oak', 'Elm'));
    await userEvent.keyboard('s');
    vi.useRealTimers();
    const view = await changeChart(editor, chart);
    await userEvent.keyboard('{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(chart);
    expect(draft()?.textContent).toBe('Elms');
    expect(statusText()).toContain('Someone else changed this label');
  });

  test.each(['pie', 'class'])(
    'a matching %s draft closes only while the label can be followed',
    async (kind) => {
      const chart =
        kind === 'pie'
          ? 'pie\n "Oak" : 20\n "Pond" : 30'
          : 'classDiagram\n class Oak\n Oak --> Pond';
      const { editor } = await renderDiagramPage(fence(chart));
      await waitForCamera(editor);
      if (kind === 'pie') {
        await label('Oak').click();
        await page.getByTitle('Edit label', { exact: true }).click();
      } else await openLabel(label('Oak').first());
      holdPauses();
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}El');
      const latest = chart.replaceAll('Oak', 'Elm');
      await changeChart(editor, latest);
      vi.useRealTimers();
      await userEvent.keyboard('m{Enter}');
      if (kind === 'pie') {
        expect(draft()).toBeNull();
        expect(statusText()).toBe('');
      } else {
        expect(draft()?.textContent).toBe('Elm');
        expect(statusText()).toContain('Someone else changed this label');
        await userEvent.keyboard('{Escape}');
        expect(draft()).toBeNull();
      }
      expect(pageChart(editor)).toBe(latest);
    },
  );

  test('a refused class rename stays available after leaving its tab', async () => {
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
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Forest');
    tab.leave();
    await view.whenWritesSettle();
    tab.comeBack();
    await expect.element(label('Road')).toBeVisible();
    expect(draft()?.textContent).toBe('Forest');
    expect(statusText()).toContain('Cannot apply this edit safely');
    expect(pageChart(editor)).toBe(unfinished);
  });

  test('a live write cannot replace a conflicting label and the next edit can save', async () => {
    const chart = 'flowchart LR\nA[Hill] --> B[Camp]';
    const { editor } = await renderDiagramPage(fence(chart));
    await openLabel(label('Hill'));
    holdPauses();
    await userEvent.keyboard('Riv');
    const latest = chart.replace('Hill', 'Park');
    const view = await changeChart(editor, latest);
    await userEvent.keyboard('er');
    await vi.advanceTimersByTimeAsync(550);
    vi.useRealTimers();
    await view.whenWritesSettle();
    expect(draft()?.textContent).toBe('River');
    expect(pageChart(editor)).toBe(latest);
    await userEvent.keyboard('{Enter}');
    expect(statusText()).toContain('Someone else changed this label');
    await userEvent.keyboard('{Escape}');
    await openLabel(label('Park'));
    await userEvent.keyboard('Valley{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(chart.replace('Hill', 'Valley'));
    expect(draft()).toBeNull();
  });

  test('editing a pie name allows another slice to change', async () => {
    const chart = 'pie\n "Hill" : 20\n "Camp" : 30';
    const { editor } = await renderDiagramPage(fence(chart));
    await label('Hill').click();
    await page.getByTitle('Edit label', { exact: true }).click();
    await expect.poll(() => focusedLabel()?.textContent, EDIT_WAIT).toBe('Hill');
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}River');
    const theirs = chart.replace('30', '35');
    const view = await changeChart(editor, theirs);
    await userEvent.keyboard('{Enter}');
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(theirs.replace('Hill', 'River'));
  });

  test.each(['pending', 'refused'])(
    'a %s rename survives an outside edit to its label',
    async (stage) => {
      const chart = 'flowchart LR\nA[Hill] --> B[Camp]';
      const { editor } = await renderDiagramPage(fence(chart));
      await openLabel(label('Hill'));
      const drawing = Promise.withResolvers<void>();
      const began = Promise.withResolvers<void>();
      onTestFinished(() => drawing.resolve());
      observeRenders(async (code) => {
        if (!code.includes('River')) return;
        began.resolve();
        if (stage === 'refused') throw new Error('Cannot draw this text');
        await drawing.promise;
      });
      await userEvent.keyboard('River{Enter}');
      await began.promise;
      if (stage === 'refused')
        await expect.poll(statusText).toContain('Cannot apply this edit safely');
      const latest = chart.replace('Hill', 'Park');
      const view = await changeChart(editor, latest);
      drawing.resolve();
      await view.whenWritesSettle();
      expect(draft()?.textContent).toBe('River');
      expect(statusText()).toContain('Someone else changed this label');
      expect(pageChart(editor)).toBe(latest);
    },
  );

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
      expect(label('Forest').query()).toBeVisible();
      await label('Forest').dblClick();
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

  test.each([
    [
      'git branch',
      'gitGraph\n  commit id: "Base"\n  branch Park\n  commit id: "Path"\n  checkout main\n  commit id: "Trail"',
      '  merge Park tag:',
      'Park-East',
      'Park-East',
    ],
    [
      'requirement',
      'requirementDiagram\n  requirement Park {\n    id: 1\n    text: Route\n  }\n  element Map {\n    type: file\n  }\n  Map - satisfies -> Park',
      '  Park - traces -> Map\n  Map -',
      'Park & East',
      'Park #38; East',
    ],
  ])(
    'the new %s name can include the old name in an unfinished diagram',
    async (_, chart, tail, name, encoded) => {
      const { editor } = await renderDiagramPage(
        fence(chart),
        'section { height: 700px !important }',
      );
      await waitForCamera(editor);
      const unfinished = [chart, tail].join('\n');
      const view = await changeChart(editor, unfinished);
      await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
      await label('Park').first().click();
      await page.getByTitle('Edit text', { exact: true }).click();
      await expect.poll(() => focusedLabel()?.textContent, EDIT_WAIT).toBe('Park');
      await userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${name}{Enter}`);
      await view.whenWritesSettle();
      expect(pageChart(editor)).toBe(unfinished.replaceAll('Park', `"${encoded}"`));
    },
  );

  test('a complete branch rename can leave the tab beside a longer commit ID', async () => {
    const chart =
      'gitGraph\n  commit id: "Base"\n  branch Park\n  commit id: "Path"\n  checkout main\n  commit id: "Trail"';
    const tab = pageTab('survey.md');
    const { editor } = await renderDiagramPage(fence(chart), undefined, tab.PageTab);
    await waitForCamera(editor);
    await label('Park').first().click();
    await page.getByTitle('Edit text', { exact: true }).click();
    await expect.poll(() => focusedLabel()?.textContent, EDIT_WAIT).toBe('Park');
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Forest');
    const withCommit = `${chart}\n  commit id: "Park-notes"`;
    const view = await changeChart(editor, withCommit);
    tab.leave();
    await view.whenWritesSettle();
    expect(pageChart(editor)).toBe(withCommit.replace('branch Park', 'branch "Forest"'));
  });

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

  test('a saved name follows Undo and a later rename on the same drawing', async () => {
    const chart = 'flowchart LR\nA[Trail] --> B[Camp]';
    const { editor } = await renderDiagramPage(fence(chart));
    await waitForCamera(editor);
    const svg = label('Trail').element().closest('svg');
    const transform = svg?.style.transform;
    const unfinished = `${chart}\nB -->`;
    const view = await changeChart(editor, unfinished);
    await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
    await openLabel(label('Trail'));
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Forest{Enter}');
    await view.whenWritesSettle();
    await view.render();
    expect(label('Forest').element().closest('svg')).toBe(svg);
    expect(svg?.style.transform).toBe(transform);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    await view.render();
    expect(pageChart(editor)).toBe(unfinished);
    expect(label('Trail').query()).toBeVisible();
    await changeChart(editor, unfinished.replace('Trail', 'Hill'));
    await view.render();
    expect(label('Hill').element().closest('svg')).toBe(svg);
    await label('Hill').dblClick();
    await view.whenWritesSettle();
    expect(focusedLabel()).toBeNull();
    expect(pageChart(editor)).toBe(unfinished.replace('Trail', 'Hill'));

    await page.getByRole('button', { name: 'Pan & zoom' }).click();
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await settleAnimations();
    expect(svg?.style.transform).not.toBe(transform);
  });

  test('Undo shows the earlier name on a drawing that a teammate has left without its next one', async () => {
    const chart = 'flowchart LR\nA[Trail] --> B[Camp]';
    const { editor } = await renderDiagramPage(fence(chart));
    await waitForCamera(editor);
    await openLabel(label('Trail'));
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Forest{Enter}');
    await expect.poll(() => openLabels(editor)).toBe(0);
    await expect.poll(() => pageChart(editor)).toBe(chart.replace('Trail', 'Forest'));
    await expect.element(label('Forest')).toBeVisible();
    const unfinished = `${chart.replace('Trail', 'Forest')}\nB -->`;
    const view = await changeChart(editor, unfinished);
    await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();

    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    await view.render();

    expect(pageChart(editor)).toBe(`${chart}\nB -->`);
    expect(label('Trail').query()).toBeVisible();
  });

  test('a name longer than the node waits for the next drawing', async () => {
    const chart = 'flowchart LR\nA[Trail] --> B[Camp]';
    const { editor } = await renderDiagramPage(fence(chart));
    await waitForCamera(editor);
    const view = await changeChart(editor, `${chart}\nB -->`);
    await expect.poll(() => view.renderError, EDIT_WAIT).toBeTruthy();
    await openLabel(label('Trail'));
    const name = 'This road takes the long way home';
    await userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${name}{Enter}`);
    await view.whenWritesSettle();
    await view.render();
    const renamed = `${chart.replace('Trail', name)}\nB -->`;
    expect(pageChart(editor)).toBe(renamed);
    expect(label('Trail').query()).toBeVisible();
    await changeChart(editor, `${renamed} A`);
    await view.render();
    const lines = editor.view.dom.querySelectorAll('.mw-svg-host [data-id="A"] tspan');
    expect(Array.from(lines, (line) => line.textContent).join(' ')).toBe(name);
    for (const line of lines) expect(line).toBeVisible();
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

  test.each(['first', 'second'])(
    'pan and zoom survive two renames when a click saves the %s label',
    async (which) => {
      const chart = 'flowchart LR\n  A[Trail] --> B[Camp]\n  B --> C[Lake]';
      const { editor } = await renderDiagramPage(`${fence(chart)}\n\nCheck the map.`);
      await waitForCamera(editor);
      const drawing = () => editor.view.dom.querySelector<SVGSVGElement>('.mw-svg-host > svg');
      const camera = () => {
        const svg = drawing();
        if (!svg?.style.transform) throw new Error('Waiting for the diagram camera');
        const { a, e, f } = new DOMMatrixReadOnly(svg.style.transform);
        return { scale: a, x: e, y: f };
      };
      const rename = async (name: string, next: string, click: boolean) => {
        const before = drawing();
        await openLabel(label(name));
        await userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${next}`);
        if (click) await page.getByText('Check the map.', { exact: true }).click();
        else await userEvent.keyboard('{Enter}');
        await expect.poll(drawing).not.toBe(before);
        await expect.poll(() => drawing()?.style.transform).toBeTruthy();
        await expect.element(label(next)).toBeVisible();
      };
      await rename('Trail', 'Forest', which === 'first');
      await page.getByRole('button', { name: 'Pan & zoom' }).click();
      await page.getByRole('button', { name: 'Zoom in' }).click();
      await settleAnimations();
      await userEvent.keyboard('{ArrowRight}');
      await settleAnimations();
      const zoomed = camera();
      expect(zoomed.scale).toBeGreaterThan(1);
      expect(zoomed.x).toBeLessThan(0);
      await rename('Camp', 'Lodge', which === 'second');
      await settleAnimations();
      expect(camera()).toEqual(zoomed);
    },
  );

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
