import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { OUTLINE_NAV_EVENT, type OutlineNavDetail } from '@/components/OutlinePanel';
import { documentIndexOf } from '@/editor/document-index';
import { FULL_PAGE_CM_HOST_SELECTORS } from '@/editor/document-scrollports';
import { getFullPageCmEntryForDoc } from '@/editor/full-page-cm-views';
import { LINT_NAV_EVENT, type LintNavDetail } from '@/editor/lint-nav';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { dynamicActivate } from '@/lib/activate-locale';
import { pushRoute } from '@/lib/app-route';
import type { BrainListing } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { hashFromDocPath, pushHashWithoutNavigation } from '@/lib/doc-hash';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import { i18n } from '@/lib/i18n';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { writeSidebarDragPayload } from '@/lib/sidebar-drag';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { evictCmEditor } from './editor-cache';
import { docTabId } from './editor-tabs';
import { subscribePreviewTabPromotion } from './preview-tab-promotion';
import { markReadOnlyDocumentProvider } from './read-only-document';
import { applyRawMdxNavigation, SourceEditor } from './SourceEditor';
import {
  __resetScrollRestoreCoordination,
  registerLandingScrollOwner,
} from './scroll-restore-coordination';
import { getSelectionContext, readCurrentSelectionContext } from './selection-context';
import { SIDEBAR_DROP_INSERT_ATTRIBUTE } from './sidebar-drop';
import {
  clearPendingSourceNavigationsForTest,
  peekPendingSourceNavigation,
  rememberPendingSourceNavigation,
} from './source-editor-navigation';

function listPages(...documentPaths: readonly string[]): void {
  setPageListCache({
    pages: new Set(documentPaths),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Set(documentPaths.map((documentPath) => storedDocumentPath(documentPath))),
      true,
    ),
  });
  onTestFinished(__resetPageListCacheForTests);
}

function pageHash(documentPath: string, anchor?: string | null): string {
  return hashFromDocPath(storedDocumentPath(documentPath), anchor);
}

const listBrainEntries = vi.hoisted(() =>
  vi.fn(async (): Promise<BrainListing> => ({ entries: [] })),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

vi.mock(import('@/lib/document-versions-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  listWikiLinkTargetHeadings: async () => [{ level: 2, text: 'Gear', slug: 'gear' }],
}));

const originalFetch = globalThis.fetch;
const mountedPaths = new Set<string>();

function makeProvider(
  documentPath: string,
  content = '# heading\n\nbody',
): { provider: HocuspocusProvider; ytext: Y.Text; awareness: Awareness } {
  const document = new Y.Doc();
  const ytext = document.getText('source');
  ytext.insert(0, content);
  const awareness = new Awareness(document);
  const provider = {
    document,
    awareness,
    configuration: { name: documentPath },
    destroy: () => {
      awareness.destroy();
      document.destroy();
    },
  } as unknown as HocuspocusProvider;
  mountedPaths.add(documentPath);
  return { provider, ytext, awareness };
}

function Harness({
  provider,
  ytext,
  wordWrap,
  sourceModeActive = true,
  isSlideDeck = false,
}: {
  provider: HocuspocusProvider;
  ytext: Y.Text;
  wordWrap: boolean;
  sourceModeActive?: boolean;
  isSlideDeck?: boolean;
}) {
  return (
    <PersonalSettingsTestProvider settings={{ 'editor.wordWrap': wordWrap }}>
      <SourceEditor
        documentPath={provider.configuration.name ?? 'test-source'}
        ytext={ytext}
        provider={provider}
        isSourceModeActive={sourceModeActive}
        isSlideDeck={isSlideDeck}
      />
    </PersonalSettingsTestProvider>
  );
}

async function findCmContent(container: HTMLElement): Promise<HTMLElement> {
  return waitFor(() => {
    const content = container.querySelector<HTMLElement>('.cm-content');
    if (content === null) throw new Error('the source editor has not mounted');
    return content;
  });
}

describe('SourceEditor host contract', () => {
  test('renames the mounted CodeMirror textbox when the app language changes', async () => {
    const { provider, ytext } = makeProvider('source-editor-language-switch');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    expect(within(container).getByRole('textbox', { name: 'Markdown source' })).toBe(content);

    await act(() => dynamicActivate('fr'));

    expect(within(container).getByRole('textbox', { name: 'Source markdown' })).toBe(content);
  });

  afterEach(() => {
    cleanup();
    i18n.activate('en');
    for (const documentPath of mountedPaths) {
      evictCmEditor(documentPath);
    }
    mountedPaths.clear();
  });

  test('a file Viewer can select raw source but cannot modify it', async () => {
    const documentPath = 'viewer-source';
    const { provider, ytext } = makeProvider(documentPath);
    markReadOnlyDocumentProvider(provider);
    const before = ytext.toString();
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap />);
    const content = await findCmContent(container);
    expect(content.getAttribute('contenteditable')).toBe('false');
    const entry = getFullPageCmEntryForDoc(documentPath);
    if (entry === null) throw new Error('Expected normal source editor');
    act(() => entry.view.dispatch({ changes: { from: 0, insert: 'not allowed' } }));
    expect(entry.view.state.doc.toString()).toBe(before);
    expect(ytext.toString()).toBe(before);
    act(() => entry.view.dispatch({ selection: { anchor: 0, head: before.length } }));
    expect(entry.view.state.selection.main.to).toBe(before.length);
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(provider.document));
    remote.getText('source').insert(0, 'Live ');
    act(() => Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(remote), provider));
    expect(entry.view.state.doc.toString()).toBe(`Live ${before}`);
    act(() => entry.view.dispatch({ changes: { from: 0, insert: 'still not allowed' } }));
    expect(entry.view.state.doc.toString()).toBe(`Live ${before}`);
    remote.destroy();
  });

  test('a shared file stays read-only in source mode even when its answer says your brain role edits it, since its connection cannot send edits', async () => {
    const documentPath = 'brain-editor-file-view';
    const { provider, ytext } = makeProvider(documentPath);
    const file: FileAccess = {
      kind: 'file',
      workspaceId: 'review-team',
      brainId: '11111111-2222-4333-8444-555555555555',
      documentId: '22222222-2222-4333-8444-555555555555',
      path: storedDocumentPath(documentPath),
      documentPath,
      docExt: '.md',
      principalId: 'principal-editor',
      capabilities: documentCapabilities({
        kind: 'brain_role',
        standing: 'member',
        role: 'editor',
        workspaceReadOnly: false,
      }).capabilities,
    };
    markReadOnlyDocumentProvider(provider);
    const before = ytext.toString();
    const { container } = render(
      <FileAccessContext value={file}>
        <Harness provider={provider} ytext={ytext} wordWrap />
      </FileAccessContext>,
    );
    const content = await findCmContent(container);
    expect(content.getAttribute('contenteditable')).toBe('false');
    const entry = getFullPageCmEntryForDoc(documentPath);
    if (entry === null) throw new Error('Expected normal source editor');
    act(() => entry.view.dispatch({ changes: { from: 0, insert: 'typed on a read-only file' } }));
    expect(entry.view.state.doc.toString()).toBe(before);
    expect(ytext.toString()).toBe(before);
  });

  test('keeps a previewed file open once the person edits it, even when Enter adds no line to see', async () => {
    const documentPath = 'source-previewed.md';
    const { provider, ytext } = makeProvider(documentPath, 'a\rb');
    const keptOpen: string[] = [];
    onTestFinished(subscribePreviewTabPromotion((tabId) => keptOpen.push(tabId)));
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    const secondLine = content.querySelectorAll('.cm-line')[1];
    if (!secondLine) throw new Error('The second line is not shown');
    await userEvent.click(secondLine);
    await userEvent.keyboard('{Home}');
    expect(keptOpen).toEqual([]);

    await userEvent.keyboard('{Enter}');

    expect(ytext.toString()).toBe('a\r\nb');
    expect(content.querySelectorAll('.cm-line')).toHaveLength(2);
    expect(keptOpen).toEqual([docTabId(documentPath)]);
  });

  test('registers its CodeMirror under the sourceEditor host while it is mounted', async () => {
    const documentPath = 'source-full-page-cm-host';
    const { provider, ytext } = makeProvider(documentPath);
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);

    await findCmContent(container);
    const entry = getFullPageCmEntryForDoc(documentPath);

    expect(
      entry?.host,
      'the host this component records is what picks its scrollport, and `sourceEditor` is the ' +
        'only one that resolves through an ANCESTOR. Recording any other host sends the caret ' +
        'reveal at this surface own `.cm-scroller`, which never scrolls, and drops markdown out ' +
        'of `getMarkdownSourceViewForDoc` so the outline and the mode-switch landing anchor go ' +
        'with it',
    ).toBe('sourceEditor');
    expect(
      entry?.view.scrollDOM,
      'the registered view must be the CodeMirror this component mounted',
    ).toBe(container.querySelector(`${FULL_PAGE_CM_HOST_SELECTORS.sourceEditor} .cm-scroller`));
  });

  test('inserts a sidebar document dropped on its content, linked relative to this page', async () => {
    const documentPath = 'notes/source-sidebar-drop';
    const { provider, ytext } = makeProvider(documentPath, 'Bravo\n\nCharlie\n');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('the source editor must register its CodeMirror view');
    vi.spyOn(view, 'posAtCoords').mockReturnValue('Bravo\n'.length);
    const dataTransfer = new DataTransfer();
    writeSidebarDragPayload(dataTransfer, {
      v: 2,
      kind: 'doc',
      path: storedDocumentPath('diagrams/flow.mmd'),
      size: 1,
    });

    expect(content.hasAttribute(SIDEBAR_DROP_INSERT_ATTRIBUTE)).toBe(true);
    const target = content.querySelector('.cm-line') ?? content;
    act(() => {
      target.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }),
      );
    });

    expect(ytext.toString()).toBe('Bravo\n\n[flow.mmd](../diagrams/flow.mmd)\n\nCharlie\n');
  });

  function dropChartAtEnd(content: HTMLElement, view: EditorView, ytext: Y.Text): void {
    vi.spyOn(view, 'posAtCoords').mockReturnValue(ytext.length);
    const dataTransfer = new DataTransfer();
    writeSidebarDragPayload(dataTransfer, {
      v: 2,
      kind: 'asset',
      assetPath: 'images/chart.png',
      mediaKind: 'image',
    });
    const target = content.querySelector('.cm-line') ?? content;
    act(() => {
      target.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }),
      );
    });
    vi.restoreAllMocks();
  }

  test.each([
    { picks: 'C# notes', query: 'notes', saved: '[C# notes](../C%23%20notes.md)' },
    { picks: 'scan#1.pdf', query: 'scan', saved: '[scan#1.pdf](../scan%231.pdf)' },
    { picks: 'Gear', query: 'a|b#', saved: '[a|b#gear](../a%7Cb.md#gear)' },
    { picks: 'plain', query: 'plain', saved: '[[plain.md]]' },
    { picks: 'Gear', query: 'plain#', saved: '[[plain#gear]]' },
    { picks: 'Gear', query: 'plain #', saved: '[[plain#gear]]' },
    { picks: 'plain', query: 'plain', saved: '[[plain.md]]', behind: 'Today' },
  ])(
    'picking $picks for "$query" in front of "$behind" writes a link that names it, and typing goes on behind it',
    async ({ picks, query, saved, behind = '' }) => {
      switchBrainScope(getBrainScope());
      listBrainEntries.mockResolvedValue(
        listingOf([
          { kind: 'document', documentPath: 'C# notes.md', docExt: '.md', title: 'C# notes' },
          { kind: 'document', documentPath: 'a|b.md', docExt: '.md', title: 'a|b' },
          { kind: 'document', documentPath: 'plain.md', docExt: '.md', title: 'plain' },
          { kind: 'asset', path: 'scan#1.pdf' },
        ]),
      );
      onTestFinished(() => {
        listBrainEntries.mockReset();
        switchBrainScope(getBrainScope());
      });
      await fetchDocumentListShared();
      listPages('C# notes.md', 'a|b.md', 'plain.md');
      setAdvertisedServerCapabilities({ linkGraph: false });
      onTestFinished(__resetServerCapabilitiesStoreForTests);
      const { provider, ytext } = makeProvider(`work/pick-${query}${behind}.md`, behind);
      const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
      await userEvent.click(await findCmContent(container));

      await userEvent.keyboard(`{Home}[[[[${query}`);
      const option = await waitFor(() => {
        const menu = document.querySelector<HTMLElement>(
          '.cm-tooltip-autocomplete:not(.cm-tooltip-autocomplete-disabled)',
        );
        if (menu === null) throw new Error('No menu takes a pick');
        return within(menu).getByRole('option', { name: (name) => name.startsWith(picks) });
      });
      await userEvent.click(option);
      await userEvent.keyboard(' and more');

      expect(ytext.toString()).toBe(`${saved} and more${behind}`);
    },
  );

  test('a sidebar image dropped into a deck lands as a Markdown image the deck can show', async () => {
    const documentPath = 'talks/source-deck-drop';
    const { provider, ytext } = makeProvider(documentPath, 'Bravo\n');
    const { container } = render(
      <Harness provider={provider} ytext={ytext} wordWrap={true} isSlideDeck={true} />,
    );
    const content = await findCmContent(container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('the source editor must register its CodeMirror view');

    dropChartAtEnd(content, view, ytext);

    expect(ytext.toString()).toBe('Bravo\n\n![chart](/images/chart.png)\n');
  });

  test('a page that becomes a deck while its source editor is open takes a Markdown image on the next sidebar drop', async () => {
    const documentPath = 'talks/source-page-turns-deck';
    const { provider, ytext } = makeProvider(documentPath, 'Bravo\n');
    const { container, rerender } = render(
      <Harness provider={provider} ytext={ytext} wordWrap={true} isSlideDeck={false} />,
    );
    const content = await findCmContent(container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('the source editor must register its CodeMirror view');
    dropChartAtEnd(content, view, ytext);
    expect(ytext.toString()).toBe('Bravo\n\n<img src="/images/chart.png" />\n');

    rerender(<Harness provider={provider} ytext={ytext} wordWrap={true} isSlideDeck={true} />);
    dropChartAtEnd(content, view, ytext);

    expect(ytext.toString()).toBe(
      'Bravo\n\n<img src="/images/chart.png" />\n\n![chart](/images/chart.png)\n',
    );
  });
});

describe('SourceEditor presence', () => {
  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
    vi.restoreAllMocks();
  });

  test('does not publish source selections through awareness', async () => {
    const documentPath = 'source-presence-disabled';
    const { provider, ytext, awareness } = makeProvider(documentPath, 'original');
    const publish = vi.spyOn(awareness, 'setLocalStateField');
    const rendered = render(<Harness provider={provider} ytext={ytext} wordWrap />);
    await findCmContent(rendered.container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('Source view missing');

    act(() =>
      view.dispatch({ changes: { from: 8, insert: ' updated' }, selection: { anchor: 15 } }),
    );

    expect(publish.mock.calls.filter(([field]) => field === 'cursor')).toHaveLength(0);
  });
});

describe('SourceEditor selection read at the moment of a keypress', () => {
  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
  });

  async function mountedSourceView(documentPath: string): Promise<EditorView> {
    const { provider, ytext } = makeProvider(documentPath, '# heading\n\nbody');
    const rendered = render(<Harness provider={provider} ytext={ytext} wordWrap />);
    await findCmContent(rendered.container);
    const view = getFullPageCmEntryForDoc(documentPath)?.view;
    if (!view) throw new Error('Source view missing');
    return view;
  }

  test('a read of the source selection right after the person selects text returns that text', async () => {
    const documentPath = 'source-selection-read-after-select';
    const view = await mountedSourceView(documentPath);
    expect(getSelectionContext(documentPath, 'source')).toBeNull();

    view.dispatch({ selection: EditorSelection.range(2, 9) });
    const atRead = readCurrentSelectionContext(documentPath, 'source');

    expect(view.state.sliceDoc(2, 9)).toBe('heading');
    expect(atRead?.markdown).toBe('heading');
  });

  test('a read of the source selection right after the person collapses it to a caret returns no selection', async () => {
    const documentPath = 'source-selection-read-after-collapse';
    const view = await mountedSourceView(documentPath);
    view.dispatch({ selection: EditorSelection.range(2, 9) });
    await expect
      .poll(() => getSelectionContext(documentPath, 'source')?.markdown ?? null)
      .toBe('heading');

    view.dispatch({ selection: EditorSelection.cursor(9) });
    const atRead = readCurrentSelectionContext(documentPath, 'source');

    expect(view.state.selection.main.empty).toBe(true);
    expect(atRead).toBeNull();
  });
});

describe('SourceEditor word-wrap preference wiring', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) === 'tags') return Response.json({ items: [] });
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) {
      evictCmEditor(documentPath);
    }
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  test('hot-swaps source CodeMirror line wrapping without remounting', async () => {
    const { provider, ytext } = makeProvider('source-word-wrap-hot-swap');
    const { container, rerender } = render(
      <Harness provider={provider} ytext={ytext} wordWrap={true} />,
    );

    const content = await findCmContent(container);
    const cmEditor = container.querySelector('.cm-editor');
    expect(getComputedStyle(content).whiteSpace).toBe('break-spaces');

    rerender(<Harness provider={provider} ytext={ytext} wordWrap={false} />);

    await waitFor(() => {
      expect(getComputedStyle(content).whiteSpace).toBe('pre');
    });
    expect(container.querySelector('.cm-editor')).toBe(cmEditor);
  });
});

describe('SourceEditor outline navigation', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) === 'tags') return Response.json({ items: [] });
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) {
      evictCmEditor(documentPath);
    }
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  async function dispatchOutlineNav(
    documentPath: string,
    index: number,
    slug: string,
  ): Promise<void> {
    const detail: OutlineNavDetail = { documentPath, index, slug, occurrence: 0, mode: 'source' };
    await act(async () => {
      window.dispatchEvent(new CustomEvent(OUTLINE_NAV_EVENT, { detail }));
    });
  }

  test('Back in Markdown returns to a heading after a jump to the next, then to the passage before the first jump', async () => {
    const settles = { timeout: 10_000 };
    const documentPath = 'garden.md';
    const original = window.location.href;
    onTestFinished(() => window.history.replaceState(null, '', original));
    window.history.replaceState(null, '', pageHash(documentPath));
    const body = 'Notes\n'.repeat(35);
    const { provider, ytext } = makeProvider(
      documentPath,
      `${body}## First\n${body}## Last\n${body}`,
    );
    const { container } = render(
      <div>
        <Harness provider={provider} ytext={ytext} wordWrap />
      </div>,
    );
    container.dataset.testid = 'editor-scroll-container';
    container.style.cssText = 'height: 180px; overflow: auto';
    const view = EditorView.findFromDOM(await findCmContent(container));
    if (!view) throw new Error('Source editor unavailable');
    const caret = () => view.state.selection.main.head;
    const first = ytext.toString().indexOf('## First');
    container.scrollTop = 87;

    pushHashWithoutNavigation(pageHash(documentPath, 'first'), 'permanent');
    await dispatchOutlineNav(documentPath, 0, 'first');
    await expect.poll(() => container.scrollTop, settles).toBeGreaterThan(300);
    const atFirst = container.scrollTop;
    container.scrollTop += 90;
    pushRoute(pageHash(documentPath, 'last'));
    await expect.poll(() => container.scrollTop, settles).toBeGreaterThan(atFirst + 300);

    window.history.back();
    await expect.poll(() => container.scrollTop, settles).toBe(atFirst);
    expect(caret()).toBe(first);
    window.history.back();
    await expect.poll(() => container.scrollTop, settles).toBe(87);

    view.dispatch({ selection: EditorSelection.cursor(0) });
    await act(async () => ytext.insert(ytext.length, 'A colleague adds this.'));
    expect(view.state.doc.toString()).toMatch(/A colleague adds this\.$/);
    expect(caret()).toBe(0);
    expect(container.scrollTop).toBe(87);

    window.history.forward();
    await expect.poll(() => container.scrollTop, settles).toBe(atFirst);
  });

  test('heading hash traversal preserves duplicate-heading ordinals and ignores other documents', async () => {
    const documentPath = 'source-outline-history.md';
    listPages(documentPath, 'another-doc.md');
    const { provider, ytext } = makeProvider(documentPath, '# Same\n\n## Same\n\n## Last');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull());
    const content = container.querySelector<HTMLElement>('.cm-content');
    const view = content && EditorView.findFromDOM(content);
    if (!view) throw new Error('Source editor unavailable');
    await act(async () => {
      window.history.replaceState(null, '', pageHash(documentPath, 'same-1'));
    });
    expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from);
    await act(async () => {
      window.history.replaceState(null, '', pageHash(documentPath, 'last'));
    });
    expect(view.state.selection.main.head).toBe(view.state.doc.line(5).from);
    await act(async () => {
      window.history.replaceState(null, '', pageHash('another-doc.md', 'same'));
    });
    expect(view.state.selection.main.head).toBe(view.state.doc.line(5).from);
  });

  test('a GitHub link in Markdown lands on the second matching heading', async () => {
    const documentPath = 'source-sections.md';
    window.history.replaceState(null, '', pageHash(documentPath, 'cicd-1'));
    const { provider, ytext } = makeProvider(
      documentPath,
      '---\ntitle: Builds\n---\n\n## [CI/CD][plan]\n\n## `CI/CD`\n\n[plan]: ./plan.md',
    );
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const view = EditorView.findFromDOM(await findCmContent(container));
    expect(view?.state.selection.main.head).toBe(ytext.toString().indexOf('## `'));
  });

  test('a copied section hash lands when the heading arrives, before the file list has', async () => {
    const documentPath = 'source-outline-cold-link.md';
    window.history.replaceState(null, '', pageHash(documentPath, 'target'));
    const { provider, ytext } = makeProvider(documentPath, '');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull());
    const content = container.querySelector<HTMLElement>('.cm-content');
    const view = content && EditorView.findFromDOM(content);
    if (!view) throw new Error('Source editor unavailable');
    await act(async () => {
      ytext.insert(0, '# First\n\n## Target\n\nBody');
    });
    await waitFor(() => expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from));
    const selection = view.state.selection.main.head;
    await act(async () => {
      ytext.insert(ytext.length, '\nMore content');
    });
    expect(view.state.selection.main.head).toBe(selection);
  });

  test('only the source editor matching the navigation document moves its cursor', async () => {
    const first = makeProvider('source-outline-owner', '# First\n\n## First target');
    const second = makeProvider('source-outline-bystander', '# Second\n\n## Second target');
    const { container } = render(
      <>
        <Harness provider={first.provider} ytext={first.ytext} wordWrap={true} />
        <Harness provider={second.provider} ytext={second.ytext} wordWrap={true} />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll('.cm-content')).toHaveLength(2);
    });
    const [firstContent, secondContent] = container.querySelectorAll<HTMLElement>('.cm-content');
    const firstView = EditorView.findFromDOM(firstContent);
    const secondView = EditorView.findFromDOM(secondContent);
    expect(firstView).toBeTruthy();
    expect(secondView).toBeTruthy();
    if (!firstView || !secondView) return;

    const secondSelectionBefore = secondView.state.selection.main.head;
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(OUTLINE_NAV_EVENT, {
          detail: {
            documentPath: 'source-outline-owner',
            index: 1,
            slug: 'first-target',
            occurrence: 0,
            mode: 'source',
          } satisfies OutlineNavDetail,
        }),
      );
    });

    expect(firstView.state.selection.main.head).toBe(firstView.state.doc.line(3).from);
    expect(secondView.state.selection.main.head).toBe(secondSelectionBefore);
  });

  test('jumps to the Nth heading after the properties', async () => {
    const content = [
      '---',
      'title: Fence hazard',
      '# yaml comment, not a heading',
      '---',
      '',
      '# First',
      '',
      '## Second',
    ].join('\n');
    const { provider, ytext } = makeProvider('source-outline-nav-fm-bare', content);
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);

    const cmContent = await findCmContent(container);
    const view = EditorView.findFromDOM(cmContent);
    expect(view).toBeTruthy();
    if (!view) return;

    await dispatchOutlineNav('source-outline-nav-fm-bare', 1, 'second');

    const headingLine = view.state.doc.line(8);
    expect(headingLine.text).toBe('## Second');
    expect(view.state.selection.main.head).toBe(headingLine.from);
  });

  test('a jump another navigation holds back, or one to a heading that is gone, moves nothing', async () => {
    const documentPath = 'source-outline-refused';
    const { provider, ytext } = makeProvider(documentPath, '# First\n\n## Second');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await findCmContent(container);
    const caret = () => getFullPageCmEntryForDoc(documentPath)?.view.state.selection.main.head;

    await dispatchOutlineNav(documentPath, 7, 'nowhere');
    expect(caret()).toBe(0);

    onTestFinished(__resetScrollRestoreCoordination);
    const landing = registerLandingScrollOwner(documentPath, {
      yieldsToNavigation: false,
      supersede: () => {},
    });
    await dispatchOutlineNav(documentPath, 1, 'second');
    expect(caret()).toBe(0);

    landing.release();
    await dispatchOutlineNav(documentPath, 1, 'second');
    expect(caret()).toBe('# First\n\n'.length);
  });
});

describe('SourceEditor raw-MDX replay mode re-check', () => {
  interface FakeCmView {
    state: { doc: { length: number } };
    dispatch: (spec: unknown) => void;
    focus: () => void;
    dispatched: unknown[];
  }

  function fakeCmView(docLength = 100): FakeCmView {
    const dispatched: unknown[] = [];
    return {
      state: { doc: { length: docLength } },
      dispatch: (spec) => {
        dispatched.push(spec);
      },
      focus: () => {},
      dispatched,
    };
  }

  const nextFrame = () =>
    new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });

  const NAV_DOC = 'raw-mdx-doc';

  beforeEach(() => {
    __resetScrollRestoreCoordination();
  });

  afterEach(() => {
    __resetScrollRestoreCoordination();
  });

  test('does not dispatch when the editor left source mode before the frame ran', async () => {
    const view = fakeCmView();
    applyRawMdxNavigation(view as unknown as EditorView, { offset: 42 }, () => false, NAV_DOC);
    await nextFrame();
    expect(view.dispatched).toHaveLength(0);
  });

  test('dispatches the navigation when still in source mode', async () => {
    const view = fakeCmView();
    applyRawMdxNavigation(view as unknown as EditorView, { offset: 42 }, () => true, NAV_DOC);
    await nextFrame();
    expect(view.dispatched).toHaveLength(1);
  });

  test('supersedes a position-preserving landing still holding the scroller', async () => {
    const supersede = vi.fn();
    registerLandingScrollOwner(NAV_DOC, { yieldsToNavigation: true, supersede });
    const view = fakeCmView();

    applyRawMdxNavigation(view as unknown as EditorView, { offset: 42 }, () => true, NAV_DOC);
    await nextFrame();

    expect(supersede).toHaveBeenCalledTimes(1);
    expect(view.dispatched).toHaveLength(1);
  });

  test('stands down while a landing that is itself a navigation owns the scroller', async () => {
    registerLandingScrollOwner(NAV_DOC, { yieldsToNavigation: false, supersede: vi.fn() });
    const view = fakeCmView();

    applyRawMdxNavigation(view as unknown as EditorView, { offset: 42 }, () => true, NAV_DOC);
    await nextFrame();

    expect(view.dispatched).toHaveLength(0);
  });
});

describe('SourceEditor banked focus', () => {
  beforeEach(() => {
    clearPendingSourceNavigationsForTest();
    globalThis.fetch = vi.fn(async () => Response.json({})) as unknown as typeof fetch;
  });

  afterEach(() => {
    clearPendingSourceNavigationsForTest();
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  test('a banked focus request lands in the source editor once it mounts in source mode', async () => {
    const documentPath = 'source-banked-focus';
    rememberPendingSourceNavigation(documentPath, { kind: 'focus' });
    const { provider, ytext } = makeProvider(documentPath);
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    await waitFor(() => expect(content.contains(document.activeElement)).toBe(true));
    expect(peekPendingSourceNavigation(documentPath)).toBeNull();
  });

  test('a banked focus request waits while the source editor is not in source mode', async () => {
    const documentPath = 'source-banked-focus-hidden';
    rememberPendingSourceNavigation(documentPath, { kind: 'focus' });
    const { provider, ytext } = makeProvider(documentPath);
    const { container } = render(
      <Harness provider={provider} ytext={ytext} wordWrap={true} sourceModeActive={false} />,
    );
    await findCmContent(container);
    expect(peekPendingSourceNavigation(documentPath)).toEqual({ kind: 'focus' });
  });
});

describe('SourceEditor Problems-row navigation', () => {
  const detailFor = (documentPath: string): LintNavDetail => ({ documentPath, line: 3, column: 1 });

  beforeEach(() => {
    __resetScrollRestoreCoordination();
    clearPendingSourceNavigationsForTest();
    globalThis.fetch = vi.fn(async () => Response.json({})) as unknown as typeof fetch;
  });

  afterEach(() => {
    __resetScrollRestoreCoordination();
    clearPendingSourceNavigationsForTest();
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  async function clickProblemsRow(documentPath: string): Promise<void> {
    const { provider, ytext } = makeProvider(documentPath, '# heading\n\nbody\n\nmore body');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await findCmContent(container);
    rememberPendingSourceNavigation(documentPath, {
      kind: 'lint',
      detail: detailFor(documentPath),
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LINT_NAV_EVENT, { detail: detailFor(documentPath) }));
    });
  }

  test('keeps the banked intent when a landing refuses the scroller', async () => {
    const documentPath = 'source-problems-row-refused';
    registerLandingScrollOwner(documentPath, { yieldsToNavigation: false, supersede: () => {} });

    await clickProblemsRow(documentPath);

    expect(peekPendingSourceNavigation(documentPath)).toEqual({
      kind: 'lint',
      detail: detailFor(documentPath),
    });
  });

  test('consumes it once the jump has run', async () => {
    const documentPath = 'source-problems-row-granted';

    await clickProblemsRow(documentPath);

    expect(peekPendingSourceNavigation(documentPath)).toBeNull();
  });
});

const FLIP_UNTRACKED_ORIGIN = Object.freeze({ kind: 'source-editor-dom-untracked-rewrite' });
const MOD_KEY: 'metaKey' | 'ctrlKey' = /Mac/.test(navigator.platform) ? 'metaKey' : 'ctrlKey';

function ActivityHarness({
  provider,
  ytext,
  visible,
}: {
  provider: HocuspocusProvider;
  ytext: Y.Text;
  visible: boolean;
}) {
  return (
    <PersonalSettingsTestProvider settings={{ 'editor.wordWrap': true }}>
      <Activity mode={visible ? 'visible' : 'hidden'}>
        <SourceEditor
          documentPath={provider.configuration.name ?? 'test-source'}
          ytext={ytext}
          provider={provider}
          isSourceModeActive={visible}
          isSlideDeck={false}
        />
      </Activity>
    </PersonalSettingsTestProvider>
  );
}

async function pressUndo(content: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(content, { key: 'z', code: 'KeyZ', keyCode: 90, [MOD_KEY]: true });
  });
}

describe('SourceEditor undo after its tab was hidden', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) === 'tags') return Response.json({ items: [] });
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    for (const documentPath of mountedPaths) {
      evictCmEditor(documentPath);
    }
    mountedPaths.clear();
    globalThis.fetch = originalFetch;
  });

  async function mountAndType(documentPath: string): Promise<{
    ytext: Y.Text;
    content: HTMLElement;
    rerender: (state: { visible: boolean }) => void;
  }> {
    const { provider, ytext } = makeProvider(documentPath, '');
    const view = render(<ActivityHarness provider={provider} ytext={ytext} visible={true} />);
    const content = await findCmContent(view.container);
    const cm = EditorView.findFromDOM(content);
    expect(cm).toBeTruthy();
    if (!cm) throw new Error('no CodeMirror view');
    await act(async () => {
      cm.dispatch({
        changes: { from: 0, insert: 'hello bug\n\n\nhello bug' },
        userEvent: 'input.type',
      });
    });
    expect(ytext.toString()).toBe('hello bug\n\n\nhello bug');
    return {
      ytext,
      content,
      rerender: ({ visible }) =>
        view.rerender(<ActivityHarness provider={provider} ytext={ytext} visible={visible} />),
    };
  }

  test('Cmd+Z after returning to a tab rewritten while hidden leaves the document unchanged', async () => {
    const { ytext, content, rerender } = await mountAndType('source-flip-activity-rewrite');

    await act(async () => rerender({ visible: false }));
    await act(async () => {
      ytext.doc?.transact(() => ytext.insert(ytext.length, ' oops'), FLIP_UNTRACKED_ORIGIN);
    });
    await act(async () => rerender({ visible: true }));

    const beforeUndo = ytext.toString();
    expect(beforeUndo).toBe('hello bug\n\n\nhello bug oops');

    await pressUndo(content);

    expect(ytext.toString()).toBe(beforeUndo);
  });

  test('Cmd+Z still undoes the pre-hide burst when nothing wrote while the tab was hidden', async () => {
    const { ytext, content, rerender } = await mountAndType('source-flip-activity-quiet');

    await act(async () => rerender({ visible: false }));
    await act(async () => rerender({ visible: true }));

    await pressUndo(content);

    expect(ytext.toString()).toBe('');
  });
});

describe('SourceEditor tags typed by hand', () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    for (const documentPath of mountedPaths) evictCmEditor(documentPath);
    mountedPaths.clear();
  });

  async function typeIntoEmptyPage(keys: string): Promise<string> {
    const { provider, ytext } = makeProvider('source-typed-tags', '');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    await userEvent.click(await findCmContent(container));
    vi.useFakeTimers({ toFake: ['Date'] });
    await userEvent.keyboard(keys);
    return ytext.toString();
  }

  test.each([
    {
      page: 'components and blank lines',
      typed: '<Steps>\n\n<Step>\n\nText.\n\n</Step>\n\n</Steps>\n\nAfter.',
    },
    {
      page: 'a component on lines of its own',
      typed: '<Callout>\nBody.\n</Callout>\n\n<Image src="a.png" />\n\nAfter.',
    },
    {
      page: 'HTML',
      typed: '<details>\n<summary>More</summary>\n\nBody.\n\n</details>\n\nAfter.',
    },
    {
      page: 'HTML indented by hand',
      typed: '<p align="center">\n  <img src="a.png" width="200">\n</p>\n\nAfter.',
    },
    {
      page: 'attributes lined up under each other',
      typed:
        '<Card title="a"\n      href="/x">\n\nBody.\n\n</Card>\n\n<Image src="a.png"\n       alt="b" />\n\nAfter.',
    },
    {
      page: 'an HTML code block that leaves tags open',
      typed: '```html\n<ul>\n<li>One\n```\n\nAfter.',
    },
    {
      page: 'components in an MDX code block',
      typed: '```mdx\n<Steps>\n\n<Step>\n\nText.\n\n</Step>\n\n</Steps>\n```\n\nAfter.',
    },
  ])('a page with $page holds exactly what was typed', async ({ typed }) => {
    expect(await typeIntoEmptyPage(typed.replaceAll('\n', '{Enter}'))).toBe(typed);
  });

  test.each([
    {
      edit: 'closing tags typed at the indentation of the line above move under their opening tags',
      keys: '<table>{Enter}  <tr>{Enter}  <td>1</td>{Enter}</tr>{Enter}</table>',
      saved: '<table>\n  <tr>\n    <td>1</td>\n  </tr>\n</table>',
    },
    {
      edit: 'a component that opens on the first line of a numbered item closes inside it',
      keys: '1. <Callout>{Enter}{Backspace}Body.{Enter}</Callout>',
      saved: '1. <Callout>\n   Body.\n   </Callout>',
    },
    {
      edit: 'Enter in a deeper line of a list item keeps the indentation of that line',
      keys: `- <div>{Enter}{Backspace}  Body text</div>${'{ArrowLeft}'.repeat('text</div>'.length)}{Enter}`,
      saved: '- <div>\n    Body \n    text</div>',
    },
    {
      edit: 'Enter after a tag on the bullet line stays inside the innermost list item',
      keys: `- - <div>Body</div>${'{ArrowLeft}'.repeat('Body</div>'.length)}{Enter}`,
      saved: '- - <div>\n    Body</div>',
    },
    {
      edit: 'Enter inside a tag on the bullet line stays inside the list item',
      keys: `- <Image src="a.png" />${'{ArrowLeft}'.repeat('src="a.png" />'.length)}{Enter}`,
      saved: '- <Image \n  src="a.png" />',
    },
  ])('$edit', async ({ keys, saved }) => {
    expect(await typeIntoEmptyPage(keys)).toBe(saved);
  });

  test('a closing tag after a blank line is colored like its opening tag, not as an error', async () => {
    const { provider, ytext } = makeProvider('source-tag-colors', '<Steps>\n\nText.\n\n</Steps>');
    const { container } = render(<Harness provider={provider} ytext={ytext} wordWrap={true} />);
    const content = await findCmContent(container);
    content.style.setProperty('--syntax-tag', 'rgb(0, 0, 255)');
    content.style.setProperty('--destructive', 'rgb(255, 0, 0)');
    const colorOfName = (line: Element | null) =>
      [...(line?.querySelectorAll('span') ?? [])]
        .filter(({ textContent }) => textContent === 'Steps')
        .map((name) => getComputedStyle(name).color);

    await waitFor(() => expect(colorOfName(content.firstElementChild)).toEqual(['rgb(0, 0, 255)']));
    expect(colorOfName(content.lastElementChild)).toEqual(['rgb(0, 0, 255)']);
  });
});
