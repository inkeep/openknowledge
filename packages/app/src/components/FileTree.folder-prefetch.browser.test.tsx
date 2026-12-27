import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { parkPointerInCorner } from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import { treeRow } from './file-tree-window.test-helper';

const MODIFIED = '2026-10-14T00:00:00.000Z';
const UNLINKED = { isSymlink: false, targetPath: null } as const;
const DOCUMENTS: readonly DocumentListEntry[] = [
  {
    kind: 'folder',
    path: 'archive',
    docExt: '',
    size: 0,
    modified: MODIFIED,
    hasChildren: true,
    ...UNLINKED,
  },
  {
    kind: 'document',
    documentPath: 'archive/old.md',
    path: 'archive/old.md',
    docExt: '.md',
    size: 1,
    modified: MODIFIED,
    ...UNLINKED,
  },
  {
    kind: 'document',
    documentPath: 'readme.md',
    path: 'readme.md',
    docExt: '.md',
    size: 1,
    modified: MODIFIED,
    ...UNLINKED,
  },
];

let listedDocuments: readonly DocumentListEntry[] = [];
let listingRevision = 1;

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activePath: 'notes/other.md',
      activeTarget: { kind: 'doc', target: 'notes/other.md', documentPath: 'notes/other.md' },
      closeTabs: () => {},
      closeDocument: () => {},
      isNewTabActive: false,
      openTarget: () => {},
      prewarm: () => {},
      reconcileLocalRemoval: async () => {},
      reconcileLocalRename: async () => {},
      setSkillsSidebar: () => {},
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble({ addPage: () => {} }) };
});

vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return { ...actual, useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }) };
});

vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useInstalledAgents')>();
  return { ...actual, useInstalledAgents: () => ({ states: {} }) };
});

vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
  };
});

const { FileTree } = await import('./FileTree');

function childrenRequests(fetchSpy: MockInstance<typeof fetch>, parentPath: string): number {
  return fetchSpy.mock.calls.filter(([input, init]) => {
    const request = parseNamespaceRequest(String(input), init);
    return request?.kind === 'children' && request.parentPath === parentPath;
  }).length;
}

describe('FileTree folder prefetch on hover', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    listedDocuments = [];
    listingRevision = 1;
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const namespaceRequest = parseNamespaceRequest(url, init);
      if (namespaceRequest)
        return namespaceListingResponse(namespaceRequest, listedDocuments, {
          revision: listingRevision,
        });
      if (/\/v1\/brains\/[^/]+$/.test(url)) {
        return Response.json({
          kind: 'local',
          id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
          name: 'Notes',
          folder: '/tmp/open-knowledge',
        });
      }
      return Response.json({});
    });
  });

  afterEach(() => {
    cleanup();
    fetchSpy.mockRestore();
  });

  test('a tree that starts empty fetches a folder ahead once rows arrive and the pointer rests on it', async () => {
    await parkPointerInCorner(userEvent);
    renderWithI18n(
      <div className="flex h-96 w-72 flex-col">
        <FileTree />
      </div>,
    );
    await screen.findByText('No files yet.');
    expect(page.getByRole('tree').query()).toBeNull();

    listingRevision = 2;
    listedDocuments = DOCUMENTS;
    act(() => emitDocumentsChanged(['files']));
    await expect.element(treeRow('readme.md')).toBeVisible();
    const archive = treeRow('archive');
    await expect.element(archive).toBeVisible();
    expect(childrenRequests(fetchSpy, 'archive')).toBe(0);

    await archive.hover();

    await waitFor(() => expect(childrenRequests(fetchSpy, 'archive')).toBe(1));
  });
});

expectPageListDoublesToConform('usePageList');
