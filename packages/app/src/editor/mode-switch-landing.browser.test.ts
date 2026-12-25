import { EditorState as CmEditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView as CodeMirrorView } from '@codemirror/view';
import { MarkdownManager, sharedExtensions, stripFrontmatter } from '@inkeep/openknowledge-core';
import { type Editor, getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorView as ProseMirrorView } from '@tiptap/pm/view';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { registerEditor, unregisterEditor } from './active-editor.ts';
import {
  buildSourceLandingNav,
  buildWysiwygLandingNav,
  captureModeSwitchAnchor,
  requestViewInSource,
  resolveSourceLandingTarget,
  resolveWysiwygLandingTarget,
  sourceTargetMetrics,
  startWysiwygLanding,
  wysiwygTargetMetrics,
} from './mode-switch-landing.ts';
import { createApproxResolver } from './mode-switch-position-resolver.ts';
import { blockRangeToPositions } from './plugins/agent-insert-flash.ts';
import { FLASH_DURATION_MS } from './plugins/flash-shared.ts';
import { landingFlashField } from './plugins/landing-flash-source.ts';
import { __resetScrollRestoreCoordination } from './scroll-restore-coordination.ts';
import {
  clearPendingSourceNavigationsForTest,
  clearPendingWysiwygNavigationsForTest,
  peekPendingSourceNavigation,
  peekPendingWysiwygNavigation,
  rememberPendingSourceNavigation,
  resolveNavigationPin,
} from './source-editor-navigation.ts';
import { startSourceLanding } from './source-mode-landing.ts';
import { VIEW_IN_SOURCE_EVENT, type ViewInSourceDetail } from './view-in-source-event.ts';

const markdown = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);
const resolver = createApproxResolver(markdown);
const PAGE = 'page.md';
const TEXT = '# Title\n\nfirst\n\n## Second\n\ntarget para';

function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('expected a value');
  return value;
}

const docOf = (source: string) =>
  schema.nodeFromJSON(markdown.parse(stripFrontmatter(source).body));

function open(source: string) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, source);
  return { source, doc: docOf(source), ydoc, ytext };
}

function insideBlock(doc: PmNode, index: number): number {
  return present(blockRangeToPositions(doc, index, index + 1)).from + 1;
}

beforeEach(() => {
  __resetScrollRestoreCoordination();
  clearPendingSourceNavigationsForTest();
  clearPendingWysiwygNavigationsForTest();
});

for (const to of ['Markdown', 'the visual editor'] as const) {
  const capture = ({ source, doc, ytext }: ReturnType<typeof open>, blockIndex: number) =>
    to === 'Markdown'
      ? buildSourceLandingNav(doc, insideBlock(doc, blockIndex), ytext, resolver)
      : buildWysiwygLandingNav(source, source.indexOf('target para'), ytext, resolver, doc);
  const land = (navigation: ReturnType<typeof capture>, ydoc: Y.Doc) => {
    const source = ydoc.getText('source').toString();
    const pmDoc = docOf(source);
    const resolve = to === 'Markdown' ? resolveSourceLandingTarget : resolveWysiwygLandingTarget;
    return {
      target: resolve(present(navigation), { source, pmDoc, ydoc, resolver }),
      startOf: (text: string, index: number) =>
        to === 'Markdown'
          ? source.indexOf(text)
          : present(blockRangeToPositions(pmDoc, index, index + 1)).from,
    };
  };

  test(`a switch to ${to} lands on the block at the top, also after someone writes above it`, () => {
    const page = open(TEXT);
    const navigation = present(capture(page, 3));
    expect(navigation.anchor).toMatchObject({ blockIndex: 3, content: 'target para' });
    expect(resolveNavigationPin(present(navigation.pin), page.ydoc)).toBe(
      TEXT.indexOf('target para'),
    );
    const before = land({ ...navigation, pin: undefined }, page.ydoc);
    expect(before.target?.blockStart).toBe(before.startOf('target para', 3));

    page.ytext.insert(TEXT.indexOf('first'), 'someone else\n\n');
    const after = land(navigation, page.ydoc);
    expect(after.target?.blockStart).toBe(after.startOf('target para', 4));
  });

  test(`a switch to ${to} only guesses once someone deleted the block, and an empty page has no target`, () => {
    const page = open(TEXT);
    const navigation = present(capture(page, 3));
    page.ytext.delete(TEXT.indexOf('target para'), 'target para'.length);
    expect(land(navigation, page.ydoc).target?.confidence).toBe('clamped');
    page.ytext.delete(0, page.ytext.length);
    expect(land({ ...navigation, pin: undefined }, page.ydoc).target).toBeNull();
  });
}

test('a place in the frontmatter, in a page not shown yet, or in an empty page is handled', () => {
  const page = open('---\ntitle: hi\n---\n\n# Heading\n\nbody');
  const from = (offset: number, doc?: PmNode) =>
    buildWysiwygLandingNav(page.source, offset, page.ytext, resolver, doc);
  expect(from(page.source.indexOf('title'), page.doc)?.anchor.blockIndex).toBe(0);
  const notShown = from(page.source.indexOf('body'));
  expect(notShown?.anchor.blockIndex).toBe(1);
  expect(notShown?.pin).toBeUndefined();

  const empty = open('');
  expect(buildWysiwygLandingNav('', 0, empty.ytext, resolver, undefined)).toBeNull();
  expect(buildSourceLandingNav(empty.doc, 0, empty.ytext, resolver)?.pin).toBeUndefined();
});

const scrolledContainer = {
  getBoundingClientRect: () => ({ top: 10 }),
  scrollTop: 100,
} as unknown as HTMLElement;
const gone = () => {
  throw new Error('the view is gone');
};

test('a Markdown target is measured where it shows, estimated where it does not', () => {
  const measured: number[] = [];
  const metrics = (coordsAtPos: (at: number) => unknown, lineBlockAt?: (at: number) => unknown) =>
    sourceTargetMetrics(
      {
        state: { doc: { length: 500 } },
        documentTop: 20,
        lineBlockAt: lineBlockAt ?? ((at: number) => ({ top: at, height: 40 })),
        coordsAtPos: (at: number) => {
          measured.push(at);
          return coordsAtPos(at);
        },
      } as unknown as CodeMirrorView,
      scrolledContainer,
      9999,
    );
  expect(metrics(() => ({ top: 66, bottom: 86 }))).toEqual({ top: 156, height: 20 });
  expect(metrics(() => null)).toEqual({ top: 610, height: 40 });
  expect(metrics(gone)).toEqual({ top: 610, height: 40 });
  expect(metrics(gone, gone)).toBeNull();
  expect(new Set(measured)).toEqual(new Set([500]));
});

test('a visual target is measured where its block shows, and not at all once the editor is gone', () => {
  const block = { getBoundingClientRect: () => ({ top: 66, height: 26 }) };
  Object.setPrototypeOf(block, HTMLElement.prototype);
  const metrics = (view: object) =>
    wysiwygTargetMetrics(
      { state: { doc: { content: { size: 500 } } }, ...view } as unknown as ProseMirrorView,
      scrolledContainer,
      9999,
    );
  expect(metrics({ nodeDOM: () => block })).toEqual({ top: 156, height: 26 });
  expect(metrics({ nodeDOM: () => null, domAtPos: () => ({ node: {}, offset: 0 }) })).toBeNull();
  expect(metrics({ nodeDOM: gone, domAtPos: gone })).toBeNull();
  const nodeDOM = vi.fn(() => block);
  expect(metrics({ isDestroyed: true, nodeDOM })).toBeNull();
  expect(nodeDOM).not.toHaveBeenCalled();
});

test('a switch queues nothing without an editor to leave, and never replaces a chosen target', () => {
  const { ytext } = open(TEXT);
  const both = { documentPath: PAGE, ytext };
  captureModeSwitchAnchor({ from: 'wysiwyg', to: 'source', ...both });
  captureModeSwitchAnchor({ from: 'source', to: 'wysiwyg', ...both });
  expect(peekPendingSourceNavigation(PAGE)).toBeNull();
  expect(peekPendingWysiwygNavigation(PAGE)).toBeNull();

  rememberPendingSourceNavigation(PAGE, { kind: 'raw-mdx', detail: { offset: 5 } });
  captureModeSwitchAnchor({ from: 'wysiwyg', to: 'source', ...both });
  expect(peekPendingSourceNavigation(PAGE)?.kind).toBe('raw-mdx');
});

test('View in source asks for the caret itself, also on an empty page; a switch only for its block', () => {
  const page = open(TEXT);
  const asked: string[] = [];
  const onAsked = (event: Event) =>
    asked.push((event as CustomEvent<ViewInSourceDetail>).detail.documentPath);
  window.addEventListener(VIEW_IN_SOURCE_EVENT, onAsked);
  onTestFinished(() => window.removeEventListener(VIEW_IN_SOURCE_EVENT, onAsked));
  const view = ({ doc, ytext }: ReturnType<typeof open>, from: number, documentPath: string) =>
    requestViewInSource({
      editor: { editorView: { state: { doc, selection: { from } } } } as unknown as Editor,
      documentPath,
      ytext,
    });

  view(page, insideBlock(page.doc, 3) + 3, PAGE);
  view(open(''), 0, 'empty.md');
  expect(asked).toEqual([PAGE, 'empty.md']);
  expect(peekPendingSourceNavigation(PAGE)).toMatchObject({
    kind: 'selection-offset',
    intent: 'jump',
    anchor: { blockIndex: 3, selectionInBlock: 3 },
  });
  expect(peekPendingSourceNavigation('empty.md')?.kind).toBe('selection-offset');

  const toggled = buildSourceLandingNav(
    page.doc,
    insideBlock(page.doc, 3) + 3,
    page.ytext,
    resolver,
  );
  expect(toggled?.intent).toBe('toggle');
  expect(toggled?.anchor.selectionInBlock).toBeUndefined();
});

const SETTLES_MS = 150;
const GIVES_UP_MS = 2000;

function scrollContainer() {
  const container = document.createElement('div');
  container.dataset.testid = 'editor-scroll-container';
  container.style.cssText = 'height: 800px; overflow: auto';
  container.innerHTML = '<div style="height: 6000px"></div>';
  document.body.append(container);
  onTestFinished(() => container.remove());
  return container;
}

function controlLandings() {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function markdownLanding(source: string, options: { jump?: boolean; visualEditor?: boolean } = {}) {
  const { jump = true, visualEditor = true } = options;
  controlLandings();
  const page = open(source);
  const container = scrollContainer();
  const navigation = present(
    buildSourceLandingNav(
      page.doc,
      insideBlock(page.doc, page.doc.childCount - 1),
      page.ytext,
      resolver,
      jump ? 'jump' : 'toggle',
    ),
  );
  let top = 2000;
  let state: CmEditorState;
  return {
    container,
    ytext: page.ytext,
    moveTarget: () => {
      top = top === 2000 ? 4000 : 2000;
      container.dispatchEvent(new Event('contentvisibilityautostatechange'));
    },
    start: () => {
      const text = page.ytext.toString();
      state = CmEditorState.create({ doc: text, extensions: [landingFlashField] });
      if (visualEditor) {
        const editor = { editorView: { state: { doc: docOf(text) } } } as unknown as Editor;
        registerEditor(PAGE, editor);
        onTestFinished(() => unregisterEditor(PAGE, editor));
      }
      const box = () => container.getBoundingClientRect().top + top - container.scrollTop;
      const view = {
        get state() {
          return state;
        },
        dispatch: (spec: TransactionSpec) => {
          state = state.update(spec).state;
        },
        coordsAtPos: () => ({ top: box(), bottom: box() + 20 }),
        contentDOM: document.createElement('div'),
        focus: () => {},
      } as unknown as CodeMirrorView;
      return startSourceLanding({
        view,
        documentPath: PAGE,
        navigation,
        ydoc: present(page.ytext.doc),
      });
    },
    caret: () => state.selection.main.head,
    highlighted: () => {
      const cursor = state.field(landingFlashField).iter();
      return cursor.value === null ? null : state.sliceDoc(cursor.from, cursor.to);
    },
  };
}

test('View in source highlights its block from the moment it lands, for a while', () => {
  const { start, highlighted, caret } = markdownLanding(TEXT);
  start();
  expect(highlighted()).toBeNull();
  vi.advanceTimersByTime(SETTLES_MS);
  expect(highlighted()).toBe('target para');
  expect(caret()).toBeGreaterThanOrEqual(TEXT.indexOf('target para'));
  vi.advanceTimersByTime(FLASH_DURATION_MS - 1);
  expect(highlighted()).toBe('target para');
  vi.advanceTimersByTime(1);
  expect(highlighted()).toBeNull();
});

type MarkdownLanding = ReturnType<typeof markdownLanding>;
test.for([
  { what: 'a plain switch', jump: false, run: ({ start }: MarkdownLanding) => void start() },
  {
    what: 'a jump that was cancelled',
    jump: true,
    run: ({ start }: MarkdownLanding) => start()?.cancel('mode-flip'),
  },
  {
    what: 'a jump that never settles',
    jump: true,
    run: ({ start, moveTarget }: MarkdownLanding) => {
      start();
      for (let elapsed = 0; elapsed < GIVES_UP_MS; elapsed += 100) {
        moveTarget();
        vi.advanceTimersByTime(100);
      }
    },
  },
  {
    what: 'a jump to a deleted block',
    jump: true,
    run: ({ start, ytext }: MarkdownLanding) => {
      ytext.delete(TEXT.indexOf('target para'), 'target para'.length);
      start();
    },
  },
])('$what scrolls and highlights nothing', ({ jump, run }) => {
  const landing = markdownLanding(TEXT, { jump });
  run(landing);
  expect(landing.container.scrollTop).toBeGreaterThan(1000);
  if (!jump) expect(landing.container.scrollTop).toBe(2000);
  for (let elapsed = 0; elapsed <= SETTLES_MS + FLASH_DURATION_MS; elapsed += 50) {
    expect(landing.highlighted()).toBeNull();
    vi.advanceTimersByTime(50);
  }
  if (!jump) expect(landing.caret()).toBe(0);
});

test('without a visual editor to compare with, a landing in Markdown does nothing', () => {
  const { start, container } = markdownLanding(TEXT, { visualEditor: false });
  expect(start()).toBeNull();
  vi.advanceTimersByTime(SETTLES_MS);
  expect(container.scrollTop).toBe(0);
});

test('a landing in the visual editor moves the page on screen, not a hidden one before it', () => {
  controlLandings();
  const hidden = scrollContainer();
  const container = scrollContainer();
  const page = open(TEXT);
  const navigation = present(
    buildWysiwygLandingNav(TEXT, TEXT.indexOf('target para'), page.ytext, resolver, page.doc),
  );
  const start = (editorView?: object) =>
    startWysiwygLanding({
      editor: { editorView } as unknown as Editor,
      documentPath: PAGE,
      navigation,
      ydoc: page.ydoc,
    });
  expect(start()).toBeNull();
  expect(container.scrollTop).toBe(0);

  const block = document.createElement('div');
  block.style.cssText = 'position: absolute; top: 2000px; height: 40px';
  container.style.position = 'relative';
  container.append(block);
  hidden.scrollTop = 0;
  hidden.style.display = 'none';
  start({ state: { doc: page.doc }, dom: container.firstElementChild, nodeDOM: () => block });
  vi.advanceTimersByTime(SETTLES_MS);
  expect(container.scrollTop).toBe(2000);
  hidden.style.display = '';
  expect(hidden.scrollTop).toBe(0);
});
