import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { findQuoteRange } from '@inkeep/openknowledge-core/comments/anchor-search';
import { type Content, Editor, type Extensions } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import StarterKit from '@tiptap/starter-kit';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { FrozenTableHeaders } from '@/editor/extensions/frozen-table-headers';
import { sharedExtensions } from '@/editor/extensions/shared';
import { startLanding } from '@/editor/landing-controller';
import {
  __resetScrollRestoreCoordination,
  getDocScrollState,
  isScrollRestoreSuppressed,
  registerLandingScrollOwner,
  scrollSuppressionHolder,
} from '@/editor/scroll-restore-coordination';
import { switchBrainScope } from '@/lib/brain-scope';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { scrollAnchorIntoView } from './scroll-to-anchor';

withAppStylesheet();

const DOC = 'recipes/stir-fry';
const ANCHOR = () => ({ from: 1, to: 5 });

function mountScrollingEditor(
  height: number,
  content: Content,
  extensions: Extensions = [StarterKit],
) {
  const scroller = document.createElement('div');
  scroller.dataset.testid = 'editor-scroll-container';
  scroller.style.height = `${height}px`;
  scroller.style.overflowY = 'auto';
  const host = document.createElement('div');
  scroller.append(host);
  document.body.append(scroller);
  onTestFinished(() => scroller.remove());
  const editor = new Editor({ element: host, content, extensions });
  onTestFinished(() => editor.destroy());
  return { editor, host, scroller };
}

function editorWithAnchorAbove() {
  const { editor, host, scroller } = mountScrollingEditor(200, '<p>Anchor text</p>');
  host.style.minHeight = '1200px';
  scroller.scrollTop = 800;
  expect(scroller.scrollTop).toBe(800);
  expect(editor.view.coordsAtPos(ANCHOR().from).bottom).toBeLessThan(
    scroller.getBoundingClientRect().top,
  );

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    __resetScrollRestoreCoordination();
    vi.useRealTimers();
  });
  return { editor, scroller };
}

describe('a comment jump', () => {
  test('owns the scroller across the write, then lets go', () => {
    const { editor, scroller } = editorWithAnchorAbove();
    const scrollTo = scroller.scrollTo.bind(scroller);
    const suppressionDuringScroll: boolean[] = [];
    scroller.scrollTo = (...coordinates: [options?: ScrollToOptions] | [x: number, y: number]) => {
      suppressionDuringScroll.push(isScrollRestoreSuppressed(DOC));
      if (coordinates.length === 2) scrollTo(coordinates[0], coordinates[1]);
      else scrollTo(coordinates[0]);
    };

    expect(scrollAnchorIntoView(editor, ANCHOR, DOC, { instant: true })).toBe(true);
    expect(suppressionDuringScroll).toEqual([true]);
    expect(scroller.scrollTop).toBeLessThan(800);
    expect(isScrollRestoreSuppressed(DOC)).toBe(true);

    vi.advanceTimersByTime(1_000);
    expect(isScrollRestoreSuppressed(DOC)).toBe(false);
  });

  test('declines rather than fighting a landing that does not yield', () => {
    const { editor, scroller } = editorWithAnchorAbove();
    registerLandingScrollOwner(DOC, {
      yieldsToNavigation: false,
      supersede: () => {},
    });

    expect(scrollAnchorIntoView(editor, ANCHOR, DOC, { instant: true })).toBe(false);
    expect(scroller.scrollTop).toBe(800);
    expect(isScrollRestoreSuppressed(DOC)).toBe(false);
  });
});

const SCROLLER_HEIGHT = 600;

function longPage() {
  const { editor, host, scroller } = mountScrollingEditor(
    SCROLLER_HEIGHT,
    Array.from({ length: 200 }, (_, index) => `<p>Passage ${index + 1}.</p>`).join(''),
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    __resetScrollRestoreCoordination();
    vi.useRealTimers();
  });
  const topOf = (passage: string) => {
    const paragraph = [...host.querySelectorAll('p')].find((node) => node.textContent === passage);
    if (paragraph === undefined) throw new Error(`no paragraph reads ${passage}`);
    return paragraph.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  };
  return { editor, host, scroller, topOf };
}

const passageNamed = (text: string) => (doc: PMNode) => findQuoteRange(doc, text);

test('a short jump up still shows the passage after the page above it shrinks', async () => {
  const { editor, scroller, topOf } = longPage();
  const passage = 'Passage 150.';
  scroller.style.overflowAnchor = 'none';
  editor.view.dom.style.paddingTop = '120px';
  scroller.scrollTop = topOf(passage) + 100;
  expect(topOf(passage)).toBeCloseTo(-100, 0);

  scrollAnchorIntoView(editor, passageNamed(passage), DOC);
  editor.view.dom.style.paddingTop = '';
  vi.advanceTimersByTime(3_000);

  await expect.poll(() => topOf(passage)).toBeGreaterThanOrEqual(0);
  expect(topOf(passage)).toBeLessThan(SCROLLER_HEIGHT);
});

async function landingEnds() {
  expect(scrollSuppressionHolder(DOC)).toBe('landing');
  await new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted)));
  vi.advanceTimersByTime(3_000);
  expect(scrollSuppressionHolder(DOC)).not.toBe('landing');
}

describe('a jump to a passage more than one screen away', () => {
  test('ends when the reader picks a passage that is already in view', () => {
    const { editor } = longPage();
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);
    expect(scrollSuppressionHolder(DOC)).toBe('landing');

    expect(scrollAnchorIntoView(editor, passageNamed('Passage 153.'), DOC)).toBe(true);

    expect(scrollSuppressionHolder(DOC)).toBe('navigation');
  });

  test('keeps to its passage while someone else writes above it', async () => {
    const { editor, topOf } = longPage();
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);
    const restingTop = topOf('Passage 150.');
    expect(restingTop).toBeGreaterThanOrEqual(0);
    expect(restingTop).toBeLessThan(SCROLLER_HEIGHT);

    editor.commands.insertContentAt(0, '<p>Written meanwhile.</p>'.repeat(20));
    await landingEnds();

    expect(Math.abs(topOf('Passage 150.') - restingTop)).toBeLessThanOrEqual(2);
  });

  test('saves no scroll position after a switch to another brain', () => {
    const { editor } = longPage();
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);

    switchBrainScope({ brainPath: null });
    vi.runAllTimers();

    expect(getDocScrollState(DOC)).toBeUndefined();
  });

  test('leaves the scroller alone once the page switches to its source', async () => {
    const { editor, host, scroller } = longPage();
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);

    host.classList.add('ok-mode-hidden');
    expect(getComputedStyle(host).visibility).toBe('hidden');
    const source = document.createElement('div');
    source.style.height = '9000px';
    scroller.append(source);
    scroller.scrollTop = 40;
    await landingEnds();

    expect(scroller.scrollTop).toBe(40);
    expect(getDocScrollState(DOC)).toBeUndefined();
  });

  test('hands the scroller to the landing of a mode switch', async () => {
    const { editor, scroller } = longPage();
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);

    startLanding({
      documentPath: DOC,
      container: scroller,
      measureTarget: () => ({ top: 80, height: 0 }),
      placement: 'top',
      intent: 'toggle',
      grade: 'exact',
      landedMode: 'source',
    });
    await landingEnds();

    expect(scroller.scrollTop).toBe(80);
    expect(getDocScrollState(DOC)?.mode).toBe('source');
    expect(scroller.style.overflowAnchor).toBe('');
  });
});

describe('a jump inside a long table whose header stays in view', () => {
  function longTable() {
    const rows = Array.from({ length: 192 }, (_, index) => `| Station ${index + 1}. | Open |`);
    const { editor, scroller } = mountScrollingEditor(
      SCROLLER_HEIGHT,
      new MarkdownManager({ extensions: coreExtensions }).parse(
        `| Name | State |\n| --- | --- |\n${rows.join('\n')}\n\n${'After.\n\n'.repeat(40)}`,
      ),
      [...sharedExtensions, FrozenTableHeaders],
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      __resetScrollRestoreCoordination();
      vi.useRealTimers();
    });
    const header = scroller.querySelector('th');
    assert(header);
    const headerIsPinned = () =>
      expect
        .poll(() =>
          Math.abs(header.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
        )
        .toBeLessThan(2);
    return { editor, scroller, headerIsPinned };
  }

  test('shows the row below the header', async () => {
    const { editor, scroller, headerIsPinned } = longTable();

    scrollAnchorIntoView(editor, passageNamed('Station 180.'), DOC);
    await landingEnds();

    expect(scroller.scrollTop).toBeGreaterThan(SCROLLER_HEIGHT);
    await headerIsPinned();
    const passage = passageNamed('Station 180.')(editor.state.doc);
    assert(passage);
    const { left, top, bottom } = editor.view.coordsAtPos(passage.from);
    const shown = document.elementFromPoint(left + 2, (top + bottom) / 2);
    expect(shown?.closest('td, th')?.textContent).toBe('Station 180.');
  });

  test('stays put for a passage in the header itself', async () => {
    const { editor, scroller, headerIsPinned } = longTable();
    scroller.scrollTop = 3_000;
    await headerIsPinned();

    scrollAnchorIntoView(editor, passageNamed('Name'), DOC, { instant: true });

    expect(scroller.scrollTop).toBe(3_000);
  });
});
