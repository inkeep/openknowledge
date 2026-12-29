import { sharedExtensions } from '@inkeep/openknowledge-core';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { cleanup, render, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { type LandingOutcome, startLanding } from '@/editor/landing-controller';
import { READING_PLACES_BASE } from '@/editor/reading-place';
import {
  BODY_ANCHOR_ATTR,
  forgetDocScrollState,
  getDocScrollState,
} from '@/editor/scroll-restore-coordination';
import { resolveNavigationPin } from '@/editor/source-editor-navigation';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { ScrollPreservingContainer } from './EditorActivityPool';

test('keeps the document at the top when a split pane is revealed', async ({ signal }) => {
  const documentPath = `reading-position-${crypto.randomUUID()}.md`;
  const bodyAnchorRef = createRef<HTMLDivElement>();
  const pane = (presented: boolean, mode: EditorModeValue = 'wysiwyg', titlePadding = 0) => (
    <div hidden={!presented} style={{ height: 200 }}>
      <ScrollPreservingContainer
        key={mode}
        isActive={presented}
        documentPath={documentPath}
        mode={mode}
        bodyAnchorRef={bodyAnchorRef}
      >
        <h1 style={{ paddingBottom: titlePadding }}>Document title</h1>
        <div ref={bodyAnchorRef} aria-hidden {...{ [BODY_ANCHOR_ATTR]: '' }} />
        <p style={{ minHeight: 800 }}>Document body</p>
      </ScrollPreservingContainer>
    </div>
  );

  const { getByRole, getByTestId, rerender } = render(pane(true));
  const scroller = getByTestId('editor-scroll-container');
  const title = getByRole('heading', { name: 'Document title' });
  const initialTitleHeight = title.getBoundingClientRect().height;
  expect(scroller.clientHeight).toBeGreaterThan(0);
  const readingPosition = Math.floor((scroller.scrollHeight - scroller.clientHeight) / 2);
  expect(readingPosition).toBeGreaterThan(0);

  const scrollTo = (top: number) => {
    const scrolled = new Promise<number>((resolve) => {
      scroller.addEventListener(
        'scroll',
        () => requestAnimationFrame(() => resolve(scroller.scrollTop)),
        { once: true, signal },
      );
    });
    scroller.scrollTo({ top, behavior: 'instant' });
    expect(scroller.scrollTop).toBe(top);
    return scrolled;
  };

  expect(await scrollTo(readingPosition)).toBe(readingPosition);
  expect(getDocScrollState(documentPath)?.fraction).toBeGreaterThan(0);
  title.dispatchEvent(new Event('contentvisibilityautostatechange'));
  expect(await scrollTo(0)).toBe(0);

  rerender(pane(false, 'wysiwyg', 80));
  expect(scroller.clientHeight).toBe(0);
  expect(scroller.scrollTop).toBe(0);

  rerender(pane(true, 'wysiwyg', 80));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  signal.throwIfAborted();
  expect(getByTestId('editor-scroll-container')).toBe(scroller);
  expect(scroller.clientHeight).toBeGreaterThan(0);
  expect(title.getBoundingClientRect().height).toBeGreaterThan(initialTitleHeight);
  expect.soft(scroller.scrollTop, 'revealed pane').toBe(0);

  rerender(pane(true, 'source'));
  const sourceScroller = getByTestId('editor-scroll-container');
  expect(sourceScroller.scrollHeight).toBeGreaterThan(sourceScroller.clientHeight);
  expect(sourceScroller.scrollTop, 'same document reopened in source mode').toBe(0);
});

function nextScroll(scroller: HTMLElement, signal: AbortSignal) {
  return new Promise<{ top: number; trusted: boolean }>((resolve) => {
    scroller.addEventListener(
      'scroll',
      ({ isTrusted }) =>
        requestAnimationFrame(() => resolve({ top: scroller.scrollTop, trusted: isTrusted })),
      { once: true, signal },
    );
  });
}

test('restores the landed reading position after a landing at the top and header growth', async ({
  onTestFinished,
  signal,
}) => {
  const documentPath = `landing-position-${crypto.randomUUID()}.md`;
  onTestFinished(() => forgetDocScrollState(documentPath));
  const ydoc = new Y.Doc();
  onTestFinished(() => ydoc.destroy());
  ydoc.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'landed-page');
  const bodyAnchorRef = createRef<HTMLDivElement>();
  const viewportHeight = 200;
  const initialHeaderHeight = 300;
  const compactHeaderHeight = 24;
  const grownHeaderHeight = 144;
  const headingHeight = 24;
  const pane = (presented: boolean, headerHeight: number) => (
    <div hidden={!presented} style={{ height: viewportHeight }}>
      <ScrollPreservingContainer
        isActive={presented}
        documentPath={documentPath}
        mode="wysiwyg"
        ydoc={ydoc}
        bodyAnchorRef={bodyAnchorRef}
      >
        <div style={{ height: headerHeight }}>Document title</div>
        <div ref={bodyAnchorRef} aria-hidden {...{ [BODY_ANCHOR_ATTR]: '' }} />
        <div style={{ height: 800 }}>
          <div style={{ height: headingHeight }}>Jump target</div>
        </div>
      </ScrollPreservingContainer>
    </div>
  );

  const { getByTestId, getByText, rerender } = render(pane(true, initialHeaderHeight));
  const scroller = getByTestId('editor-scroll-container');
  const title = getByText('Document title');
  const heading = getByText('Jump target');
  const centeredPosition = initialHeaderHeight + (headingHeight - viewportHeight) / 2;
  const initialScroll = nextScroll(scroller, signal);
  scroller.scrollTo({ top: centeredPosition, behavior: 'instant' });
  expect(await initialScroll).toEqual({ top: centeredPosition, trusted: true });

  const landingScroll = nextScroll(scroller, signal);
  const outcome = Promise.withResolvers<LandingOutcome>();
  const landing = startLanding({
    documentPath,
    container: scroller,
    placement: 'center',
    intent: 'toggle',
    grade: 'exact',
    landedMode: 'wysiwyg',
    measureTarget: () => {
      const rect = heading.getBoundingClientRect();
      return {
        top: rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop,
        height: rect.height,
      };
    },
    readyToSettle: () => {
      title.style.height = `${compactHeaderHeight}px`;
      return true;
    },
    onOutcome: outcome.resolve,
  });
  onTestFinished(() => landing.cancel('superseded'));
  expect(await outcome.promise).toEqual({ status: 'landed', delta: 0 });
  expect(await landingScroll).toEqual({ top: 0, trusted: true });

  rerender(pane(false, grownHeaderHeight));
  rerender(pane(true, grownHeaderHeight));
  expect(scroller.scrollTop, 'revealed pane after landing and header growth').toBe(
    grownHeaderHeight - compactHeaderHeight,
  );
});

test('restores the rich-text reading position after a source-mode reveal lands at the top', async ({
  onTestFinished,
  signal,
}) => {
  const documentPath = `cross-mode-position-${crypto.randomUUID()}.md`;
  onTestFinished(() => forgetDocScrollState(documentPath));
  const bodyAnchorRef = createRef<HTMLDivElement>();
  const viewportHeight = 200;
  const initialHeaderHeight = 40;
  const grownHeaderHeight = 120;
  const richTextHeight = 800;
  const sourceRunway = 2;
  const sourceHeight = viewportHeight - initialHeaderHeight + sourceRunway;
  const readingOffset = 60;
  const readingPosition = initialHeaderHeight + readingOffset;
  const pane = (
    presented: boolean,
    mode: EditorModeValue,
    headerHeight: number,
    height: number,
  ) => (
    <div style={{ height: viewportHeight, visibility: presented ? 'visible' : 'hidden' }}>
      <ScrollPreservingContainer
        isActive={presented}
        documentPath={documentPath}
        mode={mode}
        bodyAnchorRef={bodyAnchorRef}
      >
        <div style={{ height: headerHeight }}>Document title</div>
        <div ref={bodyAnchorRef} aria-hidden {...{ [BODY_ANCHOR_ATTR]: '' }} />
        <div style={{ height }}>Document body</div>
      </ScrollPreservingContainer>
    </div>
  );

  const { getByTestId, rerender } = render(
    pane(true, 'wysiwyg', initialHeaderHeight, richTextHeight),
  );
  const scroller = getByTestId('editor-scroll-container');
  const readingScroll = nextScroll(scroller, signal);
  scroller.scrollTo({ top: readingPosition, behavior: 'instant' });
  expect(await readingScroll).toEqual({ top: readingPosition, trusted: true });

  const clampedScroll = nextScroll(scroller, signal);
  rerender(pane(false, 'source', initialHeaderHeight, sourceHeight));
  expect(scroller.scrollHeight - scroller.clientHeight).toBe(sourceRunway);
  expect(await clampedScroll).toEqual({ top: sourceRunway, trusted: true });
  expect(getDocScrollState(documentPath)).toMatchObject({ mode: 'wysiwyg' });

  const revealScroll = nextScroll(scroller, signal);
  rerender(pane(true, 'source', initialHeaderHeight, sourceHeight));
  expect(await revealScroll).toEqual({ top: 0, trusted: true });

  rerender(pane(false, 'wysiwyg', grownHeaderHeight, richTextHeight));
  rerender(pane(true, 'wysiwyg', grownHeaderHeight, richTextHeight));
  expect(scroller.scrollTop, 'rich-text pane after returning from source mode').toBe(
    grownHeaderHeight + readingOffset,
  );
});

test('the line one writes comes back above the keyboard when the page gets lower only after the visible part has', async ({
  onTestFinished,
}) => {
  const documentPath = `written-line-${crypto.randomUUID()}.md`;
  const element = document.createElement('div');
  const editor = new Editor({
    element,
    extensions: sharedExtensions,
    content: '<p>Flour</p>'.repeat(60),
  });
  registerEditor(documentPath, editor);
  onTestFinished(() => {
    vi.unstubAllGlobals();
    unregisterEditor(documentPath, editor);
    editor.destroy();
  });
  const holdEditor = (slot: HTMLDivElement | null) => {
    slot?.append(element);
  };
  const page = (height: number) => (
    <div style={{ height }}>
      <ScrollPreservingContainer isActive documentPath={documentPath} mode="wysiwyg">
        <div ref={holdEditor} />
      </ScrollPreservingContainer>
    </div>
  );
  const { getByTestId, rerender } = render(page(500));
  const scroller = getByTestId('editor-scroll-container');
  const line = () => editor.view.coordsAtPos(editor.state.selection.head);
  const lineIsOnThePage = () => {
    const { top, bottom } = scroller.getBoundingClientRect();
    return line().top >= top && line().bottom <= bottom;
  };
  const twoFrames = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  editor.view.focus();
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  scroller.scrollTop = scroller.scrollHeight;
  await expect.poll(lineIsOnThePage).toBe(true);
  await twoFrames();

  const keyboardTop = 200;
  expect(line().top).toBeGreaterThan(keyboardTop);
  vi.stubGlobal('visualViewport', { pageTop: 0, height: keyboardTop });
  document.dispatchEvent(new Event('selectionchange'));
  await twoFrames();
  rerender(page(keyboardTop - scroller.getBoundingClientRect().top));

  await expect.poll(lineIsOnThePage).toBe(true);
  expect(editor.view.hasFocus()).toBe(true);
});

test('only the same page can reuse a reading position in this window', async ({
  onTestFinished,
  signal,
}) => {
  const documentPath = `${crypto.randomUUID()}.md`;
  onTestFinished(() => forgetDocScrollState(documentPath));
  const pane = (id: string) => {
    const ydoc = new Y.Doc();
    onTestFinished(() => ydoc.destroy());
    ydoc.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, id);
    const bodyAnchorRef = createRef<HTMLDivElement>();
    return (
      <div key={ydoc.guid} style={{ height: 200 }}>
        <ScrollPreservingContainer
          isActive
          documentPath={documentPath}
          mode="wysiwyg"
          ydoc={ydoc}
          bodyAnchorRef={bodyAnchorRef}
        >
          <div ref={bodyAnchorRef} />
          <div style={{ height: 800 }}>Page body</div>
        </ScrollPreservingContainer>
      </div>
    );
  };
  const { getByTestId, rerender } = render(pane('original'));
  const scroller = () => getByTestId('editor-scroll-container');
  const moved = nextScroll(scroller(), signal);
  scroller().scrollTop = 400;
  await moved;
  rerender(pane('original'));
  expect(scroller().scrollTop).toBe(400);
  rerender(pane('replacement'));
  expect(scroller().scrollTop).toBe(0);
});

describe('the place kept in the browser', () => {
  beforeEach(() => {
    localStorage.clear();
    setBrowserBrainId('b2058f9d-ef68-4ce4-88f1-02eab6d09ae4');
  });

  afterEach(() => {
    cleanup();
    setBrowserBrainId(null);
    localStorage.clear();
  });

  const keptPlaces = () =>
    Object.entries({ ...localStorage })
      .filter(([name]) => name.includes(READING_PLACES_BASE))
      .flatMap(([, places]) => JSON.parse(places));
  const keptFractions = (): number[] => keptPlaces().map(({ fraction }) => fraction);

  function longPage(text?: { html: string; markdown: string }) {
    const documentPath = `${crypto.randomUUID()}.md`;
    onTestFinished(() => forgetDocScrollState(documentPath));
    const ydoc = new Y.Doc();
    onTestFinished(() => ydoc.destroy());
    ydoc.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'long-page');
    const bodyAnchorRef = createRef<HTMLDivElement>();
    const element = document.createElement('div');
    const editor = new Editor({ element, extensions: sharedExtensions, content: text?.html });
    onTestFinished(() => editor.destroy());
    if (text) {
      ydoc.getText('source').insert(0, text.markdown);
      registerEditor(documentPath, editor);
      onTestFinished(() => unregisterEditor(documentPath, editor));
    }
    const page = ({
      path = documentPath,
      mode = 'wysiwyg',
      height = 1000,
      active = true,
      copiedScrollTop,
    }: {
      path?: string;
      mode?: EditorModeValue;
      height?: number;
      active?: boolean;
      copiedScrollTop?: number;
    } = {}) => (
      <div style={{ height: 200, visibility: active ? 'visible' : 'hidden' }}>
        <ScrollPreservingContainer
          isActive={active}
          documentPath={path}
          mode={mode}
          ydoc={ydoc}
          initialScrollTop={copiedScrollTop}
          bodyAnchorRef={bodyAnchorRef}
        >
          <div ref={bodyAnchorRef} {...{ [BODY_ANCHOR_ATTR]: '' }} />
          {text && mode === 'wysiwyg' ? (
            <div ref={(slot) => slot?.append(element)} />
          ) : (
            <div style={{ height }}>Page body</div>
          )}
        </ScrollPreservingContainer>
      </div>
    );
    return { documentPath, editor, page, ydoc };
  }

  const scroller = () => screen.getByTestId('editor-scroll-container');

  async function scrollTo(top: number, signal: AbortSignal) {
    const moved = nextScroll(scroller(), signal);
    scroller().scrollTop = top;
    expect(await moved).toEqual({ top, trusted: true });
  }

  const belowTop = (text: string) =>
    screen.getByText(text, { exact: true }).getBoundingClientRect().top -
    scroller().getBoundingClientRect().top;

  test.for([
    { when: 'at once', target: 20 },
    { when: 'only as it settles', target: 490 },
  ])('is the top after a jump that ends there $when', async ({ target }, { signal }) => {
    let top = target;
    const { documentPath, page } = longPage();
    render(page());
    await scrollTo(400, signal);
    await expect.poll(keptFractions).toEqual([0.5]);

    const landing = startLanding({
      documentPath,
      container: scroller(),
      placement: 'center',
      intent: 'jump',
      grade: 'exact',
      landedMode: 'wysiwyg',
      measureTarget: () => ({ top, height: 20 }),
      readyToSettle: () => {
        top = 20;
        return true;
      },
    });
    onTestFinished(() => landing.cancel('superseded'));

    await expect.poll(keptFractions).toEqual([0]);
    expect(scroller().scrollTop).toBe(0);
  });

  test('wins over the depth in pixels copied when its page is renamed', async ({ signal }) => {
    const { page } = longPage();
    const { unmount } = render(page());
    await scrollTo(400, signal);
    unmount();

    render(page({ path: `${crypto.randomUUID()}.md`, copiedScrollTop: 100 }));

    expect(scroller().scrollTop).toBe(400);
  });

  test.for([
    { edit: 'nobody writes', moves: false, leadsTo: /^Line 30\n/ },
    { edit: 'someone moves its line', moves: true, leadsTo: null },
  ])(
    'when the other editor replaces the text before the save and $edit, leads to the line that was read or to the depth only',
    async ({ moves, leadsTo }, { signal }) => {
      const lines = Array.from({ length: 60 }, (_, index) => `Line ${index + 1}`);
      const { page, ydoc } = longPage({
        html: lines.map((line) => `<p>${line}</p>`).join(''),
        markdown: lines.join('\n\n'),
      });
      const { rerender, unmount } = render(page());
      await scrollTo(400, signal);
      await expect.poll(keptFractions).toHaveLength(1);
      await scrollTo(400 + Math.floor(belowTop('Line 30')), signal);
      const fraction = scroller().scrollTop / (scroller().scrollHeight - scroller().clientHeight);

      const source = ydoc.getText('source');
      if (moves) {
        const { length } = source;
        source.delete(source.toString().indexOf('Line 50'), 'Line 50\n\n'.length);
        source.insert(source.toString().indexOf('Line 20'), 'Line 50\n\n');
        expect(source.length).toBe(length);
      }
      rerender(page({ mode: 'source', height: 10 }));
      unmount();

      expect(keptFractions()).toEqual([fraction]);
      const { pin } = keptPlaces()[0];
      const start = pin && resolveNavigationPin(pin, ydoc);
      if (leadsTo) expect(source.toString().slice(start)).toMatch(leadsTo);
      else expect(pin).toBeUndefined();
    },
  );

  test('stays when the other editor of the page is only shown and has no room to scroll that far', async ({
    signal,
  }) => {
    const { page } = longPage();
    const { rerender, unmount } = render(page());
    await scrollTo(100, signal);
    await expect.poll(keptFractions).toEqual([0.125]);
    const lower = nextScroll(scroller(), signal);
    rerender(page({ mode: 'source', height: 202, active: false }));
    expect(await lower).toEqual({ top: 2, trusted: true });

    const shown = nextScroll(scroller(), signal);
    rerender(page({ mode: 'source', height: 202 }));
    expect(await shown).toEqual({ top: 0, trusted: true });
    unmount();

    expect(keptFractions()).toEqual([0.125]);
  });

  test('leads back into the second of two lists that Markdown joins into one', async ({
    signal,
  }) => {
    const items = Array.from({ length: 60 }, (_, index) => `Item ${index + 1}`);
    const list = (texts: string[]) =>
      `<ul>${texts.map((text) => `<li><p>${text}</p></li>`).join('')}</ul>`;
    const { documentPath, editor, page } = longPage({
      html: list(items.slice(0, 30)) + list(items.slice(30)),
      markdown: items.map((item) => `- ${item}`).join('\n'),
    });
    expect(editor.state.doc.childCount).toBeGreaterThanOrEqual(2);
    const { unmount } = render(page());
    await scrollTo(Math.floor(belowTop('Item 45')), signal);
    const itemHeight = belowTop('Item 46') - belowTop('Item 45');
    await expect.poll(keptFractions).toHaveLength(1);
    unmount();

    forgetDocScrollState(documentPath);
    editor.commands.setContent(list(items));
    render(page());

    expect(Math.abs(belowTop('Item 45'))).toBeLessThan(itemHeight);
  });

  test('follows a new scroll after the clock was set back', async ({ signal }) => {
    const { page } = longPage();
    render(page());
    await scrollTo(400, signal);
    await expect.poll(keptFractions).toEqual([0.5]);
    for (const [name, places] of Object.entries({ ...localStorage })) {
      if (!name.includes(READING_PLACES_BASE)) continue;
      const inAnHour = Date.now() + 3_600_000;
      localStorage.setItem(
        name,
        JSON.stringify(JSON.parse(places).map((place: object) => ({ ...place, at: inAnHour }))),
      );
    }

    await scrollTo(600, signal);

    await expect.poll(keptFractions).toEqual([0.75]);
  });
});
