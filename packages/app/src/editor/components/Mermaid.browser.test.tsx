import type { PanzoomObject } from '@panzoom/panzoom';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { preferMotion } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';

const renderGraph = (id: string, width = 100) => ({
  svg: `<svg id="${id}" viewBox="0 0 ${width} 100"><g><text>Graph</text></g></svg>`,
});
const renderMermaid = vi.fn(async (id: string, _chart: string) => renderGraph(id));
const initializeMermaid = vi.fn(() => {});
let loadFailure: Error | undefined;

vi.doMock('@/lib/mermaid-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mermaid-renderer')>();
  const loadMermaid = async () => {
    if (loadFailure) throw loadFailure;
    return { initialize: initializeMermaid, render: renderMermaid };
  };
  return { ...actual, loadMermaid, loadMermaidInstance: loadMermaid };
});

type MockPanzoomInstance = {
  element: SVGElement;
  zoomIn: ReturnType<typeof vi.fn>;
  zoomOut: ReturnType<typeof vi.fn>;
  pan: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  zoom: ReturnType<typeof vi.fn>;
  getPan: ReturnType<typeof vi.fn>;
  getScale: ReturnType<typeof vi.fn>;
  setOptions: ReturnType<typeof vi.fn>;
};
type MockPanzoomOptions = {
  cursor?: string;
  noBind?: boolean;
  startScale?: number;
  touchAction?: string;
};

const panzoomInstances: MockPanzoomInstance[] = [];
const panzoomOptions: MockPanzoomOptions[] = [];
const createPanzoom = vi.fn(
  (element: SVGElement, options?: MockPanzoomOptions): MockPanzoomInstance | PanzoomObject => {
    const instance: MockPanzoomInstance = {
      element,
      zoomIn: vi.fn(() => ({ scale: 1.25 })),
      zoomOut: vi.fn(() => ({ scale: 0.75 })),
      pan: vi.fn(() => ({ x: 0, y: 0, scale: 1 })),
      reset: vi.fn(() => ({ x: 0, y: 0, scale: 1 })),
      destroy: vi.fn(() => {}),
      zoom: vi.fn(() => ({ scale: 1 })),
      getPan: vi.fn(() => ({ x: 0, y: 0 })),
      getScale: vi.fn(() => 1),
      setOptions: vi.fn(() => {}),
    };
    panzoomInstances.push(instance);
    panzoomOptions.push(options ?? {});
    return instance;
  },
);

vi.doMock('@panzoom/panzoom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@panzoom/panzoom')>();
  return {
    ...actual,
    default: createPanzoom,
  };
});

const { MermaidLightbox, MermaidView } = await import('./Mermaid');
const { ParkingActivity } = await import('@/lib/activity-park');

function renderMermaidView(chart: string) {
  return render(<MermaidView chart={chart} />);
}

async function waitForPanzoomInstance(index = 0) {
  await waitFor(() => {
    expect(panzoomInstances.length).toBeGreaterThan(index);
  });
  return panzoomInstances[index];
}

async function interactWithDisplayedPanzoom(
  interact: (instance: MockPanzoomInstance) => void,
  isReady: () => boolean = () => true,
) {
  return vi.waitUntil(
    async () => {
      const instance = panzoomInstances.findLast(
        ({ element, destroy }) => element.isConnected && destroy.mock.calls.length === 0,
      );
      if (!instance || !isReady()) return undefined;
      interact(instance);
      return instance;
    },
    { message: 'Expected Panzoom for the displayed diagram' },
  );
}

function pan(key: string) {
  const enter = screen.queryByRole('button', { name: 'Pan & zoom' });
  if (enter) fireEvent.click(enter);
  fireEvent.keyDown(screen.getByRole('toolbar', { name: 'Mermaid diagram controls' }), { key });
}

describe('MermaidView controls', () => {
  beforeEach(() => {
    renderMermaid.mockClear();
    initializeMermaid.mockClear();
    createPanzoom.mockClear();
    panzoomInstances.length = 0;
    panzoomOptions.length = 0;
  });

  afterEach(() => {
    cleanup();
  });

  test('arrow keys navigate the preview buttons without moving the diagram, and Done restores focus', async () => {
    render(<MermaidView chart="graph TD; A-->B;" onExpand={vi.fn()} />);
    const expand = page.getByRole('button', { name: 'Expand diagram' });
    const enter = page.getByRole('button', { name: 'Pan & zoom' });
    await expect.element(expand).toBeEnabled();
    const instance = await waitForPanzoomInstance();
    expand.element().focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(enter).toHaveFocus();
    expect(instance.pan).not.toHaveBeenCalled();
    await userEvent.keyboard('{Enter}');
    await page.getByRole('button', { name: 'Done' }).click();
    await expect.element(enter).toHaveFocus();
  });

  test('toolbar controls call the Panzoom instance', async () => {
    renderMermaidView('graph TD; A-->B;');
    const panzoom = await interactWithDisplayedPanzoom(
      () => {
        fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
        fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
        fireEvent.click(screen.getByRole('button', { name: 'Reset view' }));
        pan('ArrowUp');
        pan('ArrowDown');
        pan('ArrowLeft');
        pan('ArrowRight');
      },
      () => screen.queryByRole('toolbar', { name: 'Mermaid diagram controls' }) !== null,
    );

    expect(screen.queryByRole('button', { name: 'Expand diagram' })).toBeNull();
    expect(panzoom.zoomIn.mock.calls.length).toBe(1);
    expect(panzoom.zoomOut.mock.calls.length).toBe(1);
    expect(panzoom.reset.mock.calls.length).toBe(1);
    const panOpts = {
      animate: true,
      duration: 200,
      easing: 'ease-out',
      relative: true,
    };
    expect(panzoom.pan.mock.calls).toEqual([
      [0, 48, panOpts],
      [0, -48, panOpts],
      [48, 0, panOpts],
      [-48, 0, panOpts],
    ]);
  });

  test('keeps pan and zoom when fonts redraw the diagram', async () => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    createPanzoom.mockImplementation(Panzoom);
    onTestFinished(() => {
      createPanzoom.mockReset();
    });

    const fonts = Promise.withResolvers<FontFaceSet>();
    const fontStatus = vi.spyOn(document.fonts, 'status', 'get').mockReturnValue('loading');
    const fontReady = vi.spyOn(document.fonts, 'ready', 'get').mockReturnValue(fonts.promise);
    onTestFinished(() => {
      fontStatus.mockRestore();
      fontReady.mockRestore();
      fonts.resolve(document.fonts);
    });

    const { container } = renderMermaidView('graph TD; A-->B;');
    const readViewport = () => {
      const svg = within(container).getByText('Graph').closest('svg');
      if (!svg?.style.transform) throw new Error('Expected a diagram with an applied transform');
      const { a, e, f } = new DOMMatrixReadOnly(svg.style.transform);
      return { svg, viewport: { scale: a, x: e, y: f } };
    };
    const original = await waitFor(readViewport);
    expect(fontReady).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    await waitFor(() => expect(readViewport().viewport.scale).toBeGreaterThan(1));
    pan('ArrowRight');
    const zoomed = await waitFor(() => {
      const { viewport } = readViewport();
      expect(viewport.x).toBeLessThan(0);
      return viewport;
    });

    fontStatus.mockReturnValue('loaded');
    fonts.resolve(document.fonts);
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).not.toBe(original.svg);
      expect(viewport).toEqual(zoomed);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Reset view' }));
    await waitFor(() => expect(readViewport().viewport).toEqual(original.viewport));
  });

  test('keeps the drawing and its viewport when a broken edit overtakes a font redraw', async () => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    createPanzoom.mockImplementation(Panzoom);
    onTestFinished(() => {
      createPanzoom.mockReset();
    });

    const { DiagramEditor } = await import('@visimer/core/base');
    const setCode = vi.spyOn(DiagramEditor.prototype, 'setCode');
    onTestFinished(() => setCode.mockRestore());

    const fonts = Promise.withResolvers<FontFaceSet>();
    const fontStatus = vi.spyOn(document.fonts, 'status', 'get').mockReturnValue('loading');
    const fontReady = vi.spyOn(document.fonts, 'ready', 'get').mockReturnValue(fonts.promise);
    onTestFinished(() => {
      fontStatus.mockRestore();
      fontReady.mockRestore();
      fonts.resolve(document.fonts);
    });

    const redraw = Promise.withResolvers<void>();
    onTestFinished(() => {
      renderMermaid.mockReset();
      redraw.resolve();
    });

    const chart = 'graph TD; A-->B;';
    const pendingChart = 'graph TD; A-->';
    const { container, rerender } = renderMermaidView(chart);
    const readViewport = () => {
      const svg = within(container).getByText('Graph').closest('svg');
      if (!svg?.style.transform) throw new Error('Expected a diagram with an applied transform');
      const { a, e, f } = new DOMMatrixReadOnly(svg.style.transform);
      return { svg, viewport: { scale: a, x: e, y: f } };
    };
    const original = await waitFor(readViewport);
    expect(renderMermaid.mock.calls[0]).toEqual([original.svg.id, chart]);
    expect(fontReady).toHaveBeenCalled();

    await page.getByRole('button', { name: 'Zoom in' }).click();
    await waitFor(() =>
      expect(readViewport().viewport.scale).toBeGreaterThan(original.viewport.scale),
    );
    pan('ArrowRight');
    const panned = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(original.svg);
      expect(viewport.x).toBeLessThan(original.viewport.x);
      return viewport;
    });

    renderMermaid.mockImplementationOnce(async (id) => {
      await redraw.promise;
      return renderGraph(id);
    });
    fontStatus.mockReturnValue('loaded');
    fonts.resolve(document.fonts);
    const [redrawId, redrawChart] = await vi.waitUntil(() => renderMermaid.mock.calls[1]);
    expect(redrawChart).toBe(chart);
    expect(redrawId).not.toBe(original.svg.id);
    expect(readViewport().svg).toBe(original.svg);

    renderMermaid.mockRejectedValueOnce(new Error('invalid mermaid'));
    rerender(<MermaidView chart={pendingChart} />);
    expect(setCode).toHaveBeenCalledWith(pendingChart, 'external');
    expect(setCode.mock.contexts[0]).toHaveProperty('code', pendingChart);
    expect(renderMermaid).toHaveBeenCalledTimes(2);
    expect(readViewport().svg).toBe(original.svg);
    redraw.resolve();

    await expect.element(page.getByText('render error: invalid mermaid')).toBeVisible();
    await cdp().send('Emulation.setEmulatedMedia', { media: 'print' });
    try {
      await expect.element(page.getByText('Graph', { exact: true })).not.toBeVisible();
      await expect.element(page.getByText('render error: invalid mermaid')).toBeVisible();
    } finally {
      await cdp().send('Emulation.setEmulatedMedia', { media: '' });
    }
    expect(renderMermaid).toHaveBeenLastCalledWith(expect.any(String), pendingChart);
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(original.svg);
      expect(viewport).toEqual(panned);
    });
  });

  test('keeps toolbar input made before replacement startup pan', async () => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    const browser: Window = window;
    const schedule = browser.setTimeout.bind(browser);
    const startupTimers = new Set<number>();
    const heldStartups: Array<{ element: SVGElement; run: () => void }> = [];
    let completedStartup: SVGElement | undefined;
    let holdStartup = false;
    createPanzoom.mockImplementation((element, options) => {
      const hold = holdStartup;
      const timeout = vi
        .spyOn(browser, 'setTimeout')
        .mockImplementation((callback, delay, ...args) => {
          if (typeof callback !== 'function') throw new Error('Expected a startup callback');
          const run = () => callback(...args);
          const timer = schedule(() => {
            startupTimers.delete(timer);
            if (hold) {
              heldStartups.push({ element, run });
            } else {
              run();
              completedStartup = element;
            }
          }, delay);
          startupTimers.add(timer);
          return timer;
        });
      try {
        return Panzoom(element, options);
      } finally {
        timeout.mockRestore();
      }
    });
    onTestFinished(() => {
      createPanzoom.mockReset();
      for (const timer of startupTimers) browser.clearTimeout(timer);
    });

    const fonts = Promise.withResolvers<FontFaceSet>();
    const fontStatus = vi.spyOn(document.fonts, 'status', 'get').mockReturnValue('loading');
    const fontReady = vi.spyOn(document.fonts, 'ready', 'get').mockReturnValue(fonts.promise);
    onTestFinished(() => {
      fontStatus.mockRestore();
      fontReady.mockRestore();
      fonts.resolve(document.fonts);
    });

    const { container } = renderMermaidView('graph TD; A-->B;');
    const readViewport = () => {
      const svg = within(container).getByText('Graph').closest('svg');
      if (!svg?.style.transform) throw new Error('Expected a diagram with an applied transform');
      const { a, e, f } = new DOMMatrixReadOnly(svg.style.transform);
      return { svg, viewport: { scale: a, x: e, y: f } };
    };
    const original = await waitFor(readViewport);
    await vi.waitFor(() => expect(completedStartup).toBe(original.svg));
    expect(fontReady).toHaveBeenCalled();

    await page.getByRole('button', { name: 'Zoom in' }).click();
    await waitFor(() => expect(readViewport().viewport.scale).toBeGreaterThan(1));
    pan('ArrowRight');
    const inherited = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(original.svg);
      expect(viewport.x).toBeLessThan(0);
      return viewport;
    });

    holdStartup = true;
    fontStatus.mockReturnValue('loaded');
    fonts.resolve(document.fonts);
    const replacement = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).not.toBe(original.svg);
      expect(viewport.scale).toBe(inherited.scale);
      return svg;
    });
    const startup = await vi.waitUntil(() =>
      heldStartups.find(({ element }) => element === replacement),
    );
    expect(original.svg.isConnected).toBe(false);
    expect(heldStartups).toHaveLength(1);

    await page.getByRole('button', { name: 'Reset view' }).click();
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(replacement);
      expect(viewport).toEqual(original.viewport);
    });
    pan('ArrowLeft');
    const expected = { ...original.viewport, x: original.viewport.x + 48 };
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(replacement);
      expect(viewport).toEqual(expected);
    });

    startup.run();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const { svg, viewport } = readViewport();
    expect(svg).toBe(replacement);
    expect(viewport).toEqual(expected);
  });

  test('zoom in keeps inherited magnification after a narrower redraw', async () => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    createPanzoom.mockImplementation(Panzoom);
    onTestFinished(() => {
      createPanzoom.mockReset();
    });

    const fonts = Promise.withResolvers<FontFaceSet>();
    const fontStatus = vi.spyOn(document.fonts, 'status', 'get').mockReturnValue('loading');
    const fontReady = vi.spyOn(document.fonts, 'ready', 'get').mockReturnValue(fonts.promise);
    onTestFinished(() => {
      fontStatus.mockRestore();
      fontReady.mockRestore();
      fonts.resolve(document.fonts);
    });

    const measurements = new Map<Element, number>();
    const NativeResizeObserver = window.ResizeObserver;
    window.ResizeObserver = class extends NativeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          callback(entries, observer);
          for (const entry of entries) measurements.set(entry.target, entry.contentRect.width);
        });
      }
    };
    onTestFinished(() => {
      window.ResizeObserver = NativeResizeObserver;
    });

    const chart = 'graph TD; A-->B;';
    const hostWidth = 320;
    const wideWidth = 1600;
    const narrowWidth = 200;
    renderMermaid
      .mockImplementationOnce(async (id) => renderGraph(id, wideWidth))
      .mockImplementationOnce(async (id) => renderGraph(id, narrowWidth));
    onTestFinished(() => {
      renderMermaid.mockReset();
    });
    const { container } = render(
      <div style={{ width: hostWidth, height: 320 }}>
        <MermaidView chart={chart} />
      </div>,
    );
    const readViewport = () => {
      const svg = within(container).getByText('Graph').closest('svg');
      if (!svg?.style.transform) throw new Error('Expected a diagram with an applied transform');
      const { a, e, f } = new DOMMatrixReadOnly(svg.style.transform);
      return { svg, viewport: { scale: a, x: e, y: f } };
    };
    const original = await waitFor(readViewport);
    expect(fontReady).toHaveBeenCalled();
    expect(renderMermaid).toHaveBeenNthCalledWith(1, original.svg.id, chart);
    expect(original.svg.viewBox.baseVal.width).toBe(wideWidth);
    const firstFit = await vi.waitUntil(() => measurements.get(original.svg));
    expect(firstFit).toBeGreaterThan(0);
    expect(firstFit).toBeLessThanOrEqual(hostWidth);
    expect(firstFit).toBeLessThan(wideWidth);

    const zoomIn = page.getByRole('button', { name: 'Zoom in' });
    for (let i = 0; i < 7; i++) {
      const scale = readViewport().viewport.scale;
      await zoomIn.click();
      await waitFor(() => expect(readViewport().viewport.scale).toBeGreaterThan(scale));
    }
    pan('ArrowRight');
    await waitFor(() => expect(readViewport().viewport.x).toBeLessThan(0));
    pan('ArrowUp');
    const inherited = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(original.svg);
      expect(viewport.x).toBeLessThan(0);
      expect(viewport.y).toBeGreaterThan(0);
      expect(viewport.scale).toBeGreaterThan(4);
      return viewport;
    });

    fontStatus.mockReturnValue('loaded');
    fonts.resolve(document.fonts);
    const replacement = await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).not.toBe(original.svg);
      expect(viewport).toEqual(inherited);
      return svg;
    });
    expect(original.svg.isConnected).toBe(false);
    expect(renderMermaid).toHaveBeenNthCalledWith(2, replacement.id, chart);
    expect(replacement.viewBox.baseVal.width).toBe(narrowWidth);
    const replacementFit = await vi.waitUntil(() => measurements.get(replacement));
    expect(replacementFit).toBeGreaterThan(0);
    const nominalCeiling = Math.max(4, (4 * replacement.viewBox.baseVal.width) / replacementFit);
    expect(inherited.scale).toBeGreaterThan(nominalCeiling);
    expect(readViewport().viewport).toEqual(inherited);

    const zoomApplied = vi.fn();
    replacement.addEventListener('panzoomzoom', zoomApplied, { once: true });
    await zoomIn.click();
    await vi.waitFor(() => expect(zoomApplied).toHaveBeenCalledTimes(1));
    const afterZoom = readViewport();
    expect(afterZoom.svg).toBe(replacement);

    await page.getByRole('button', { name: 'Reset view' }).click();
    await waitFor(() => {
      const { svg, viewport } = readViewport();
      expect(svg).toBe(replacement);
      expect(viewport).toEqual(original.viewport);
    });
    expect(
      afterZoom.viewport.scale,
      `Redrawn SVG width ${replacementFit}px of ${narrowWidth}, from ${firstFit}px of ${wideWidth}`,
    ).toBeGreaterThanOrEqual(inherited.scale);
  });

  test('honors reduced motion for pan, zoom and reset', async () => {
    await preferMotion('reduce');
    renderMermaidView('graph TD; A-->B;');
    const panzoom = await interactWithDisplayedPanzoom(
      () => {
        pan('ArrowUp');
      },
      () => screen.queryByRole('toolbar', { name: 'Mermaid diagram controls' }) !== null,
    );
    expect(panzoom.pan.mock.calls[0]?.[2]).toEqual({
      animate: false,
      duration: 200,
      easing: 'ease-out',
      relative: true,
    });
    for (const key of ['+', '-', '0']) pan(key);
    for (const name of ['Zoom in', 'Zoom out', 'Reset view'])
      fireEvent.click(screen.getByRole('button', { name }));
    for (const action of [panzoom.zoomIn, panzoom.zoomOut, panzoom.reset]) {
      expect(action).toHaveBeenCalledTimes(2);
      for (const [options] of action.mock.calls) expect(options).toMatchObject({ animate: false });
    }
  });

  test('an off-center pinch stays anchored and the overview centers a top-aligned drawing', async () => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    createPanzoom.mockImplementation(Panzoom);
    onTestFinished(() => {
      createPanzoom.mockReset();
    });
    renderMermaid.mockImplementation(async (id) => ({
      svg: `<svg id="${id}" preserveAspectRatio="xMinYMin meet" viewBox="0 0 720 100"><rect width="720" height="100" /></svg>`,
    }));
    onTestFinished(() => {
      renderMermaid.mockReset();
    });
    const { container } = render(
      <div style={{ width: 360, height: 340 }}>
        <MermaidView chart="journey" />
      </div>,
    );
    await page.getByRole('button', { name: 'Pan & zoom' }).click();
    const drawing = () => container.querySelector<SVGSVGElement>('.mw-svg-host > svg');
    await expect.poll(() => drawing()?.style.transform).toBeTruthy();
    const svg = drawing();
    if (!svg) throw new Error('No drawing');
    const host = svg.parentElement;
    if (!host) throw new Error('No diagram bounds');
    const box = host.getBoundingClientRect();
    const shape = () => {
      const rect = drawing()?.querySelector('rect');
      if (!rect) throw new Error('Missing journey shape');
      return rect.getBoundingClientRect();
    };
    const first = shape();
    const clientX = Math.floor(first.left + first.width / 4);
    const clientY = Math.floor(first.top + first.height / 2);
    svg.dispatchEvent(
      new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -40,
        clientX,
        clientY,
      }),
    );
    await expect.poll(() => shape().width).toBeGreaterThan(first.width);
    const zoomed = shape();
    expect((clientX - zoomed.left) / zoomed.width).toBeCloseTo(
      (clientX - first.left) / first.width,
      3,
    );
    expect((clientY - zoomed.top) / zoomed.height).toBeCloseTo(
      (clientY - first.top) / first.height,
      3,
    );
    const overview = page.getByRole('button', { name: 'Diagram overview' });
    await expect.element(overview).toBeVisible();
    fireEvent.click(overview.element(), { detail: 0 });
    await expect
      .poll(() => shape().top + shape().height / 2)
      .toBeCloseTo(box.top + box.height / 2, 0);
  });

  test('scroll belongs to the page until a background drag, then Escape releases it', async () => {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    createPanzoom.mockImplementation(Panzoom);
    onTestFinished(() => {
      createPanzoom.mockReset();
    });
    const { container } = render(
      <div style={{ width: 320, height: 240 }}>
        <MermaidView chart="graph TD; A-->B;" />
      </div>,
    );
    const drawing = () => {
      const svg = within(container).getByText('Graph').closest('svg');
      expect(svg?.style.transform).toBeTruthy();
      return svg as SVGSVGElement;
    };
    const before = (await waitFor(drawing)).style.transform;

    const wheel = new WheelEvent('wheel', { deltaY: 40, bubbles: true, cancelable: true });
    drawing().dispatchEvent(wheel);
    const { left, top } = drawing().getBoundingClientRect();
    const from = { x: left + 20, y: top + 20 };
    await commands.mouse([
      { to: from },
      'down',
      { to: { x: from.x + 40, y: from.y + 30 }, steps: 4 },
      'up',
    ]);
    await expect.element(page.getByRole('button', { name: 'Done' })).toBeVisible();
    expect(wheel.defaultPrevented).toBe(false);
    await expect.poll(() => drawing().style.transform).not.toBe(before);
    const during = new WheelEvent('wheel', { deltaY: 40, bubbles: true, cancelable: true });
    drawing().dispatchEvent(during);
    expect(during.defaultPrevented).toBe(true);
    fireEvent.keyDown(drawing(), { key: 'Escape' });
    const after = new WheelEvent('wheel', { deltaY: 40, bubbles: true, cancelable: true });
    drawing().dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
    expect(getComputedStyle(drawing()).touchAction).toBe('auto');
  });

  const zoomIn = page.getByRole('button', { name: 'Zoom in' });
  const fileBinding = { canEdit: true, commitChart: vi.fn() };

  async function drawInPane(editBinding?: typeof fileBinding) {
    const { default: Panzoom } =
      await vi.importActual<typeof import('@panzoom/panzoom')>('@panzoom/panzoom');
    createPanzoom.mockImplementation(Panzoom);
    onTestFinished(() => {
      createPanzoom.mockReset();
    });
    const { container } = render(
      <>
        <button type="button">Notes</button>
        <section
          aria-label="Route"
          className={DOCUMENT_SCROLL_HOST_CLASS}
          tabIndex={-1}
          style={{ width: 320, height: 320, overflow: 'auto' }}
        >
          <MermaidView chart="graph TD; A-->B;" editBinding={editBinding} />
          <div style={{ height: 600 }} />
        </section>
      </>,
    );
    const camera = () => {
      const svg = container.querySelector<SVGSVGElement>('.mw-svg-host > svg');
      if (!svg?.style.transform) throw new Error('Waiting for the diagram camera');
      const { a, f } = new DOMMatrixReadOnly(svg.style.transform);
      return { scale: a, y: f };
    };
    await expect.poll(camera, { timeout: 10_000 }).toEqual({ scale: 1, y: 0 });
    const host = container.querySelector('.mw-svg-host');
    if (!host) throw new Error('No drawing');
    const drawing = page.elementLocator(host);
    return { camera, drawing, clickBeside: () => drawing.click({ position: { x: 20, y: 20 } }) };
  }

  test.each([
    ['with Pan & zoom on', undefined],
    ['in a diagram file', fileBinding],
  ])('a click beside the shapes %s leaves the wheel and 0 to the drawing', async (_, file) => {
    const { camera, drawing, clickBeside } = await drawInPane(file);
    const turnWheel = async () => {
      const { y } = await vi.waitFor(camera);
      await userEvent.wheel(drawing, { delta: { y: 40 } });
      await expect.poll(() => camera().y).toBeCloseTo(y - 40, 0);
    };
    if (!file) await page.getByRole('button', { name: 'Pan & zoom' }).click();
    await zoomIn.click();
    await expect.poll(() => camera().scale).toBeGreaterThan(1);
    await turnWheel();

    await clickBeside();

    await expect.element(zoomIn).toHaveFocus();
    await turnWheel();
    await userEvent.keyboard('0');
    await expect.poll(camera).toEqual({ scale: 1, y: 0 });
  });

  test('a click beside the shapes of a diagram file takes the keys from a list to the page', async () => {
    const { clickBeside } = await drawInPane(fileBinding);
    await page.getByRole('button', { name: 'Notes' }).click();

    await clickBeside();

    await expect.element(page.getByRole('region', { name: 'Route' })).toHaveFocus();
  });

  test('the controls are switched off when pan and zoom cannot start', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    createPanzoom.mockImplementationOnce(() => {
      throw new Error('panzoom unavailable');
    });

    renderMermaidView('graph TD; A-->B;');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Zoom in' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Pan & zoom' })).toBeDisabled();
  });

  test('standalone .mmd binding wires two-finger wheel to pan and ctrl/meta+wheel to zoom', async () => {
    const editBinding = { canEdit: true, commitChart: vi.fn() };
    const { container } = render(
      <MermaidView chart="graph TD; A-->B;" editBinding={editBinding} />,
    );

    const scroller = container.querySelector('.ok-mermaid-svg') as HTMLElement;
    expect(scroller).not.toBeNull();

    const trackpad = new WheelEvent('wheel', {
      deltaX: 30,
      deltaY: 40,
      bubbles: true,
      cancelable: true,
    });
    await expect.element(page.getByRole('button', { name: 'Zoom in' })).toBeEnabled();
    await interactWithDisplayedPanzoom((panzoom) => {
      scroller.dispatchEvent(trackpad);
      expect(panzoom.pan).toHaveBeenCalledWith(-30, -40, { relative: true });
      expect(panzoom.zoom).not.toHaveBeenCalled();
      expect(trackpad.defaultPrevented).toBe(true);

      panzoom.pan.mockClear();
      panzoom.getScale.mockReturnValueOnce(2);
      const scaled = new WheelEvent('wheel', {
        deltaX: 60,
        deltaY: 0,
        bubbles: true,
        cancelable: true,
      });
      scroller.dispatchEvent(scaled);
      expect(panzoom.pan).toHaveBeenCalledWith(-30, -0, { relative: true });

      const zoom = new WheelEvent('wheel', {
        deltaY: -10,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      scroller.dispatchEvent(zoom);
      expect(panzoom.zoom).toHaveBeenCalledWith(Math.exp(0.1), { animate: false });
      expect(zoom.defaultPrevented).toBe(true);

      panzoom.zoom.mockClear();
      const cmdZoom = new WheelEvent('wheel', {
        deltaY: -10,
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      scroller.dispatchEvent(cmdZoom);
      expect(panzoom.zoom).toHaveBeenCalledWith(Math.exp(0.1), { animate: false });
      expect(cmdZoom.defaultPrevented).toBe(true);
    });
  });

  test('standalone wheel listener does not accumulate across re-renders', async () => {
    const editBinding = { canEdit: true, commitChart: vi.fn() };
    const { container, rerender } = render(
      <MermaidView chart="graph TD; A-->B;" editBinding={editBinding} />,
    );
    const first = await waitForPanzoomInstance();

    rerender(<MermaidView chart="graph TD; B-->C;" editBinding={editBinding} />);
    await waitFor(() => {
      expect(panzoomInstances.length).toBe(2);
      expect(first.destroy.mock.calls.length).toBe(1);
    });
    const current = panzoomInstances[1];

    const scroller = container.querySelector('.ok-mermaid-svg') as HTMLElement;
    const wheel = new WheelEvent('wheel', {
      deltaX: 10,
      deltaY: 20,
      bubbles: true,
      cancelable: true,
    });
    scroller.dispatchEvent(wheel);
    expect(current.pan.mock.calls.length).toBe(1);
    expect(first.pan.mock.calls.length).toBe(0);
  });

  test('re-rendering with a different chart destroys the old Panzoom instance', async () => {
    const { rerender } = render(<MermaidView chart="graph TD; A-->B;" />);
    const firstPanzoom = await waitForPanzoomInstance();
    firstPanzoom.getPan.mockReturnValue({ x: -24, y: 16 });
    firstPanzoom.getScale.mockReturnValue(1.5);

    rerender(<MermaidView chart="graph TD; B-->C;" />);

    await waitFor(() => {
      expect(firstPanzoom.destroy.mock.calls.length).toBe(1);
      expect(panzoomInstances.length).toBe(2);
    });

    expect(panzoomOptions[1].startScale).toBe(1);
    expect(panzoomInstances[1].pan).not.toHaveBeenCalled();
  });

  test('error state does not render toolbar controls', async () => {
    renderMermaid.mockImplementationOnce(async () => {
      throw new Error('invalid mermaid');
    });

    renderMermaidView('graph TD; A-->');

    expect(await screen.findByRole('alert')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
  });
});

describe('MermaidView expand control', () => {
  test('a click reaches the host that asked for it', async () => {
    const onExpand = vi.fn(() => {});
    render(<MermaidView chart="graph TD; A-->B;" onExpand={onExpand} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Expand diagram' }));
    expect(onExpand).toHaveBeenCalledTimes(1);
  });
});

describe('MermaidLightbox', () => {
  beforeEach(() => {
    renderMermaid.mockClear();
    createPanzoom.mockClear();
    panzoomInstances.length = 0;
    panzoomOptions.length = 0;
  });

  afterEach(() => {
    cleanup();
  });

  test('hosts a complete toolbar, a view-only cue, and no expand control', async () => {
    render(<MermaidLightbox chart="graph TD; A-->B;" open onOpenChange={() => {}} />);

    const dialog = await screen.findByRole('dialog', { name: 'Mermaid diagram' });
    await waitForPanzoomInstance();
    expect(within(dialog).queryByRole('button', { name: 'Expand diagram' })).toBeNull();
    expect(within(dialog).getByText('View only')).not.toBeNull();

    const controls = page.getByRole('toolbar', { name: 'Mermaid diagram controls' });
    const zoomOut = controls.getByRole('button', { name: 'Zoom out' });
    const close = page.getByRole('button', { name: 'Close' });
    await expect.element(zoomOut).toBeVisible();
    close.element().focus();
    await userEvent.tab({ shift: true });
    await expect.element(zoomOut).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(controls.getByRole('button', { name: 'Zoom in' })).toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}');
    await expect.element(zoomOut).toHaveFocus();
    await userEvent.tab();
    await expect.element(close).toHaveFocus();
  });

  test('a chart edit while open reaches the canvas', async () => {
    const { rerender } = render(
      <MermaidLightbox chart="graph TD; A-->B;" open onOpenChange={() => {}} />,
    );
    await waitForPanzoomInstance();

    rerender(<MermaidLightbox chart="graph TD; C-->D;" open onOpenChange={() => {}} />);

    await waitFor(() => {
      const charts = renderMermaid.mock.calls.map((call) => call[1]);
      expect(charts.some((chart) => chart.includes('C-->D'))).toBe(true);
    });
  });

  test('the close control reports through onOpenChange and closing tears the canvas down', async () => {
    const onOpenChange = vi.fn((_open: boolean) => {});
    const { rerender } = render(
      <MermaidLightbox chart="graph TD; A-->B;" open onOpenChange={onOpenChange} />,
    );
    await screen.findByRole('dialog', { name: 'Mermaid diagram' });
    const panzoom = await waitForPanzoomInstance();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));

    rerender(<MermaidLightbox chart="graph TD; A-->B;" open={false} onOpenChange={onOpenChange} />);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(panzoom.destroy.mock.calls.length).toBeGreaterThan(0);
  });
});

function TabHost({
  visible,
  chart,
  diagram = true,
}: {
  visible: boolean;
  chart: string;
  diagram?: boolean;
}) {
  return (
    <StrictMode>
      <ParkingActivity visible={visible}>
        {diagram && <MermaidView chart={chart} />}
      </ParkingActivity>
    </StrictMode>
  );
}

type Tab = 'diagram' | 'notes';

function TabStrip({ order, visible }: { order: Tab[]; visible: Tab }) {
  return (
    <StrictMode>
      {order.map((tab) => (
        <ParkingActivity key={tab} visible={tab === visible}>
          {tab === 'diagram' ? <MermaidView chart="graph TD; A-->B;" /> : <p>Notes</p>}
        </ParkingActivity>
      ))}
    </StrictMode>
  );
}

async function nextUserEvent(): Promise<void> {
  await act(async () => {});
}

function trackDocumentPointerdownListeners() {
  const live = new Set<EventListenerOrEventListenerObject>();
  const add = document.addEventListener.bind(document);
  const remove = document.removeEventListener.bind(document);
  const spies = [
    vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'pointerdown' && listener) live.add(listener);
      add(type, listener, options);
    }),
    vi.spyOn(document, 'removeEventListener').mockImplementation((type, listener, options) => {
      if (type === 'pointerdown' && listener) live.delete(listener);
      remove(type, listener, options);
    }),
  ];
  return {
    count: () => live.size,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

async function readyDiagram(container: HTMLElement): Promise<Element> {
  const selector = '[data-component-type="mermaid"].mermaid-ready .mw-svg-host svg';
  await waitFor(() => {
    expect(container.querySelector(selector)).not.toBeNull();
  });
  const svg = container.querySelector(selector);
  if (!svg) throw new Error('the diagram never became ready');
  return svg;
}

describe('MermaidView in a tab that is hidden and shown again', () => {
  beforeEach(() => {
    renderMermaid.mockClear();
    initializeMermaid.mockClear();
    panzoomInstances.length = 0;
    document.documentElement.classList.remove('dark');
  });

  afterEach(() => {
    cleanup();
    document.documentElement.classList.remove('dark');
  });

  test('shows the diagram it already rendered instead of rendering it again', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender } = render(<TabHost visible chart={chart} />);
    const rendered = await readyDiagram(container);

    rerender(<TabHost visible={false} chart={chart} />);
    await nextUserEvent();
    rerender(<TabHost visible chart={chart} />);

    expect(await readyDiagram(container)).toBe(rendered);
  });

  test('shows the diagram it already rendered when switching tabs reorders them', async () => {
    const { container, rerender } = render(
      <TabStrip order={['diagram', 'notes']} visible="diagram" />,
    );
    const rendered = await readyDiagram(container);

    rerender(<TabStrip order={['notes', 'diagram']} visible="notes" />);
    await nextUserEvent();
    rerender(<TabStrip order={['diagram', 'notes']} visible="diagram" />);

    expect(await readyDiagram(container)).toBe(rendered);
  });

  test('renders the chart that changed while the tab was hidden', async () => {
    const { container, rerender } = render(<TabHost visible chart="graph TD; A-->B;" />);
    await readyDiagram(container);

    rerender(<TabHost visible={false} chart="graph TD; A-->B;" />);
    rerender(<TabHost visible={false} chart="graph TD; C-->D;" />);
    rerender(<TabHost visible chart="graph TD; C-->D;" />);

    await waitFor(() => {
      const charts = renderMermaid.mock.calls.map((call) => call[1]);
      expect(charts.some((chart) => chart.includes('C-->D'))).toBe(true);
    });
  });

  test('switches to the theme chosen while the tab was hidden', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender } = render(<TabHost visible chart={chart} />);
    await readyDiagram(container);
    const rendersBefore = renderMermaid.mock.calls.length;

    rerender(<TabHost visible={false} chart={chart} />);
    document.documentElement.classList.add('dark');
    rerender(<TabHost visible chart={chart} />);

    await waitFor(() => {
      expect(renderMermaid.mock.calls.length).toBeGreaterThan(rendersBefore);
    });
    expect(initializeMermaid).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'dark' }));
  });

  test('the toolbar still pans and zooms the diagram after the tab is shown again', async () => {
    const chart = 'graph TD; A-->B;';
    const { rerender } = render(<TabHost visible chart={chart} />);
    const kept = await waitForPanzoomInstance();

    rerender(<TabHost visible={false} chart={chart} />);
    await nextUserEvent();
    rerender(<TabHost visible chart={chart} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Zoom in' }));

    expect(kept.zoomIn).toHaveBeenCalledTimes(1);
    expect(panzoomInstances).toEqual([kept]);
  });
});

describe('MermaidView removed for good', () => {
  let listeners: ReturnType<typeof trackDocumentPointerdownListeners>;

  beforeEach(() => {
    renderMermaid.mockClear();
    panzoomInstances.length = 0;
    listeners = trackDocumentPointerdownListeners();
  });

  afterEach(() => {
    cleanup();
    listeners.restore();
  });

  test('stops listening to the document once unmounted', async () => {
    const { container, unmount } = renderMermaidView('graph TD; A-->B;');
    await readyDiagram(container);
    const mounted = listeners.count();
    expect(mounted).toBeGreaterThan(0);

    unmount();

    expect(listeners.count()).toBe(0);
  });

  test('stops listening to the document once its hidden tab closes', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender, unmount } = render(<TabHost visible chart={chart} />);
    await readyDiagram(container);
    const mounted = listeners.count();
    expect(mounted).toBeGreaterThan(0);

    rerender(<TabHost visible={false} chart={chart} />);
    await nextUserEvent();
    expect(listeners.count()).toBe(mounted);
    unmount();

    await waitFor(() => {
      expect(listeners.count()).toBe(0);
    });
  });

  test('stops listening to the document once removed from a hidden tab that is shown again', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender } = render(<TabHost visible chart={chart} />);
    await readyDiagram(container);
    const mounted = listeners.count();
    expect(mounted).toBeGreaterThan(0);

    rerender(<TabHost visible={false} chart={chart} />);
    await nextUserEvent();
    expect(listeners.count()).toBe(mounted);
    rerender(<TabHost visible={false} chart={chart} diagram={false} />);
    await nextUserEvent();
    rerender(<TabHost visible chart={chart} diagram={false} />);

    expect(listeners.count()).toBe(0);
  });

  test('keeps only the restored diagram listening after its chart is cleared and restored', async () => {
    const chart = 'graph TD; A-->B;';
    const { container, rerender } = render(<TabHost visible chart={chart} />);
    await readyDiagram(container);
    const mounted = listeners.count();
    expect(mounted).toBeGreaterThan(0);

    rerender(<TabHost visible chart="" />);
    await waitFor(() => {
      expect(listeners.count()).toBe(0);
    });
    rerender(<TabHost visible chart={chart} />);
    await readyDiagram(container);

    expect(listeners.count()).toBe(mounted);
  });
});

function DocumentsInTurn({ shown, open }: { shown: 'diagram' | 'equations'; open: boolean }) {
  return (
    <>
      <ParkingActivity visible={shown === 'diagram'}>
        <div>
          <MermaidLightbox chart={'graph TD\n  A --> B'} open={open} onOpenChange={() => {}} />
        </div>
      </ParkingActivity>
      <ParkingActivity visible={shown === 'equations'}>
        <div className="fixed inset-0 grid place-items-center">
          <Button>Equation properties</Button>
        </div>
      </ParkingActivity>
    </>
  );
}

function centerOf(element: Element): [number, number] {
  const rect = element.getBoundingClientRect();
  return [rect.left + rect.width / 2, rect.top + rect.height / 2];
}

test('a diagram closed just before its document is left does not cover the next document, and finishes closing when its document returns', async () => {
  const view = render(<DocumentsInTurn shown="diagram" open />);
  const expanded = page.getByRole('dialog', { name: 'Mermaid diagram' });
  await expect.element(expanded).toBeVisible();
  const expandedDiagram = expanded.element();

  view.rerender(<DocumentsInTurn shown="diagram" open={false} />);
  expect(expandedDiagram.getAnimations()).not.toHaveLength(0);
  view.rerender(<DocumentsInTurn shown="equations" open={false} />);
  await waitFor(() => expect(document.getAnimations()).toHaveLength(0));

  const destination = page.getByRole('button', { name: 'Equation properties' }).element();
  expect(expandedDiagram.checkVisibility()).toBe(false);
  expect(document.elementFromPoint(...centerOf(destination))).toBe(destination);

  view.rerender(<DocumentsInTurn shown="diagram" open={false} />);
  await waitFor(() => expect(expandedDiagram.isConnected).toBe(false));
});

const STALE_CHUNK_URL = 'https://app.example/assets/mermaid.core-abc.js';
const STALE_DIAGRAM_URL = 'https://app.example/assets/flowDiagram-v2-xyz.js';
const CHART = 'graph TD\n  A --> B';

function staleChunk(url: string): TypeError {
  return new TypeError(`Failed to fetch dynamically imported module: ${url}`);
}

describe('MermaidView whose renderer cannot load or draw', () => {
  afterEach(() => {
    cleanup();
    loadFailure = undefined;
  });

  test('a Mermaid chunk that fails to load after a deploy offers Reload instead of the module URL', async () => {
    loadFailure = staleChunk(STALE_CHUNK_URL);
    const view = render(<MermaidView chart={CHART} />);

    const alert = await view.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't load part of the app");
    expect(alert.textContent).toContain(
      'A newer version may have been deployed since this tab opened.',
    );
    expect(view.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(alert.textContent).not.toContain(STALE_CHUNK_URL);
    expect(alert.textContent).not.toContain('Mermaid diagram failed to render.');
    expect(view.container.querySelector(`[title*="${STALE_CHUNK_URL}"]`)).toBeNull();
  });

  test('a diagram type whose chunk fails to load while rendering offers Reload instead of the module URL', async () => {
    renderMermaid.mockRejectedValueOnce(staleChunk(STALE_DIAGRAM_URL));
    const view = render(<MermaidView chart={CHART} />);

    const alert = await view.findByRole('alert', {}, { timeout: 5_000 });
    expect(alert.textContent).toContain("Couldn't load part of the app");
    expect(view.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(alert.textContent).not.toContain(STALE_DIAGRAM_URL);
    expect(view.container.querySelector(`[title*="${STALE_DIAGRAM_URL}"]`)).toBeNull();
  });

  test('a Mermaid syntax error while rendering still shows its own message', async () => {
    renderMermaid.mockRejectedValueOnce(
      new Error("Parse error on line 2: Expecting 'SEMI', got 'EOF'"),
    );
    const view = render(<MermaidView chart={CHART} />);

    const alert = await view.findByRole('alert', {}, { timeout: 5_000 });
    expect(alert.textContent).toContain('Mermaid diagram failed to render.');
    expect(alert.textContent).toContain('Parse error on line 2');
    expect(view.queryByRole('button', { name: 'Reload' })).toBeNull();
  });

  test('a Mermaid load failure that is not a stale chunk still shows its own message', async () => {
    loadFailure = new Error('boom');
    const view = render(<MermaidView chart={CHART} />);

    const alert = await view.findByRole('alert');
    expect(alert.textContent).toContain('Mermaid diagram failed to render.');
    expect(alert.textContent).toContain('boom');
    expect(view.queryByRole('button', { name: 'Reload' })).toBeNull();
  });

  test('editing the chart after a stale-chunk failure loads the diagram again', async () => {
    loadFailure = staleChunk(STALE_CHUNK_URL);
    const view = render(<MermaidView chart={CHART} />);
    await view.findByRole('button', { name: 'Reload' });

    loadFailure = new Error('boom');
    view.rerender(<MermaidView chart={`${CHART}\n  B --> C`} />);

    await vi.waitFor(() => expect(view.getByRole('alert').textContent).toContain('boom'));
    expect(view.queryByRole('button', { name: 'Reload' })).toBeNull();
  });

  test('Reload reloads the page', async () => {
    const navigations: string[] = [];
    const keepPage = (event: NavigateEvent) => {
      navigations.push(event.navigationType);
      event.preventDefault();
    };
    window.navigation.addEventListener('navigate', keepPage);
    onTestFinished(() => window.navigation.removeEventListener('navigate', keepPage));
    loadFailure = staleChunk(STALE_CHUNK_URL);
    const view = render(<MermaidView chart={CHART} />);

    await userEvent.click(await view.findByRole('button', { name: 'Reload' }));

    expect(navigations).toEqual(['reload']);
  });
});
