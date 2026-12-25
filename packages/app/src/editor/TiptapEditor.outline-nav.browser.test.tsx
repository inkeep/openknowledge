import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  OUTLINE_NAV_BREADCRUMB,
  OUTLINE_NAV_EVENT,
  OUTLINE_NAV_SETTLED_BREADCRUMB,
  type OutlineNavDetail,
} from '@/components/OutlinePanel';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from './extensions/shared';
import {
  __resetScrollRestoreCoordination,
  isScrollRestoreSuppressed,
  registerLandingScrollOwner,
} from './scroll-restore-coordination';

const DOC_NAME = 'outline-nav-doc';
const HEADINGS = [
  { text: 'Alpha', level: 1 },
  { text: 'Beta', level: 3 },
  { text: 'Gamma', level: 2 },
] as const;

interface MountedEditor {
  editor: Editor;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
}
let editorEntry: MountedEditor | null = null;

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
expectPageListDoublesToConform('usePageList', 'useOptionalPageList');

vi.mock('./DocumentContext', () => ({
  useOptionalDocumentContext: () => null,
  useDocumentContext: () => ({
    principal: null,
    activePath: DOC_NAME,
    recycleDocument: () => {},
    openTarget: () => {},
  }),
}));
let mounted: Promise<MountedEditor>;
vi.mock('./mount-promise', () => ({
  mountTiptapEditorPromise: () => mounted,
}));
vi.mock('./utils/get-editor-view', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./utils/get-editor-view')>();
  return {
    ...actual,
    getEditorView: (editor: Parameters<typeof actual.getEditorView>[0]) =>
      viewUnavailable ? undefined : actual.getEditorView(editor),
  };
});

const { TiptapEditor } = await import('./TiptapEditor');

let scroller: HTMLDivElement | null = null;
let viewUnavailable = false;

function makeProvider(ydoc: Y.Doc): HocuspocusProvider {
  return {
    document: ydoc,
    awareness: new Awareness(ydoc),
    configuration: { name: DOC_NAME },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

describe('a click in the outline', () => {
  let host: HTMLElement;
  let portalTarget: HTMLElement;
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetScrollRestoreCoordination();
    scroller = document.createElement('div');
    scroller.setAttribute('data-testid', 'editor-scroll-container');
    document.body.appendChild(scroller);
    scroller.style.cssText =
      'position:fixed;inset:0;height:800px;overflow:auto;overflow-anchor:none';
    host = document.createElement('div');
    host.style.cssText = 'box-sizing:border-box;height:6000px;padding-top:250px';
    scroller.appendChild(host);
    scroller.scrollTop = 250;
    portalTarget = document.createElement('div');
    document.body.appendChild(portalTarget);

    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('source');
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: sharedExtensions,
      content: {
        type: 'doc',
        content: HEADINGS.map(({ text, level }) => ({
          type: 'heading',
          attrs: { level },
          content: [{ type: 'text', text }],
        })),
      },
    });
    editorEntry = { editor, ydoc, ytext, provider: makeProvider(ydoc) };
    mounted = Promise.resolve(editorEntry);

    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    editorEntry?.editor.destroy();
    editorEntry?.provider.awareness?.destroy();
    editorEntry?.ydoc.destroy();
    editorEntry = null;
    host.remove();
    portalTarget.remove();
    scroller?.remove();
    scroller = null;
    __resetScrollRestoreCoordination();
    vi.restoreAllMocks();
  });

  function controlSettlement() {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  async function settle(): Promise<Array<Record<string, unknown>>> {
    await act(async () => {
      vi.runAllTimers();
    });
    return breadcrumbs(OUTLINE_NAV_SETTLED_BREADCRUMB);
  }

  function distanceFromPaneTop(heading: string): number {
    const element = [...(editorEntry?.editor.view.dom.children ?? [])].find(
      ({ textContent }) => textContent === heading,
    );
    if (!element || !scroller) throw new Error(`No heading "${heading}" in the pane`);
    return Math.round(element.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
  }

  function paneInFront(): void {
    const pane = document.createElement('div');
    pane.setAttribute('data-testid', 'editor-scroll-container');
    pane.style.cssText = 'height:100px;overflow:auto';
    const spacer = document.createElement('div');
    spacer.style.height = '11000px';
    pane.append(spacer);
    document.body.prepend(pane);
    onTestFinished(() => pane.remove());
    pane.scrollTop = 8888;
  }

  function breadcrumbs(event = OUTLINE_NAV_BREADCRUMB): Array<Record<string, unknown>> {
    return infoSpy.mock.calls.flatMap(([first]: unknown[]) => {
      if (typeof first !== 'string') return [];
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(first) as Record<string, unknown>;
      } catch {
        return [];
      }
      return parsed.event === event ? [parsed] : [];
    });
  }

  function tree(isSourceMode: boolean) {
    const entry = editorEntry;
    if (!entry) throw new Error('editor entry not prepared');
    return (
      <Suspense fallback={null}>
        <TiptapEditor
          provider={entry.provider}
          isSourceMode={isSourceMode}
          portalTarget={portalTarget}
        />
      </Suspense>
    );
  }

  async function mountEditor(): Promise<ReturnType<typeof render>> {
    let result: ReturnType<typeof render> | undefined;
    await act(async () => {
      result = render(tree(false), { container: host });
    });
    if (!result) throw new Error('render did not commit');
    return result;
  }

  async function clickOutlineRow(detail: Partial<OutlineNavDetail>): Promise<void> {
    const full: OutlineNavDetail = {
      documentPath: DOC_NAME,
      index: 0,
      slug: 'alpha',
      occurrence: 0,
      mode: 'wysiwyg',
      ...detail,
    };
    await act(async () => {
      window.dispatchEvent(new CustomEvent(OUTLINE_NAV_EVENT, { detail: full }));
    });
  }

  test('scrolls to its heading, holds scroll restoration back and records what it found', async () => {
    await mountEditor();
    expect(distanceFromPaneTop('Gamma')).toBeGreaterThan(0);

    await clickOutlineRow({ index: 2, slug: 'gamma' });

    expect(isScrollRestoreSuppressed(DOC_NAME)).toBe(true);
    await expect.poll(() => distanceFromPaneTop('Gamma')).toBe(0);
    expect(breadcrumbs()).toEqual([
      expect.objectContaining({
        documentPath: DOC_NAME,
        mode: 'wysiwyg',
        index: 2,
        editorRowCount: 3,
        editorRowAt: 2,
        outcome: 'scrolled',
        resolvedLevel: 2,
        scrollTopBefore: 250,
        scrollHeightBefore: 6000,
      }),
    ]);
  });

  test.each([
    {
      name: 'a row the page has moved is recorded with the place it is at now',
      row: { index: 1, slug: 'gamma' },
      found: { index: 1, editorRowAt: 2, editorRowCount: 3, outcome: 'scrolled' },
    },
    {
      name: 'a row the page no longer has is recorded with the number of rows there are',
      row: { index: 9, slug: 'nowhere' },
      found: { index: 9, editorRowAt: -1, editorRowCount: 3, outcome: 'no-target' },
    },
  ])('$name', async ({ row, found }) => {
    await mountEditor();
    await clickOutlineRow(row);
    expect(breadcrumbs()).toEqual([expect.objectContaining(found)]);
  });

  test('is refused and recorded while a landing that is itself a navigation owns the scroller', async () => {
    controlSettlement();
    await mountEditor();
    registerLandingScrollOwner(DOC_NAME, { yieldsToNavigation: false, supersede: () => {} });

    await clickOutlineRow({ index: 2, slug: 'gamma' });

    expect(breadcrumbs()).toEqual([
      expect.objectContaining({ index: 2, outcome: 'declined', editorRowAt: 2 }),
    ]);
    expect(await settle()).toEqual([]);
    expect(scroller?.scrollTop).toBe(250);
  });

  test('before the page is drawn is recorded, not swallowed', async () => {
    await mountEditor();
    viewUnavailable = true;
    onTestFinished(() => {
      viewUnavailable = false;
    });
    await clickOutlineRow({ index: 0, slug: 'alpha' });
    expect(breadcrumbs()).toEqual([
      expect.objectContaining({ documentPath: DOC_NAME, index: 0, outcome: 'no-view' }),
    ]);
  });

  test.each<{ meant: string; detail: Partial<OutlineNavDetail> }>([
    { meant: 'another document', detail: { documentPath: 'some/other-doc' } },
    { meant: 'the Markdown editor', detail: { mode: 'source' } },
  ])('meant for $meant is left alone', async ({ detail }) => {
    controlSettlement();
    await mountEditor();
    await clickOutlineRow({ index: 2, slug: 'gamma', ...detail });
    expect(breadcrumbs()).toEqual([]);
    expect(await settle()).toEqual([]);
    expect(scroller?.scrollTop).toBe(250);
  });

  test('records where its own pane came to rest, whatever pane is in front', async () => {
    controlSettlement();
    paneInFront();
    await mountEditor();
    await clickOutlineRow({ index: 0, slug: 'alpha' });
    expect(breadcrumbs()).toEqual([expect.objectContaining({ scrollTopBefore: 250 })]);
    expect(breadcrumbs(OUTLINE_NAV_SETTLED_BREADCRUMB)).toEqual([]);

    if (!scroller) throw new Error('No pane');
    scroller.dispatchEvent(new WheelEvent('wheel'));
    scroller.scrollTop = 40;
    host.style.height = '26000px';
    host.style.paddingTop = '17250px';

    expect(await settle()).toEqual([
      expect.objectContaining({
        documentPath: DOC_NAME,
        mode: 'wysiwyg',
        index: 0,
        scrollTopAfter: 40,
        targetTopAfter: 17_210,
        scrollHeightAfter: 26_000,
        scrollerDetached: false,
      }),
    ]);
  });

  test('records a heading replaced on the way as gone, with no position', async () => {
    controlSettlement();
    await mountEditor();
    await clickOutlineRow({ index: 0, slug: 'alpha' });
    editorEntry?.editor.view.dom.querySelector('h1')?.remove();

    const [line] = await settle();

    expect(line).toMatchObject({
      targetDetached: true,
      scrollerDetached: false,
      scrollTopAfter: 250,
    });
    expect(line).not.toHaveProperty('targetTopAfter');
  });

  test('records a pane taken down on the way as gone, with no position', async () => {
    controlSettlement();
    await mountEditor();
    await clickOutlineRow({ index: 0, slug: 'alpha' });
    scroller?.remove();

    const [line] = await settle();

    expect(line).toMatchObject({ scrollerDetached: true });
    expect(line).not.toHaveProperty('scrollTopAfter');
  });

  test.each<{ what: string; leave: (view: ReturnType<typeof render>) => void }>([
    { what: 'closing the page', leave: () => cleanup() },
    { what: 'going to the Markdown editor', leave: (view) => view.rerender(tree(true)) },
  ])('$what ends the wait for it to settle', async ({ leave }) => {
    controlSettlement();
    const view = await mountEditor();
    await clickOutlineRow({ index: 0, slug: 'alpha' });
    await act(async () => leave(view));
    expect(await settle()).toEqual([]);
  });

  test('followed at once by another settles once, on the last', async () => {
    controlSettlement();
    await mountEditor();
    await clickOutlineRow({ index: 0, slug: 'alpha' });
    await clickOutlineRow({ index: 2, slug: 'gamma' });
    expect(await settle()).toEqual([expect.objectContaining({ index: 2 })]);
  });
});
