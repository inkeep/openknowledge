import * as excalidraw from '@excalidraw/excalidraw';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markReadOnlyDocumentProvider } from '@/editor/read-only-document';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { readBoard, serializeScene } from '@/lib/excalidraw-scene.ts';
import { applyExcalidrawSourcePlan, planExcalidrawSourceUpdate } from '@/lib/excalidraw-source.ts';
import { UNCONNECTED_SOCKET } from '@/test-utils/hocuspocus-provider.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ExcalidrawDocEditor } from './ExcalidrawDocEditor';

const FIRST_BOARD_START_TIMEOUT_MS = 10_000;
const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const disposers: (() => void)[] = [];

type ClientState = 'file view' | 'Project Viewer' | 'Project Editor';

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  for (const dispose of disposers.splice(0)) dispose();
});

function seededDocument(): Y.Doc {
  const document = new Y.Doc();
  const elements = excalidraw.convertToExcalidrawElements(
    [{ id: 'seed', type: 'rectangle', x: 20, y: 300, width: 60, height: 40 }],
    { regenerateIds: false },
  );
  document
    .getText('source')
    .insert(0, serializeScene(excalidraw, elements, excalidraw.restoreAppState({}, null), {}));
  disposers.push(() => document.destroy());
  return document;
}

function openBoard(state: ClientState, document: Y.Doc): HTMLElement {
  const provider = new HocuspocusProvider({
    ...UNCONNECTED_SOCKET,
    name: 'board.excalidraw',
    document,
  });
  disposers.push(() => provider.destroy());
  if (state === 'file view') markReadOnlyDocumentProvider(provider);
  else {
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor(state === 'Project Viewer' ? 'viewer' : 'editor'));
  }
  const { getByTestId } = renderWithI18n(
    <div data-testid="pane" style={{ position: 'relative', width: 800, height: 500 }}>
      <ExcalidrawDocEditor provider={provider} canClaimFocus={false} announce={() => {}} />
    </div>,
  );
  return getByTestId('pane');
}

function interactiveCanvas(pane: HTMLElement): HTMLCanvasElement {
  const canvas = pane.querySelector<HTMLCanvasElement>('canvas.excalidraw__canvas.interactive');
  if (canvas === null) throw new Error('the board has no interactive canvas yet');
  return canvas;
}

function drag(pane: HTMLElement, from: [number, number], to: [number, number]): void {
  const box = interactiveCanvas(pane).getBoundingClientRect();
  const pointer = (type: string, [x, y]: [number, number]) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      clientX: box.left + x,
      clientY: box.top + y,
    });
  act(() => interactiveCanvas(pane).dispatchEvent(pointer('pointerdown', from)));
  act(() => interactiveCanvas(pane).dispatchEvent(pointer('pointermove', to)));
  act(() => window.dispatchEvent(pointer('pointerup', to)));
}

function storedIds(document: Y.Doc): string[] {
  const reading = readBoard(excalidraw, document.getText('source').toString());
  if (reading.kind !== 'board') throw new Error('the stored board cannot be read');
  return reading.scene.elements.filter((element) => !element.isDeleted).map(({ id }) => id);
}

function peerDraws(document: Y.Doc): void {
  const text = document.getText('source');
  const before = readBoard(excalidraw, text.toString());
  if (before.kind !== 'board') throw new Error('the peer cannot read the board');
  const { elements, appState, files } = before.scene;
  const drawn = excalidraw.convertToExcalidrawElements(
    [{ id: 'peer', type: 'ellipse', x: 400, y: 100, width: 50, height: 50 }],
    { regenerateIds: false },
  );
  const plan = planExcalidrawSourceUpdate(
    text.toString(),
    serializeScene(excalidraw, elements, appState, files),
    serializeScene(excalidraw, [...elements, ...drawn], appState, files),
  );
  if (plan === undefined) throw new Error('the peer cannot plan its write');
  act(() => {
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(document));
    expect(applyExcalidrawSourcePlan(remote.getText('source'), plan)).toBe(true);
    Y.applyUpdate(document, Y.encodeStateAsUpdate(remote), 'peer');
    remote.destroy();
  });
}

function recordLocalWrites(document: Y.Doc): () => number {
  let writes = 0;
  const count = (_update: Uint8Array, origin: unknown) => {
    if (origin !== 'peer') writes += 1;
  };
  document.on('update', count);
  return () => {
    document.off('update', count);
    return writes;
  };
}

beforeAll(async () => {
  const pane = openBoard('Project Editor', seededDocument());
  await waitFor(() => interactiveCanvas(pane), { timeout: FIRST_BOARD_START_TIMEOUT_MS });
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

describe.each(['file view', 'Project Viewer'] as const)('a drawing opened in the %s', (state) => {
  test('renders with no drawing tools and saves nothing', async () => {
    const document = seededDocument();
    const writes = recordLocalWrites(document);
    const pane = openBoard(state, document);
    await waitFor(() => interactiveCanvas(pane));
    expect(pane.querySelector('[data-testid="toolbar-rectangle"]')).toBeNull();
    await userEvent.click(interactiveCanvas(pane));
    await userEvent.keyboard("r{ControlOrMeta>}'{/ControlOrMeta}");
    drag(pane, [100, 100], [220, 180]);
    peerDraws(document);
    await waitFor(() => expect(storedIds(document)).toEqual(['seed', 'peer']));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(writes()).toBe(0);
  });
});

function racedDocument(): Y.Doc {
  const document = seededDocument();
  const text = document.getText('source');
  const source = text.toString();
  const [shape] = (JSON.parse(source) as { elements: Record<string, unknown>[] }).elements;
  const newer = { ...shape, x: 200, version: Number(shape.version) + 1 };
  const firstElement = source.indexOf('{', source.indexOf('"elements"'));
  text.insert(firstElement, JSON.stringify(newer));
  return document;
}

describe.each(['file view', 'Project Viewer'] as const)(
  'a drawing a race left with two copies of one shape, opened in the %s',
  (state) => {
    test('opens the board and saves nothing', async () => {
      const document = racedDocument();
      const raced = document.getText('source').toString();
      const writes = recordLocalWrites(document);
      const pane = openBoard(state, document);
      await waitFor(() => interactiveCanvas(pane));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(writes()).toBe(0);
      expect(document.getText('source').toString()).toBe(raced);
    });
  },
);

test('a Brain Editor who opens a drawing a race left with two copies of one shape repairs it', async () => {
  const document = racedDocument();
  const pane = openBoard('Project Editor', document);
  await waitFor(() => interactiveCanvas(pane));
  await waitFor(() =>
    expect(JSON.parse(document.getText('source').toString()).elements).toEqual([
      expect.objectContaining({ id: 'seed', x: 200 }),
    ]),
  );
});

function unreadableDocument(): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, '{\n  "type": "excalidraw",\n  "elements": [][]\n');
  disposers.push(() => document.destroy());
  return document;
}

describe('a drawing whose saved text cannot be read', () => {
  test('tells a Brain Viewer to look in the Timeline without offering a restore', async () => {
    const pane = openBoard('Project Viewer', unreadableDocument());
    const notice = await waitFor(() => getUnreadableNotice(pane));

    expect(notice.textContent).toContain("isn't a valid Excalidraw drawing");
    expect(notice.textContent).not.toContain('Restore an earlier version');
    expect(within(notice).getByRole('button', { name: 'Open Timeline' })).toBeTruthy();
  });

  test('tells a Brain Editor to restore an earlier version from the Timeline', async () => {
    const pane = openBoard('Project Editor', unreadableDocument());
    const notice = await waitFor(() => getUnreadableNotice(pane));

    expect(notice.textContent).toContain('Restore an earlier version from the Timeline.');
    expect(within(notice).getByRole('button', { name: 'Open Timeline' })).toBeTruthy();
  });
});

function getUnreadableNotice(pane: HTMLElement): HTMLElement {
  return within(pane).getByRole('region', { name: "This board can't be read" });
}

test('a drawing opened by a Brain Editor takes a drawn shape', async () => {
  const document = seededDocument();
  const pane = openBoard('Project Editor', document);
  await waitFor(() => interactiveCanvas(pane));
  const rectangle = pane.querySelector<HTMLElement>('[data-testid="toolbar-rectangle"]');
  expect(rectangle).not.toBeNull();
  await userEvent.click(rectangle as HTMLElement);
  drag(pane, [100, 100], [220, 180]);
  await waitFor(() =>
    expect(JSON.parse(document.getText('source').toString()).elements).toEqual([
      expect.objectContaining({ id: 'seed' }),
      expect.objectContaining({ type: 'rectangle', width: 120, height: 80 }),
    ]),
  );
});

const NO_LENGTH = [
  [0, 0],
  [0, 0],
];
const WORDS = { type: 'text', width: 80, height: 25, text: 'Orders', fontSize: 20, fontFamily: 2 };
const BOX = { type: 'rectangle', width: 120, height: 60 };

interface WrittenBoard {
  readonly writtenBy: string;
  readonly elements: readonly {
    readonly id: string;
    readonly version?: number;
    readonly [field: string]: unknown;
  }[];
  readonly movedX: Readonly<Record<string, number>>;
  readonly hidden?: readonly string[];
}

const WRITTEN_BOARDS: readonly WrittenBoard[] = [
  {
    writtenBy: 'an AI tool, without order, sizes, times or links back',
    elements: [
      { ...BOX, id: 'box', x: 20, y: 200 },
      { ...WORDS, id: 'label', x: 30, y: 210, containerId: 'box' },
      { ...WORDS, id: 'note', x: 30, y: 300, width: undefined, height: undefined },
    ],
    movedX: { box: 21, label: 31, note: 30 },
    hidden: ['note'],
  },
  {
    writtenBy: 'a tool that ties shapes Excalidraw hides to shapes it shows',
    elements: [
      { ...BOX, id: 'box', x: 20, y: 60, boundElements: [{ id: 'unsized', type: 'text' }] },
      {
        ...WORDS,
        id: 'unsized',
        x: 30,
        y: 70,
        width: undefined,
        height: undefined,
        containerId: 'box',
      },
      { ...WORDS, id: 'empty', x: 230, y: 70, text: '', containerId: 'second' },
      { ...BOX, id: 'second', x: 220, y: 60 },
      { ...BOX, id: 'third', x: 20, y: 200, boundElements: [{ id: 'dot', type: 'arrow' }] },
      {
        id: 'dot',
        type: 'arrow',
        x: 150,
        y: 230,
        points: NO_LENGTH,
        startBinding: { elementId: 'third', focus: 0, gap: 10 },
      },
      { id: 'flat', type: 'rectangle', x: 220, y: 200 },
      { ...WORDS, id: 'words', x: 230, y: 210, containerId: 'flat' },
    ].map((element, order) => ({ ...element, index: `a${order}` })),
    movedX: {
      box: 21,
      unsized: 30,
      empty: 230,
      second: 221,
      third: 21,
      dot: 150,
      flat: 220,
      words: 231,
    },
    hidden: ['unsized', 'empty', 'dot', 'flat'],
  },
  {
    writtenBy: 'an older Excalidraw',
    elements: [
      {
        ...BOX,
        id: 'box',
        x: 20,
        y: 200,
        strokeSharpness: 'round',
        boundElementIds: ['gone'],
        version: 3,
        versionNonce: 9,
      },
      {
        id: 'stroke',
        type: 'draw',
        x: 200,
        y: 200,
        width: 40,
        height: 40,
        points: [
          [5, 5],
          [45, 45],
        ],
        strokeSharpness: 'round',
        version: 2,
        versionNonce: 4,
      },
      {
        ...WORDS,
        id: 'title',
        x: 20,
        y: 100,
        fontSize: undefined,
        fontFamily: undefined,
        font: '20px Helvetica',
        version: 5,
        versionNonce: 2,
      },
    ],
    movedX: { box: 21, stroke: 206, title: 21 },
  },
  {
    writtenBy: 'a tool that saved labels before their boxes and a bent connector as two points',
    elements: [
      { ...WORDS, id: 'label', x: 30, y: 210, containerId: 'box' },
      { ...BOX, id: 'box', x: 20, y: 200 },
      { ...WORDS, id: 'tag', x: 30, y: 70 },
      {
        ...BOX,
        id: 'tilted',
        x: 20,
        y: 60,
        angle: 1,
        boundElements: [{ id: 'tag', type: 'text' }],
      },
      {
        id: 'bend',
        type: 'arrow',
        elbowed: true,
        x: 200,
        y: 200,
        width: 100,
        height: 80,
        points: [
          [0, 0],
          [100, 80],
        ],
      },
    ].map((element, order) => ({ ...element, index: `a${order}` })),
    movedX: { box: 21, label: 31, tag: 31, tilted: 21, bend: 201 },
  },
  {
    writtenBy:
      'Excalidraw itself, with a labelled shape in a frame and an arrow at the middle of its side',
    elements: [
      { id: 'frame', type: 'frame', x: 10, y: 50, width: 200, height: 200, name: null },
      {
        ...BOX,
        id: 'box',
        x: 20,
        y: 60,
        frameId: 'frame',
        boundElements: [{ id: 'label', type: 'text' }],
      },
      { ...WORDS, id: 'label', x: 30, y: 70, frameId: 'frame', containerId: 'box' },
      {
        id: 'link',
        type: 'arrow',
        elbowed: true,
        x: 80,
        y: 125,
        points: [
          [0, 0],
          [0, 60],
          [150, 60],
        ],
        startBinding: { elementId: 'box', mode: 'orbit', fixedPoint: [0.5001, 1.08] },
      },
    ].map((element, order) => ({ ...element, index: `a${order}`, version: 7, versionNonce: 3 })),
    movedX: { frame: 11, box: 21, label: 31, link: 81 },
  },
];

function writtenDocument(elements: WrittenBoard['elements']): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, JSON.stringify({ type: 'excalidraw', elements }, null, 2));
  disposers.push(() => document.destroy());
  return document;
}

interface SavedElement {
  readonly id: string;
  readonly x: number;
  readonly version?: number;
  readonly roundness?: unknown;
  readonly fontSize?: number;
  readonly points?: readonly (readonly [number, number])[];
}

function savedElements(document: Y.Doc): readonly SavedElement[] {
  return JSON.parse(document.getText('source').toString()).elements;
}

async function selectEverything(pane: HTMLElement): Promise<void> {
  await userEvent.click(interactiveCanvas(pane), { position: { x: 700, y: 400 } });
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  await waitFor(() => expect(pane.querySelector('.selected-shape-actions')).not.toBeNull());
}

async function openWithEverythingSelected(document: Y.Doc): Promise<HTMLElement> {
  const pane = openBoard('Project Editor', document);
  await waitFor(() => interactiveCanvas(pane));
  await selectEverything(pane);
  return pane;
}

describe.each(WRITTEN_BOARDS)(
  'a drawing written by $writtenBy',
  ({ elements, movedX, hidden = [] }) => {
    test('stays as it is when opened, and when someone else draws on it', async () => {
      const document = writtenDocument(elements);
      const written = document.getText('source').toString();
      const writes = recordLocalWrites(document);
      const pane = await openWithEverythingSelected(document);
      expect(document.getText('source').toString()).toBe(written);

      peerDraws(document);
      await selectEverything(pane);
      expect(writes()).toBe(0);
      expect(storedIds(document)).toContain('peer');
    });

    test('saves a move of its shapes, each with a higher version', async () => {
      const document = writtenDocument(elements);
      await openWithEverythingSelected(document);
      await userEvent.keyboard('{ArrowRight}');

      await waitFor(() =>
        expect(Object.fromEntries(savedElements(document).map(({ id, x }) => [id, x]))).toEqual(
          movedX,
        ),
      );
      const versions = new Map(elements.map(({ id, version }) => [id, version ?? 1]));
      for (const { id, version } of savedElements(document)) {
        if (hidden.includes(id)) continue;
        expect(version).toBeGreaterThan(versions.get(id) ?? 1);
      }
    });

    test('saves a copy of its shapes, and the edit after that', async () => {
      const document = writtenDocument(elements);
      await openWithEverythingSelected(document);
      const copies = () =>
        savedElements(document).filter(({ id }) => !elements.some((element) => element.id === id));
      await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
      await waitFor(() => expect(copies()).toHaveLength(elements.length - hidden.length));
      const copiedX = copies().map(({ x }) => x);

      await userEvent.keyboard('{ArrowRight}');

      await waitFor(() => expect(copies().map(({ x }) => x)).toEqual(copiedX.map((x) => x + 1)));
    });
  },
);

function boardWrittenBy(writer: string): WrittenBoard['elements'] {
  const board = WRITTEN_BOARDS.find(({ writtenBy }) => writtenBy === writer);
  return board?.elements ?? expect.unreachable(`no board is written by ${writer}`);
}

test('mirroring an arrow that starts at the middle of a shape is saved', async () => {
  const document = writtenDocument(
    boardWrittenBy(
      'Excalidraw itself, with a labelled shape in a frame and an arrow at the middle of its side',
    ),
  );
  await openWithEverythingSelected(document);
  const endOf = (element: SavedElement | undefined) => element?.points?.at(-1)?.[0];
  const link = () => savedElements(document).find(({ id }) => id === 'link');
  expect(endOf(link())).toBe(150);

  await userEvent.keyboard('{Shift>}h{/Shift}');

  await waitFor(() => expect(endOf(link())).toBeLessThan(0));
});

test('a shape Excalidraw hides leaves the file with the shape that holds it', async () => {
  const document = writtenDocument(
    boardWrittenBy('a tool that ties shapes Excalidraw hides to shapes it shows'),
  );
  await openWithEverythingSelected(document);

  await userEvent.keyboard('{Delete}');

  await waitFor(() => expect(savedElements(document).map(({ id }) => id)).toEqual(['flat']));
});

test('sharp corners and a larger font win over what an older Excalidraw had saved', async () => {
  const document = writtenDocument(boardWrittenBy('an older Excalidraw'));
  const pane = await openWithEverythingSelected(document);
  const saved = (id: string) => savedElements(document).find((element) => element.id === id);

  await userEvent.click(within(pane).getByTitle('Sharp'));
  await waitFor(() => expect(saved('box')?.roundness).toBeNull());
  await userEvent.click(within(pane).getByTitle('Large'));
  await waitFor(() => expect(saved('title')?.fontSize).toBe(28));

  expect(readBoard(excalidraw, document.getText('source').toString())).toMatchObject({
    scene: {
      elements: [
        { id: 'box', roundness: null },
        { id: 'stroke', roundness: null },
        { id: 'title', fontSize: 28 },
      ],
    },
  });
});
