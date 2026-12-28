import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { TEST_CLOUD_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { printPageContent } from '@/lib/print-page';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';

interface FakeTask {
  promise: Promise<unknown>;
  destroyed: boolean;
  destroy: () => Promise<void>;
}

const requested: (string | Uint8Array | undefined)[] = [];
const scriptedTasks: FakeTask[] = [];
const savedCopies = vi.hoisted(() => ({
  read: undefined as ((url: string) => Promise<Blob | null>) | undefined,
}));

vi.mock(import('@/lib/offline-assets'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    readOfflineAssetForUrl: (url) => (savedCopies.read ?? original.readOfflineAssetForUrl)(url),
  };
});

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.mjs' },
  getDocument: (source: { url?: string; data?: Uint8Array }) => {
    requested.push(source.url ?? source.data);
    const next = scriptedTasks.shift();
    if (next === undefined) throw new Error(`no PDF task scripted for ${source.url ?? 'data'}`);
    return next;
  },
}));

let listing: PageList | null = null;
vi.mock(import('@/components/PageListContext'), async (importOriginal) => ({
  ...(await importOriginal()),
  useOptionalPageList: () => listing,
}));

const { Pdf, PdfViewer } = await import('./Pdf');
const { saveOfflineAsset } = await import('@/lib/offline-assets');
await import('pdfjs-dist');

const PDF_URL = '/v1/brains/local/assets/download?path=nested%2Freport.pdf';
const OUT_OF_SCOPE_TEXT =
  "This file is outside what's open here. To view it, open the brain or folder that holds it.";

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  savedCopies.read = undefined;
  listing = null;
  requested.length = 0;
  scriptedTasks.length = 0;
});

function pdfAnswers(promise: Promise<unknown>): void {
  promise.catch(() => {});
  const task: FakeTask = {
    promise,
    destroyed: false,
    destroy: async () => {
      task.destroyed = true;
    },
  };
  scriptedTasks.push(task);
}

function failure(name: string, message: string, status?: number): Error {
  return Object.assign(new Error(message), { name, ...(status === undefined ? {} : { status }) });
}

function pdfRefusedWith(status: number, name = 'ResponseException'): void {
  const message = `Unexpected server response (${status}) while retrieving PDF`;
  pdfAnswers(Promise.reject(failure(name, message, status)));
}

const invalidPdf = () => failure('InvalidPDFException', 'Invalid PDF structure.');
const unreachable = () => failure('UnknownErrorException', 'Failed to fetch');

const pdfPage = {
  getViewport: ({ scale }: { scale: number }) => ({ width: 200 * scale, height: 200 * scale }),
  render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
};

function documentOf(
  numPages: number,
  getPage: (pageNumber: number) => Promise<unknown> = async () => pdfPage,
) {
  return { numPages, getPage, loadingTask: { destroy: async () => undefined } };
}

function serverSays(status: number, body: object | string): string[] {
  const asked: string[] = [];
  const [contentType, text] =
    typeof body === 'string' ? ['text/plain', body] : ['application/json', JSON.stringify(body)];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response(text, { status, headers: { 'content-type': contentType } });
  });
  return asked;
}

const outsideBrain = { code: 'OUTSIDE_BRAIN', message: 'Path is outside the content scope.' };
const notReady = (state: 'uploading' | 'incomplete') => ({
  code: 'ASSET_NOT_READY',
  message: 'Not ready.',
  data: { state },
});

function viewer(props: Partial<ComponentProps<typeof PdfViewer>> = {}) {
  return <PdfViewer url={PDF_URL} title="report.pdf" fileName="report.pdf" {...props} />;
}

async function drainPendingWork() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

interface Drawing {
  canvas: HTMLCanvasElement;
  viewport: { width: number; height: number };
  intent?: string;
}

function colouredPages(
  numPages: number,
  screenDraws: (pageNumber: number) => Promise<void>,
  heightOf: (pageNumber: number) => number = () => 200,
) {
  return documentOf(numPages, async (pageNumber) => ({
    getViewport: ({ scale }: { scale: number }) => ({
      width: 200 * scale,
      height: heightOf(pageNumber) * scale,
    }),
    render: ({ canvas, viewport, intent }: Drawing) => {
      const context = canvas.getContext('2d');
      assert(context);
      context.fillStyle = `rgb(${pageNumber * 8} 0 0)`;
      context.fillRect(0, 0, viewport.width, viewport.height);
      const promise = intent === 'print' ? Promise.resolve() : screenDraws(pageNumber);
      return { promise, cancel: () => {} };
    },
  }));
}

const never = () => new Promise<void>(() => {});

async function exported(content: HTMLElement) {
  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  assert(window.okDesktop);
  let text = '';
  let paper: HTMLElement | undefined;
  window.okDesktop.shell.savePagePdf = async () => {
    const copy = document.querySelector<HTMLIFrameElement>(
      'iframe[data-ok-print-frame]',
    )?.contentDocument;
    assert(copy);
    text = copy.body.innerText.trim().replace(/\s+/g, ' ');
    paper = document.importNode(copy.body, true);
    return { status: 'cancelled' };
  };
  const result = await printPageContent(content, 'Schedule', () => null);
  assert(paper);
  const pages = [];
  for (const picture of paper.querySelectorAll<HTMLImageElement | HTMLCanvasElement>(
    'img, canvas',
  )) {
    if (picture instanceof HTMLImageElement) await picture.decode();
    const ink = document.createElement('canvas').getContext('2d');
    assert(ink);
    const { width, height } = picture;
    ink.drawImage(picture, 1 - width, 1 - height);
    pages.push({
      name: picture instanceof HTMLImageElement ? picture.alt : picture.getAttribute('aria-label'),
      red: ink.getImageData(0, 0, 1, 1).data[0],
      longerSide: Math.max(width, height),
    });
  }
  return { text, pages, missing: result?.missingImages };
}

const printedPage = (pageNumber: number) => ({
  name: `Page ${pageNumber}`,
  red: pageNumber * 8,
  longerSide: 1650,
});

test('export waits for the file and prints the selected page while the viewer still draws', async () => {
  const file = Promise.withResolvers<unknown>();
  pdfAnswers(file.promise);
  const view = renderWithI18n(viewer({ title: '', anchor: 'page=2' }));
  const printing = exported(view.container);
  file.resolve(colouredPages(3, never));
  expect(await printing).toEqual({
    text: 'Schedule report.pdf',
    missing: 0,
    pages: [printedPage(2)],
  });
});

test('a page that cannot be drawn for the export counts as missing, and its file is named', async () => {
  let reads = 0;
  pdfAnswers(
    Promise.resolve(
      documentOf(1, async () => {
        reads += 1;
        return {
          ...pdfPage,
          render: ({ intent }: Drawing) =>
            intent === 'print'
              ? { promise: Promise.reject(new Error('Bad page')), cancel: () => {} }
              : pdfPage.render(),
        };
      }),
    ),
  );
  const view = renderWithI18n(viewer());
  await waitFor(() => expect(reads).toBeGreaterThan(1));
  expect(await exported(view.container)).toEqual({
    text: 'Schedule report.pdf',
    missing: 1,
    pages: [],
  });
});

test('one page that cannot be drawn leaves the others drawn, and the selected one printed', async () => {
  const drawn: number[] = [];
  const drawOnScreen = async (pageNumber: number) => {
    if (pageNumber === 3) throw new Error('Bad page');
    drawn.push(pageNumber);
  };
  pdfAnswers(Promise.resolve(colouredPages(3, drawOnScreen)));
  const view = renderWithI18n(viewer({ anchor: 'page=2' }));
  await screen.findByRole('alert');
  await waitFor(() => expect(drawn).toEqual([2, 1]));
  expect(await exported(view.container)).toEqual({
    text: 'Schedule report.pdf',
    missing: 0,
    pages: [printedPage(2)],
  });
});

test('a file that could not be loaded is printed as its message', async () => {
  pdfAnswers(Promise.reject(invalidPdf()));
  const view = renderWithI18n(viewer());
  await screen.findByRole('alert');
  expect(await exported(view.container)).toEqual({
    text: "Schedule Couldn't load report.pdf This file isn't a valid PDF.",
    missing: 0,
    pages: [],
  });
});

describe('short PDF pages', () => {
  withAppStylesheet();

  const tabbed = (display: string, anchor = 'page=2', width = 265) => (
    <div>
      <div style={{ display, width }}>{viewer({ anchor })}</div>
    </div>
  );

  async function shownPages(count: number) {
    const last = await screen.findByLabelText(`Page ${count}`);
    const scroller = last.parentElement;
    assert(scroller);
    await waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight));
    return { last, scroller, number: screen.getByLabelText('Page number') };
  }

  async function atRest(view: Element) {
    await new Promise((resolve) =>
      view.addEventListener('scrollend', resolve, { capture: true, once: true }),
    );
    await drainPendingWork();
  }

  function reader(scroller: HTMLElement) {
    const atTopEdge = () => {
      const edge = scroller.getBoundingClientRect().top;
      const sheets = [...scroller.querySelectorAll('canvas')];
      const sheet = sheets.find((each) => each.getBoundingClientRect().bottom > edge);
      assert(sheet);
      const { top, height } = sheet.getBoundingClientRect();
      return { page: sheets.indexOf(sheet) + 1, into: (edge - top) / height, height };
    };
    const resizedBy = async (action: () => Promise<void>) => {
      const { height } = atTopEdge();
      await action();
      await waitFor(() => expect(atTopEdge().height).not.toBeCloseTo(height, 0));
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      await drainPendingWork();
    };
    return { atTopEdge, resizedBy };
  }

  const arrange = (name: string) => async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Layout options' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name }));
  };

  test('a PDF in a tab that nobody opened is printed, and opens at its page later', async () => {
    pdfAnswers(Promise.resolve(colouredPages(3, async () => {})));
    const view = renderWithI18n(tabbed('none', 'page=3'));
    expect(await exported(view.container)).toMatchObject({ missing: 0, pages: [printedPage(3)] });

    view.rerender(tabbed('none'));
    expect(await exported(view.container)).toMatchObject({ missing: 0, pages: [printedPage(2)] });

    view.rerender(tabbed('block'));
    const { scroller, number } = await shownPages(3);
    await waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
    expect(number).toHaveValue('2');

    const moved = atRest(view.container);
    scroller.scrollTop = 100;
    await moved;
    await waitFor(() => expect(number).toHaveValue('1'));
    const painted = scroller.querySelector('canvas');
    assert(painted);
    const redrawn = vi.fn();
    const drawings = new MutationObserver(redrawn);
    drawings.observe(painted, { attributeFilter: ['width'] });
    view.rerender(tabbed('none'));
    await vi.waitFor(() => expect(scroller.clientWidth).toBe(0));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    view.rerender(tabbed('block'));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    await drainPendingWork();
    drawings.disconnect();
    expect(redrawn).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(100);
    expect(number).toHaveValue('1');
  });

  test('a PDF that loads in a tab one has left stands at its page on return', async () => {
    const file = Promise.withResolvers<unknown>();
    pdfAnswers(file.promise);
    const view = renderWithI18n(tabbed('block', 'page=2', 600));
    view.rerender(tabbed('none', 'page=2', 600));
    file.resolve(colouredPages(3, async () => {}));
    await screen.findByLabelText('Page 3');
    await drainPendingWork();
    view.rerender(tabbed('block', 'page=2', 600));
    const { scroller, number } = await shownPages(3);
    const second = screen.getByLabelText('Page 2');
    await waitFor(() =>
      expect(second.getBoundingClientRect().top).toBeCloseTo(
        scroller.getBoundingClientRect().top,
        0,
      ),
    );
    expect(number).toHaveValue('2');
  });

  test('pages are drawn from the one in view on, and then the ones before it', async () => {
    const fourth = Promise.withResolvers<void>();
    const drawn = new Set<number>();
    const drawOnScreen = async (pageNumber: number) => {
      drawn.add(pageNumber);
      if (pageNumber === 4) await fourth.promise;
    };
    pdfAnswers(Promise.resolve(colouredPages(8, drawOnScreen)));
    renderWithI18n(<div style={{ width: 265 }}>{viewer({ anchor: 'page=4' })}</div>);
    const { scroller } = await shownPages(8);
    await waitFor(() => expect([...drawn]).toEqual([4]));
    scroller.scrollTop +=
      screen.getByLabelText('Page 6').getBoundingClientRect().top -
      scroller.getBoundingClientRect().top;
    fourth.resolve();
    await waitFor(() => expect([...drawn]).toEqual([4, 6, 7, 8, 1, 2, 3, 5]));
  });

  test('a page chosen while the PDF is drawing stays chosen, in view and in the export', async () => {
    const paint = Promise.withResolvers<void>();
    pdfAnswers(Promise.resolve(colouredPages(6, () => paint.promise)));
    const sized = (width: number) => <div style={{ width }}>{viewer({ anchor: 'page=2' })}</div>;
    const view = renderWithI18n(sized(265));
    const opened = atRest(view.container);
    const { last, scroller, number } = await shownPages(6);
    await opened;
    expect(scroller.scrollTop).toBeGreaterThan(0);
    const arrived = atRest(scroller);
    await userEvent.fill(number, '5');
    await userEvent.keyboard('{Enter}');
    await arrived;
    paint.resolve();
    await drainPendingWork();
    await waitFor(() =>
      expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        scroller.getBoundingClientRect().bottom,
      ),
    );
    expect(number).toHaveValue('5');

    const settled = atRest(scroller);
    view.rerender(sized(225));
    await settled;
    expect(number).toHaveValue('5');
    expect(await exported(view.container)).toMatchObject({ pages: [printedPage(5)] });
  });

  test('the number field goes to a page when its number was changed, not whenever it is left', async () => {
    pdfAnswers(Promise.resolve(colouredPages(6, async () => {})));
    const view = renderWithI18n(<div style={{ width: 410 }}>{viewer()}</div>);
    const { scroller, number } = await shownPages(6);
    const arrived = atRest(view.container);
    await userEvent.fill(number, '2');
    await userEvent.keyboard('{Enter}');
    await arrived;
    const readOn = atRest(view.container);
    scroller.scrollTop += 100;
    await readOn;
    expect(number).toHaveFocus();
    expect(number).toHaveValue('2');
    const moves = vi.spyOn(scroller, 'scrollTo');
    await userEvent.tab();
    expect(number).not.toHaveFocus();
    expect(moves).not.toHaveBeenCalled();

    const arrivedAgain = atRest(view.container);
    await userEvent.fill(number, '4');
    await userEvent.tab();
    await arrivedAgain;
    expect(moves).toHaveBeenCalled();
    expect(number).toHaveValue('4');

    moves.mockClear();
    await userEvent.fill(number, '04');
    await userEvent.tab();
    expect(moves).not.toHaveBeenCalled();
    expect(number).toHaveValue('4');
  });

  test('a change of size keeps the page at the top edge, its number and the export together', async () => {
    pdfAnswers(Promise.resolve(colouredPages(30, async () => {})));
    const view = renderWithI18n(<div style={{ width: 410 }}>{viewer()}</div>);
    const { scroller, number } = await shownPages(30);
    const { atTopEdge, resizedBy } = reader(scroller);
    const press = (name: string) => () => userEvent.click(screen.getByRole('button', { name }));

    const arrived = atRest(view.container);
    await userEvent.fill(number, '7');
    await userEvent.keyboard('{Enter}');
    await arrived;
    for (const name of ['Zoom in', 'Show thumbnails', 'Zoom out', 'Hide thumbnails']) {
      await resizedBy(press(name));
      const { page, into } = atTopEdge();
      expect({ name, page, number: (number as HTMLInputElement).value }).toEqual({
        name,
        page: 7,
        number: '7',
      });
      expect(into, name).toBeCloseTo(0, 1);
    }

    const scrolled = atRest(view.container);
    scroller.scrollTop += atTopEdge().height / 2;
    await scrolled;
    for (const name of ['Zoom in', 'Show thumbnails', 'Zoom out', 'Hide thumbnails']) {
      await resizedBy(press(name));
      const { page, into } = atTopEdge();
      expect({ name, page, number: (number as HTMLInputElement).value }).toEqual({
        name,
        page: 7,
        number: '7',
      });
      expect(into, name).toBeCloseTo(0.5, 1);
    }

    await resizedBy(arrange('Two-page (odd)'));
    expect(atTopEdge()).toMatchObject({ page: 7, into: expect.closeTo(0.5, 1) });
    expect(number).toHaveValue('7');
    expect(await exported(view.container)).toMatchObject({ pages: [printedPage(7)] });

    await resizedBy(arrange('Fit width'));
    const nextRead = atRest(view.container);
    scroller.scrollTop += atTopEdge().height;
    await nextRead;
    expect(atTopEdge()).toMatchObject({ page: 8, into: expect.closeTo(0.5, 1) });
    await resizedBy(arrange('Two-page (odd)'));
    expect(atTopEdge()).toMatchObject({ page: 7, into: expect.closeTo(0.5, 1) });
    expect(number).toHaveValue('8');
    expect(await exported(view.container)).toMatchObject({ pages: [printedPage(8)] });

    const withinRow = atRest(view.container);
    scroller.scrollTop += 10;
    await withinRow;
    await resizedBy(arrange('Fit width'));
    expect(atTopEdge()).toMatchObject({ page: 8 });
    expect(number).toHaveValue('8');
    await resizedBy(arrange('Two-page (odd)'));

    const rowReached = atRest(view.container);
    scroller.scrollTop +=
      screen.getByLabelText('Page 14').getBoundingClientRect().top -
      scroller.getBoundingClientRect().top;
    await rowReached;
    await waitFor(() => expect(number).toHaveValue('13'));

    scroller.scrollTop = scroller.scrollHeight;
    await waitFor(() => expect(number).toHaveValue('30'));
    await drainPendingWork();
    await resizedBy(arrange('Fit width'));
    await waitFor(() => {
      const numbered = screen.getByLabelText(`Page ${(number as HTMLInputElement).value}`);
      const { top, bottom } = numbered.getBoundingClientRect();
      const edge = scroller.getBoundingClientRect().top;
      expect(bottom).toBeGreaterThan(edge);
      expect(top).toBeLessThan(edge + scroller.clientHeight / 2);
    });
  });

  test('of two pages side by side, the one still in view counts, is held and is printed', async () => {
    const heightOf = (pageNumber: number) => (pageNumber === 3 ? 100 : 200);
    pdfAnswers(Promise.resolve(colouredPages(12, async () => {}, heightOf)));
    const view = renderWithI18n(<div style={{ width: 410 }}>{viewer()}</div>);
    const { scroller, number } = await shownPages(12);
    const { atTopEdge, resizedBy } = reader(scroller);
    await resizedBy(arrange('Two-page (odd)'));
    const reached = atRest(view.container);
    scroller.scrollTop +=
      screen.getByLabelText('Page 3').getBoundingClientRect().top -
      scroller.getBoundingClientRect().top;
    await reached;
    expect(number).toHaveValue('3');
    const fourth = screen.getByLabelText('Page 4').getBoundingClientRect();
    const passed = atRest(view.container);
    scroller.scrollTop += fourth.top + fourth.height * 0.6 - scroller.getBoundingClientRect().top;
    await passed;
    expect(atTopEdge()).toMatchObject({ page: 4, into: expect.closeTo(0.6, 1) });
    expect(number).toHaveValue('4');
    expect(await exported(view.container)).toMatchObject({ pages: [printedPage(4)] });

    await resizedBy(arrange('Fit width'));
    expect(atTopEdge()).toMatchObject({ page: 4, into: expect.closeTo(0.6, 1) });
    expect(number).toHaveValue('4');
  });

  test('the last page stays selected when a row that ends the file is laid out as single pages', async () => {
    pdfAnswers(Promise.resolve(colouredPages(6, async () => {})));
    renderWithI18n(<div style={{ width: 410 }}>{viewer({ anchor: 'height=200' })}</div>);
    const { scroller, number } = await shownPages(6);
    const { atTopEdge, resizedBy } = reader(scroller);
    await resizedBy(arrange('Two-page (odd)'));
    scroller.scrollTop = scroller.scrollHeight;
    await waitFor(() => expect(number).toHaveValue('6'));
    expect(atTopEdge().page).toBe(5);
    await drainPendingWork();
    await resizedBy(arrange('Fit width'));
    expect(atTopEdge().page).toBe(6);
    expect(number).toHaveValue('6');
  });

  test.each([
    { anchor: 'page=2', opened: '2' },
    { anchor: 'page=8', opened: '3' },
  ])('a PDF of three pages with $anchor opens at page $opened', async ({ anchor, opened }) => {
    pdfAnswers(Promise.resolve(documentOf(3)));
    renderWithI18n(<div style={{ width: 265 }}>{viewer({ anchor })}</div>);
    const { scroller, number } = await shownPages(3);
    await waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
    await waitFor(() => expect(number).toHaveValue(opened));
  });

  test('scrolling to the bottom counts and prints the last page, but a thumbnail can choose another page there', async () => {
    pdfAnswers(Promise.resolve(colouredPages(3, async () => {})));
    const view = renderWithI18n(<div style={{ width: 410 }}>{viewer()}</div>);
    await userEvent.click(await screen.findByRole('button', { name: 'Show thumbnails' }));
    const { scroller, number } = await shownPages(3);
    const second = screen.getByLabelText('Page 2');
    await waitFor(() =>
      expect(scroller.scrollHeight - scroller.clientHeight).toBeLessThan(
        second.offsetTop - scroller.offsetTop,
      ),
    );
    scroller.scrollTop = scroller.scrollHeight;
    await waitFor(() => expect(number).toHaveValue('3'));
    expect(await exported(view.container)).toMatchObject({ pages: [printedPage(3)] });

    scroller.scrollTop = 0;
    await waitFor(() => expect(number).toHaveValue('1'));
    const arrived = atRest(scroller);
    await userEvent.click(screen.getByRole('button', { name: 'Jump to page 2' }));
    await arrived;
    expect(number).toHaveValue('2');
    scroller.dispatchEvent(new Event('scroll'));
    await drainPendingWork();
    expect(number).toHaveValue('2');
    expect(await exported(view.container)).toMatchObject({ pages: [printedPage(2)] });
  });
});

test('a link that expired is fetched again, and one that keeps expiring says so and opens on Retry', async () => {
  for (const reason of ['expired', 'lifetime-exceeded']) {
    serverSays(403, reason);
    pdfRefusedWith(403);
    pdfAnswers(Promise.resolve(documentOf(1)));
    const view = renderWithI18n(viewer());
    await screen.findByLabelText('Page 1');
    expect(requested.splice(0), reason).toEqual([PDF_URL, PDF_URL]);
    expect(screen.queryByRole('alert')).toBeNull();
    view.unmount();
  }

  pdfRefusedWith(403);
  pdfRefusedWith(403);
  renderWithI18n(viewer());
  const alert = await screen.findByRole('alert');
  expect(alert).toMatchTextContent("Couldn't load report.pdf");
  expect(alert).toMatchTextContent('The link to this file expired before it finished loading.');
  expect(alert).not.toMatchTextContent('403');
  expect(screen.queryByRole('button', { name: 'Report a bug' })).toBeNull();

  pdfAnswers(Promise.resolve(documentOf(1)));
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByLabelText('Page 1');
  expect(screen.queryByRole('alert')).toBeNull();
});

test.each([
  {
    answer: 'refuses access',
    body: {
      code: 'FORBIDDEN',
      message: 'Forbidden',
      data: { type: 'urn:openknowledge:error:forbidden' },
    },
    shown: 'This file could not be opened because access to it was refused.',
    retry: true,
  },
  {
    answer: 'says the file is outside the brain',
    body: outsideBrain,
    shown: OUT_OF_SCOPE_TEXT,
    retry: false,
  },
])(
  'when the server $answer, the PDF says that and is not fetched again',
  async ({ body, shown, retry }) => {
    const asked = serverSays(403, body);
    pdfRefusedWith(403);
    renderWithI18n(viewer());

    const alert = await screen.findByRole('alert');
    expect(alert).toMatchTextContent("Couldn't load report.pdf");
    expect(alert).toMatchTextContent(shown);
    expect(alert).not.toMatchTextContent(/expired|403/);
    expect(screen.queryByRole('button', { name: 'Retry' }) !== null).toBe(retry);
    expect(requested).toEqual([PDF_URL]);
    expect(asked).toEqual([PDF_URL]);
  },
);

test.each([
  { state: 'uploading', shown: 'uploading', name: 'report.pdf, Uploading' },
  { state: 'incomplete', shown: 'unfinished', name: "Couldn't finish uploading report.pdf" },
] as const)(
  'a PDF whose upload is $state names the file and shows that instead of an error',
  async ({ state, shown, name }) => {
    serverSays(409, notReady(state));
    pdfRefusedWith(409);
    renderWithI18n(viewer());

    const status = await screen.findByRole('status', { name });
    expect(status).toHaveAttribute('data-upload-state', shown);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(requested).toEqual([PDF_URL]);
  },
);

test('a conflict that is not an unfinished upload is a load error', async () => {
  serverSays(409, { code: 'CONFLICT', message: 'Conflict' });
  pdfRefusedWith(409);
  const view = renderWithI18n(viewer());
  await screen.findByRole('alert');
  expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
  view.unmount();

  const asked = serverSays(409, notReady('uploading'));
  pdfRefusedWith(409, 'Error');
  renderWithI18n(viewer());
  await screen.findByRole('alert');
  expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
  expect(asked).toEqual([]);
});

test.each([
  {
    problem: 'a server error',
    answer: () => pdfRefusedWith(500),
    reason: '',
    retry: true,
  },
  {
    problem: 'a damaged file',
    answer: () => pdfAnswers(Promise.reject(invalidPdf())),
    reason: "This file isn't a valid PDF.",
    retry: true,
  },
  {
    problem: 'a file behind a password',
    answer: () => pdfAnswers(Promise.reject(failure('PasswordException', 'No password given'))),
    reason: "OpenKnowledge can't open a PDF that needs a password.",
    retry: false,
  },
  {
    problem: 'a page that cannot be drawn',
    answer: () => {
      const drawing = Promise.reject(failure('FormatError', 'Bad operator at xref 500'));
      drawing.catch(() => {});
      const broken = { ...pdfPage, render: () => ({ promise: drawing, cancel: () => {} }) };
      pdfAnswers(Promise.resolve(documentOf(1, async () => broken)));
    },
    reason: '',
    retry: true,
  },
])(
  '$problem is told in a plain sentence, with no text of the library',
  async ({ answer, reason, retry }) => {
    answer();
    renderWithI18n(viewer());

    expect((await screen.findByRole('alert')).textContent).toBe(
      `Couldn't load report.pdf${reason}`,
    );
    expect(screen.queryByRole('button', { name: 'Retry' }) !== null).toBe(retry);
  },
);

test('a PDF says File not found only when neither the file list nor the server has it', async () => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    if (String(input).includes('/unanswered.')) throw new TypeError('Failed to fetch');
    return new Response(null, { status: String(input).includes('/linked.') ? 206 : 404 });
  });
  listing = pageListDouble({ assetPaths: new Set(['nested/listed.pdf']) });
  pdfRefusedWith(404);
  pdfAnswers(Promise.reject(failure('PasswordException', 'No password given')));
  pdfRefusedWith(404);
  pdfAnswers(Promise.reject(unreachable()));
  renderWithI18n(
    <>
      <Pdf src="/nested/listed.pdf" />
      <Pdf src="/nested/linked.pdf" />
      <Pdf src="/nested/unanswered.pdf" />
      <Pdf src="/nested/gone.pdf" />
    </>,
  );

  await waitFor(() =>
    expect(screen.getAllByRole('alert').map((notice) => notice.textContent)).toEqual([
      "Couldn't load listed.pdf",
      "Couldn't load linked.pdfOpenKnowledge can't open a PDF that needs a password.",
      "Couldn't load unanswered.pdf",
      'gone.pdfFile not found',
    ]),
  );
  expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(2);
});

test('Retry on a PDF also asks again whether its file is there', async () => {
  const answers = [503, 404];
  vi.stubGlobal('fetch', async () => new Response(null, { status: answers.shift() ?? 404 }));
  listing = pageListDouble({ assetPaths: new Set(['nested/listed.pdf']) });
  pdfRefusedWith(404);
  pdfRefusedWith(404);
  renderWithI18n(<Pdf src="/nested/gone.pdf" />);
  expect((await screen.findByRole('alert')).textContent).toBe("Couldn't load gone.pdf");

  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('gone.pdfFile not found'));
});

test('a PDF saved for offline use opens from its copy when the network fails, but never hides an upload', async () => {
  const server = parseCloudServer('https://app.openknowledge.com');
  const brainId = parseCloudBrainId(TEST_CLOUD_BRAIN_ID);
  assert(server && brainId);
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'usr_1' },
      workspaceId: 'wsp_9z8y',
      brainId,
    },
    name: 'Handbook',
  });
  setBrowserBrainId(TEST_CLOUD_BRAIN_ID);
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    setBrowserBrainId(null);
  });
  bindBrowserBrainPrincipal({
    id: 'usr_1',
    displayName: 'usr_1',
    displayEmail: '',
    display_name: 'usr_1',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({
      kind: 'role',
      standing: 'member',
      role: 'editor',
      workspaceReadOnly: false,
    }),
  });
  const url = `/v1/brains/${TEST_CLOUD_BRAIN_ID}/assets/download?path=report.pdf`;
  const savedBytes = new Uint8Array([37, 80, 68, 70]);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const response = new Response(savedBytes, {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    });
    Object.defineProperty(response, 'url', { value: new URL(String(input), location.origin).href });
    return response;
  });
  await saveOfflineAsset({ path: 'report.pdf', version: 'v1', size: 4 });

  serverSays(409, notReady('uploading'));
  pdfRefusedWith(409);
  const uploading = renderWithI18n(viewer({ url }));
  await screen.findByRole('status', { name: 'report.pdf, Uploading' });
  expect(requested.splice(0)).toEqual([url]);
  uploading.unmount();

  pdfAnswers(Promise.reject(unreachable()));
  pdfAnswers(Promise.resolve(documentOf(1)));
  const offline = renderWithI18n(viewer({ url }));
  await screen.findByLabelText('Page 1');
  expect(requested.splice(0)).toEqual([url, savedBytes]);
  offline.unmount();

  serverSays(403, 'expired');
  pdfRefusedWith(403);
  pdfAnswers(Promise.reject(unreachable()));
  pdfAnswers(Promise.resolve(documentOf(1)));
  renderWithI18n(viewer({ url }));
  await screen.findByLabelText('Page 1');
  expect(requested).toEqual([url, url, savedBytes]);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a PDF embedded from another site, which has no file name here, still says that it would not load', async () => {
  pdfRefusedWith(500);

  renderWithI18n(<Pdf src="https://files.example.com/report.pdf" />);

  expect((await screen.findByRole('alert')).textContent).toBe("This PDF couldn't be loaded.");
  expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
});

describe('a PDF that fails is logged without the address of its file', () => {
  const ADDRESS = 'https://ada:s3cret@files.example.com/report.pdf?X-Amz-Signature=abc123';

  test.each([
    {
      failed: 'the browser refuses its address',
      error: failure(
        'UnknownErrorException',
        `Request cannot be constructed from a URL that includes credentials: ${ADDRESS}`,
      ),
      logged:
        'UnknownErrorException: Request cannot be constructed from a URL that includes credentials: [address]',
    },
    {
      failed: 'the server answers with an error',
      error: failure(
        'ResponseException',
        `Unexpected server response (500) while retrieving PDF "${ADDRESS}".`,
        500,
      ),
      logged: 'ResponseException (status 500)',
    },
  ])('when $failed', async ({ error, logged }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    pdfAnswers(Promise.reject(error));
    const plain = renderWithI18n(viewer());
    await screen.findByRole('alert');
    plain.unmount();

    const linkFailed = vi.fn();
    pdfAnswers(Promise.reject(error));
    renderWithI18n(viewer({ onLinkFailed: linkFailed }));
    await waitFor(() => expect(linkFailed).toHaveBeenCalled());

    expect(warn.mock.calls).toEqual([
      [`[Pdf] load failed: ${logged}`],
      [`[Pdf] linked document load failed: ${logged}`],
    ]);
  });
});

describe('a viewer closed or moved on while its PDF loads', () => {
  test('an error from the version it left does not reach the next one', async () => {
    const pendingRender = Promise.withResolvers<unknown>();
    let pageReads = 0;
    pdfAnswers(
      Promise.resolve(
        documentOf(1, () => {
          pageReads += 1;
          return pageReads === 1 ? Promise.resolve(pdfPage) : pendingRender.promise;
        }),
      ),
    );
    pdfAnswers(new Promise(() => {}));
    const view = renderWithI18n(viewer({ version: { kind: 'known', version: 'a' } }));
    await waitFor(() => expect(pageReads).toBe(2));

    view.rerender(viewer({ version: { kind: 'known', version: 'b' } }));
    await waitFor(() => expect(requested).toHaveLength(2));
    pendingRender.reject(new Error('Transport destroyed'));
    await drainPendingWork();

    expect(screen.queryByText(/Transport destroyed/)).toBeNull();
    expect(screen.getByText('Loading PDF')).toBeVisible();
  });

  test.each([
    { props: {}, name: 'a viewer' },
    { props: { onLinkLoaded: () => {}, onLinkFailed: () => {} }, name: 'a linked viewer' },
    { props: { version: { kind: 'awaiting-listing' } }, name: 'a viewer awaiting the file list' },
  ] satisfies { props: Partial<ComponentProps<typeof PdfViewer>>; name: string }[])(
    '$name closed before it can load requests nothing',
    async ({ props }) => {
      pdfAnswers(new Promise(() => {}));
      const view = renderWithI18n(viewer(props));
      expect(screen.getByText('Loading PDF')).toBeVisible();

      view.unmount();
      await drainPendingWork();
      expect(requested).toEqual([]);
    },
  );

  test.each([403, 409])(
    'closed while it asks why the server answered %i, it stops asking and does not load again',
    async (status) => {
      const signals: (AbortSignal | undefined)[] = [];
      const answer = Promise.withResolvers<Response>();
      vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        return answer.promise;
      });
      pdfRefusedWith(status);
      pdfAnswers(new Promise(() => {}));
      const view = renderWithI18n(viewer());
      await waitFor(() => expect(signals).toHaveLength(1));

      view.unmount();
      answer.resolve(new Response(null, { status: 200 }));
      await drainPendingWork();

      expect(requested).toEqual([PDF_URL]);
      expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
    },
  );

  test('closed while it reads a saved copy, it opens nothing from it', async () => {
    const savedRead = Promise.withResolvers<Blob | null>();
    const readSaved = vi.fn(() => savedRead.promise);
    savedCopies.read = readSaved;
    pdfAnswers(Promise.reject(new TypeError('Failed to fetch')));
    pdfAnswers(new Promise(() => {}));
    const view = renderWithI18n(viewer());
    await waitFor(() => expect(readSaved).toHaveBeenCalledWith(PDF_URL));

    const saved = new Blob([new Uint8Array([37, 80, 68, 70])], { type: 'application/pdf' });
    const bytesRead = Promise.withResolvers<void>();
    const readBytes = saved.arrayBuffer.bind(saved);
    saved.arrayBuffer = async () => {
      const bytes = await readBytes();
      bytesRead.resolve();
      return bytes;
    };
    view.unmount();
    savedRead.resolve(saved);
    await act(() => bytesRead.promise);
    await drainPendingWork();

    expect(requested).toEqual([PDF_URL]);
  });
});

describe('a new version that fails to load replaces the pages and keeps the focus', () => {
  function viewerAt(version: string) {
    return (
      <>
        {viewer({ version: { kind: 'known', version } })}
        <button type="button">Outside the viewer</button>
      </>
    );
  }

  async function showTwoPages() {
    pdfAnswers(Promise.resolve(documentOf(2)));
    const view = renderWithI18n(viewerAt('a'));
    await screen.findByLabelText('Page 2');
    return view;
  }

  test('from the page number to the refusal shown in place of the pages', async () => {
    const view = await showTwoPages();
    serverSays(403, outsideBrain);
    pdfRefusedWith(403);
    await userEvent.click(screen.getByLabelText('Page number'));
    expect(screen.getByLabelText('Page number')).toHaveFocus();

    view.rerender(viewerAt('b'));

    await waitFor(() => expect(view.container).toMatchTextContent(OUT_OF_SCOPE_TEXT));
    expect(screen.queryByLabelText('Page number')).toBeNull();
    expect(screen.queryByLabelText('Page 1')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toMatchTextContent(OUT_OF_SCOPE_TEXT);
  });

  test('from a thumbnail to Retry', async () => {
    const view = await showTwoPages();
    pdfAnswers(Promise.reject(invalidPdf()));
    await userEvent.click(screen.getByRole('button', { name: 'Show thumbnails' }));
    await userEvent.click(screen.getByRole('button', { name: 'Jump to page 2' }));

    view.rerender(viewerAt('b'));

    await waitFor(() => expect(view.container).toMatchTextContent("Couldn't load report.pdf"));
    expect(screen.queryByRole('button', { name: 'Jump to page 2' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
  });

  test('from Retry to Retry when it fails again', async () => {
    pdfAnswers(Promise.reject(invalidPdf()));
    renderWithI18n(viewerAt('a'));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const retried = Promise.withResolvers<unknown>();
    pdfAnswers(retried.promise);
    retry.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(requested).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());

    retried.reject(invalidPdf());

    expect(await screen.findByRole('button', { name: 'Retry' })).toHaveFocus();
  });

  test('from the zoom control to the upload that is not finished', async () => {
    const view = await showTwoPages();
    serverSays(409, notReady('uploading'));
    pdfRefusedWith(409);
    await userEvent.click(screen.getByRole('button', { name: 'Zoom in' }));

    view.rerender(viewerAt('b'));

    const upload = await screen.findByRole('status', { name: 'report.pdf, Uploading' });
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.contains(upload)).toBe(true);
  });

  test.each(['Show thumbnails', 'Outside the viewer'])(
    'but not from "%s", which is still there',
    async (name) => {
      const view = await showTwoPages();
      serverSays(403, outsideBrain);
      pdfRefusedWith(403);
      const focused = screen.getByRole('button', { name });
      await userEvent.click(focused);

      view.rerender(viewerAt('b'));

      await waitFor(() => expect(view.container).toMatchTextContent(OUT_OF_SCOPE_TEXT));
      expect(focused).toHaveFocus();
    },
  );
});
