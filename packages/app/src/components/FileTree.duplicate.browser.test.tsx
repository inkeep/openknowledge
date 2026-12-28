import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { type MouseEventHandler, type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import type { Notice } from '@/lib/toast';
import {
  callBrainFilesByFetch,
  publicApiError,
  trashRestoreEntryId,
} from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  fixtureId,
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
let duplicateResponse: unknown;
let duplicateStatus = 200;
let duplicateGate: Promise<void> | null = null;
let duplicateFetchError: Error | null = null;
let fetchCalls: FetchCall[] = [];
let extraDocuments: FileEntry[] = [];
let renameReplies: Array<{ status: number; body: unknown }> = [];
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

function duplicateCalls() {
  return fetchCalls.filter((call) => call.url === 'brain:duplicateItem');
}

function renamePathCalls() {
  return fetchCalls.filter((call) => call.url === 'brain:moveItem');
}

function deletePathCalls() {
  return fetchCalls.filter((call) => call.url === 'brain:deleteItem');
}

function restoreCalls() {
  return fetchCalls.filter((call) => trashRestoreEntryId(call.url) !== null);
}

function requestBody(call: FetchCall | undefined): unknown {
  return sentFileChange(call?.init?.body);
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

let deletePathReply: { readonly body: unknown; readonly status: number } = {
  body: { deletedPaths: [], trashEntryId: null },
  status: 200,
};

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
    if (url === 'brain:deleteItem')
      return jsonResponse(deletePathReply.body, deletePathReply.status);
    const id = trashRestoreEntryId(url);
    if (id !== null) {
      return jsonResponse({
        entry: {
          id,
          kind: 'document',
          path: 'notes/source copy.mdx',
          deletedAt: new Date(1).toISOString(),
          createdAt: new Date(1).toISOString(),
          expiresAt: new Date(2).toISOString(),
          bytes: 1,
          fileCount: 1,
        },
        restoredPath: 'notes/source copy.mdx',
        filesMissing: false,
      });
    }
    if (url === 'brain:moveItem') {
      const reply = renameReplies.shift();
      if (reply) return jsonResponse(reply.body, reply.status);
      return jsonResponse({ renamed: [], renamedAssets: [], rewrittenDocs: [] });
    }
    if (url === 'brain:duplicateItem') {
      if (duplicateGate) await duplicateGate;
      if (duplicateFetchError) throw duplicateFetchError;
      const dup = duplicateResponse as { kind?: string; path?: string } | undefined;
      if (duplicateStatus === 200 && dup?.kind === 'folder' && typeof dup.path === 'string') {
        extraDocuments = [
          { kind: 'folder', path: dup.path, size: 0, modified: '2026-05-18T00:00:00.000Z' },
        ];
      }
      if (duplicateStatus === 200 && dup?.kind === 'asset' && typeof dup.path === 'string') {
        extraDocuments = [
          {
            kind: 'asset',
            path: dup.path,
            assetExt: '.png',
            mediaKind: 'image',
            referencedBy: [],
            size: 1,
            modified: '2026-05-18T00:00:00.000Z',
          } as FileEntry,
        ];
      }
      return jsonResponse(duplicateResponse, duplicateStatus);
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

let throughPublicApi = false;
vi.doMock('@/lib/brain-api-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-api-fetch')>();
  return {
    ...actual,
    callBrainFiles: (...call: Parameters<typeof actual.callBrainFiles>) =>
      (throughPublicApi ? actual.callBrainFiles : callBrainFilesByFetch)(...call),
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

const ASSET_COPY_RESPONSE = {
  kind: 'asset',
  path: 'images/logo copy.png',
  duplicatedPaths: [],
} as const;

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
    duplicateResponse = {
      kind: 'file',
      path: 'notes/source copy.mdx',
      duplicatedPaths: ['notes/source copy.mdx'],
    };
    duplicateStatus = 200;
    duplicateGate = null;
    duplicateFetchError = null;
    fetchCalls = [];
    extraDocuments = [];
    deleteConfirmationProps = null;
    deletePathReply = { body: { deletedPaths: [], trashEntryId: null }, status: 200 };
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
    throughPublicApi = false;
    Reflect.deleteProperty(window, 'okDesktop');
  });

  test('a duplicate answered after the brain changed opens nothing and records nothing in the brain now shown', async () => {
    const { promise, resolve: releaseDuplicate } = Promise.withResolvers<void>();
    duplicateGate = promise;
    renderFileTree();

    await chooseRowMenuItem(/duplicate/i);
    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    act(() => switchBrainScope({ brainPath: null }));
    expect(screen.getByTestId('fake-pierre-tree').getAttribute('data-state')).toBe('busy');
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
    duplicateFetchError = new Error('network offline');
    renderFileTree();

    await chooseRowMenuItem(/duplicate/i);
    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    act(() => switchBrainScope({ brainPath: null }));
    expect(screen.getByTestId('fake-pierre-tree').getAttribute('data-state')).toBe('busy');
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
    duplicateResponse = {
      kind: 'file',
      path: 'Makefile copy',
      duplicatedPaths: ['Makefile copy'],
    };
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

  test('a duplicate answered with a kind this version does not know is reconciled from the listing, without opening the copy or offering Undo', async () => {
    duplicateResponse = {
      kind: 'bundle',
      path: 'notes/source copy.mdx',
      duplicatedPaths: ['notes/source copy.mdx'],
    };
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
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('duplicate response is schema-validated before UI reconciliation', async () => {
    duplicateResponse = {
      kind: 'file',
      path: 42,
      duplicatedPaths: 'not-an-array',
    };
    renderFileTree();

    fetchCalls = [];
    await chooseRowMenuItem(/duplicate/i);

    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    expect(addPageMock).not.toHaveBeenCalled();
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      '[parse-server-response] schema drift:',
      'duplicate-path',
      'bodyShape=',
      ['kind', 'path', 'duplicatedPaths'],
      'issues=',
      expect.any(Array),
    );
    expect(addPageMock).not.toHaveBeenCalled();
    expect(openTargetMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Duplicate succeeded but the sidebar may be out of date — refresh to resync',
      }),
    );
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
    duplicateResponse = {
      kind: 'file',
      path: 'notes/diagram copy.mmd',
      duplicatedPaths: ['notes/diagram copy.mmd'],
    };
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
    expect(requestBody(duplicateCalls()[0])).toEqual({
      kind: 'file',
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
    duplicateResponse = ASSET_COPY_RESPONSE;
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
    expect(sentFileChange(duplicateCalls()[0]?.init?.body)).toMatchObject({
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
    duplicateResponse = ASSET_COPY_RESPONSE;
    renderFileTree();
    await waitForListing();
    fetchCalls = [];

    act(() => {
      emitFileTreeMenuActionDuplicate(ASSET_NAVIGATION_TARGET);
    });

    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    expect(sentFileChange(duplicateCalls()[0]?.init?.body)).toEqual({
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
    expect(sentFileChange(deletePathCalls()[0]?.init?.body)).toEqual({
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
    expect(sentFileChange(deletePathCalls()[0]?.init?.body)).toEqual({
      kind: 'file',
      path: 'notes/source.mdx',
      id: SOURCE_ID,
    });
  });

  test.each([
    ['deleted-in-trash', { trashEntryId: 'entry-1' }, true],
    ['deleted-not-in-trash', {}, true],
    ['nothing-deleted', {}, false],
  ] as const)(
    'a %s trash failure shows its title and clears the page only when the delete stands',
    async (deleteOutcome, extra, stands) => {
      setBrainRuntime(true);
      const title = `Trash failed: ${deleteOutcome}`;
      deletePathReply = {
        status: 500,
        body: {
          type: 'urn:openknowledge:error:trash-failed',
          title,
          status: 500,
          deleteOutcome,
          deletedPaths: stands ? ['notes/source.mdx'] : [],
          ...extra,
        },
      };
      renderFileTree();
      reconcileLocalRemovalMock.mockClear();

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

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith(expect.objectContaining({ title: title })),
      );
      expect(reconcileLocalRemovalMock.mock.calls).toEqual(
        stands ? [[expect.objectContaining({ documentPathsToClear: ['notes/source.mdx'] })]] : [],
      );
    },
  );

  test.each([
    [true, true],
    [false, false],
  ] as const)(
    'a /v1 delete refusal with committed %s clears the page only when the delete stands',
    async (committed, stands) => {
      setBrainRuntime(true);
      throughPublicApi = true;
      const title = `Trash failed, committed ${String(committed)}`;
      const answerLegacy = globalThis.fetch;
      const publicDeletes: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          const action = parseFileActionRequest(url, init);
          if (action?.action !== 'delete' || action.id !== SOURCE_ID)
            return answerLegacy(input, init);
          publicDeletes.push(url);
          return publicApiError(503, 'SERVICE_UNAVAILABLE', title, {
            reason: 'storage_error',
            committed,
          });
        }),
      );
      renderFileTree();
      reconcileLocalRemovalMock.mockClear();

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

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith(expect.objectContaining({ title: title })),
      );
      expect(publicDeletes).toHaveLength(1);
      expect(deletePathCalls()).toEqual([]);
      expect(reconcileLocalRemovalMock.mock.calls).toEqual(
        stands ? [[expect.objectContaining({ documentPathsToClear: ['notes/source.mdx'] })]] : [],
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

  function renamed(fromPath: string, toPath: string) {
    return {
      status: 200,
      body: { renamed: [{ fromPath, toPath }], renamedAssets: [] },
    };
  }

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'file', path: 'notes/source.mdx' };
    closeMenuMock = vi.fn<CloseMenu>(() => {});
    duplicateResponse = {
      kind: 'file',
      path: 'notes/source copy.mdx',
      duplicatedPaths: ['notes/source copy.mdx'],
    };
    duplicateStatus = 200;
    duplicateGate = null;
    duplicateFetchError = null;
    fetchCalls = [];
    extraDocuments = [];
    renameReplies = [];
    deletePathReply = { body: { deletedPaths: [], trashEntryId: null }, status: 200 };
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
    renameReplies = [renamed('notes/source.mdx', 'notes/ideas.mdx')];
    act(() => {
      treeOptions.renaming.onRename({
        sourcePath: 'notes/source.mdx',
        destinationPath: 'notes/ideas.mdx',
        isFolder: false,
      });
    });
    await waitFor(() => expect(renamePathCalls()).toHaveLength(1));
    expect(requestBody(renamePathCalls()[0])).toEqual({
      kind: 'file',
      fromPath: 'notes/source.mdx',
      toPath: 'notes/ideas.mdx',
      id: SOURCE_ID,
    });
  }

  test('without a trash, Cmd/Ctrl+Z after a rename does nothing to files', async () => {
    setContentTrashRetentionDays(undefined);
    await renameSourceToIdeas();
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
  function trashFailure(deleteOutcome: string, extra: Record<string, unknown> = {}) {
    return {
      status: 500,
      body: {
        type: 'urn:openknowledge:error:trash-failed',
        title: `Trash failed: ${deleteOutcome}`,
        status: 500,
        deleteOutcome,
        deletedPaths: deleteOutcome === 'nothing-deleted' ? [] : ['notes/source.mdx'],
        ...extra,
      },
    };
  }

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
    deletePathReply = { body: { deletedPaths: [], trashEntryId: null }, status: 200 };
    consoleWarnSpy.mockRestore();
    __resetContentTrashForTests();
  });

  test('a delete the trash could only partly keep leaves the tree and can still be undone', async () => {
    deletePathReply = trashFailure('deleted-in-trash', { trashEntryId: 'kept-entry' });
    await deleteSource();

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Trash failed: deleted-in-trash' }),
      ),
    );
    expect(reconcileLocalRemovalMock).toHaveBeenCalledWith(
      expect.objectContaining({
        documentPathsToClear: expect.arrayContaining(['notes/source.mdx']),
      }),
    );
    expect(hasFileOp('undo')).toBe(true);
    const undo = undoAction();
    expect(undo).toBeTypeOf('function');

    await act(async () => {
      undo?.();
    });
    await waitFor(() =>
      expect(fetchCalls.filter((call) => trashRestoreEntryId(call.url) !== null)).toHaveLength(1),
    );
    const [restore] = fetchCalls.filter((call) => trashRestoreEntryId(call.url) !== null);
    expect(trashRestoreEntryId(restore?.url ?? '')).toBe('kept-entry');
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Restored source.mdx' }),
      ),
    );
  });

  test('a delete the trash could not keep at all leaves the tree with nothing to undo', async () => {
    deletePathReply = trashFailure('deleted-not-in-trash');
    await deleteSource();

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Trash failed: deleted-not-in-trash' }),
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

  test('redoing a delete that the trash only partly kept can be undone again', async () => {
    deletePathReply = { body: { deletedPaths: [], trashEntryId: 'first' }, status: 200 };
    await deleteSource();
    await act(async () => {
      undoAction()?.();
    });
    await waitFor(() => expect(restoreCalls()).toHaveLength(1));

    deletePathReply = trashFailure('deleted-in-trash', { trashEntryId: 'second' });
    await act(async () => {
      await undoOrRedoFileOp('redo');
    });
    expect(deletePathCalls()).toHaveLength(2);
    expect(toastErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn't redo the change to source.mdx: Trash failed: deleted-in-trash",
      }),
    );
    expect(hasFileOp('undo')).toBe(true);

    await act(async () => {
      await undoOrRedoFileOp('undo');
    });
    expect(restoreCalls()).toHaveLength(2);
    expect(trashRestoreEntryId(restoreCalls()[1]?.url ?? '')).toBe('second');
  });

  test('a trash failure that deleted nothing stays an ordinary failed delete', async () => {
    deletePathReply = trashFailure('nothing-deleted');
    await deleteSource();

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Trash failed: nothing-deleted' }),
      ),
    );
    expect(reconcileLocalRemovalMock).not.toHaveBeenCalled();
    expect(model.getItem('notes/source.mdx')).not.toBeNull();
    expect(hasFileOp('undo')).toBe(false);
  });
});

describe('FileTree delete reply from an earlier local server', () => {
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
    reconcileLocalRemovalMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    __resetContentTrashForTests();
    setContentTrashRetentionDays(30);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    deletePathReply = { body: { deletedPaths: [], trashEntryId: null }, status: 200 };
    consoleWarnSpy.mockRestore();
    __resetContentTrashForTests();
  });

  test('a reply without trashEntryId still clears every document it names', async () => {
    deletePathReply = {
      body: { deletedPaths: ['notes/source.mdx', 'notes/unlisted.md'] },
      status: 200,
    };
    await deleteSource();

    await waitFor(() =>
      expect(reconcileLocalRemovalMock).toHaveBeenCalledWith(
        expect.objectContaining({
          documentPathsToClear: expect.arrayContaining(['notes/source.mdx', 'notes/unlisted.md']),
        }),
      ),
    );
    expect(
      consoleWarnSpy.mock.calls.filter(([message]: unknown[]) =>
        String(message).includes('schema drift'),
      ),
    ).toEqual([]);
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
    deletePathReply = { body: { deletedPaths: [], trashEntryId: null }, status: 200 };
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
