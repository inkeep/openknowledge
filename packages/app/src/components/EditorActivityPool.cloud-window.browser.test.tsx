import type { HocuspocusProvider } from '@hocuspocus/provider';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { publishAskComposerHeight } from '@/editor/ask-composer-inset';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';

interface FakePoolEntry {
  documentPath: string;
  provider: {
    document: Y.Doc;
    configuration: { name: string };
    on(event: 'synced', listener: () => void): void;
    off(event: 'synced', listener: () => void): void;
  };
  poolEventId: string;
  lastAccessedAt: number;
}

const poolEntries: FakePoolEntry[] = [];

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
    useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  };
});
vi.doMock('./PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});
vi.doMock('@/editor/TiptapEditor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/TiptapEditor')>();
  return {
    ...actual,
    TiptapEditor: () => (
      <div
        data-testid="tiptap-editor"
        className="ProseMirror"
        contentEditable
        suppressContentEditableWarning
      />
    ),
  };
});
vi.doMock('@/editor/SourceEditor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/SourceEditor')>();
  return {
    ...actual,
    SourceEditor: () => (
      <div
        data-testid="source-editor"
        className="cm-content"
        contentEditable
        suppressContentEditableWarning
      />
    ),
  };
});
vi.doMock('./SlidePreview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SlidePreview')>();
  return { ...actual, SlidePreview: () => <div data-testid="slide-preview" /> };
});
const refusedDocs = new Set<string>();
vi.doMock('./DocumentBoundary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./DocumentBoundary')>();
  return {
    ...actual,
    DocumentBoundary: ({
      documentPath,
      children,
    }: {
      documentPath: string;
      children: ReactNode;
    }) => {
      if (refusedDocs.has(documentPath)) throw new Error(`Access refused for "${documentPath}"`);
      return <>{children}</>;
    },
  };
});
vi.doMock('./DocumentErrorBoundary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./DocumentErrorBoundary')>();
  return {
    ...actual,
    DocumentErrorBoundary: ({ children }: { children: ReactNode }) => (
      <ErrorBoundary fallback={<div data-testid="document-error" />}>{children}</ErrorBoundary>
    ),
  };
});
vi.doMock('./DiffViewBoundary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./DiffViewBoundary')>();
  return {
    ...actual,
    DiffViewBoundary: ({ conflict }: { conflict: { file: string } }) => (
      <div data-testid="diff-view">{conflict.file}</div>
    ),
  };
});
vi.doMock('./EditorSkeleton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorSkeleton')>();
  return { ...actual, EditorSkeleton: () => <div data-testid="skeleton" /> };
});
vi.doMock('./PageHeader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PageHeader')>();
  return { ...actual, PageHeader: () => <div data-testid="page-header" tabIndex={-1} /> };
});
vi.doMock('./ManagedArtifactProperties', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ManagedArtifactProperties')>();
  return {
    ...actual,
    ManagedArtifactProperties: () => <div data-testid="skill-properties" />,
  };
});
vi.doMock('./PropertyPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PropertyPanel')>();
  return { ...actual, PropertyPanel: () => <div data-testid="property-panel" tabIndex={-1} /> };
});

const CLOUD_SERVER = 'https://ok.example.com';
const BRAIN_ID = '33333333-3333-4333-8333-333333333333';
const BRAIN_URL = cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}
const DOC = 'docs/notes.md';

const { enterBrain, enterLoneFile, switchBrainScope } = await import('@/lib/brain-scope');
const { EditorActivityPool } = await import('./EditorActivityPool');
const { publishStudioPaths } = await import('@/lib/studio-doc-views');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { publishOpenPaths } = await import('@/lib/deck-source-latches');
const { useDeckSource } = await import('@/lib/use-deck-source');
const { _resetCloudFolderState, cloudFolderStateIsRead } = await import('@/lib/cloud-folder-state');
const { __resetRenameSnapshotStore, __resetCacheForTests, mountTiptapEditor, peekTiptap } =
  await import('@/editor/editor-cache');
const { clearPendingSourceNavigationsForTest, peekPendingSourceNavigation } = await import(
  '@/editor/source-editor-navigation'
);

function stuckConflict(): CloudFolderStuckDoc {
  return {
    incidentId: 'incident-cloud-1',
    documentPath: DOC,
    relPath: DOC,
    reason: 'conflict',
    owner: 'user',
    shape: 'both-modified',
    detail: null,
    attempts: 0,
    since: 1_700_000_000_000,
    nextRetryAt: null,
  };
}

function folderState(stuck: readonly CloudFolderStuckDoc[]): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/ada/Cloud notes',
    phase: stuck.length > 0 ? 'needs-attention' : 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck,
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1_700_000_000_000,
  };
}

let emitFolderState: (event: CloudFolderStateEvent) => void = () => {};

function installCloudWindow(seed: Promise<CloudFolderState | null>): void {
  const bridgeListeners = new Set<(event: CloudFolderStateEvent) => void>();
  emitFolderState = (event) => {
    for (const listener of bridgeListeners) listener(event);
  };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: {
        getFolderState: () => seed,
        onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
          bridgeListeners.add(listener);
          return () => bridgeListeners.delete(listener);
        },
      },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud notes',
  });
}

function makeEntry(documentPath: string): FakePoolEntry {
  const document = new Y.Doc();
  const synced = new Set<() => void>();
  document.getText('source').insert(0, '# Notes\n\nbody\n');
  return {
    documentPath,
    provider: {
      document,
      configuration: { name: documentPath },
      on: (_event, listener) => {
        synced.add(listener);
      },
      off: (_event, listener) => {
        synced.delete(listener);
      },
    },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt: 1,
  };
}

function resetPool(): void {
  _resetCloudFolderState();
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      new Response('{"conflicts":[]}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
  __resetRenameSnapshotStore();
  clearPendingSourceNavigationsForTest();
  refusedDocs.clear();
  poolEntries.length = 0;
  poolEntries.push(makeEntry(DOC));
}

function releasePool(): void {
  cleanup();
  __resetCacheForTests();
  _resetCloudFolderState();
  __resetRenameSnapshotStore();
  for (const entry of poolEntries) entry.provider.document.destroy();
  poolEntries.length = 0;
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}

const DECK_SOURCE = '---\nslides: true\n---\n# Slides\n';

function shownProvider(): FakePoolEntry['provider'] {
  const entry = poolEntries.find((candidate) => candidate.documentPath === DOC);
  if (!entry) throw new Error('The shown page is missing from the pool');
  return entry.provider;
}

function writeDeck(): void {
  const source = shownProvider().document.getText('source');
  source.delete(0, source.length);
  source.insert(0, DECK_SOURCE);
}

function removeSlidesFlag(): void {
  shownProvider()
    .document.getText('source')
    .delete(DECK_SOURCE.indexOf('slides'), 'slides: true\n'.length);
}

function renderPool() {
  return render(
    <ConflictsProvider>
      <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
    </ConflictsProvider>,
  );
}

describe('ActivityEntry — a cloud window swaps from folder state', () => {
  beforeEach(resetPool);
  afterEach(releasePool);

  test('the editor gives way to the conflict view once a conflict on its page lands, and comes back once that clears', async () => {
    const { promise: seed, resolve: answer } = Promise.withResolvers<CloudFolderState | null>();
    installCloudWindow(seed);
    renderPool();
    expect(await screen.findByTestId('tiptap-editor')).toBeTruthy();
    expect(screen.queryByTestId('diff-view')).toBeNull();

    await act(async () =>
      answer(
        folderState([
          {
            ...stuckConflict(),
            incidentId: 'other',
            documentPath: 'other.md',
            relPath: 'other.md',
          },
          { ...stuckConflict(), reason: 'internal', owner: 'system', shape: null },
        ]),
      ),
    );
    await waitFor(() => expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true));
    expect(screen.getByTestId('tiptap-editor')).toBeTruthy();
    expect(screen.queryByTestId('diff-view')).toBeNull();

    act(() => emitFolderState({ projectUrl: BRAIN_URL, state: folderState([stuckConflict()]) }));
    expect((await screen.findByTestId('diff-view')).textContent).toBe(DOC);
    expect(screen.queryByTestId('tiptap-editor')).toBeNull();

    act(() => emitFolderState({ projectUrl: BRAIN_URL, state: folderState([]) }));
    expect(await screen.findByTestId('tiptap-editor')).toBeTruthy();
    expect(screen.queryByTestId('diff-view')).toBeNull();
  });

  test.each([
    ['page', () => {}],
    ['slide deck', writeDeck],
  ])(
    'a conflict on a %s the cloud refuses opens its resolve view, even after the refusal landed first',
    async (_kind, write) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      write();
      refusedDocs.add(DOC);
      installCloudWindow(Promise.resolve(folderState([stuckConflict()])));

      renderPool();
      expect(screen.getByTestId('document-error')).toBeTruthy();

      expect((await screen.findByTestId('diff-view')).textContent).toBe(DOC);
      expect(screen.queryByTestId('document-error')).toBeNull();
      expect(screen.queryByTestId('slide-deck-editor')).toBeNull();
    },
  );

  test('enabling a cloud deck preserves the mounted source editor and its keyboard focus', async () => {
    installCloudWindow(Promise.resolve(folderState([])));
    const destroyProvider = vi.fn();
    const provider = Object.assign(shownProvider(), { destroy: destroyProvider });
    const destroyEditor = vi.fn();
    mountTiptapEditor({
      documentPath: DOC,
      container: document.createElement('div'),
      factory: () => ({
        editor: { destroy: destroyEditor, state: {} } as unknown as Editor,
        provider: provider as unknown as HocuspocusProvider,
        ydoc: provider.document,
        ytext: provider.document.getText('source'),
      }),
    });
    render(
      <ConflictsProvider>
        <EditorActivityPool activePath={DOC} isSourceMode={true} onRecycle={() => {}} />
      </ConflictsProvider>,
    );
    const editor = await screen.findByTestId('source-editor');
    editor.focus();
    expect(document.activeElement).toBe(editor);
    act(writeDeck);
    await screen.findByTestId('slide-deck-editor');
    expect(screen.getByTestId('source-editor')).toBe(editor);
    expect(document.activeElement).toBe(editor);
    expect(screen.queryByTestId('tiptap-editor')).toBeNull();
    expect(destroyEditor).toHaveBeenCalledOnce();
    expect(peekTiptap(DOC)).toBeUndefined();
    expect(destroyProvider).not.toHaveBeenCalled();
    expect(provider.document.isDestroyed).toBe(false);
  });

  test.each([
    ['the visual editor', 'tiptap-editor'],
    ['the page title', 'page-header'],
    ['the property panel', 'property-panel'],
    ['a control outside the editor', null],
  ])(
    'a visible document that becomes a cloud deck while %s holds focus hands focus to the source editor only from the visual surface',
    async (_name, focusedTestId) => {
      installCloudWindow(Promise.resolve(folderState([])));
      const outside = document.createElement('input');
      document.body.append(outside);
      try {
        renderPool();
        await screen.findByTestId('tiptap-editor');
        (focusedTestId ? screen.getByTestId(focusedTestId) : outside).focus();
        act(writeDeck);
        await screen.findByTestId('slide-deck-editor');
        expect(screen.queryByTestId('tiptap-editor')).toBeNull();
        expect(peekPendingSourceNavigation(DOC)).toEqual(focusedTestId ? { kind: 'focus' } : null);
      } finally {
        outside.remove();
      }
    },
  );

  test('a cloud deck in a window narrower than the side-by-side breakpoint keeps its source editor clear of the preview', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(720, 520);
    writeDeck();
    installCloudWindow(Promise.resolve(folderState([])));
    render(
      <div style={{ height: 344 }}>
        <ConflictsProvider>
          <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
        </ConflictsProvider>
      </div>,
    );
    const deck = await screen.findByTestId('slide-deck-editor');
    const editor = await screen.findByTestId('source-editor');
    editor.style.height = '500px';
    const preview = await screen.findByTestId('slide-preview');

    let visibleBottom = editor.getBoundingClientRect().bottom;
    for (let node = editor.parentElement; node && node !== deck; node = node.parentElement) {
      if (getComputedStyle(node).overflowY !== 'visible') {
        visibleBottom = Math.min(visibleBottom, node.getBoundingClientRect().bottom);
      }
    }
    expect(visibleBottom).toBeLessThanOrEqual(preview.getBoundingClientRect().top);
  });

  test('a cloud deck keeps its preview clear of the floating ask composer', async () => {
    onTestFinished(() => publishAskComposerHeight(null));
    publishAskComposerHeight(90);
    writeDeck();
    installCloudWindow(Promise.resolve(folderState([])));
    render(
      <div data-testid="editor-host" style={{ height: 500 }}>
        <ConflictsProvider>
          <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
        </ConflictsProvider>
      </div>,
    );
    await screen.findByTestId('slide-deck-editor');
    const preview = await screen.findByTestId('slide-preview');
    const hostBottom = screen.getByTestId('editor-host').getBoundingClientRect().bottom;

    expect(preview.getBoundingClientRect().bottom).toBeLessThanOrEqual(hostBottom - 90);
  });
});

const DEVICE_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
function installDeviceWindow(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { platform: 'darwin', config: {} },
  });
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(DEVICE_BRAIN_ID)) },
    server: 'http://127.0.0.1:5173',
    name: 'notes',
    folder: '/Users/ada/notes',
  });
}

describe('ActivityEntry — a deck in a device brain window', () => {
  beforeEach(resetPool);
  afterEach(releasePool);

  test('a deck in a Desktop window opens in the source editor beside the slide preview', async () => {
    writeDeck();
    installDeviceWindow();

    renderPool();

    expect(await screen.findByTestId('slide-deck-editor')).toBeTruthy();
    expect(screen.getByTestId('source-editor')).toBeTruthy();
    expect(await screen.findByTestId('slide-preview')).toBeTruthy();
    expect(screen.queryByTestId('tiptap-editor')).toBeNull();
  });

  test('editing the frontmatter of a deck one key at a time keeps its source editor and the focus', async () => {
    writeDeck();
    installDeviceWindow();
    publishOpenPaths(new Set([DOC]));
    renderPool();
    await screen.findByTestId('slide-deck-editor');
    const deckSource = await screen.findByTestId('source-editor');
    deckSource.focus();
    expect(document.activeElement).toBe(deckSource);

    const source = shownProvider().document.getText('source');
    const fenceEnd = DECK_SOURCE.indexOf('\n# Slides');
    const slidesLineEnd = DECK_SOURCE.indexOf('slides: true') + 'slides: true'.length;
    const newLine = '\nlayout: cover';
    const keys = [
      ...[1, 2, 3].map((typed) => ({ label: `Backspace ${typed}`, at: fenceEnd - typed, key: '' })),
      ...[0, 1, 2].map((typed) => ({ label: `- ${typed}`, at: fenceEnd - 3 + typed, key: '-' })),
      ...[...newLine].map((key, typed) => ({
        label: JSON.stringify(newLine.slice(0, typed + 1)),
        at: slidesLineEnd + typed,
        key,
      })),
    ];
    let sawFrontmatterReadAsAbsent = false;
    let sawUnparseableFrontmatter = false;
    for (const key of keys) {
      await act(async () => {
        if (key.key === '') source.delete(key.at, 1);
        else source.insert(key.at, key.key);
      });
      const binding = bindFrontmatterDoc(shownProvider());
      const snapshot = binding.current();
      binding.dispose();
      if (snapshot.parseError === undefined && snapshot.keys.length === 0)
        sawFrontmatterReadAsAbsent = true;
      if (snapshot.parseError !== undefined) sawUnparseableFrontmatter = true;
      expect(screen.queryByTestId('slide-deck-editor'), `after ${key.label}`).not.toBeNull();
      expect(screen.queryByTestId('tiptap-editor'), `after ${key.label}`).toBeNull();
      expect(document.activeElement, `after ${key.label}`).toBe(deckSource);
    }
    expect(sawFrontmatterReadAsAbsent).toBe(true);
    expect(sawUnparseableFrontmatter).toBe(true);
    expect(source.toString()).toBe(DECK_SOURCE.replace('slides: true', `slides: true${newLine}`));
  });

  test.each([
    ['Visual', false],
    ['Markdown source', true],
  ])(
    'a page that stops being a deck stays in its source editor and leaves focus where it is, with the window mode %s',
    async (_mode, isSourceMode) => {
      const outside = document.createElement('input');
      document.body.append(outside);
      onTestFinished(() => outside.remove());
      writeDeck();
      installDeviceWindow();
      publishOpenPaths(new Set([DOC]));
      render(
        <ConflictsProvider>
          <EditorActivityPool activePath={DOC} isSourceMode={isSourceMode} onRecycle={() => {}} />
        </ConflictsProvider>,
      );
      const sourceEditor = await screen.findByTestId('source-editor');

      for (const holder of [outside, sourceEditor]) {
        await screen.findByTestId('slide-deck-editor');
        holder.focus();
        expect(document.activeElement).toBe(holder);
        const blurred = vi.fn();
        holder.addEventListener('blur', blurred, { once: true });

        await act(async () => removeSlidesFlag());

        expect(screen.queryByTestId('slide-deck-editor')).toBeNull();
        expect(blurred).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(holder);
        expect(screen.getByTestId('source-editor')).toBe(sourceEditor);
        expect(sourceEditor).toBeVisible();
        expect(screen.queryByTestId('tiptap-editor')).toBeNull();

        holder.removeEventListener('blur', blurred);
        await act(async () => writeDeck());
      }
    },
  );

  test('choosing Visual for a page that stopped being a deck moves focus from its source editor into the visual editor', async () => {
    writeDeck();
    installDeviceWindow();
    publishOpenPaths(new Set([DOC]));
    let deckSource: ReturnType<typeof useDeckSource> | null = null;
    function DeckSourceProbe() {
      deckSource = useDeckSource(shownProvider() as unknown as HocuspocusProvider, DOC);
      return null;
    }
    render(
      <ConflictsProvider>
        <DeckSourceProbe />
        <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );
    await screen.findByTestId('slide-deck-editor');
    const sourceEditor = await screen.findByTestId('source-editor');
    sourceEditor.focus();
    await act(async () => removeSlidesFlag());
    expect(deckSource).toMatchObject({ mode: 'latched' });
    expect(document.activeElement).toBe(sourceEditor);

    act(() => deckSource?.chooseMode('wysiwyg', () => {}));

    const visualEditor = await screen.findByTestId('tiptap-editor');
    await waitFor(() => expect(document.activeElement).toBe(visualEditor));
    expect(visualEditor).toBeVisible();
  });

  test('a refused local brain deck shows its document error and no slide preview', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    writeDeck();
    refusedDocs.add(DOC);
    installDeviceWindow();

    renderPool();

    expect(await screen.findByTestId('document-error')).toBeTruthy();
    expect(screen.queryByTestId('slide-preview')).toBeNull();
  });

  test.each(['local browser', 'lone file'])(
    'a deck in the %s opens as Markdown without a preview',
    async (host) => {
      if (host === 'lone file') {
        vi.stubGlobal('okDesktop', { platform: 'darwin', windowKind: 'lone-file', config: {} });
        const path = '/Users/ada/notes.md';
        enterLoneFile(
          { origin: 'http://127.0.0.1:52012', documentName: DOC, fileName: 'notes.md', path },
          await loneFileDigest(path),
        );
      }
      writeDeck();
      renderPool();

      expect(await screen.findByTestId('source-editor')).toBeVisible();
      expect(screen.queryByTestId('tiptap-editor')).toBeNull();
      expect(screen.getByTestId('slide-deck-editor')).not.toHaveAttribute('data-slide-deck-editor');
      expect(screen.queryByTestId('slide-preview')).toBeNull();
    },
  );
});

describe("ActivityEntry — a skill's SKILL.md follows its tab's view", () => {
  const SKILL_DOC = '.claude/skills/release-notes/SKILL.md';

  beforeEach(() => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ conflicts: [] })));
    poolEntries.length = 0;
    poolEntries.push(makeEntry(SKILL_DOC));
  });

  afterEach(() => {
    cleanup();
    __resetCacheForTests();
    publishStudioPaths(new Set());
    for (const entry of poolEntries) entry.provider.document.destroy();
    poolEntries.length = 0;
    vi.unstubAllGlobals();
  });

  test('switching view swaps the skill properties for the page header on the same editor', async () => {
    publishStudioPaths(new Set([SKILL_DOC]));
    render(
      <ConflictsProvider>
        <EditorActivityPool activePath={SKILL_DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );
    expect(await screen.findByTestId('skill-properties')).toBeTruthy();
    expect(screen.queryByTestId('page-header')).toBeNull();
    const editor = await screen.findByTestId('tiptap-editor');

    act(() => publishStudioPaths(new Set()));

    expect(await screen.findByTestId('page-header')).toBeTruthy();
    expect(screen.getByTestId('property-panel')).toBeTruthy();
    expect(screen.queryByTestId('skill-properties')).toBeNull();
    expect(screen.getByTestId('tiptap-editor')).toBe(editor);

    act(() => publishStudioPaths(new Set([SKILL_DOC])));

    expect(await screen.findByTestId('skill-properties')).toBeTruthy();
    expect(screen.queryByTestId('page-header')).toBeNull();
    expect(screen.getByTestId('tiptap-editor')).toBe(editor);
  });
});

expectPageListDoublesToConform('usePageList');
