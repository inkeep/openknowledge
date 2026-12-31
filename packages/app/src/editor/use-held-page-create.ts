import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { useEffect, useRef } from 'react';
import {
  holdPendingTreeCreate,
  releaseAfterFolderReread,
} from '@/components/file-tree-pending-creates';
import { usePageList } from '@/components/PageListContext';
import { useDocumentContext } from '@/editor/DocumentContext';
import { docTabId } from '@/editor/editor-tabs';
import { notePageCreatedHere } from '@/editor/pages-created-here';
import type { ProviderPool } from '@/editor/provider-pool';
import { beginCreatedFileFocus, moveCreatedFileFocus } from '@/editor/rename-focus-intent';
import { moveArrivalEditorFocus, requestArrivalEditorFocus } from '@/lib/arrival-editor-focus';
import { brainOpenAllowsEditing } from '@/lib/brain-open-store';
import { getBrainScope, getBrainScopeGeneration } from '@/lib/brain-scope';
import {
  createPageErrorMessage,
  nextFreePagePath,
  registerCreatedPage,
  showCreatePageError,
  writeCreatedPageHash,
} from '@/lib/create-page';
import { createPageRequest } from '@/lib/create-page-request';
import {
  createNewPage,
  NEW_PAGE_CREATE_ATTEMPT_MS,
  type NewPageCreateHost,
  type NewPageCreateKey,
  waitToResendCreate,
} from '@/lib/new-page-create';
import {
  notePageCreateRefused,
  notePageCreateSettled,
  notePageCreateStarted,
} from '@/lib/page-create-refusals';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { offlineWithoutServer } from '@/lib/server-reachability';
import { storageLimitRefusing } from '@/lib/workspace-storage-refusal';

export function documentPathDir(documentPath: string): string {
  const slash = documentPath.lastIndexOf('/');
  return slash < 0 ? '' : documentPath.slice(0, slash);
}

export function documentPathLeaf(documentPath: string): string {
  return documentPath.slice(documentPath.lastIndexOf('/') + 1);
}

interface HeldPageCreateOptions {
  readonly fileName?: string;
  readonly reserved?: () => Iterable<string>;
  readonly showCreated?: (documentPath: DocumentPath, documentId: string) => void;
  readonly retrying?: (attempt: Promise<boolean>) => void;
}

export function poolForHeldPage(pool: ProviderPool | null | undefined): ProviderPool | null {
  return pool &&
    !pool.isDisposed &&
    presentedPendingBrain() === null &&
    brainOpenAllowsEditing() &&
    storageLimitRefusing('createDocuments') === null
    ? pool
    : null;
}

export function useHeldPageCreate() {
  const { providerPool, remapTabIds, dropListedTabKey, retireOtherListedKey } =
    useDocumentContext();
  const { pages, addPage } = usePageList();
  const pagesRef = useRef(pages);
  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);

  const takenNames = (
    pool: ProviderPool,
    tried: ReadonlySet<string> = new Set(),
    reserved: Iterable<string> = [],
  ) =>
    new Set([
      ...pagesRef.current,
      ...pool.openPaths(),
      ...pool.documentPathsAwaitingCreate(),
      ...tried,
      ...reserved,
    ]);

  const poolOpeningFirst = () => poolForHeldPage(providerPool);

  const driveHeldCreate = (
    documentPath: DocumentPath,
    pool: ProviderPool,
    createKey: NewPageCreateKey,
    options: HeldPageCreateOptions = {},
  ): Promise<void> => {
    dropListedTabKey(documentPath);
    notePageCreateStarted(documentPath);
    const brainPath = getBrainScope().brainPath;
    const dir = documentPathDir(documentPath);
    const holdRow = (name: string) => holdPendingTreeCreate('file', name, { awaitingCreate: true });
    let row = holdRow(documentPath);
    const moveHeldPage = (
      fromDocumentPath: DocumentPath,
      toDocumentPath: DocumentPath,
    ): boolean => {
      const moved = pool.moveAwaitingCreate(fromDocumentPath, toDocumentPath, (fromShown) => {
        moveArrivalEditorFocus(brainPath, fromDocumentPath, toDocumentPath, fromShown);
        moveCreatedFileFocus(fromDocumentPath, toDocumentPath);
        notePageCreatedHere(toDocumentPath);
        remapTabIds(
          (tabId) => (tabId === docTabId(fromDocumentPath) ? docTabId(toDocumentPath) : tabId),
          {
            routeWrite: 'replace-or-keep',
          },
        );
      });
      if (!moved) return false;
      notePageCreateStarted(toDocumentPath);
      notePageCreateSettled(fromDocumentPath);
      row.moveTo(toDocumentPath);
      return true;
    };
    const poolDisposed = new AbortController();
    pool.addDisposeListener(() => {
      poolDisposed.abort();
      row.release();
    });
    const refuseHeld: NewPageCreateHost['refused'] = (refusedPath, error, retry) => {
      console.warn('[held-page-create] could not confirm a new page', {
        documentPath: refusedPath,
        status: error.kind === 'http' ? error.status : null,
        title: error.kind === 'http' ? (error.title ?? null) : null,
      });
      row.release();
      if (retry === undefined) {
        pool.noteCreateRefused(refusedPath, {
          committed: error.kind === 'unconfirmed' && error.committed === true,
        });
        showCreatePageError(error);
        return;
      }
      if (error.kind === 'http' && (error.brainOpenFailed === true || error.outOfStorage === true))
        showCreatePageError(error);
      if (pool.noteCreateRefused(refusedPath) === 'abandoned') return;
      notePageCreateRefused(
        refusedPath,
        () => {
          if (!pool.beginCreateRetry(refusedPath, retry.key)) return Promise.resolve(false);
          row = holdRow(refusedPath);
          const attempt = retry.run();
          options.retrying?.(attempt);
          return attempt;
        },
        createPageErrorMessage(error),
        'window',
      );
    };
    const requestScope = takeBrainRequestScope();
    const signal = AbortSignal.any([requestScope.signal, poolDisposed.signal]);
    const host: NewPageCreateHost = {
      signal,
      offline: offlineWithoutServer,
      tabClosed: (name) => pool.heldPageTabClosed(name),
      send: async (name, key, recovering) => {
        await pool.noteCreateKey(name, key);
        if (signal.aborted) return { ok: false, error: { kind: 'network', notSent: true } };
        return createPageRequest({ path: name }, requestScope, {
          callerManagedKey: key,
          recovering,
          signal: AbortSignal.timeout(NEW_PAGE_CREATE_ATTEMPT_MS),
        });
      },
      freeName: (tried) =>
        nextFreePagePath(dir, takenNames(pool, tried, options.reserved?.()), options.fileName),
      rename: moveHeldPage,
      created: (sentPath, createdPath, documentId) => {
        if (createdPath !== sentPath && !moveHeldPage(sentPath, createdPath)) return false;
        notePageCreateSettled(createdPath);
        retireOtherListedKey(createdPath, documentId);
        pool.releaseCreated(createdPath, documentId);
        registerCreatedPage(createdPath, addPage);
        if (options.showCreated === undefined) {
          void releaseAfterFolderReread(row, createdPath);
          return true;
        }
        options.showCreated(createdPath, documentId);
        row.release();
        return true;
      },
      refused: refuseHeld,
      waitToResend: waitToResendCreate,
    };
    return createNewPage(documentPath, host, createKey).then(
      () => undefined,
      (err: unknown) => console.warn('[held-page-create] create failed:', err),
    );
  };

  const openBeforeCreate = (
    documentPath: DocumentPath,
    pool: ProviderPool,
    options: HeldPageCreateOptions = {},
  ): Promise<void> | null => {
    const brainPath = getBrainScope().brainPath;
    if (!pool.holdUntilCreated(documentPath)) return null;
    const generation = getBrainScopeGeneration();
    notePageCreatedHere(documentPath);
    requestArrivalEditorFocus(brainPath, documentPath);
    beginCreatedFileFocus(documentPath);
    if (!writeCreatedPageHash(documentPath, generation)) {
      pool.releaseCreated(documentPath);
      return Promise.resolve();
    }
    return driveHeldCreate(documentPath, pool, { kind: 'new' }, options);
  };

  const showHeldPage = (documentPath: DocumentPath): boolean => {
    if (providerPool?.documentPathsAwaitingCreate().includes(documentPath) !== true) return false;
    requestArrivalEditorFocus(getBrainScope().brainPath, documentPath);
    beginCreatedFileFocus(documentPath);
    writeCreatedPageHash(documentPath, getBrainScopeGeneration());
    return true;
  };

  return { takenNames, poolOpeningFirst, driveHeldCreate, openBeforeCreate, showHeldPage };
}
