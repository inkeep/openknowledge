import { Compartment } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { type Editor, getSchema } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import {
  AllSelection,
  EditorState,
  NodeSelection,
  type Selection,
  TextSelection,
} from '@tiptap/pm/state';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { getCollector } from '../lib/perf/collector';
import {
  __peekCm,
  __resetCacheForTests,
  __resetRenameSnapshotStore,
  captureRenameSnapshots,
  clearRenameSnapshot,
  evictCmEditor,
  evictTiptapEditor,
  evictTiptapView,
  MAX_CACHE,
  mountCmEditor,
  mountTiptapEditor,
  parkCmEditor,
  parkTiptapEditor,
  peekRenameSnapshot,
  peekTiptap,
  setActivityMountList,
  storeRenameSnapshot,
  subscribePoolEviction,
} from './editor-cache';
import type { EditorTeardownCause } from './editor-teardown';
import { sharedExtensions } from './extensions/shared';
import { getMarkdownSourceViewForDoc, registerFullPageCmView } from './full-page-cm-views';
import {
  __resetMountPromiseCache,
  mountPromiseHasResolved,
  mountTiptapEditorPromise,
} from './mount-promise';
import { MAX_POOL } from './provider-pool';
import {
  __resetScrollRestoreCoordination,
  acquireScrollRestoreSuppression,
  getDocScrollState,
  rememberDocScrollState,
} from './scroll-restore-coordination';

vi.mock('./utils/page-serializer', () => ({
  pageHtml: (editor: { getHTML(): string }) => editor.getHTML(),
}));

class FakeNode {
  parentElement: FakeNode | null = null;
  scrollTop = 0;
  testId = '';
  readonly children: FakeNode[] = [];
  readonly style = {};
  setAttribute() {}
  checkVisibility(): boolean {
    return true;
  }
  getClientRects(): readonly object[] {
    return [{}];
  }
  contains(node: unknown): boolean {
    return node === this || this.children.some((child) => child.contains(node));
  }
  closest(selector: string): FakeNode | null {
    if (selector === `[data-testid="${this.testId}"]`) return this;
    return this.parentElement?.closest(selector) ?? null;
  }
  appendChild(child: FakeNode): FakeNode {
    child.parentElement?.removeChild(child);
    this.children.push(child);
    child.parentElement = this;
    return child;
  }
  removeChild(child: FakeNode): FakeNode {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentElement = null;
    return child;
  }
}

const inDom = (node: FakeNode) => node as unknown as HTMLElement;

const screen = { focused: null as FakeNode | null };

const connections = vi.hoisted(() => ({
  attached: new Map<object, string[]>(),
  refused: new Set<object>(),
}));

vi.mock('@/lib/collaboration-session', async (importOriginal) => {
  const note = (provider: object, change: string) => {
    if (connections.refused.has(provider)) throw new Error('no session owns this connection');
    connections.attached.set(provider, [...(connections.attached.get(provider) ?? []), change]);
  };
  return {
    ...(await importOriginal<typeof import('@/lib/collaboration-session')>()),
    collaborationSessionFor: () => ({
      attach: (provider: object) => note(provider, 'joined'),
      detach: (provider: object) => note(provider, 'left'),
    }),
  };
});

function openConnection() {
  const document = new Y.Doc();
  const destroy = vi.fn();
  const provider = { document, destroy } as unknown as HocuspocusProvider;
  return {
    provider,
    document,
    source: document.getText('source'),
    destroy,
    changes: () => connections.attached.get(provider) ?? [],
  };
}

type Kind = 'visual' | 'source';
type Size = { viewCount: number; bytes: number };

function openPage(kind: Kind, documentPath: string) {
  const dom = new FakeNode();
  const connection = openConnection();
  const { provider, document: ydoc, source: ytext } = connection;
  const destroy = vi.fn();
  const focus = vi.fn();
  const history = { clear: vi.fn(), destroy: vi.fn() };
  const editor = {
    editorView: { dom, scrollDOM: dom },
    commands: { focus },
    isDestroyed: false,
    mount: (target: FakeNode) => target.appendChild(dom),
    destroy,
  } as unknown as Editor;
  const view = { dom, scrollDOM: dom, focus, destroy } as unknown as EditorView;
  const built = {
    source: {
      view,
      provider,
      ydoc,
      ytext,
      themeCompartment: new Compartment(),
      wordWrapCompartment: new Compartment(),
      placeholderCompartment: new Compartment(),
      undoManager: history as unknown as Y.UndoManager,
    },
    visual: { editor, provider, ydoc, ytext },
  };
  const builds = vi.fn();
  const build = (container: HTMLElement) => {
    builds();
    (container as unknown as FakeNode).appendChild(dom);
  };
  const show = (container = new FakeNode(), sizeStats?: Size) => {
    const mount = {
      documentPath,
      container: inDom(container),
      ...(sizeStats === undefined ? {} : { sizeStats }),
    };
    return kind === 'visual'
      ? mountTiptapEditor({
          ...mount,
          factory: (target) => {
            build(target);
            return built.visual;
          },
        })
      : mountCmEditor({
          ...mount,
          factory: (target) => {
            build(target);
            return built.source;
          },
        });
  };
  const hide = (entry: ReturnType<typeof show>) =>
    'editor' in entry ? parkTiptapEditor(entry) : parkCmEditor(entry);
  return {
    documentPath,
    dom,
    connection,
    editor,
    view,
    built: built[kind],
    builds,
    destroy,
    focus,
    history,
    show,
    hide,
    close: () =>
      kind === 'visual' ? evictTiptapEditor(documentPath, 'closed') : evictCmEditor(documentPath),
    cached: () => (kind === 'visual' ? peekTiptap(documentPath) : __peekCm(documentPath)),
  };
}

beforeEach(() => {
  __resetCacheForTests();
  __resetMountPromiseCache();
  __resetRenameSnapshotStore();
  __resetScrollRestoreCoordination();
  connections.attached.clear();
  connections.refused.clear();
  screen.focused = null;
  vi.stubGlobal('document', {
    createElement: () => new FakeNode(),
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
    get activeElement() {
      return screen.focused;
    },
  });
});

afterEach(() => {
  __resetCacheForTests();
  __resetMountPromiseCache();
  vi.unstubAllGlobals();
});

test('no more editors are kept than connections, so every kept editor has a live page', () => {
  expect(MAX_CACHE).toBeLessThanOrEqual(MAX_POOL);
});

describe.each(['visual', 'source'] as const)('the %s editor of a page', (kind) => {
  test('is built once, and is the same one each time the page is shown again', () => {
    const page = openPage(kind, 'page');
    const first = new FakeNode();
    const entry = page.show(first);
    expect(entry).toMatchObject({ activeMountKey: 'page' });
    for (const [part, value] of Object.entries(page.built))
      expect(Reflect.get(entry, part), part).toBe(value);

    const second = new FakeNode();
    expect(page.show(second)).toBe(entry);
    expect(first.children).toEqual([]);
    expect(second.children).toEqual([page.dom]);

    for (let times = 0; times < 2; times++) {
      const shownIn = page.dom.parentElement;
      page.hide(entry);
      expect(shownIn?.children).toEqual([]);
      expect(entry.activeMountKey).toBeNull();
      expect(page.cached()).toBe(entry);

      const container = new FakeNode();
      expect(page.show(container)).toBe(entry);
      expect(container.children).toEqual([page.dom]);
      expect(entry.activeMountKey).toBe('page');
    }
    expect(page.builds).toHaveBeenCalledTimes(1);
    expect(page.destroy).not.toHaveBeenCalled();
  });

  test('comes back where it was scrolled, except while a jump to a place in it is landing', () => {
    const page = openPage(kind, 'page');
    const entry = page.show();
    const scrolledTo = () => {
      page.dom.scrollTop = 1234;
      page.hide(entry);
      const container = new FakeNode();
      page.show(container);
      return container.scrollTop;
    };
    expect(scrolledTo()).toBe(1234);

    const landing = acquireScrollRestoreSuppression('page', 'landing');
    expect(scrolledTo()).toBe(0);
    landing.release();
    expect(scrolledTo()).toBe(1234);

    acquireScrollRestoreSuppression('page', 'navigation');
    expect(scrolledTo()).toBe(1234);
  });

  test('takes focus back only when it had it as the page was hidden', () => {
    const page = openPage(kind, 'page');
    const entry = page.show();

    screen.focused = new FakeNode();
    page.hide(entry);
    page.show();
    expect(page.focus).not.toHaveBeenCalled();

    screen.focused = page.dom.appendChild(new FakeNode());
    page.hide(entry);
    page.show();
    expect(page.focus).toHaveBeenCalledTimes(1);
  });

  test('waits in a hidden place of its own while other pages are shown', () => {
    const page = openPage(kind, 'page');
    const other = openPage(kind, 'other');
    const [entry, otherEntry] = [page.show(), other.show()];
    page.hide(entry);
    other.hide(otherEntry);

    const place = page.dom.parentElement;
    expect(place?.children).toEqual([page.dom]);
    expect(place?.style).toMatchObject({ display: 'none' });
    expect(other.dom.parentElement?.children).toEqual([other.dom]);
    expect(entry.parkingNode).toBe(place);

    page.show();
    page.hide(entry);
    expect(page.dom.parentElement).toBe(place);
  });

  test('goes with its connection and its page when the page is closed, once', () => {
    const page = openPage(kind, 'page');
    page.show();
    registerFullPageCmView('page', page.view, 'sourceEditor');

    expect(page.close()).toBe(true);
    expect(page.cached()).toBeUndefined();
    expect(page.close()).toBe(false);

    expect(page.destroy).toHaveBeenCalledTimes(1);
    expect(page.connection.destroy).toHaveBeenCalledTimes(1);
    expect(page.connection.document.isDestroyed).toBe(true);
    if (kind === 'source') expect(getMarkdownSourceViewForDoc('page')).toBeNull();
  });

  test('is given up past the limit, the one shown longest ago first', () => {
    const pages = Array.from({ length: MAX_CACHE }, (_, index) => openPage(kind, `page-${index}`));
    for (const page of pages) page.show();
    pages[0]?.show();

    const next = openPage(kind, 'next');
    next.show();

    expect(next.cached()).toBeDefined();
    expect(pages.filter((page) => page.cached() === undefined)).toEqual([pages[1]]);
    expect(pages.filter((page) => page.destroy.mock.calls.length > 0)).toEqual([pages[1]]);
  });

  test('is not given up while its page is on screen, unless every page is', () => {
    const pages = Array.from({ length: MAX_CACHE }, (_, index) => openPage(kind, `page-${index}`));
    for (const page of pages) page.show();
    setActivityMountList(['page-0']);
    openPage(kind, 'next').show();
    expect(pages.filter((page) => page.cached() === undefined)).toEqual([pages[1]]);

    setActivityMountList([...pages.map((page) => page.documentPath), 'next']);
    openPage(kind, 'one-more').show();
    expect(pages.filter((page) => page.cached() === undefined)).toEqual(pages.slice(0, 2));
  });

  test.each<[string, Size | undefined, boolean]>([
    ['of no known size', undefined, true],
    ['just within both limits', { viewCount: 49, bytes: 8_000_000 }, true],
    ['with no embedded views', { viewCount: 0, bytes: 100 }, true],
    ['with 50 embedded views', { viewCount: 50, bytes: 1 }, false],
    ['of over 8 MB', { viewCount: 0, bytes: 8_000_001 }, false],
  ])('for a page %s is kept or not: %s, %s', (_, size, keeps) => {
    const page = openPage(kind, 'page');
    const entry = page.show(new FakeNode(), size);

    expect(page.cached()).toBe(keeps ? entry : undefined);

    page.hide(entry);
    expect(page.destroy).toHaveBeenCalledTimes(keeps ? 0 : 1);
    expect(entry.activeMountKey).toBeNull();
    expect(page.connection.destroy).not.toHaveBeenCalled();
  });

  test('is timed when it is built and when it comes back, in the order the measurements read', () => {
    const collector = getCollector() ?? expect.unreachable('the collector is on in tests');
    const recorded = (act: () => void) => {
      const before = collector.marks.toArray().length;
      act();
      return collector.marks.toArray().slice(before);
    };
    const page = openPage(kind, 'page');
    const small = { viewCount: 5, bytes: 8_000 };

    const cold = recorded(() => page.show(new FakeNode(), small));
    expect(cold.map(({ name }) => name)).toEqual(['ok/cache/miss', 'ok/cold/editor-mount-stats']);
    expect(cold[1]?.properties).toMatchObject({
      ...small,
      kind: { visual: 'tiptap', source: 'cm' }[kind],
      cacheHit: false,
    });

    const warm = recorded(() => page.show(new FakeNode(), small));
    expect(warm.map(({ name }) => name)).toEqual([
      'ok/cache/reparent-start',
      'ok/cache/reparent-end',
      'ok/cache/hit',
      'ok/cold/editor-mount-stats',
    ]);
    expect(warm[3]?.properties).toMatchObject({ cacheHit: true });

    const large = recorded(() =>
      openPage(kind, 'large').show(new FakeNode(), { viewCount: 50, bytes: 1 }),
    );
    expect(large).toEqual([
      expect.objectContaining({
        name: 'ok/cache/miss',
        properties: expect.objectContaining({ reason: 'size-gate' }),
      }),
    ]);
  });
});

describe('the undo history of an editor that is destroyed', () => {
  const large = { viewCount: 50, bytes: 1 };

  test.each<[string, (page: ReturnType<typeof openPage>) => void]>([
    ['cleanly', () => {}],
    [
      'with an error',
      ({ destroy }) => {
        destroy.mockImplementation(() => {
          throw new Error('destroying failed');
        });
      },
    ],
    [
      'and cannot be read afterwards',
      ({ destroy, editor }) => {
        destroy.mockImplementation(() => {
          Object.defineProperty(editor, 'state', {
            get() {
              throw new Error('the view is gone');
            },
          });
        });
      },
    ],
  ])('%s is let go, in both editors, on closing a page and on hiding a large one', (_, prepare) => {
    for (const kind of ['visual', 'source'] as const)
      for (const leaves of ['closed', 'large and hidden'] as const) {
        const page = openPage(kind, `${kind} ${leaves}`);
        const visualHistory = { restore: () => page.connection.document };
        Object.defineProperty(page.editor, 'state', {
          value: { [Reflect.get(yUndoPluginKey, 'key')]: { undoManager: visualHistory } },
          configurable: true,
        });
        prepare(page);
        const entry = page.show(new FakeNode(), leaves === 'closed' ? undefined : large);

        if (leaves === 'closed') page.close();
        else page.hide(entry);

        expect(page.destroy).toHaveBeenCalledTimes(1);
        expect(page.cached()).toBeUndefined();
        expect(page.connection.destroy).toHaveBeenCalledTimes(leaves === 'closed' ? 1 : 0);
        if (kind === 'visual') {
          expect(visualHistory.restore).toBeUndefined();
          continue;
        }
        expect(page.history.clear).toHaveBeenCalledBefore(page.history.destroy);
        expect(page.history.destroy).toHaveBeenCalledTimes(1);
        expect(entry).toMatchObject({ undoManager: undefined });
      }
  });

  test('that was only hidden stays, and one that cannot be read does not stop the page from closing', () => {
    const hidden = openPage('source', 'hidden');
    const entry = hidden.show();
    hidden.hide(entry);
    expect(hidden.history.clear).not.toHaveBeenCalled();
    expect(entry).toMatchObject({ undoManager: hidden.history });

    const unreadable = openPage('visual', 'unreadable');
    Object.defineProperty(unreadable.editor, 'state', {
      get() {
        throw new Error('the view is gone');
      },
    });
    unreadable.hide(unreadable.show(new FakeNode(), large));
    expect(unreadable.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('the connection of a page', () => {
  function listPool(entries: Record<string, HocuspocusProvider> = {}) {
    let evict: ((documentPath: string, cause: EditorTeardownCause) => void) | undefined;
    const stop = subscribePoolEviction({
      entries: new Map(Object.entries(entries).map(([path, provider]) => [path, { provider }])),
      onEvict: (listener) => {
        evict = listener;
        return () => {
          evict = undefined;
        };
      },
    });
    onTestFinished(stop);
    return { stop, evict: (documentPath: string) => evict?.(documentPath, 'closed') };
  }

  test.each(['visual', 'source', 'neither'] as const)(
    'with %s editor cached joins as the page is shown, stays while it is, and leaves as it goes',
    (kind) => {
      const page = openPage(kind === 'neither' ? 'visual' : kind, 'page');
      if (kind === 'neither') listPool({ page: page.connection.provider });
      else page.show();
      const other = openPage('visual', 'other');
      other.show();
      const { changes } = page.connection;

      setActivityMountList(['page', 'not open anywhere']);
      setActivityMountList(['page']);
      expect(changes()).toEqual(['joined']);

      setActivityMountList(['other']);
      expect(changes()).toEqual(['joined', 'left']);
      expect(other.connection.changes()).toEqual(['joined']);
    },
  );

  test('that no session owns does not keep the next page from joining', () => {
    const [refused, page] = [openPage('visual', 'refused'), openPage('visual', 'page')];
    refused.show();
    page.show();
    connections.refused.add(refused.connection.provider);

    setActivityMountList(['refused', 'page']);

    expect(page.connection.changes()).toEqual(['joined']);
  });

  test('is left alone once the pool that listed it is gone', () => {
    const { provider, changes } = openConnection();
    const { stop } = listPool({ page: provider });
    setActivityMountList(['page']);

    stop();
    setActivityMountList([]);

    expect(changes()).toEqual(['joined']);
  });

  test('takes both editors of its page with it when the pool gives it up', () => {
    const pool = listPool();
    const [visual, source] = [openPage('visual', 'page'), openPage('source', 'page')];
    visual.show();
    source.show();

    pool.evict('never opened');
    expect([visual.cached(), source.cached()]).not.toContain(undefined);
    pool.evict('page');

    for (const page of [visual, source]) {
      expect(page.cached()).toBeUndefined();
      expect(page.destroy).toHaveBeenCalledTimes(1);
    }
  });
});

describe('a visual editor that mounts in steps', () => {
  const mountInSteps = (page: ReturnType<typeof openPage>, construct = vi.fn()) =>
    mountTiptapEditorPromise({
      documentPath: page.documentPath,
      mountId: 'mount',
      provider: page.connection.provider,
      construct: () => {
        construct();
        return {
          editor: page.editor,
          ydoc: page.connection.document,
          ytext: page.connection.source,
          provider: page.connection.provider,
        };
      },
    });

  test('is not mounted again after its page was hidden, however often', async () => {
    const page = openPage('visual', 'page');
    const mounting = mountInSteps(page);
    const entry = await mounting;

    page.hide(entry);
    page.hide(entry);

    expect(entry.activeMountKey).toBeNull();
    expect(mountInSteps(page)).toBe(mounting);
    expect(page.destroy).not.toHaveBeenCalled();
  });

  test('is mounted afresh after its page was closed', async () => {
    const page = openPage('visual', 'page');
    await mountInSteps(page);

    page.close();
    expect(mountPromiseHasResolved('page')).toBe(false);

    const construct = vi.fn();
    await mountInSteps(openPage('visual', 'page'), construct);
    expect(construct).toHaveBeenCalledTimes(1);
  });

  test('gives up a mount still under way when a large page is hidden, without an error', async () => {
    const page = openPage('visual', 'page');
    const entry = page.show(new FakeNode(), { viewCount: 50, bytes: 1 });
    const failed = vi.fn();
    const construct = vi.fn();
    mountInSteps(openPage('visual', 'page'), construct).then(failed, failed);

    page.hide(entry);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(page.destroy).toHaveBeenCalledTimes(1);
    expect(construct).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });

  test.each([
    ['closed', evictTiptapEditor],
    ['switched to its source', evictTiptapView],
  ])(
    'lets go of an editor built but not yet mounted when its page is %s, and keeps the page itself',
    async (_, leave) => {
      const page = openPage('visual', 'page');
      const paused = Promise.withResolvers<void>();
      const yields = vi.spyOn(scheduler, 'yield');
      onTestFinished(() => yields.mockRestore());
      yields.mockResolvedValueOnce(undefined).mockReturnValueOnce(paused.promise);
      const settled = vi.fn();
      const construct = vi.fn();
      mountInSteps(page, construct).then(settled, settled);
      await vi.waitFor(() => expect(construct).toHaveBeenCalledTimes(1));

      expect(leave('page', 'closed')).toBe(false);
      paused.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(page.destroy).toHaveBeenCalledTimes(1);
      expect(page.dom.parentElement).toBeNull();
      expect(settled).not.toHaveBeenCalled();
      expect(page.cached()).toBeUndefined();
      expect(page.connection.destroy).not.toHaveBeenCalled();
      expect(page.connection.document.isDestroyed).toBe(false);
    },
  );
});

const PAGE_SCHEMA = getSchema(sharedExtensions);

describe('what a renamed page shows until its editor is ready', () => {
  function openWritten(documentPath: string, text = 'written') {
    const page = openPage('visual', documentPath);
    page.connection.source.insert(0, text);
    const document = PAGE_SCHEMA.node('doc', null, [
      PAGE_SCHEMA.node('paragraph', null, [PAGE_SCHEMA.text('some words')]),
      PAGE_SCHEMA.node('paragraph', null, [PAGE_SCHEMA.text('and a block after them')]),
    ]);
    const select = (selection: Selection) =>
      Object.assign(page.editor, { state: EditorState.create({ doc: document, selection }) });
    select(new AllSelection(document));
    Object.assign(page.editor, { getHTML: () => `<p>${documentPath} as it was</p>` });
    page.show();
    return { ...page, document, select };
  }

  test('is its text as it was, under its new name only', () => {
    openWritten('a');
    openWritten('b');

    captureRenameSnapshots([
      { fromPath: 'a', toPath: 'new-a' },
      { fromPath: 'b', toPath: 'new-b' },
      { fromPath: 'never opened', toPath: 'new-c' },
    ]);

    const snapshot = peekRenameSnapshot('new-a');
    expect(snapshot).toMatchObject({ html: '<p>a as it was</p>', scrollTop: 0 });
    expect(peekRenameSnapshot('new-a')).toBe(snapshot);
    expect(peekRenameSnapshot('new-b')?.html).toBe('<p>b as it was</p>');
    for (const name of ['a', 'b', 'new-c']) expect(peekRenameSnapshot(name)).toBeNull();
  });

  test('is no picture of an editor that is not on screen, and the page keeps its selection', () => {
    const { dom, document, select } = openWritten('unseen');
    select(TextSelection.create(document, 2, 5));
    vi.spyOn(dom, 'checkVisibility').mockReturnValue(false);

    captureRenameSnapshots([{ fromPath: 'unseen', toPath: 'renamed' }]);

    expect(peekRenameSnapshot('renamed')).toMatchObject({
      html: null,
      selection: { type: 'text', anchor: 2, head: 5 },
    });
  });

  test('keeps how far down each page was itself, not the page on screen', () => {
    for (const [name, scrollTop] of [
      ['on screen', 900],
      ['in the background', 0],
    ] as const) {
      const scroller = Object.assign(new FakeNode(), {
        testId: 'editor-scroll-container',
        scrollTop,
        getClientRects: () => (name === 'on screen' ? [{}] : []),
      });
      scroller.appendChild(openWritten(name).dom);
      if (name === 'on screen') Object.assign(document, { querySelectorAll: () => [scroller] });
    }
    openWritten('parked');

    captureRenameSnapshots([
      { fromPath: 'on screen', toPath: 'new on screen' },
      { fromPath: 'in the background', toPath: 'new in the background' },
      { fromPath: 'parked', toPath: 'new parked' },
    ]);

    expect(peekRenameSnapshot('new on screen')?.scrollTop).toBe(900);
    expect(peekRenameSnapshot('new in the background')?.scrollTop).toBe(0);
    expect(peekRenameSnapshot('new parked')?.scrollTop).toBe(0);
  });

  test('carries the reading place of a page whose editor is closed, and drops the one an earlier page left under the new name', () => {
    onTestFinished(__resetScrollRestoreCoordination);
    const place = { offset: 900, mode: 'wysiwyg', fraction: 0.4 } as const;
    rememberDocScrollState('closed', place);
    openWritten('at its top');
    rememberDocScrollState('used before', place);

    captureRenameSnapshots([
      { fromPath: 'closed', toPath: 'renamed' },
      { fromPath: 'at its top', toPath: 'used before' },
    ]);

    expect(getDocScrollState('renamed')).toEqual(place);
    expect(peekRenameSnapshot('used before')).not.toBeNull();
    expect(getDocScrollState('used before')).toBeUndefined();
  });

  test.each<[string, (page: Node) => Selection, object | null]>([
    [
      'selected text',
      (page) => TextSelection.create(page, 2, 5),
      { type: 'text', anchor: 2, head: 5 },
    ],
    [
      'a selected block',
      (page) => NodeSelection.create(page, 'some words'.length + 2),
      { type: 'node', from: 'some words'.length + 2 },
    ],
    ['no selection of the whole page', (page) => new AllSelection(page), null],
  ])('keeps %s', (_, selected, kept) => {
    const { document, select } = openWritten('page');
    select(selected(document));

    captureRenameSnapshots([{ fromPath: 'page', toPath: 'renamed' }]);

    expect(peekRenameSnapshot('renamed')).toMatchObject({ selection: kept });
  });

  test('is nothing for a page that is gone, empty or cannot be read, and the next page still has its own', () => {
    Object.assign(openWritten('gone').editor, { isDestroyed: true });
    openWritten('empty', '');
    Object.assign(openWritten('unreadable').editor, {
      getHTML: () => {
        throw new Error('the text cannot be written out');
      },
    });
    openWritten('page');

    captureRenameSnapshots(
      ['gone', 'empty', 'unreadable', 'page'].map((path) => ({
        fromPath: path,
        toPath: `new ${path}`,
      })),
    );

    for (const name of ['gone', 'empty', 'unreadable'])
      expect(peekRenameSnapshot(`new ${name}`), name).toBeNull();
    expect(peekRenameSnapshot('new page')).not.toBeNull();
  });

  test.each([
    ['board.excalidraw', false],
    ['diagram.mmd', false],
    ['notes.txt', false],
    ['future.canvas', true],
  ])('is kept for a page renamed to %s only if that name opens as a page: %s', (toPath, kept) => {
    openWritten('page');

    captureRenameSnapshots([{ fromPath: 'page', toPath }]);

    expect(peekRenameSnapshot(toPath) !== null).toBe(kept);
  });

  test('goes once it is used, and the oldest goes first past the limit', () => {
    const store = (name: string) =>
      storeRenameSnapshot(name, { html: name, scrollTop: 0, selection: null });
    for (let index = 0; index < MAX_CACHE; index++) store(`page-${index}`);
    store('one more');
    expect(peekRenameSnapshot('page-0')).toBeNull();
    expect(peekRenameSnapshot('page-1')?.html).toBe('page-1');
    expect(peekRenameSnapshot('one more')?.html).toBe('one more');

    clearRenameSnapshot('page-1');
    expect(peekRenameSnapshot('page-1')).toBeNull();
    expect(peekRenameSnapshot('page-2')?.html).toBe('page-2');
  });
});
