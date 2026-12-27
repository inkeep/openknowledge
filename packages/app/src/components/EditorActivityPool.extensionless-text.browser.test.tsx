import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { use } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  __resetPageListCacheForTests,
  invalidatePageListCache,
  setPageListCache,
} from '@/editor/page-list-cache';
import { __resetSyncPromiseCache } from '@/editor/sync-promise';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import type { ListingRefreshOutcome } from './PageListContext';

withAppStylesheet();

interface FakePoolEntry {
  documentPath: string;
  provider: {
    synced: true;
    document: Y.Doc;
    awareness: Awareness;
    configuration: { name: string };
    on(event: string, listener: () => void): void;
    off(event: string, listener: () => void): void;
  };
  poolEventId: string;
  lastAccessedAt: number;
}

const poolEntries: FakePoolEntry[] = [];
let pageList = pageListDouble();

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.doMock('./PageListContext', () => ({
  useOptionalPageList: () => null,
  usePageList: () => pageList,
}));
vi.doMock('@/editor/TiptapEditor', () => ({
  TiptapEditor: () => (
    <div
      style={{ display: delayLayout ? 'none' : 'block' }}
      data-markdown-editor="wysiwyg"
      className="ProseMirror"
      contentEditable
      suppressContentEditableWarning
    />
  ),
}));
const { promise: sourceEditorLoaded, resolve: releaseSourceEditor } = Promise.withResolvers<void>();
vi.doMock('@/editor/SourceEditor', () => {
  return {
    SourceEditor: () => {
      use(sourceEditorLoaded);
      return (
        <div
          data-source-editor
          className="cm-content"
          contentEditable
          suppressContentEditableWarning
        />
      );
    },
  };
});
vi.doMock('./PageHeader', () => ({
  PageHeader: () => <div data-markdown-editor="page-header" />,
}));
vi.doMock('./PropertyPanel', () => ({
  PropertyPanel: () => <div data-markdown-editor="properties" />,
}));

await import('./TextDocEditor');
const { EditorActivityPool } = await import('./EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { __resetRenameSnapshotStore, __resetCacheForTests } = await import('@/editor/editor-cache');

const MAKEFILE = 'Makefile';
const README = 'README';
const RECIPE = 'build:\n\techo building\n';

function makeEntry(documentPath: string): FakePoolEntry {
  const document = new Y.Doc();
  document.getText('source').insert(0, RECIPE);
  return {
    documentPath,
    provider: {
      synced: true,
      document,
      awareness: new Awareness(document),
      configuration: { name: documentPath },
      on: () => {},
      off: () => {},
    },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt: 1,
  };
}

function listMakefileAsFile(): void {
  setPageListCache({
    pages: new Set(),
    folderPaths: new Set(),
    filePaths: new Set([MAKEFILE]),
    pagesBySlug: new Map(),
    scope: brainDirectoryScope(),
  });
}

function listReadmeAsPage(): void {
  setPageListCache({
    pages: new Set([README]),
    folderPaths: new Set(),
    filePaths: new Set(),
    pagesBySlug: new Map(),
    pageExtensions: new Map([[README, '.md']]),
    scope: brainDirectoryScope(),
  });
}

function resetListingScope(): void {
  invalidatePageListCache();
}

const MARKDOWN_PARTS_OF_ONE_PAGE = 3;

function watchMarkdownEditors(expectedParts = 0): () => boolean {
  const unexpected = () =>
    document.querySelectorAll('[data-markdown-editor]').length > expectedParts;
  let mounted = false;
  const observer = new MutationObserver(() => {
    if (unexpected()) mounted = true;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return () => mounted || unexpected();
}

function pool(documentPath = MAKEFILE, focusedPath = documentPath, isSourceMode = false) {
  return (
    <ConflictsProvider>
      <EditorActivityPool
        activePath={documentPath}
        focusedPath={focusedPath}
        isSourceMode={isSourceMode}
        onRecycle={() => {}}
      />
    </ConflictsProvider>
  );
}

let delayLayout = false;

async function retryListingThenPlace(
  place: () => void,
  refetch: () => Promise<ListingRefreshOutcome>,
) {
  const retry = await screen.findByRole('button', { name: 'Try again' });
  await waitFor(() => expect(document.activeElement).toBe(retry));
  await act(async () => retry.click());
  pageList = pageListDouble({ refetch });
  await act(async () => place());
}

function focusElsewhere(): HTMLElement {
  const elsewhere = document.createElement('button');
  elsewhere.textContent = 'another pane';
  document.body.append(elsewhere);
  onTestFinished(() => elsewhere.remove());
  elsewhere.focus();
  return elsewhere;
}

function textEditorContents(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[data-text-doc-editor] .cm-content')].map(
    (content) => content.textContent ?? '',
  );
}

function paneAnnouncementRegion(): Element {
  const region = document.querySelector('[data-slot="editor-pane-announcement"]');
  if (region === null) throw new Error('The editor pane mounted no live region');
  return region;
}

beforeEach(() => {
  delayLayout = false;
  __resetPageListCacheForTests();
  __resetRenameSnapshotStore();
  poolEntries.length = 0;
  pageList = pageListDouble();
});

afterEach(() => {
  cleanup();
  __resetCacheForTests();
  __resetSyncPromiseCache();
  __resetRenameSnapshotStore();
  delayLayout = false;
  __resetPageListCacheForTests();
  for (const entry of poolEntries) {
    entry.provider.awareness.destroy();
    entry.provider.document.destroy();
  }
  poolEntries.length = 0;
  vi.restoreAllMocks();
});

describe('an extensionless name listed as a text document', () => {
  test('a restored Makefile tab mounts no editor until the listing places it, then only the text editor', async () => {
    const markdownEditorMounted = watchMarkdownEditors();
    poolEntries.push(makeEntry(MAKEFILE));

    await act(async () => render(pool()));
    expect(await screen.findByTestId('editor-scroll-container')).toBeTruthy();
    await act(async () => {});
    expect(textEditorContents()).toEqual([]);
    expect(markdownEditorMounted()).toBe(false);
    expect(screen.getByRole('status', { name: 'Loading document' })).toBeTruthy();

    await act(async () => listMakefileAsFile());

    await waitFor(() => expect(textEditorContents()).toEqual([RECIPE.replaceAll('\n', '')]));
    expect(markdownEditorMounted()).toBe(false);
  });

  test('a failed listing is announced and retried until it places the Makefile, whose editor then takes the focus', async () => {
    const markdownEditorMounted = watchMarkdownEditors();
    const attempts: Array<(outcome: ListingRefreshOutcome) => void> = [];
    const refetch = vi.fn(
      () =>
        new Promise<ListingRefreshOutcome>((resolve) => {
          attempts.push(resolve);
        }),
    );
    const tryAgain = () => screen.getByRole('button', { name: 'Try again' });
    focusElsewhere();
    poolEntries.push(makeEntry(MAKEFILE));
    const { rerender } = await act(async () => render(pool()));
    await screen.findByRole('status', { name: 'Loading document' });
    const region = paneAnnouncementRegion();
    expect(region.getAttribute('role')).toBe('status');
    expect(region.textContent).toBe('');
    const announced: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes) announced.push(node.textContent ?? '');
    });
    observer.observe(region, { childList: true, subtree: true });
    onTestFinished(() => observer.disconnect());

    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    await act(async () => rerender(pool()));
    const failure = await screen.findByRole('region', { name: "Couldn't open document" });
    expect(failure.textContent).toContain('Failed to load pages');
    expect(within(failure).getByRole('button', { name: 'Report a bug' })).toBeVisible();
    expect(screen.queryByRole('status', { name: 'Loading document' })).toBeNull();
    expect(textEditorContents()).toEqual([]);
    expect(within(failure).getByRole('button', { name: 'Try again' })).toBe(tryAgain());
    expect(tryAgain().closest('[role="alert"], [role="status"], [aria-live]')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(tryAgain()));
    await waitFor(() => expect(announced).toEqual(['Failed to load pages']));
    expect(paneAnnouncementRegion()).toBe(region);
    expect(region.textContent).toBe('Failed to load pages');
    const firstAnnouncement = region.firstElementChild;

    act(() => tryAgain().click());
    const pending = screen.getByRole('button', { name: 'Retrying' });
    expect(pending.getAttribute('aria-disabled')).toBe('true');
    act(() => pending.click());
    expect(refetch).toHaveBeenCalledTimes(1);
    await act(async () => attempts[0]?.('superseded'));
    expect(tryAgain().getAttribute('aria-disabled')).toBeNull();
    expect(region.firstElementChild).toBe(firstAnnouncement);
    expect(announced).toHaveLength(1);

    act(() => tryAgain().click());
    expect(refetch).toHaveBeenCalledTimes(2);
    await act(async () => attempts[1]?.('failed'));
    expect(tryAgain().getAttribute('aria-disabled')).toBeNull();
    await waitFor(() =>
      expect(announced).toEqual(['Failed to load pages', 'Failed to load pages']),
    );
    expect(region.textContent).toBe('Failed to load pages');
    expect(region.firstElementChild).not.toBe(firstAnnouncement);
    expect(textEditorContents()).toEqual([]);

    act(() => tryAgain().click());
    expect(refetch).toHaveBeenCalledTimes(3);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Retrying' }));
    pageList = pageListDouble({ refetch });
    await act(async () => listMakefileAsFile());
    await act(async () => rerender(pool()));
    await act(async () => attempts[2]?.('loaded'));

    await waitFor(() => expect(textEditorContents()).toEqual([RECIPE.replaceAll('\n', '')]));
    expect(screen.queryByRole('region', { name: "Couldn't open document" })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement?.closest('[data-text-doc-editor] .cm-content')).toBeTruthy(),
    );
    expect(markdownEditorMounted()).toBe(false);
  });

  test('a Try again that held focus hands it to the page editor the retried listing opens', async () => {
    const refetch = vi.fn(async (): Promise<ListingRefreshOutcome> => 'loaded');
    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    poolEntries.push(makeEntry(README));

    const { rerender } = await act(async () => render(pool(README)));
    await retryListingThenPlace(listReadmeAsPage, refetch);
    await act(async () => rerender(pool(README)));

    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('.ProseMirror')),
    );
  });

  test('a Try again that held focus stops waiting for the editor once the person presses a key', async () => {
    delayLayout = true;
    const refetch = vi.fn(async (): Promise<ListingRefreshOutcome> => 'loaded');
    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    poolEntries.push(makeEntry(README));

    const { rerender } = await act(async () => render(pool(README)));
    await retryListingThenPlace(listReadmeAsPage, refetch);
    await act(async () => rerender(pool(README)));
    const editor = await waitFor(() => {
      const mounted = document.querySelector<HTMLElement>('.ProseMirror');
      if (mounted === null) throw new Error('the page editor has not mounted');
      return mounted;
    });
    await act(async () => {});
    expect(document.activeElement).not.toBe(editor);

    fireEvent.keyDown(document.body, { key: 'a' });
    await act(async () => {
      editor.style.display = 'block';
    });
    expect(editor.getClientRects().length).toBeGreaterThan(0);

    expect(document.activeElement).not.toBe(editor);
  });

  test('in source mode a Try again that held focus waits for the source editor instead of the hidden page editor', async () => {
    const refetch = vi.fn(async (): Promise<ListingRefreshOutcome> => 'loaded');
    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    poolEntries.push(makeEntry(README));

    const { rerender } = await act(async () => render(pool(README, README, true)));
    await retryListingThenPlace(listReadmeAsPage, refetch);
    await act(async () => rerender(pool(README, README, true)));
    await waitFor(() =>
      expect(document.querySelector('.ok-mode-hidden .ProseMirror')).not.toBeNull(),
    );
    await act(async () => {});
    expect(document.activeElement?.closest('.ok-mode-hidden')).toBeNull();

    await act(async () => releaseSourceEditor());

    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('[data-source-editor]')),
    );
  });

  test('the failed listing leaves focus in the pane that owns it', async () => {
    const elsewhere = focusElsewhere();
    pageList = pageListDouble({ error: 'Failed to load pages' });
    poolEntries.push(makeEntry(MAKEFILE));

    await act(async () => render(pool(MAKEFILE, 'notes/other')));

    await screen.findByRole('region', { name: "Couldn't open document" });
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });

  test('an open Makefile and an open README page keep their editors when the listing scope resets', async () => {
    const extraMarkdownEditorMounted = watchMarkdownEditors(MARKDOWN_PARTS_OF_ONE_PAGE);
    setPageListCache({
      pages: new Set([README]),
      folderPaths: new Set(),
      filePaths: new Set([MAKEFILE]),
      pagesBySlug: new Map(),
      pageExtensions: new Map([[README, '.md']]),
      scope: brainDirectoryScope(),
    });
    poolEntries.push(makeEntry(MAKEFILE), makeEntry(README));
    await act(async () =>
      render(
        <ConflictsProvider>
          <EditorActivityPool
            activePath={MAKEFILE}
            visiblePaths={new Set([MAKEFILE, README])}
            isSourceMode={false}
            onRecycle={() => {}}
          />
        </ConflictsProvider>,
      ),
    );
    const openEditors = () => [
      ...document.querySelectorAll('[data-text-doc-editor], [data-markdown-editor="wysiwyg"]'),
    ];
    await waitFor(() => expect(openEditors()).toHaveLength(2));
    const [makefileEditor, readmeEditor] = openEditors();
    expect(textEditorContents()).toEqual([RECIPE.replaceAll('\n', '')]);

    act(() => resetListingScope());
    await act(async () => {});

    expect(openEditors()).toHaveLength(2);
    expect(openEditors()[0]).toBe(makefileEditor);
    expect(openEditors()[1]).toBe(readmeEditor);
    expect(extraMarkdownEditorMounted()).toBe(false);
    expect(screen.queryByRole('status', { name: 'Loading document' })).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');
