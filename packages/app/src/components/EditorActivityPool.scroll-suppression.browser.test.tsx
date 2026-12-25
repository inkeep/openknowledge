import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type LandingOutcome, startLanding } from '@/editor/landing-controller';
import {
  __resetScrollRestoreCoordination,
  acquireScrollRestoreSuppression,
  registerLandingScrollOwner,
  rememberDocScrollState,
  runScrollNavigation,
} from '@/editor/scroll-restore-coordination';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import { ScrollPreservingContainer } from './EditorActivityPool';
import { RESTORE_BACKSTOP_MS } from './scroll-restore';

const VIEW = 800;
const CONTENT = 5800;
const PAGE = 'notes/page.md';

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'],
  });
  __resetScrollRestoreCoordination();
});

afterEach(() => {
  cleanup();
  __resetScrollRestoreCoordination();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Pane {
  readonly shown?: boolean;
  readonly mode?: EditorModeValue;
  readonly savedTop?: number;
  readonly height?: number;
  readonly textEnd?: number;
  readonly textAnchor?: HTMLElement | null;
}

const anchorRefs = new WeakMap<HTMLElement, { current: HTMLElement }>();

function pane({
  shown = true,
  mode = 'wysiwyg',
  savedTop = 500,
  height = CONTENT,
  textEnd,
  textAnchor,
}: Pane) {
  if (textAnchor && !anchorRefs.has(textAnchor))
    anchorRefs.set(textAnchor, { current: textAnchor });
  return (
    <div style={{ height: VIEW }}>
      <ScrollPreservingContainer
        isActive={shown}
        documentPath={PAGE}
        mode={mode}
        initialScrollTop={savedTop}
        bodyAnchorRef={textAnchor ? anchorRefs.get(textAnchor) : undefined}
      >
        <div style={{ height }}>
          {textEnd !== undefined && (
            <div contentEditable suppressContentEditableWarning style={{ height: textEnd }} />
          )}
        </div>
      </ScrollPreservingContainer>
    </div>
  );
}

function open(props: Pane = {}) {
  const view = render(pane(props));
  const scroller = screen.getByTestId('editor-scroll-container');
  return { scroller, change: (next: Pane) => view.rerender(pane(next)) };
}

const nextFrames = () => vi.advanceTimersByTime(100);

test('a page comes back to its place, except while a landing holds it', () => {
  const landing = acquireScrollRestoreSuppression(PAGE, 'landing');
  const { scroller, change } = open();
  expect(scroller.scrollTop).toBe(0);
  change({ shown: false });
  landing.release();
  change({ shown: true });
  expect(scroller.scrollTop).toBe(500);
});

test.for([
  { last: 'the other editor', read: 'source', height: CONTENT, top: 2000 },
  { last: 'the other editor, now too short to scroll', read: 'source', height: 400, top: 0 },
  { last: 'the same editor', read: 'wysiwyg', height: CONTENT, top: 777 },
] as const)('a page last read in $last opens at $top', ({ read, height, top }) => {
  rememberDocScrollState(PAGE, { offset: 4321, mode: read, fraction: 0.4 });
  expect(open({ savedTop: 777, height }).scroller.scrollTop).toBe(top);
});

test('a page never comes back past the end of its text, however much room is below it', () => {
  expect(open({ textEnd: 900 }).scroller.scrollTop).toBe(900 - VIEW);
});

test('a page that shrinks and grows again while it loads returns to its place', () => {
  const { scroller, change } = open({ savedTop: 2000 });
  expect(scroller.scrollTop).toBe(2000);
  change({ savedTop: 2000, height: 1500 });
  nextFrames();
  expect(scroller.scrollTop).toBe(1500 - VIEW);
  change({ savedTop: 2000 });
  nextFrames();
  expect(scroller.scrollTop).toBe(2000);
});

test.for([
  { way: 'up', to: 100 },
  { way: 'down', to: 4500 },
])('a jump $way the page wins over the place it is coming back to, that time only', ({ to }) => {
  const jump = (scroller: HTMLElement) =>
    runScrollNavigation(PAGE, 'outline', () => {
      scroller.scrollTop = to;
    });
  const { scroller } = open();
  expect(jump(scroller)).toBe(true);
  nextFrames();
  expect(scroller.scrollTop).toBe(to);

  cleanup();
  expect(open({ savedTop: to }).scroller.scrollTop, 'opened again at once').toBe(to);
  vi.advanceTimersByTime(2000);
  expect(screen.getByTestId('editor-scroll-container').scrollTop, 'later').toBe(to);

  cleanup();
  const again = open().scroller;
  again.scrollTop = 200;
  nextFrames();
  expect(again.scrollTop, 'a later return').toBe(500);
  expect(jump(again)).toBe(true);
  vi.advanceTimersByTime(2000);
  expect(again.scrollTop, 'long after a jump').toBe(to);
});

test('a refused jump leaves the page at the place it came back to', () => {
  const { scroller } = open();
  registerLandingScrollOwner(PAGE, { yieldsToNavigation: false, supersede: () => {} });
  const jump = vi.fn();
  expect(runScrollNavigation(PAGE, 'outline', jump)).toBe(false);
  expect(jump).not.toHaveBeenCalled();
  scroller.scrollTop = 200;
  nextFrames();
  expect(scroller.scrollTop).toBe(500);
});

test('every way a return can end is written to the log, with the page and its size', () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const logged = (end: (scroller: HTMLElement) => void, props: Pane = {}) => {
    info.mockClear();
    const { scroller } = open(props);
    end(scroller);
    nextFrames();
    const lines = info.mock.calls.flatMap(([line]) =>
      typeof line === 'string' && line.startsWith('{') ? [JSON.parse(line)] : [],
    );
    cleanup();
    __resetScrollRestoreCoordination();
    return lines;
  };
  const size = { documentPath: PAGE, scrollHeight: CONTENT, clientHeight: VIEW };
  const beforeText = () => {
    rememberDocScrollState(PAGE, { offset: 300, mode: 'wysiwyg', fraction: 0.1 });
    return { textAnchor: document.createElement('div') };
  };

  expect(logged(() => {})).toEqual([
    expect.objectContaining({
      ...size,
      event: 'ok/scroll-restore/phase1-success',
      target: 500,
      scrollTop: 500,
      elapsedMs: expect.any(Number),
    }),
  ]);
  expect(
    logged((scroller) => scroller.dispatchEvent(new WheelEvent('wheel')), beforeText()),
  ).toEqual([
    expect.objectContaining({ ...size, event: 'ok/scroll-restore/yielded', reason: 'user' }),
  ]);
  expect(
    logged((scroller) => {
      scroller.scrollTop = 300;
    }, beforeText()),
  ).toEqual([
    expect.objectContaining({ ...size, event: 'ok/scroll-restore/yielded', reason: 'external' }),
  ]);
  for (const holder of ['landing', 'navigation'] as const) {
    expect(logged(() => void acquireScrollRestoreSuppression(PAGE, holder), beforeText())).toEqual([
      expect.objectContaining({
        event: 'ok/scroll-restore/superseded',
        documentPath: PAGE,
        holder,
        finalScrollTop: 0,
      }),
      expect.objectContaining({ ...size, event: 'ok/scroll-restore/yielded', reason: holder }),
    ]);
  }
  expect(logged(() => vi.advanceTimersByTime(RESTORE_BACKSTOP_MS), { height: 1000 })).toEqual([
    expect.objectContaining({
      event: 'ok/scroll-restore/abandoned',
      documentPath: PAGE,
      target: 500,
      scrollTop: 200,
      scrollHeight: 1000,
      anchorMeasurable: true,
    }),
  ]);
  rememberDocScrollState(PAGE, { offset: 4321, mode: 'source', fraction: 0.4 });
  expect(logged(() => {})).toEqual([
    expect.objectContaining({
      ...size,
      event: 'ok/scroll-restore/cross-mode',
      savedMode: 'source',
      mode: 'wysiwyg',
      fraction: 0.4,
      target: 2000,
      applied: true,
    }),
  ]);
});

test('after a jump that began during the restore, the reader keeps their place when something above grows', async () => {
  vi.useRealTimers();
  render(
    <div style={{ height: VIEW }}>
      <ScrollPreservingContainer
        isActive
        documentPath={PAGE}
        mode="wysiwyg"
        initialScrollTop={1500}
      >
        <div>
          <div data-testid="late-image" style={{ height: 100 }} />
          <div style={{ height: 2900 }} />
          <h2 style={{ height: 40, margin: 0 }}>Heading</h2>
          <div style={{ height: 3000 }} />
        </div>
      </ScrollPreservingContainer>
    </div>,
  );
  const scroller = screen.getByTestId('editor-scroll-container');
  const heading = screen.getByRole('heading');
  expect(scroller.scrollTop).toBe(1500);
  const landed = Promise.withResolvers<LandingOutcome>();
  startLanding({
    documentPath: PAGE,
    container: scroller,
    measureTarget: () => ({ top: 3000, height: 40 }),
    placement: 'top',
    intent: 'toggle',
    grade: 'exact',
    landedMode: 'wysiwyg',
    onOutcome: landed.resolve,
  });
  expect(await landed.promise).toMatchObject({ status: 'landed' });
  await expect.poll(() => getComputedStyle(scroller).overflowAnchor).toBe('auto');
  const place = heading.getBoundingClientRect().top;

  screen.getByTestId('late-image').style.height = '500px';

  await expect.poll(() => scroller.scrollTop).toBe(3400);
  expect(heading.getBoundingClientRect().top).toBe(place);
});
