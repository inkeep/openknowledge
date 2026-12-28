import { EditorState as CmEditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView as CodeMirrorView, type DecorationSet } from '@codemirror/view';
import { MarkdownManager, sharedExtensions, stripFrontmatter } from '@inkeep/openknowledge-core';
import { act, renderHook } from '@testing-library/react';
import { type Editor, getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState as PmEditorState, Selection as PmSelection } from '@tiptap/pm/state';
import type { EditorView as ProseMirrorView } from '@tiptap/pm/view';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import * as Y from 'yjs';
import { getCollector } from '../lib/perf/collector.ts';
import { registerEditor, unregisterEditor } from './active-editor.ts';
import { registerFullPageCmView, unregisterFullPageCmView } from './full-page-cm-views.ts';
import {
  buildSourceLandingNav,
  buildWysiwygLandingNav,
  captureModeSwitchAnchor,
  requestViewInSource,
  sourceTargetMetrics,
  startWysiwygLanding,
} from './mode-switch-landing.ts';
import { createApproxResolver } from './mode-switch-position-resolver.ts';
import { FLASH_DURATION_MS } from './plugins/flash-shared.ts';
import {
  flashSourceLanding,
  landingFlashField,
  landingFlashSource,
} from './plugins/landing-flash-source.ts';
import { __resetScrollRestoreCoordination } from './scroll-restore-coordination.ts';
import {
  clearPendingSourceNavigationsForTest,
  clearPendingWysiwygNavigationsForTest,
  peekPendingSourceNavigation,
  peekPendingWysiwygNavigation,
  rememberPendingSourceNavigation,
  type SelectionOffsetNavigation,
} from './source-editor-navigation.ts';
import { startSourceLanding } from './source-mode-landing.ts';
import { useEditorMode } from './use-editor-mode.ts';
import { VIEW_IN_SOURCE_EVENT, type ViewInSourceDetail } from './view-in-source-event.ts';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);
const resolver = createApproxResolver(md);

function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('expected a value, got null/undefined');
  return value;
}

function setup(markdown: string): { doc: PmNode; ydoc: Y.Doc; ytext: Y.Text; source: string } {
  const { body } = stripFrontmatter(markdown);
  const doc = schema.nodeFromJSON(md.parse(body));
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, markdown);
  return { doc, ydoc, ytext, source: markdown };
}

function pmPosOfBlock(doc: PmNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos + 1;
}

describe('captureModeSwitchAnchor', () => {
  beforeEach(() => {
    clearPendingSourceNavigationsForTest();
    clearPendingWysiwygNavigationsForTest();
  });

  function readingTheLastBlock(documentPath: string, ending = 'LF'): Y.Text {
    const { doc, ytext, source } = setup(
      ['# A', '', 'first', '', 'target para'].join(ending === 'CRLF' ? '\r\n' : '\n'),
    );
    const pane = buildScrollContainer();
    const editor = {
      editorView: {
        state: { doc },
        posAtCoords: () => ({ pos: pmPosOfBlock(doc, 2), inside: -1 }),
      },
    } as unknown as Editor;
    const state = CmEditorState.create({ doc: source });
    const sourceView = {
      state,
      posAtCoords: () => state.doc.toString().indexOf('target para'),
    } as unknown as CodeMirrorView;
    registerEditor(documentPath, editor);
    registerFullPageCmView(documentPath, sourceView, 'sourceEditor');
    onTestFinished(() => {
      unregisterEditor(documentPath, editor);
      unregisterFullPageCmView(documentPath, sourceView);
      pane.remove();
    });
    return ytext;
  }

  test.each([
    {
      ending: 'LF',
      from: 'wysiwyg',
      to: 'source',
      queued: peekPendingSourceNavigation,
      other: peekPendingWysiwygNavigation,
    },
    {
      ending: 'LF',
      from: 'source',
      to: 'wysiwyg',
      queued: peekPendingWysiwygNavigation,
      other: peekPendingSourceNavigation,
    },
    {
      ending: 'CRLF',
      from: 'source',
      to: 'wysiwyg',
      queued: peekPendingWysiwygNavigation,
      other: peekPendingSourceNavigation,
    },
  ] as const)(
    'leaving $from queues the block at the top of the pane for $to ($ending)',
    ({ from, to, queued, other, ending }) => {
      const ytext = readingTheLastBlock('doc-read', ending);

      captureModeSwitchAnchor({ from, to, documentPath: 'doc-read', ytext });

      expect(queued('doc-read')).toMatchObject({
        kind: 'selection-offset',
        anchor: { content: 'target para' },
      });
      expect(other('doc-read')).toBeNull();
    },
  );

  test('a jump to a problem that waits for the Markdown editor is not replaced by the switch', () => {
    const ytext = readingTheLastBlock('doc-raw');
    rememberPendingSourceNavigation('doc-raw', { kind: 'raw-mdx', detail: { offset: 5 } });

    captureModeSwitchAnchor({ from: 'wysiwyg', to: 'source', documentPath: 'doc-raw', ytext });

    expect(peekPendingSourceNavigation('doc-raw')?.kind).toBe('raw-mdx');
  });

  test('queues nothing while the editor being left is not mounted', () => {
    const { ytext } = setup('# A\n\nbody');
    captureModeSwitchAnchor({ from: 'wysiwyg', to: 'source', documentPath: 'doc-none', ytext });
    captureModeSwitchAnchor({ from: 'source', to: 'wysiwyg', documentPath: 'doc-none', ytext });
    expect(peekPendingSourceNavigation('doc-none')).toBeNull();
    expect(peekPendingWysiwygNavigation('doc-none')).toBeNull();
  });
});

describe('requestViewInSource', () => {
  beforeEach(() => {
    clearPendingSourceNavigationsForTest();
  });

  function fakeWysiwygEditor(doc: PmNode, caret: number): Editor {
    const view = { state: { doc, selection: { from: caret } } } as unknown as ProseMirrorView;
    return { editorView: view } as unknown as Editor;
  }

  test('banks a jump landing for the caret block and asks the pane to flip', () => {
    const { doc, ytext } = setup('# Title\n\nfirst\n\ntarget paragraph');
    const editor = fakeWysiwygEditor(doc, pmPosOfBlock(doc, 2) + 3);

    let flipped: string | null = null;
    const onFlip = (e: Event) => {
      flipped = (e as CustomEvent<ViewInSourceDetail>).detail.documentPath;
    };
    window.addEventListener(VIEW_IN_SOURCE_EVENT, onFlip);
    try {
      requestViewInSource({ editor, documentPath: 'doc-jump', ytext });
    } finally {
      window.removeEventListener(VIEW_IN_SOURCE_EVENT, onFlip);
    }

    const nav = peekPendingSourceNavigation('doc-jump');
    if (nav?.kind !== 'selection-offset') throw new Error('expected a selection-offset nav');
    expect(nav.intent).toBe('jump');
    expect(nav.anchor).toMatchObject({ blockIndex: 2, selectionInBlock: 3 });
    expect(flipped).toBe('doc-jump');
  });

  test('flips to source even for an empty-body doc', () => {
    const { doc, ytext } = setup('');
    const editor = fakeWysiwygEditor(doc, 0);

    let flipped = false;
    const onFlip = () => {
      flipped = true;
    };
    window.addEventListener(VIEW_IN_SOURCE_EVENT, onFlip);
    try {
      requestViewInSource({ editor, documentPath: 'doc-empty', ytext });
    } finally {
      window.removeEventListener(VIEW_IN_SOURCE_EVENT, onFlip);
    }

    expect(flipped).toBe(true);
    expect(peekPendingSourceNavigation('doc-empty')?.kind).toBe('selection-offset');
  });
});

const SETTLE_QUIET_MS = 150;
const ABANDON_WINDOW_MS = 2000;
const VIEWPORT_HEIGHT = 800;
const VIEWPORT_TOP = 10;
const SCROLL_HEIGHT = 6000;

function buildScrollContainer(): HTMLElement {
  const container = document.createElement('div');
  container.setAttribute('data-testid', 'editor-scroll-container');
  Object.defineProperty(container, 'clientHeight', {
    value: VIEWPORT_HEIGHT,
    configurable: true,
  });
  Object.defineProperty(container, 'scrollHeight', { value: SCROLL_HEIGHT, configurable: true });
  Object.defineProperty(container, 'scrollTop', { value: 0, writable: true, configurable: true });
  container.getBoundingClientRect = () =>
    ({ top: VIEWPORT_TOP, bottom: VIEWPORT_TOP + VIEWPORT_HEIGHT, left: 0, width: 600 }) as DOMRect;
  container.getClientRects = () =>
    [{ width: 600, height: VIEWPORT_HEIGHT } as DOMRect] as unknown as DOMRectList;
  document.body.appendChild(container);
  return container;
}

interface DrivenSourceView {
  view: CodeMirrorView;
  state: () => CmEditorState;
  setContentTop: (top: number) => void;
}

function drivenSourceView(
  markdown: string,
  container: HTMLElement,
  contentTop = 2000,
): DrivenSourceView {
  let state = CmEditorState.create({ doc: markdown, extensions: [landingFlashField] });
  let top = contentTop;
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
    coordsAtPos: () => {
      const drawnAt = VIEWPORT_TOP + top - container.scrollTop;
      return { top: drawnAt, bottom: drawnAt + 20 };
    },
    lineBlockAt: () => ({ top, height: 20 }),
    documentTop: 0,
    contentDOM: document.createElement('div'),
    focus: () => {},
  };
  return {
    view: view as unknown as CodeMirrorView,
    state: () => state,
    setContentTop: (next: number) => {
      top = next;
    },
  };
}

interface DrivenWysiwygView {
  editor: Editor;
  state: () => PmEditorState;
}

function drivenWysiwygView(
  doc: PmNode,
  container: HTMLElement,
  contentTop = 2000,
): DrivenWysiwygView {
  let state = PmEditorState.create({ doc });
  const el = document.createElement('div');
  el.getBoundingClientRect = () =>
    ({ top: VIEWPORT_TOP + contentTop - container.scrollTop, height: 40 }) as DOMRect;
  const view = {
    get state() {
      return state;
    },
    dispatch(tr: ReturnType<PmEditorState['tr']['setMeta']>) {
      state = state.apply(tr);
    },
    dom: document.createElement('div'),
    nodeDOM: () => el,
    domAtPos: () => ({ node: el, offset: 0 }),
  };
  return {
    editor: { editorView: view } as unknown as Editor,
    state: () => state,
  };
}

function registerWysiwygDoc(documentPath: string, doc: PmNode): Editor {
  const editor = { editorView: { state: { doc } } } as unknown as Editor;
  registerEditor(documentPath, editor);
  return editor;
}

function cmFlashRanges(set: DecorationSet): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  const cursor = set.iter();
  while (cursor.value) {
    out.push({ from: cursor.from, to: cursor.to });
    cursor.next();
  }
  return out;
}

function markNamed(name: string): { properties?: Record<string, unknown> } | undefined {
  return getCollector()
    ?.marks.toArray()
    .find((m) => m.name === name);
}

describe('startSourceLanding', () => {
  const DOC = 'landing-source-doc';
  let container: HTMLElement;
  let registered: Editor | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    getCollector()?.reset();
    __resetScrollRestoreCoordination();
    clearPendingSourceNavigationsForTest();
    container = buildScrollContainer();
  });

  afterEach(() => {
    if (registered) unregisterEditor(DOC, registered);
    registered = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    container.remove();
  });

  function jumpToLastBlock(markdown: string): {
    nav: SelectionOffsetNavigation;
    ydoc: Y.Doc;
    lastBlockStart: number;
  } {
    const { doc, ydoc, ytext } = setup(markdown);
    registered = registerWysiwygDoc(DOC, doc);
    const lastIndex = doc.childCount - 1;
    const nav = present(
      buildSourceLandingNav(doc, pmPosOfBlock(doc, lastIndex), ytext, resolver, 'jump'),
    );
    return { nav, ydoc, lastBlockStart: markdown.lastIndexOf('\n\n') + 2 };
  }

  test('a landed jump puts the caret in the block and lights it up, from the landing on', () => {
    const md = '# Title\n\nfirst para\n\ntarget para';
    const { nav, ydoc, lastBlockStart } = jumpToLastBlock(md);
    const source = drivenSourceView(md, container);
    const lit = () => cmFlashRanges(source.state().field(landingFlashField));

    startSourceLanding({ view: source.view, documentPath: DOC, navigation: nav, ydoc });
    expect(lit()).toEqual([]);

    vi.advanceTimersByTime(SETTLE_QUIET_MS);
    expect(lit()).toEqual([{ from: lastBlockStart, to: md.length }]);
    expect(source.state().selection.main.head).toBe(lastBlockStart);

    vi.advanceTimersByTime(FLASH_DURATION_MS - 1);
    expect(lit()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(lit()).toEqual([]);
  });

  test.each([
    { page: 'the start of an item', ending: '\n', from: 'München' },
    { page: 'the end of the item before it', ending: '\n', from: 'end of Berlin' },
    { page: 'the start of an item with Windows line endings', ending: '\r\n', from: 'München' },
  ])(
    'words selected in a list from $page are the only ones lit, with the caret before them',
    ({ ending, from }) => {
      const intro = Array.from({ length: 40 }, (_, at) => `intro ${at}\n\n`).join('');
      const shown = `${intro}- Berlin\n- München\n- Rome`;
      const { doc, ydoc, ytext } = setup(shown.replaceAll('\n', ending));
      const starts = new Map<string, number>();
      doc.descendants((node, pos) => {
        if (node.isText) starts.set(node.text ?? '', pos);
      });
      const munich = present(starts.get('München'));
      const endOfBerlin = present(starts.get('Berlin')) + 'Berlin'.length;
      const selection = {
        from: from === 'München' ? munich : endOfBerlin,
        to: munich + 'München'.length,
      };
      registered = { editorView: { state: { doc, selection } } } as unknown as Editor;
      registerEditor(DOC, registered);
      requestViewInSource({ editor: registered, documentPath: DOC, ytext });
      const navigation = peekPendingSourceNavigation(DOC);
      if (navigation?.kind !== 'selection-offset') throw new Error('expected a queued landing');
      const source = drivenSourceView(shown, container);

      startSourceLanding({ view: source.view, documentPath: DOC, navigation, ydoc });
      vi.advanceTimersByTime(SETTLE_QUIET_MS);

      const start = shown.indexOf('München');
      expect(cmFlashRanges(source.state().field(landingFlashField))).toEqual([
        { from: start, to: start + 'München'.length },
      ]);
      expect(source.state().selection.main.head).toBe(start);
    },
  );

  test('View in source reaches the first words after a list of wiki links', () => {
    const markdown = '- [[North]]\n- [[South]]\n- Next stop';
    const { doc, ydoc, ytext } = setup(markdown);
    registered = registerWysiwygDoc(DOC, doc);
    let start = -1;
    doc.descendants((node, pos) => {
      if (node.text === 'Next stop') start = pos;
    });
    const navigation = present(buildSourceLandingNav(doc, start, ytext, resolver, 'jump'));
    const source = drivenSourceView(markdown, container);

    startSourceLanding({ view: source.view, documentPath: DOC, navigation, ydoc });

    const caret = source.state().selection.main.head;
    expect(source.state().doc.lineAt(caret).text).toBe('- Next stop');
  });

  test('View in source keeps the caret at the very end of a page without a last line end', () => {
    const markdown = '# Title\n\n- First\n- Second';
    const { doc, ydoc, ytext } = setup(markdown);
    const end = PmSelection.atEnd(doc).from;
    const selection = { from: end, to: end };
    registered = { editorView: { state: { doc, selection } } } as unknown as Editor;
    registerEditor(DOC, registered);
    requestViewInSource({ editor: registered, documentPath: DOC, ytext });
    const navigation = peekPendingSourceNavigation(DOC);
    if (navigation?.kind !== 'selection-offset') throw new Error('expected a queued landing');
    const source = drivenSourceView(markdown, container);

    startSourceLanding({ view: source.view, documentPath: DOC, navigation, ydoc });

    expect(source.state().selection.main.head).toBe(markdown.length);
  });

  test('a plain toggle lands without flashing and without touching the selection', () => {
    const md = '# Title\n\nfirst para\n\ntarget para';
    const { doc, ydoc, ytext } = setup(md);
    registered = registerWysiwygDoc(DOC, doc);
    const nav = present(buildSourceLandingNav(doc, pmPosOfBlock(doc, 2), ytext, resolver));
    const source = drivenSourceView(md, container);

    startSourceLanding({ view: source.view, documentPath: DOC, navigation: nav, ydoc });
    vi.advanceTimersByTime(SETTLE_QUIET_MS);

    expect(container.scrollTop).toBe(2000);
    expect(source.state().field(landingFlashField).size).toBe(0);
    expect(source.state().selection.main.head).toBe(0);
  });

  test('a jump that abandons never flashes', () => {
    const md = '# Title\n\nfirst para\n\ntarget para';
    const { nav, ydoc } = jumpToLastBlock(md);
    const source = drivenSourceView(md, container);

    startSourceLanding({ view: source.view, documentPath: DOC, navigation: nav, ydoc });

    for (let elapsed = 0; elapsed < ABANDON_WINDOW_MS; elapsed += 100) {
      source.setContentTop(elapsed % 200 === 0 ? 4000 : 2000);
      container.dispatchEvent(new Event('contentvisibilityautostatechange'));
      vi.advanceTimersByTime(100);
    }

    expect(markNamed('ok/landing/abandoned')).toBeDefined();
    expect(markNamed('ok/landing/land')).toBeUndefined();
    expect(source.state().field(landingFlashField).size).toBe(0);
  });

  test('a jump graded clamped lands but suppresses the flash', () => {
    const md = '# Title\n\nfirst para\n\ntarget para';
    const { doc, ydoc, ytext } = setup(md);
    const nav = present(buildSourceLandingNav(doc, pmPosOfBlock(doc, 2), ytext, resolver, 'jump'));

    const start = md.indexOf('target para');
    ydoc.transact(() => ytext.delete(start, ytext.length - start));
    const shrunk = ytext.toString();
    registered = registerWysiwygDoc(DOC, setup(shrunk).doc);
    const source = drivenSourceView(shrunk, container);

    startSourceLanding({ view: source.view, documentPath: DOC, navigation: nav, ydoc });
    vi.advanceTimersByTime(SETTLE_QUIET_MS);

    expect(container.scrollTop).toBeGreaterThan(0);
    expect(source.state().field(landingFlashField).size).toBe(0);
  });

  test('does nothing when no WYSIWYG doc is mounted to grade against', () => {
    const md = '# Title\n\ntarget para';
    const { doc, ydoc, ytext } = setup(md);
    const nav = present(buildSourceLandingNav(doc, pmPosOfBlock(doc, 1), ytext, resolver, 'jump'));
    const source = drivenSourceView(md, container);

    expect(
      startSourceLanding({ view: source.view, documentPath: DOC, navigation: nav, ydoc }),
    ).toBeNull();
    vi.advanceTimersByTime(SETTLE_QUIET_MS);
    expect(container.scrollTop).toBe(0);
    expect(source.state().field(landingFlashField).size).toBe(0);
  });
});

describe('startWysiwygLanding', () => {
  const DOC = 'landing-wysiwyg-doc';
  let container: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    getCollector()?.reset();
    __resetScrollRestoreCoordination();
    clearPendingWysiwygNavigationsForTest();
    container = buildScrollContainer();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    container.remove();
  });

  test('lands the block at the top of the pane that shows, not of a hidden one, and leaves the selection alone', () => {
    const hidden = buildScrollContainer();
    hidden.getClientRects = () => [] as unknown as DOMRectList;
    container.before(hidden);
    onTestFinished(() => hidden.remove());
    const md = '# Title\n\nfirst para\n\ntarget para';
    const { doc, ydoc, ytext, source } = setup(md);
    const nav = present(
      buildWysiwygLandingNav(source, source.indexOf('target para'), ytext, resolver, doc),
    );
    const wysiwyg = drivenWysiwygView(doc, container);
    const selectionBefore = wysiwyg.state().selection;

    startWysiwygLanding({ editor: wysiwyg.editor, documentPath: DOC, navigation: nav, ydoc });
    vi.advanceTimersByTime(SETTLE_QUIET_MS);

    expect(container.scrollTop).toBe(2000);
    expect(hidden.scrollTop).toBe(0);
    expect(wysiwyg.state().selection.eq(selectionBefore)).toBe(true);
  });
});

test('a line far below is measured where it turns out to be drawn, and a place past the end as the end', async () => {
  const pane = document.body.appendChild(document.createElement('div'));
  Object.assign(pane.style, { position: 'fixed', top: '40px', height: '200px', width: '400px' });
  pane.style.overflow = 'auto';
  const view = new CodeMirrorView({
    state: CmEditorState.create({
      doc: Array.from({ length: 500 }, (_, index) => `Line ${index}`).join('\n'),
    }),
    parent: pane,
  });
  onTestFinished(() => {
    view.destroy();
    pane.remove();
  });
  const line = view.state.doc.line(400);
  pane.scrollTop = 300;
  expect(view.coordsAtPos(line.from)).toBeNull();

  pane.scrollTop = present(sourceTargetMetrics(view, pane, line.from)).top;
  await expect.poll(() => view.coordsAtPos(line.from)).not.toBeNull();

  const off = present(view.coordsAtPos(line.from)).top - pane.getBoundingClientRect().top;
  expect(Math.abs(off)).toBeLessThan(view.defaultLineHeight / 2);
  expect(sourceTargetMetrics(view, pane, view.state.doc.length + 9_999)).toEqual(
    sourceTargetMetrics(view, pane, view.state.doc.length),
  );
});

function litView() {
  const view = new CodeMirrorView({
    state: CmEditorState.create({
      doc: 'alpha\nbeta\ngamma',
      selection: { anchor: 3 },
      extensions: [landingFlashSource()],
    }),
    parent: document.body,
  });
  onTestFinished(() => view.destroy());
  return view;
}

function litWords(view: CodeMirrorView): (string | null)[] {
  return [...view.dom.querySelectorAll('.ok-landing-flash')].map(({ textContent }) => textContent);
}

test('the landed words light up, move with an edit above them, and go dark when their time is up', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const view = litView();

  flashSourceLanding(view, 0, 5, 'exact');
  flashSourceLanding(view, 6, 10, 'exact');
  expect(litWords(view)).toEqual(['beta']);
  expect(view.state.selection.main).toMatchObject({ anchor: 3, head: 3 });

  view.dispatch({ changes: { from: 0, insert: 'XX' } });
  expect(litWords(view)).toEqual(['beta']);

  vi.advanceTimersByTime(FLASH_DURATION_MS - 1);
  expect(litWords(view)).toEqual(['beta']);
  vi.advanceTimersByTime(1);
  expect(litWords(view)).toEqual([]);
});

test('the light on the landed words moves, and stands still for a reader who asked for less motion', async () => {
  const view = litView();
  flashSourceLanding(view, 0, 5, 'exact');
  const lit = present(view.dom.querySelector('.ok-landing-flash'));
  const motion = () => getComputedStyle(lit).animationName;
  expect(motion()).not.toBe('none');

  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });

  await expect.poll(motion).toBe('none');
  expect(getComputedStyle(lit).boxShadow).not.toBe('none');
});

test.each([
  { grade: 'exact', to: 9999, shows: ['gamma'] },
  { grade: 'same-type-ordinal', to: 16, shows: ['gamma'] },
  { grade: 'ordinal', to: 16, shows: [] },
  { grade: 'clamped', to: 16, shows: [] },
] as const)('a landing graded $grade up to $to lights $shows', ({ grade, to, shows }) => {
  const view = litView();

  flashSourceLanding(view, 11, to, grade);

  expect(litWords(view)).toEqual(shows);
});

test('a mode chosen after mount is read back when the editor pane mounts again', () => {
  const forget = () => {
    localStorage.removeItem('ok-editor-mode-v1');
    delete window.__OK_EDITOR_MODE__;
  };
  forget();
  onTestFinished(forget);
  localStorage.setItem('ok-editor-mode-v1', 'source');
  window.__OK_EDITOR_MODE__ = 'wysiwyg';
  const first = renderHook(() => useEditorMode());
  expect(first.result.current[0]).toBe('wysiwyg');

  localStorage.removeItem('ok-editor-mode-v1');
  act(() => first.result.current[1]('source'));
  expect(first.result.current[0]).toBe('source');
  expect(window.__OK_EDITOR_MODE__).toBe('source');
  expect(localStorage.getItem('ok-editor-mode-v1')).toBe('source');

  first.unmount();

  const second = renderHook(() => useEditorMode());
  expect(second.result.current[0]).toBe('source');
  second.unmount();

  delete window.__OK_EDITOR_MODE__;
  expect(renderHook(() => useEditorMode()).result.current[0]).toBe('source');
});
