import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { type MouseEventHandler, type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { listingOf } from '@/lib/brain-listing.test-helper';
import type { Notice } from '@/lib/toast';
import { publicApiError, trashRestoreEntryId } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  type FileActionFixtureRequest,
  fileDeletedAnswer,
  fileDuplicatedAnswer,
  fileMovedAnswer,
  fixtureFileItem,
  fixtureId,
  fixtureLookupAnswer,
  fixtureTrashEntry,
  namespaceListingResponse,
  parseFileActionRequest,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';
import type { ResolvedNavigationTarget } from './navigation-targets';

type CloseMenu = (options?: { restoreFocus?: boolean }) => void;

const SOURCE_ID = fixtureId('document', 'notes/source.mdx');
const NOTES_ID = fixtureId('folder', 'notes');

const toastMock = vi.fn<(notice: Notice) => void>();
const toastSuccessMock = vi.fn<(notice: Notice) => void>();
const toastErrorMock = vi.fn<(notice: Notice) => void>();
const addPageMock = vi.fn(() => {});
const openTargetMock = vi.fn(() => {});
const notifySidebarFileSelectedMock = vi.fn(() => {});
const closeTabsMock = vi.fn(() => {});
const closeDocumentMock = vi.fn(() => {});
const reconcileLocalRenameMock = vi.fn(async () => {});
const reconcileLocalRemovalMock = vi.fn(async () => {});
const dispatchHandoffMock = vi.fn(async () => ({ ok: true as const }));

const DOCUMENTS: FileEntry[] = [
  {
    kind: 'folder',
    path: 'notes',
    size: 0,
    modified: '2026-05-18T00:00:00.000Z',
  },
  {
    kind: 'document',
    documentPath: 'notes/source.mdx',
    docExt: '.mdx',
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
  },
  {
    kind: 'asset',
    path: 'images/logo.png',
    assetExt: '.png',
    mediaKind: 'image',
    referencedBy: ['notes/source.mdx'],
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
  } as FileEntry,
];

interface FetchCall {
  url: string;
  init?: RequestInit;
}

class StubItem {
  expanded = false;
  selected = false;
  readonly path: string;
  private readonly directory: boolean;
  private readonly onChange: () => void;

  constructor(path: string, directory: boolean, onChange: () => void = () => {}) {
    this.path = path;
    this.directory = directory;
    this.onChange = onChange;
  }

  getPath() {
    return this.path;
  }

  isDirectory() {
    return this.directory;
  }

  isExpanded() {
    return this.expanded;
  }

  expand() {
    this.expanded = true;
    this.onChange();
  }

  collapse() {
    this.expanded = false;
  }

  isSelected() {
    return this.selected;
  }

  select() {
    this.selected = true;
  }

  deselect() {
    this.selected = false;
  }

  focus() {}
}

class StubModel {
  focusedPath: string | null = null;
  selectedPaths: string[] = [];
  items = new Map<string, StubItem>();
  listeners = new Set<() => void>();
  resetPathHistory: string[][] = [];
  startRenaming = vi.fn(() => {});

  notify() {
    for (const listener of this.listeners) listener();
  }

  getFocusedPath() {
    return this.focusedPath;
  }

  getFocusedIndex() {
    return -1;
  }

  getItemHeight() {
    return 24;
  }

  getSelectedPaths() {
    return this.selectedPaths;
  }

  getItem(path: string) {
    return this.items.get(path) ?? null;
  }

  resetPaths(paths: string[]) {
    this.resetPathHistory.push([...paths]);
    this.items.clear();
    for (const path of paths) {
      this.items.set(path, new StubItem(path, path.endsWith('/'), () => this.notify()));
    }
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onMutation() {
    return () => {};
  }

  isSearchOpen() {
    return false;
  }

  add(path: string) {
    this.items.set(path, new StubItem(path, path.endsWith('/'), () => this.notify()));
  }

  scrollToPath() {}
  move() {}
  remove() {}
}

let model = new StubModel();
let treeOptions: {
  dragAndDrop: {
    canDrag: (paths: readonly string[]) => boolean;
    canDrop: (context: { draggedPaths: readonly string[]; target: unknown }) => boolean;
  };
  renaming: {
    canRename: (item: { path: string }) => boolean;
    onRename: (event: { sourcePath: string; destinationPath: string; isFolder: boolean }) => void;
  };
};
let menuItem: { kind: 'file' | 'directory'; path: string };
let closeMenuMock = vi.fn<CloseMenu>(() => {});
let copyPath = 'notes/source copy.mdx';
let duplicateAnswer: (() => Response) | null = null;
let duplicateGate: Promise<void> | null = null;
let duplicateFetchError: Error | null = null;
let fetchCalls: FetchCall[] = [];
let extraDocuments: FileEntry[] = [];
let deleteConfirmationProps: {
  itemName?: string;
  customTitle?: string;
  customDescription?: string;
  customDetail?: string;
  customConfirmLabel?: string;
  onDelete?: () => void | Promise<void>;
} | null = null;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function changesSent(action: FileActionFixtureRequest['action']) {
  return fetchCalls.flatMap(({ url, init }) => {
    const change = parseFileActionRequest(url, init);
    return change?.action === action ? [change] : [];
  });
}

function duplicateCalls() {
  return changesSent('duplicate');
}

function renamePathCalls() {
  return changesSent('move');
}

function deletePathCalls() {
  return changesSent('delete');
}

function expectMenuOrder(labels: readonly RegExp[]) {
  const items = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]'),
  );
  let cursor = -1;
  for (const label of labels) {
    const next = items.findIndex(
      (item, index) => index > cursor && label.test(item.textContent ?? ''),
    );
    expect(next, `expected menu item ${label} after index ${cursor}`).toBeGreaterThan(cursor);
    cursor = next;
  }
}

const deletedForGood = (change: FileActionFixtureRequest) => fileDeletedAnswer(change, null);
const trashedPaths = new Map<string, string>();
const trashedUnderItsOwnEntry = (change: FileActionFixtureRequest) => {
  const path = change.path ?? '';
  const entryId = `entry-${trashedPaths.size + 1}`;
  trashedPaths.set(entryId, path);
  return fileDeletedAnswer(change, fixtureTrashEntry('document', path, entryId));
};
let deleteAnswer: (change: FileActionFixtureRequest) => Response | Promise<Response> =
  deletedForGood;

function restoredEntries(): string[] {
  return fetchCalls.flatMap(({ url }) => trashRestoreEntryId(url) ?? []);
}

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchCalls.push({ url, init });
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest)
      return namespaceListingResponse(
        namespaceRequest,
        listingOf([...DOCUMENTS, ...extraDocuments]).entries,
      );
    if (/\/v1\/brains\/[^/]+$/.test(url)) {
      return jsonResponse({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/open-knowledge',
      });
    }
    const id = trashRestoreEntryId(url);
    if (id !== null) {
      return jsonResponse({
        entry: {
          id,
          kind: 'document',
          path: trashedPaths.get(id) ?? 'notes/source copy.mdx',
          deletedAt: new Date(1).toISOString(),
          createdAt: new Date(1).toISOString(),
          expiresAt: new Date(2).toISOString(),
          bytes: 1,
          fileCount: 1,
        },
        restoredPath: trashedPaths.get(id) ?? 'notes/source copy.mdx',
        filesMissing: false,
      });
    }
    const read = new URL(url, 'http://localhost');
    if (read.pathname.endsWith('/documents/content')) {
      const path = read.searchParams.get('path') ?? '';
      return jsonResponse({ document: fixtureFileItem('document', path), content: 'Text' });
    }
    const located = fixtureLookupAnswer(url, init, () => true);
    if (located !== undefined) return located;
    const change = parseFileActionRequest(url, init);
    if (change?.action === 'delete') return deleteAnswer(change);
    if (change?.action === 'move') return fileMovedAnswer(change, String(change.body.path));
    if (change?.action === 'duplicate' && change.kind !== 'symlink') {
      if (duplicateGate) await duplicateGate;
      if (duplicateFetchError) throw duplicateFetchError;
      if (duplicateAnswer !== null) return duplicateAnswer();
      if (change.kind === 'folder') {
        extraDocuments = [
          { kind: 'folder', path: copyPath, size: 0, modified: '2026-05-18T00:00:00.000Z' },
        ];
      }
      if (change.kind === 'asset') {
        extraDocuments = [
          {
            kind: 'asset',
            path: copyPath,
            assetExt: '.png',
            mediaKind: 'image',
            referencedBy: [],
            size: 1,
            modified: '2026-05-18T00:00:00.000Z',
          } as FileEntry,
        ];
      }
      return fileDuplicatedAnswer(change.kind, copyPath);
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  const { renderedNotice } = await import('@/test-utils/rendered-message.test-helper');
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === undefined) toastMock(renderedNotice(notice));
        if (notice.tone === 'success') toastSuccessMock(renderedNotice(notice));
        if (notice.tone === 'error') toastErrorMock(renderedNotice(notice));
        return actual.toast.show(notice);
      },
    },
  };
});

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return {
    ...actual,
    useTheme: () => ({ resolvedTheme: 'light' }),
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activePath: 'notes/source.mdx',
      activeTarget: { kind: 'doc', target: 'notes/source.mdx', documentPath: 'notes/source.mdx' },
      closeTabs: closeTabsMock,
      closeDocument: closeDocumentMock,
      isNewTabActive: false,
      openTarget: openTargetMock,
      prewarm: () => {},
      reconcileLocalRemoval: reconcileLocalRemovalMock,
      reconcileLocalRename: reconcileLocalRenameMock,
      poolEntries: [],
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ addPage: addPageMock }),
  };
});

vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return {
    ...actual,
    useFileSidebar: () => ({ notifySidebarFileSelected: notifySidebarFileSelectedMock }),
  };
});

vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: {} }),
  };
});

vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: dispatchHandoffMock }),
  };
});

vi.doMock('./handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/OpenInAgentContextSubmenu')>();
  return {
    ...actual,
    OpenInAgentContextSubmenu: () => (
      <button type="button" role="menuitem" data-testid="file-tree-menu-open-in-agent">
        Open with AI
      </button>
    ),
  };
});

vi.doMock('./sidebar-hover-prewarm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sidebar-hover-prewarm')>();
  return {
    ...actual,
    cancelHoverPrewarm: () => {},
    scheduleHoverPrewarm: () => {},
  };
});

vi.doMock('@/components/ui/skeleton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/skeleton')>();
  return {
    ...actual,
    Skeleton: ({ className }: { className?: string }) => <span className={className} />,
  };
});

vi.doMock('@/components/DeleteConfirmationDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/DeleteConfirmationDialog')>();
  return {
    ...actual,
    DeleteConfirmationDialog: (props: {
      itemName?: string;
      customTitle?: string;
      customDescription?: string;
      customDetail?: string;
      customConfirmLabel?: string;
      onDelete?: () => void | Promise<void>;
    }) => {
      deleteConfirmationProps = props;
      return <div data-testid="delete-confirmation-dialog" />;
    },
  };
});

vi.doMock('@/components/use-selection-mirror', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/use-selection-mirror')>();
  return {
    ...actual,
    asDirectoryHandle: (item: StubItem | null) => (item?.isDirectory() ? item : null),
    useSelectionMirror: () => {},
  };
});

vi.doMock('@pierre/trees', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees')>();
  return {
    ...actual,
    FILE_TREE_TAG_NAME: 'ok-file-tree',
    themeToTreeStyles: () => ({}),
  };
});

function FakePierreTree({
  renderContextMenu,
  onClickCapture,
  onMouseMove,
  onMouseLeave,
  'data-state': dataState,
}: {
  renderContextMenu?: (item: typeof menuItem, context: { close: CloseMenu }) => ReactNode;
  onClickCapture?: MouseEventHandler<HTMLDivElement>;
  onMouseMove?: MouseEventHandler<HTMLDivElement>;
  onMouseLeave?: MouseEventHandler<HTMLDivElement>;
  'data-state'?: string;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const close: CloseMenu = (options) => {
    closeMenuMock(options);
    setMenuOpen(false);
  };
  return (
    <div
      data-testid="fake-pierre-tree"
      data-state={dataState}
      role="tree"
      onClickCapture={onClickCapture}
      onMouseMove={onMouseMove}
      onMouseLeave={onMouseLeave}
    >
      <button type="button" data-testid="tree-focus-target">
        Focus target
      </button>
      <button
        type="button"
        data-testid="tree-menu-row"
        onContextMenu={(event) => {
          event.preventDefault();
          setMenuOpen(true);
        }}
      >
        {menuItem.path}
      </button>
      {menuOpen ? renderContextMenu?.(menuItem, { close }) : null}
    </div>
  );
}

vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: (options: typeof treeOptions) => {
      treeOptions = options;
      return { model };
    },
    FileTree: FakePierreTree,
  };
});

const { FileTree } = await import('./FileTree');
const { emitFileTreeMenuActionDelete, emitFileTreeMenuActionDuplicate } = await import(
  '@/lib/file-tree-menu-action-events'
);
const {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} = await import('@/lib/file-ops-capability-store');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { emitDocumentsChanged } = await import('@/lib/documents-events');
const { switchBrainScope } = await import('@/lib/brain-scope');
const { __resetServerCapabilitiesStoreForTests, setAdvertisedServerCapabilities } = await import(
  '@/lib/server-capabilities-store'
);
const {
  __resetContentTrashForTests,
  hasFileOp,
  setContentTrashRetentionDays,
  setDeleteUndo,
  undoOrRedoFileOp,
} = await import('@/lib/content-trash');

function renderFileTree() {
  return renderWithI18n(<FileTree />);
}

async function openRowMenu(): Promise<void> {
  await userEvent.click(await screen.findByTestId('tree-menu-row'), { button: 'right' });
  await screen.findByRole('menu');
}

async function chooseRowMenuItem(name: RegExp): Promise<void> {
  await openRowMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name }));
}

async function waitForListing(): Promise<void> {
  await waitFor(() => expect(model.getItem('notes/source.mdx')).not.toBeNull());
}

async function revealAssetFolder() {
  await waitFor(() => expect(model.getItem('images/')).not.toBeNull());
  act(() => model.getItem('images/')?.expand());
  await waitFor(() => expect(model.getItem('images/logo.png')).not.toBeNull());
}

const ASSET_NAVIGATION_TARGET = {
  kind: 'asset',
  target: 'images/logo.png',
  assetPath: 'images/logo.png',
  mediaKind: 'image',
} satisfies ResolvedNavigationTarget;

async function pressKey(keys: string): Promise<KeyboardEvent> {
  const seen: KeyboardEvent[] = [];
  const record = (event: KeyboardEvent) => {
    if (!['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) seen.push(event);
  };
  window.addEventListener('keydown', record, true);
  try {
    await userEvent.keyboard(keys);
  } finally {
    window.removeEventListener('keydown', record, true);
  }
  const [event] = seen;
  if (event === undefined) throw new Error(`no keydown for ${keys} reached the page`);
  return event;
}

function pressCtrlKey(key: string): Promise<KeyboardEvent> {
  return pressKey(`{Control>}${key}{/Control}`);
}

async function pressCtrlDOnARussianKeyboard(): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', {
    key: 'в',
    code: 'KeyD',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  screen.getByTestId('tree-focus-target').dispatchEvent(event);
  return event;
}

function focusTreeRow(treePath: string): void {
  model.focusedPath = treePath;
  model.selectedPaths = [treePath];
  screen.getByTestId('tree-focus-target').focus();
}

describe('FileTree duplicate action runtime behavior', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'file', path: 'notes/source.mdx' };
    closeMenuMock = vi.fn<CloseMenu>(() => {});
    copyPath = 'notes/source copy.mdx';
    duplicateAnswer = null;
    duplicateGate = null;
    duplicateFetchError = null;
    fetchCalls = [];
    extraDocuments = [];
    deleteConfirmationProps = null;
    deleteAnswer = deletedForGood;
    vi.stubGlobal('fetch', makeFetchMock());
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    addPageMock.mockClear();
    openTargetMock.mockClear();
    notifySidebarFileSelectedMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
    __resetServerCapabilitiesStoreForTests();
    __resetFileOpsCapabilityStoreForTests();
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
  });

  test('a duplicate answered after the brain changed opens nothing and records nothing in the brain now shown', async () => {
    const { promise, resolve: releaseDuplicate } = Promise.withResolvers<void>();
    duplicateGate = promise;
    renderFileTree();

    await chooseRowMenuItem(/duplicate/i);
    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    expect(screen.getByTestId('fake-pierre-tree').getAttribute('data-state')).toBe('busy');
    act(() => switchBrainScope({ brainPath: null }));
    releaseDuplicate();
    await waitFor(() =>
      expect(screen.getByTestId('fake-pierre-tree').getAttribute('data-state')).toBe('idle'),
    );

    expect(addPageMock).not.toHaveBeenCalled();
    expect(openTargetMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(hasFileOp('undo')).toBe(false);
  });

  test('a duplicate that fails after the brain changed shows no failure in the brain now shown', async () => {
    const { promise, resolve: releaseDuplicate } = Promise.withResolvers<void>();
    duplicateGate = promise;
    duplicateFetchError = new TypeError('Failed to fetch');
    renderFileTree();

    await chooseRowMenuItem(/duplicate/i);
    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    expect(screen.getByTestId('fake-pierre-tree').getAttribute('data-state')).toBe('busy');
    act(() => switchBrainScope({ brainPath: null }));
    releaseDuplicate();
    await waitFor(() =>
      expect(screen.getByTestId('fake-pierre-tree').getAttribute('data-state')).toBe('idle'),
    );

    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('an extensionless text document duplicate registers its kind before navigation', async () => {
    extraDocuments = [
      {
        kind: 'document',
        documentPath: 'Makefile',
        docExt: '',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
    ];
    menuItem = { kind: 'file', path: 'Makefile' };
    copyPath = 'Makefile copy';
    renderFileTree();

    await chooseRowMenuItem(/duplicate/i);

    await waitFor(() => expect(addPageMock).toHaveBeenCalledWith('Makefile copy', ''));
    expect(openTargetMock).toHaveBeenCalledWith(
      { kind: 'doc', target: 'Makefile copy', documentPath: 'Makefile copy' },
      { disposition: 'preview', consumeActiveNewTab: true },
    );
  });

  test('folder context menu exposes runtime order and subtree actions', async () => {
    menuItem = { kind: 'directory', path: 'notes/' };
    renderFileTree();

    await openRowMenu();
    await screen.findByRole('menuitem', { name: /duplicate/i });
    expectMenuOrder([
      /New file/,
      /New folder/,
      /Open with AI/,
      /Copy path/,
      /Expand all/,
      /Duplicate/,
      /Rename/,
      /Delete/,
    ]);

    expect(screen.queryByTestId('file-tree-menu-show-hidden-files')).toBeNull();

    await userEvent.click(screen.getByRole('menuitem', { name: /expand all/i }));
    expect(model.getItem('notes/')?.isExpanded()).toBe(true);
  });

  test('an asset row is dragged and renamed by the permission for assets, not the one for pages', async () => {
    menuItem = { kind: 'file', path: 'images/logo.png' };
    act(() =>
      setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, rename: false, assetRename: true }),
    );
    renderFileTree();
    await revealAssetFolder();
    await openRowMenu();
    await screen.findByRole('menuitem', { name: /^rename$/i });

    expect(treeOptions.dragAndDrop.canDrag(['images/logo.png'])).toBe(true);
    expect(treeOptions.renaming.canRename({ path: 'images/logo.png' })).toBe(true);
    expect(treeOptions.dragAndDrop.canDrag(['notes/source.mdx'])).toBe(false);
    expect(treeOptions.renaming.canRename({ path: 'notes/source.mdx' })).toBe(false);
  });

  test('a duplicate whose answer this version cannot read is reconciled from the listing, without opening the copy or offering Undo', async () => {
    duplicateAnswer = () => Response.json({ id: fixtureId('document', 'notes/source copy.mdx') });
    const { promise, resolve: releaseDuplicate } = Promise.withResolvers<void>();
    duplicateGate = promise;
    renderFileTree();

    await chooseRowMenuItem(/duplicate/i);
    await waitFor(() => expect(model.getItem('notes/source.mdx (duplicating…)')).not.toBeNull());
    extraDocuments = [
      {
        kind: 'document',
        documentPath: 'notes/source copy.mdx',
        docExt: '.mdx',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
    ];
    releaseDuplicate();

    await waitFor(() => expect(model.getItem('notes/source copy.mdx')).not.toBeNull());
    await waitFor(() => expect(model.getItem('notes/source.mdx (duplicating…)')).toBeNull());
    expect(addPageMock).not.toHaveBeenCalled();
    expect(openTargetMock).not.toHaveBeenCalled();
    expect(hasFileOp('undo')).toBe(false);
  });

  test('a folder over the copy limit is named, with how to proceed in the active language, until the notice is closed', async () => {
    menuItem = { kind: 'directory', path: 'notes/' };
    duplicateAnswer = () =>
      publicApiError(413, 'PAYLOAD_TOO_LARGE', 'The copy exceeds the duplication limit.', {
        committed: false,
      });
    try {
      await dynamicActivate('es');
      renderFileTree();

      await chooseRowMenuItem(/Duplicar/);

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith(
          expect.objectContaining({
            title: 'No se pudo duplicar notes',
            description:
              'La copia es demasiado grande. Intenta duplicar un archivo o una carpeta más pequeños.',
            lifetime: { kind: 'until-closed' },
          }),
        ),
      );
    } finally {
      await act(() => dynamicActivate('en'));
    }
  });

  test('a duplicate answered in a shape this version cannot read says it could not be confirmed, and opens nothing', async () => {
    duplicateAnswer = () => Response.json({ id: 'doc_1', path: 42 });
    renderFileTree();

    fetchCalls = [];
    await chooseRowMenuItem(/duplicate/i);

    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    expect(addPageMock).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Could not confirm the change. Check Files before trying again.',
        }),
      ),
    );
    expect(addPageMock).not.toHaveBeenCalled();
    expect(openTargetMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test('a duplicate that could not be sent shows a generic error toast and does not reconcile', async () => {
    duplicateFetchError = publicApiCallNotSent(new Error('network offline'));
    renderFileTree();

    fetchCalls = [];
    await chooseRowMenuItem(/duplicate/i);

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Could not duplicate item',
          description: 'network offline',
        }),
      ),
    );
    expect(duplicateCalls()).toHaveLength(1);
    expect(addPageMock).not.toHaveBeenCalled();
    expect(openTargetMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test.each([
    ['Cmd/Ctrl+D', () => pressCtrlKey('d')],
    ['Ctrl+D on a Russian keyboard', pressCtrlDOnARussianKeyboard],
  ])('%s duplicates a listed text document as a file', async (_chord, pressDuplicate) => {
    extraDocuments = [
      {
        kind: 'document',
        documentPath: 'notes/diagram.mmd',
        docExt: '',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
    ];
    copyPath = 'notes/diagram copy.mmd';
    renderFileTree();
    await waitForListing();
    await waitFor(() => expect(model.getItem('notes/')).not.toBeNull());
    act(() => model.getItem('notes/')?.expand());
    await waitFor(() => expect(model.getItem('notes/diagram.mmd')).not.toBeNull());
    fetchCalls = [];

    focusTreeRow('notes/diagram.mmd');
    const duplicateEvent = await pressDuplicate();

    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    expect(duplicateEvent.defaultPrevented).toBe(true);
    expect(duplicateCalls()[0]).toMatchObject({
      kind: 'document',
      path: 'notes/diagram.mmd',
      id: fixtureId('document', 'notes/diagram.mmd'),
    });
  });

  test('Cmd+Backspace opens delete confirmation for the selected tree item', async () => {
    renderFileTree();
    await waitForListing();

    model.focusedPath = null;
    model.selectedPaths = ['notes/source.mdx'];
    screen.getByTestId('tree-focus-target').focus();
    await pressKey('{Meta>}{Backspace}{/Meta}');

    await screen.findByTestId('delete-confirmation-dialog');
    expect(deleteConfirmationProps?.itemName).toBe('source.mdx');
    expect(deleteConfirmationProps?.customTitle).toBeUndefined();
  });

  test('Delete opens delete confirmation for the focused tree item', async () => {
    renderFileTree();
    await waitForListing();

    model.focusedPath = 'notes/source.mdx';
    model.selectedPaths = [];
    screen.getByTestId('tree-focus-target').focus();
    await pressKey('{Delete}');

    await screen.findByTestId('delete-confirmation-dialog');
    expect(deleteConfirmationProps?.itemName).toBe('source.mdx');
    expect(deleteConfirmationProps?.customTitle).toBeUndefined();
  });

  test('Delete does not open confirmation while another file-tree action is busy', async () => {
    let releaseDuplicate: () => void = () => {};
    ({ promise: duplicateGate, resolve: releaseDuplicate } = Promise.withResolvers<void>());
    renderFileTree();

    await openRowMenu();
    const duplicate = await screen.findByRole('menuitem', { name: /duplicate/i });
    fetchCalls = [];
    await userEvent.click(duplicate);
    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));

    model.focusedPath = 'notes/source.mdx';
    model.selectedPaths = [];
    screen.getByTestId('tree-focus-target').focus();
    await pressKey('{Delete}');

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('delete-confirmation-dialog')).toBeNull();
    expect(deleteConfirmationProps).toBeNull();

    releaseDuplicate();
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'File duplicated', description: 'notes/source copy.mdx' }),
      ),
    );
  });

  test('an asset row menu offers its paths, Rename and Delete, nothing for agents, and a Duplicate that copies the asset, also when pages cannot be duplicated', async () => {
    act(() => setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false }));
    copyPath = 'images/logo copy.png';
    menuItem = { kind: 'file', path: 'images/logo.png' };
    renderFileTree();
    await revealAssetFolder();

    await openRowMenu();

    expect(await screen.findByRole('menuitem', { name: /copy path/i })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /rename/i })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /^delete/i })).toBeTruthy();
    expect(screen.queryByTestId('file-tree-menu-open-in-agent')).toBeNull();
    expect(screen.queryByTestId('file-tree-menu-show-hidden-files')).toBeNull();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    expect(duplicateCalls()[0]).toMatchObject({
      kind: 'asset',
      path: 'images/logo.png',
    });
  });

  test('Delete on a revealed .openknowledge row opens no delete confirmation', async () => {
    renderFileTree();
    await waitForListing();

    model.focusedPath = '.openknowledge/';
    model.selectedPaths = [];
    screen.getByTestId('tree-focus-target').focus();
    await pressKey('{Delete}');

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('delete-confirmation-dialog')).toBeNull();
    expect(deleteConfirmationProps).toBeNull();
  });

  test('Delete opens one confirmation for multi-selected targets with nested paths deduped', async () => {
    renderFileTree();
    await revealAssetFolder();

    model.focusedPath = null;
    model.selectedPaths = ['notes/', 'notes/source.mdx', 'images/logo.png'];
    screen.getByTestId('tree-focus-target').focus();
    await pressKey('{Delete}');

    await screen.findByTestId('delete-confirmation-dialog');
    expect(deleteConfirmationProps?.customTitle).toBe('Delete selected items');
    expect(deleteConfirmationProps?.customDescription).toContain('2 selected items');
  });

  test('desktop duplicate event bus duplicates an asset target the sidebar has not listed yet', async () => {
    copyPath = 'images/logo copy.png';
    renderFileTree();
    await waitForListing();
    fetchCalls = [];

    act(() => {
      emitFileTreeMenuActionDuplicate(ASSET_NAVIGATION_TARGET);
    });

    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    expect(duplicateCalls()[0]).toMatchObject({
      kind: 'asset',
      path: 'images/logo.png',
    });
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'File duplicated', description: 'images/logo copy.png' }),
      ),
    );
  });

  test('tab delete event opens the sidebar confirmation before any delete side effect', async () => {
    renderFileTree();
    await waitForListing();
    fetchCalls = [];

    act(() => {
      emitFileTreeMenuActionDelete({
        kind: 'folder',
        target: 'notes',
        folderPath: 'notes',
      } satisfies ResolvedNavigationTarget);
    });

    await screen.findByTestId('delete-confirmation-dialog');
    expect(deleteConfirmationProps?.itemName).toBe('notes/');
    expect(deletePathCalls()).toHaveLength(0);

    await act(async () => {
      await deleteConfirmationProps?.onDelete?.();
    });

    await waitFor(() => expect(deletePathCalls()).toHaveLength(1));
    expect(deletePathCalls()[0]).toMatchObject({
      kind: 'folder',
      path: 'notes',
      id: NOTES_ID,
    });
  });

  test('store-backed tab delete event posts the selected document after confirmation', async () => {
    setBrainRuntime(true);
    renderFileTree();
    fetchCalls = [];

    act(() => {
      emitFileTreeMenuActionDelete({
        kind: 'doc',
        target: 'notes/source.mdx',
        documentPath: 'notes/source.mdx',
      } satisfies ResolvedNavigationTarget);
    });

    await screen.findByTestId('delete-confirmation-dialog');
    expect(deletePathCalls()).toHaveLength(0);

    await act(async () => {
      await deleteConfirmationProps?.onDelete?.();
    });

    await waitFor(() => expect(deletePathCalls()).toHaveLength(1));
    expect(deletePathCalls()[0]).toMatchObject({
      kind: 'document',
      path: 'notes/source.mdx',
      id: SOURCE_ID,
    });
  });

  const SOURCE_NAVIGATION_TARGET = {
    kind: 'doc',
    target: 'notes/source.mdx',
    documentPath: 'notes/source.mdx',
  } satisfies ResolvedNavigationTarget;

  test.each([
    {
      item: 'page',
      target: SOURCE_NAVIGATION_TARGET,
      committed: true,
      clears: ['notes/source.mdx'],
    },
    { item: 'attachment', target: ASSET_NAVIGATION_TARGET, committed: true, clears: [] },
    { item: 'page', target: SOURCE_NAVIGATION_TARGET, committed: false, clears: null },
  ] satisfies {
    item: string;
    target: ResolvedNavigationTarget;
    committed: boolean;
    clears: string[] | null;
  }[])(
    'a $item delete refusal with committed $committed shows its title and clears the item only when the delete stands',
    async ({ target, committed, clears }) => {
      setBrainRuntime(true);
      const title = `Trash failed, committed ${String(committed)}`;
      deleteAnswer = () => publicApiError(503, 'STORAGE_ERROR', title, { committed });
      renderFileTree();
      reconcileLocalRemovalMock.mockClear();

      act(() => emitFileTreeMenuActionDelete(target));
      await screen.findByTestId('delete-confirmation-dialog');
      await act(async () => {
        await deleteConfirmationProps?.onDelete?.();
      });

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith(expect.objectContaining({ title: title })),
      );
      expect(deletePathCalls()).toHaveLength(1);
      expect(reconcileLocalRemovalMock.mock.calls).toEqual(
        clears === null ? [] : [[expect.objectContaining({ documentPathsToClear: clears })]],
      );
    },
  );

  test('delete event bus drops .openknowledge targets before opening confirmation', async () => {
    renderFileTree();
    await waitForListing();
    fetchCalls = [];

    act(() => {
      emitFileTreeMenuActionDelete({
        kind: 'folder',
        target: '.openknowledge',
        folderPath: '.openknowledge',
      } satisfies ResolvedNavigationTarget);
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deletePathCalls()).toHaveLength(0);
    expect(screen.queryByTestId('delete-confirmation-dialog')).toBeNull();
  });

  test('row menu Copy path hides Full path in a browser tab on a server without local files', async () => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false } });
    renderFileTree();

    await openRowMenu();
    expect(await screen.findByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Copy path' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');
describe('FileTree file operation undo and redo in a brain with a trash', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  async function pressFileOpChord(redo = false): Promise<void> {
    const modifier = isMacOS() ? 'Meta' : 'Control';
    await userEvent.keyboard(
      redo ? `{${modifier}>}{Shift>}Z{/Shift}{/${modifier}}` : `{${modifier}>}z{/${modifier}}`,
    );
  }

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'file', path: 'notes/source.mdx' };
    closeMenuMock = vi.fn<CloseMenu>(() => {});
    copyPath = 'notes/source copy.mdx';
    duplicateAnswer = null;
    duplicateGate = null;
    duplicateFetchError = null;
    fetchCalls = [];
    extraDocuments = [];
    deleteAnswer = deletedForGood;
    vi.stubGlobal('fetch', makeFetchMock());
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    __resetContentTrashForTests();
    setContentTrashRetentionDays(30);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
    __resetContentTrashForTests();
  });

  async function renameSourceToIdeas(): Promise<void> {
    renderFileTree();
    await waitFor(() => expect(model.getItem('notes/source.mdx')).not.toBeNull());
    act(() => {
      treeOptions.renaming.onRename({
        sourcePath: 'notes/source.mdx',
        destinationPath: 'notes/ideas.mdx',
        isFolder: false,
      });
    });
    await waitFor(() => expect(renamePathCalls()).toHaveLength(1));
    expect(renamePathCalls()[0]).toMatchObject({
      kind: 'document',
      id: SOURCE_ID,
      body: { path: 'notes/ideas.mdx' },
    });
  }

  test('without a trash, Cmd/Ctrl+Z after a rename does nothing to files', async () => {
    setContentTrashRetentionDays(undefined);
    await renameSourceToIdeas();
    await waitFor(() =>
      expect(screen.getByTestId('fake-pierre-tree').getAttribute('data-state')).toBe('idle'),
    );
    await pressFileOpChord();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(renamePathCalls()).toHaveLength(1);
  });
});

async function deleteSource(): Promise<void> {
  renderFileTree();
  await waitFor(() => expect(model.getItem('notes/source.mdx')).not.toBeNull());
  fetchCalls = [];
  act(() => {
    emitFileTreeMenuActionDelete({
      kind: 'doc',
      target: 'notes/source.mdx',
      documentPath: 'notes/source.mdx',
    } satisfies ResolvedNavigationTarget);
  });
  await screen.findByTestId('delete-confirmation-dialog');
  await act(async () => {
    await deleteConfirmationProps?.onDelete?.();
  });
  await waitFor(() => expect(deletePathCalls()).toHaveLength(1));
}

describe('FileTree delete whose trash step failed', () => {
  const trashFailed = (committed: boolean) => () =>
    publicApiError(503, 'STORAGE_ERROR', 'Trash failed.', { committed });

  function undoAction(): (() => void) | undefined {
    const action = toastMock.mock.calls.find(
      ([notice]) => notice.title === 'Moved source.mdx to the Trash',
    )?.[0].actions?.main;
    return action?.kind === 'act' ? () => action.onSelect(document.body) : undefined;
  }

  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'file', path: 'notes/source.mdx' };
    closeMenuMock = vi.fn<CloseMenu>(() => {});
    fetchCalls = [];
    extraDocuments = [];
    deleteConfirmationProps = null;
    vi.stubGlobal('fetch', makeFetchMock());
    toastMock.mockClear();
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    reconcileLocalRemovalMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    __resetContentTrashForTests();
    setContentTrashRetentionDays(30);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    deleteAnswer = deletedForGood;
    consoleWarnSpy.mockRestore();
    __resetContentTrashForTests();
  });

  test('a delete the trash could not keep at all leaves the tree with nothing to undo', async () => {
    deleteAnswer = trashFailed(true);
    await deleteSource();

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Trash failed.' }),
      ),
    );
    expect(reconcileLocalRemovalMock).toHaveBeenCalledWith(
      expect.objectContaining({
        documentPathsToClear: expect.arrayContaining(['notes/source.mdx']),
      }),
    );
    expect(hasFileOp('undo')).toBe(false);
    expect(undoAction()).toBeUndefined();
  });

  test('undo restores each of two deleted pages, and a redo refused half way keeps the first undoable', async () => {
    extraDocuments = [
      {
        kind: 'document',
        documentPath: 'notes/other.md',
        docExt: '.md',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
    ];
    deleteAnswer = trashedUnderItsOwnEntry;
    renderFileTree();
    await waitFor(() => expect(model.getItem('notes/other.md')).not.toBeNull());
    focusTreeRow('notes/source.mdx');
    model.selectedPaths = ['notes/source.mdx', 'notes/other.md'];
    await pressKey('{Delete}');
    await screen.findByTestId('delete-confirmation-dialog');
    await act(async () => {
      await deleteConfirmationProps?.onDelete?.();
    });
    await act(async () => {
      await undoOrRedoFileOp('undo');
    });
    expect(
      restoredEntries()
        .map((entryId) => trashedPaths.get(entryId))
        .toSorted(),
    ).toEqual(['notes/other.md', 'notes/source.mdx']);

    fetchCalls = [];
    deleteAnswer = (change) =>
      deletePathCalls().length === 1
        ? trashedUnderItsOwnEntry(change)
        : publicApiError(409, 'CONCURRENT_OVERWRITE_REFUSED', 'In conflict');
    const redone = undoOrRedoFileOp('redo');
    await screen.findByTestId('delete-confirmation-dialog');
    await act(async () => {
      await deleteConfirmationProps?.onDelete?.();
      await redone;
    });
    expect(deletePathCalls()).toHaveLength(2);
    await act(async () => {
      await undoOrRedoFileOp('undo');
    });

    expect(restoredEntries()).toEqual([[...trashedPaths.keys()].at(-1)]);
  });

  test('a folder that takes the path of one still waiting to be deleted is left alone', async () => {
    const folder = (path: string, folderId?: string) =>
      ({
        kind: 'folder',
        path,
        size: 0,
        modified: '2026-05-18T00:00:00.000Z',
        ...(folderId === undefined ? {} : { folderId }),
      }) as FileEntry;
    const newcomer = fixtureId('folder', 'elsewhere/newcomer');
    const asked = ['notes/first', 'notes/second'].map((path) => fixtureId('folder', path));
    const firstAnswer = Promise.withResolvers<void>();
    extraDocuments = [folder('notes/first'), folder('notes/second')];
    deleteAnswer = async (change) => {
      if (deletePathCalls().length === 1) await firstAnswer.promise;
      return fileDeletedAnswer(change, null);
    };
    renderFileTree();
    await waitFor(() => expect(model.getItem('notes/second/')).not.toBeNull());
    focusTreeRow('notes/first/');
    model.selectedPaths = ['notes/first/', 'notes/second/'];
    await pressKey('{Delete}');
    await screen.findByTestId('delete-confirmation-dialog');
    const deleting = Promise.resolve(deleteConfirmationProps?.onDelete?.());
    await waitFor(() => expect(deletePathCalls()).toHaveLength(1));

    extraDocuments = [folder('notes/second', newcomer), folder('notes/third')];
    act(() => emitDocumentsChanged(['files'], { dirs: ['notes'] }));
    await waitFor(() => expect(model.getItem('notes/third/')).not.toBeNull());
    firstAnswer.resolve();
    await act(async () => {
      await deleting;
    });

    expect(deletePathCalls().map(({ id }) => id)).toEqual(asked);
  });

  test('a trash failure that deleted nothing stays an ordinary failed delete', async () => {
    deleteAnswer = trashFailed(false);
    await deleteSource();

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Trash failed.' }),
      ),
    );
    expect(reconcileLocalRemovalMock).not.toHaveBeenCalled();
    expect(model.getItem('notes/source.mdx')).not.toBeNull();
    expect(hasFileOp('undo')).toBe(false);
  });
});

describe('FileTree delete of an attachment on a brain with no trash', () => {
  async function confirmDeleteOf(...paths: string[]): Promise<void> {
    model.focusedPath = null;
    model.selectedPaths = paths;
    screen.getByTestId('tree-focus-target').focus();
    await pressKey('{Delete}');
    await screen.findByTestId('delete-confirmation-dialog');
  }

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'file', path: 'notes/source.mdx' };
    closeMenuMock = vi.fn<CloseMenu>(() => {});
    fetchCalls = [];
    extraDocuments = [];
    deleteConfirmationProps = null;
    vi.stubGlobal('fetch', makeFetchMock());
    toastMock.mockClear();
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    __resetContentTrashForTests();
    setDeleteUndo(true);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    deleteAnswer = deletedForGood;
    __resetContentTrashForTests();
  });

  test('a brain that restores nothing keeps saying the attachment delete cannot be undone', async () => {
    setDeleteUndo(false);
    renderFileTree();
    await revealAssetFolder();

    await confirmDeleteOf('images/logo.png');
    expect(deleteConfirmationProps?.customDescription).toBeUndefined();
  });
});
