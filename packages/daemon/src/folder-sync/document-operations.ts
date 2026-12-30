import { isReservedCatalogPath } from '@inkeep/openknowledge-core';
import { decomposedPathSegment } from '@inkeep/openknowledge-core/asset-naming';
import type {
  FolderSyncOperationRefusalReason,
  FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import { cloudEquivalent } from '../asset-model.ts';
import type { SafetyPermit } from '../binding-safety/safety-model.ts';
import {
  beforeCreateSent,
  DocumentAdmissionRefused,
  FolderSyncCreateRefusedError,
  FolderSyncOperationFailedError,
  FolderSyncOutcomeUnknownError,
  FolderSyncSnapshotBusyError,
  FolderSyncUnknownRefusalError,
  failureDetail,
  PageInReservedPathError,
  PageNameNotComposedError,
} from '../failure-classes.ts';
import { type PageDestination, pageDestination } from '../lane.ts';
import type { DaemonLogger } from '../logger.ts';
import { type FolderSyncRenameDependency, type FolderSyncSnapshotEntry, failureOf } from './api.ts';
import type { ContentResult, PlannedOperation } from './executor.ts';
import type { OperationAttempt } from './journal.ts';
import {
  documentContentOf,
  type ItemRef,
  ManifestBuilder,
  ManifestProblemError,
  pathSubjects,
  SnapshotIndex,
} from './manifest.ts';
import { pagePathRefusal } from './path-refusal.ts';
import { refusesThePath } from './refusal-reasons.ts';
import { type AutomaticResult, effectFor, type FolderSyncSession, targetPath } from './session.ts';

export type ConditionalDeleteOutcome =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'absent'; readonly occupied?: boolean }
  | { readonly kind: 'kept'; readonly cloudText: string }
  | {
      readonly kind: 'stale';
      readonly reason: FolderSyncOperationRefusalReason;
      readonly item: ItemRef;
      readonly cloudText: string | null;
    };

export type ConditionalRenameOutcome =
  | { readonly kind: 'renamed'; readonly repairsPending: number }
  | { readonly kind: 'source-gone' }
  | { readonly kind: 'source-moved' }
  | { readonly kind: 'occupied' }
  | { readonly kind: 'name-refused' }
  | { readonly kind: 'stale' };

export interface AdmittedPageCreation {
  readonly destination: PageDestination;
  readonly operationId: string;
  readonly source: string;
  readonly verify: () => Promise<void>;
  readonly assertAdmitted: () => void;
  readonly dispatched: () => void;
}

export type ConditionalCreateOutcome =
  | 'exists'
  | {
      readonly kind: 'populated';
      readonly destination: PageDestination;
      readonly itemId: string;
    }
  | { readonly kind: 'created'; readonly itemId: string | null };

interface InitialPage {
  readonly relPath: string;
  readonly source: string;
  readonly permit: SafetyPermit;
  assertAdmitted(): void;
  prepare(): Promise<void>;
  saveIdentity(itemId: string): void;
}

export type InitialCreateResult =
  | {
      readonly kind: 'created';
      readonly itemId: string;
      readonly documentVersion?: string;
    }
  | { readonly kind: 'exists' }
  | { readonly kind: 'retry' }
  | { readonly kind: 'failed'; readonly error: unknown };

function createdPage(receipt: FolderSyncReceipt | undefined) {
  return {
    kind: 'created' as const,
    itemId: receipt?.item.kind === 'document' ? receipt.item.itemId : null,
  };
}

function createRefusal(relPath: string, reason: FolderSyncOperationRefusalReason) {
  if (reason === 'destination_conflict' || reason === 'parent_changed')
    return { kind: 'exists' } as const;
  return { kind: 'failed', error: new FolderSyncCreateRefusedError(relPath, reason) } as const;
}

function beforeCreation(error: unknown): unknown {
  const failure = failureOf(error);
  return failure?.kind === 'unavailable'
    ? new FolderSyncOperationFailedError(failureDetail(error), failure, { beforeSend: true })
    : beforeCreateSent(error);
}

function initialPlanningFailure(relPath: string, error: unknown): InitialCreateResult {
  if (failureOf(error)?.kind === 'invalid') return { kind: 'retry' };
  if (error instanceof FolderSyncOperationFailedError && error.stop.kind === 'refused') {
    const { stop } = error;
    if (
      stop.reason === 'invalid_manifest' ||
      stop.reason === 'manifest_too_large' ||
      ('status' in stop && stop.status === 413)
    )
      return { kind: 'retry' };
    if (stop.reason === 'storage_full') return createRefusal(relPath, stop.reason);
  }
  return { kind: 'failed', error: beforeCreation(error) };
}

class FolderSyncDependencyError extends Error {
  constructor(path: string, reason: string) {
    super(`the links into '${path}' could not all be found (${reason}); the rename waits`);
    this.name = 'FolderSyncDependencyError';
  }
}

type DocumentEntry = Extract<FolderSyncSnapshotEntry, { kind: 'document' }>;
type CompleteDependency = Extract<FolderSyncRenameDependency, { kind: 'complete' }>;

function decomposedNewName(relPath: string, view: SnapshotIndex): string | undefined {
  const segments = relPath.split('/');
  return segments.find((segment, index) => {
    if (decomposedPathSegment(segment) === undefined) return false;
    if (index === segments.length - 1) return true;
    const folder = segments
      .slice(0, index + 1)
      .join('/')
      .normalize('NFC');
    return view.at(folder)?.kind !== 'folder';
  });
}

function documentAt(view: SnapshotIndex, path: string): DocumentEntry | 'absent' | 'busy' {
  const entry = view.at(path);
  if (entry === undefined || entry.kind === 'unavailable') return 'busy';
  if (entry.kind === 'document') return entry;
  return 'absent';
}

export class FolderSyncDocuments {
  readonly #session: FolderSyncSession;
  readonly #log: DaemonLogger;

  constructor(session: FolderSyncSession, log: DaemonLogger) {
    this.#session = session;
    this.#log = log;
  }

  async locate(pageId: string): Promise<DocumentEntry | null> {
    const identity = await this.#session.ready();
    const item: ItemRef = { kind: 'document', itemId: pageId };
    const snapshot = await this.#session.api.snapshot(identity, [{ kind: 'item', item }]);
    const entry = new SnapshotIndex(snapshot.entries).item(item);
    if (entry?.kind === 'missing') return null;
    if (entry?.kind !== 'document' || entry.item.itemId !== pageId)
      throw new FolderSyncSnapshotBusyError(pageId);
    return entry;
  }

  delete(
    relPath: string,
    accept: (cloudText: string) => boolean,
    permit?: SafetyPermit,
    target?: ItemRef | null,
    onRefused?: (item: ItemRef) => void,
  ): Promise<ConditionalDeleteOutcome> {
    const cloudPath = relPath.normalize('NFC');
    return this.#session.exclusive(async (identity) => {
      const view = new SnapshotIndex(
        (await this.#session.api.snapshot(identity, pathSubjects([cloudPath], false))).entries,
      );
      const entry = documentAt(view, cloudPath);
      if (entry === 'busy') throw new FolderSyncSnapshotBusyError(relPath);
      if (entry === 'absent') return { kind: 'absent' };
      if (target === null) return { kind: 'absent', occupied: true };
      if (target !== undefined && entry.item.itemId !== target.itemId) {
        this.#log.info(
          {
            event: 'folder-sync.delete-target-replaced',
            path: cloudPath,
            currentDigest: entry.content.digest,
            currentLength: entry.content.length,
          },
          'a page delete was not sent; another cloud page now holds the path',
        );
        return {
          kind: 'stale',
          reason: 'identity_changed',
          item: target,
          cloudText: entry.content.source,
        };
      }
      if (!accept(entry.content.source)) return { kind: 'kept', cloudText: entry.content.source };
      const builder = new ManifestBuilder(view);
      builder.delete('document_delete', cloudPath, entry.item, entry.version);
      const result = await this.#session.runAutomatic(identity, plan(builder), {
        admit: (op) => permit ?? this.#session.gate.require(effectFor(op.kind), { relPath }),
        content: async () => ({ kind: 'none' }),
      });
      if (result.kind === 'applied') return { kind: 'deleted' };
      onRefused?.(entry.item);
      const fresh = new SnapshotIndex(
        (await this.#session.api.snapshot(identity, pathSubjects([cloudPath], false))).entries,
      );
      const now = documentAt(fresh, cloudPath);
      const found = typeof now === 'string' ? null : now.content;
      this.#log.info(
        {
          event: 'folder-sync.delete-refused',
          path: cloudPath,
          reason: result.reason,
          staleVersion: result.reason === 'stale_version',
          decidedDigest: entry.content.digest,
          decidedLength: entry.content.length,
          currentFound: found !== null,
          currentBusy: now === 'busy',
          ...(found === null
            ? {}
            : {
                currentDigest: found.digest,
                currentLength: found.length,
                sameText: found.digest === entry.content.digest,
              }),
        },
        'a conditional page delete was refused; the cloud page was read again',
      );
      if (now === 'busy') throw new FolderSyncSnapshotBusyError(relPath);
      return {
        kind: 'stale',
        reason: result.reason,
        item: entry.item,
        cloudText: found === null ? null : found.source,
      };
    });
  }

  mode(
    path: string,
    executable: boolean,
    permit: SafetyPermit,
    onDispatch?: (attempt: OperationAttempt) => void,
  ): Promise<void> {
    const cloudPath = path.normalize('NFC');
    return this.#session.exclusiveIfFree(async (identity) => {
      const view = new SnapshotIndex(
        (await this.#session.api.snapshot(identity, pathSubjects([cloudPath], false))).entries,
      );
      const builder = new ManifestBuilder(view);
      const entry = builder.present(cloudPath, 'document');
      builder.mode(cloudPath, entry.item, entry.version, executable);
      const result = await this.#session.runAutomatic(identity, plan(builder), {
        admit: () => permit,
        ...(onDispatch === undefined
          ? {}
          : {
              dispatched: (operation, batchKey) =>
                onDispatch({ batchKey, operationId: operation.operationId }),
            }),
        content: async () => ({ kind: 'none' }),
      });
      if (result.kind === 'refused')
        throw new FolderSyncOperationFailedError(
          `the cloud refused the mode change of '${path}' (${result.reason})`,
          { kind: 'refused', operationId: result.operationId, reason: result.reason },
        );
    });
  }

  rename(
    fromPath: string,
    toPath: string,
    permit?: SafetyPermit,
    assertDestination: (path: string) => void = () => {
      throw new DocumentAdmissionRefused();
    },
    pageId?: string,
  ): Promise<ConditionalRenameOutcome> {
    if (pagePathRefusal(toPath) !== null) return Promise.resolve({ kind: 'name-refused' });
    const cloudFromPath = fromPath.normalize('NFC');
    const destination = pageDestination({ sourcePath: fromPath, destinationPath: toPath });
    const cloudToPath = destination?.cloudPath ?? toPath;
    return this.#session.exclusive(async (identity) => {
      const api = this.#session.api;
      const item: ItemRef | undefined =
        pageId === undefined ? undefined : { kind: 'document', itemId: pageId };
      const view = new SnapshotIndex(
        (
          await api.snapshot(identity, [
            item ? { kind: 'item', item } : { kind: 'path', path: cloudFromPath },
            ...pathSubjects([cloudToPath]),
          ])
        ).entries,
      );
      const source = item ? view.item(item) : view.at(cloudFromPath);
      if (!source || source.kind === 'unavailable') throw new FolderSyncSnapshotBusyError(fromPath);
      if (source.kind !== 'document') {
        if (item && source.kind !== 'missing') throw new FolderSyncSnapshotBusyError(fromPath);
        const at = view.at(cloudToPath);
        if (!at || at.kind === 'unavailable') throw new FolderSyncSnapshotBusyError(toPath);
        return { kind: at.kind === 'absent' ? 'source-gone' : 'occupied' };
      }
      if (source.path === cloudToPath) return { kind: 'renamed', repairsPending: 0 };
      if (source.path !== cloudFromPath && cloudEquivalent(cloudFromPath, cloudToPath))
        return { kind: 'source-moved' };
      const dependencies = await api.snapshot(
        identity,
        [],
        [{ item: source.item, toPath: cloudToPath }],
      );
      const dependency = dependencies.dependencies[0];
      if (dependency === undefined || dependency.kind !== 'complete')
        throw new FolderSyncDependencyError(
          fromPath,
          dependency?.kind === 'incomplete' ? dependency.reason : 'unanswered',
        );
      const builder = new ManifestBuilder(view);
      let renameId: string;
      try {
        renameId = builder.rename(
          'document_rename',
          source.path,
          cloudToPath,
          source.item,
          source.version,
          dependency.references,
        );
      } catch (error) {
        if (error instanceof ManifestProblemError && error.problem.code === 'occupied')
          return { kind: 'occupied' };
        throw error;
      }
      const sources = addReferrerRepairs(builder, dependency, source.item, cloudToPath, renameId);
      const repairRefused = (refusal: {
        readonly operationId: string;
        readonly reason: string;
        readonly receipts: readonly unknown[];
      }): ConditionalRenameOutcome => {
        const repairsPending = sources.size - (refusal.receipts.length - 1);
        this.#log.warn(
          {
            reason: refusal.reason,
            renamedPath: toPath,
            referrerPath: sources.get(refusal.operationId)?.path,
            repairsPending,
          },
          'a page rename applied but a link repair it needed was refused',
        );
        return { kind: 'renamed', repairsPending };
      };
      let result: AutomaticResult;
      try {
        const operations = builder.operations().map((operation) => ({
          operation,
          sourcePath: operation.operationId === renameId ? (destination?.localPath ?? null) : null,
        }));
        if (destination !== null) assertDestination(destination.localPath);
        result = await this.#session.runAutomatic(identity, operations, {
          renamedFrom: cloudFromPath,
          assertAdmitted: (op) => {
            if (destination !== null && op.operationId === renameId)
              assertDestination(destination.localPath);
          },
          admit: (op) =>
            op.kind === 'document_rename'
              ? (permit ??
                this.#session.gate.require('remote-document-rename', { relPath: toPath }))
              : this.#session.gate.require('derived-write', { relPath: targetPath(op.operation) }),
          content: async (op) => contentFor(sources, op.operationId),
        });
      } catch (error) {
        if (error instanceof FolderSyncUnknownRefusalError && error.operationId !== renameId)
          return repairRefused(error);
        throw error;
      }
      if (result.kind === 'applied') return { kind: 'renamed', repairsPending: 0 };
      if (result.operationId === renameId)
        return { kind: refusesThePath(result.reason) ? 'name-refused' : 'stale' };
      return repairRefused(result);
    });
  }

  async pageTexts(paths: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const identity = await this.#session.ready();
    const view = new SnapshotIndex(
      (
        await this.#session.api.snapshot(
          identity,
          pathSubjects(
            paths.map((path) => path.normalize('NFC')),
            false,
          ),
        )
      ).entries,
    );
    const texts = new Map<string, string>();
    for (const path of paths) {
      const entry = documentAt(view, path.normalize('NFC'));
      if (typeof entry !== 'string') texts.set(path, entry.content.source);
    }
    return texts;
  }

  async createInitial(
    pages: readonly InitialPage[],
  ): Promise<ReadonlyMap<string, InitialCreateResult>> {
    const results = new Map<string, InitialCreateResult>();
    const candidates = pages.filter(({ relPath }) => {
      if (
        isReservedCatalogPath(relPath) ||
        pagePathRefusal(relPath) !== null ||
        relPath.normalize('NFC') !== relPath
      ) {
        results.set(relPath, { kind: 'retry' });
        return false;
      }
      return true;
    });
    if (candidates.length === 0) return results;
    const byId = new Map<string, InitialPage>();
    const documentVersions = new Map<string, string>();
    const pageFor = (id: string) => {
      const page = byId.get(id);
      if (page === undefined) throw new Error('Missing page for a registered create operation');
      return page;
    };
    let active: string | undefined;
    let notCommitted = false;
    let identityUnsaved = false;
    try {
      await this.#session.exclusive(async (identity) => {
        const { entries } = await this.#session.api.snapshot(
          identity,
          pathSubjects(candidates.map((page) => page.relPath)),
        );
        const builder = new ManifestBuilder(new SnapshotIndex(entries));
        for (const page of candidates) {
          try {
            page.assertAdmitted();
          } catch (error) {
            results.set(
              page.relPath,
              error instanceof DocumentAdmissionRefused
                ? { kind: 'retry' }
                : { kind: 'failed', error: beforeCreateSent(error) },
            );
            continue;
          }
          try {
            byId.set(
              builder.create('document_create', page.relPath, documentContentOf(page.source)),
              page,
            );
          } catch (error) {
            if (!(error instanceof ManifestProblemError)) throw error;
            results.set(
              page.relPath,
              error.problem.code === 'occupied' ? { kind: 'exists' } : { kind: 'retry' },
            );
          }
        }
        if (byId.size === 0) return;
        await this.#session.runAutomatic(identity, plan(builder), {
          groupCreates: true,
          admit: (op) => pageFor(op.operationId).permit,
          reached: (op) => {
            active = pageFor(op.operationId).relPath;
          },
          content: async (op) => {
            const page = pageFor(op.operationId);
            active = page.relPath;
            try {
              await page.prepare();
            } catch (error) {
              results.set(
                page.relPath,
                error instanceof DocumentAdmissionRefused
                  ? { kind: 'retry' }
                  : { kind: 'failed', error: beforeCreateSent(error) },
              );
              throw error;
            }
            return { kind: 'content', content: { kind: 'document', source: page.source } };
          },
          settled: async (op, { result }) => {
            if (result.documentVersion !== undefined)
              documentVersions.set(op.operationId, result.documentVersion);
          },
          acceptOutcome: (op, settle, refusal) => {
            const page = pageFor(op.operationId);
            const { relPath } = page;
            if (op.receipt?.item.kind === 'document') {
              const { itemId } = op.receipt.item;
              try {
                page.saveIdentity(itemId);
                settle();
              } catch (error) {
                identityUnsaved = true;
                results.set(relPath, { kind: 'failed', error });
                throw error;
              }
              const documentVersion = documentVersions.get(op.operationId);
              results.set(relPath, {
                kind: 'created',
                itemId,
                ...(documentVersion !== undefined && { documentVersion }),
              });
            } else if (refusal !== null) results.set(relPath, createRefusal(relPath, refusal));
            else if (relPath === active)
              notCommitted = op.remote === 'refused' || op.remote === 'unsent';
            else if (!op.attempted || op.refusalReason === 'batch_sealed')
              results.set(relPath, { kind: 'retry' });
          },
        });
      });
    } catch (error) {
      if (candidates.every(({ relPath }) => results.has(relPath)))
        this.#log.warn(
          { err: error, pages: candidates.length },
          'a group of new pages stopped after every page had a result',
        );
      for (const { relPath } of candidates) {
        if (results.has(relPath)) continue;
        if (active === undefined) results.set(relPath, initialPlanningFailure(relPath, error));
        else if (relPath !== active || !notCommitted)
          results.set(relPath, { kind: 'failed', error });
        else
          results.set(relPath, {
            kind: 'failed',
            error: identityUnsaved
              ? new FolderSyncOutcomeUnknownError({ beforeSend: true })
              : beforeCreateSent(error),
          });
      }
    }
    return results;
  }

  create(
    relPath: string,
    seed: string,
    permit?: SafetyPermit,
    page?: AdmittedPageCreation,
  ): Promise<ConditionalCreateOutcome> {
    const cloudPath = relPath.normalize('NFC');
    if (isReservedCatalogPath(cloudPath))
      return Promise.reject(new PageInReservedPathError(relPath));
    const refused = pagePathRefusal(relPath);
    if (refused !== null) return Promise.reject(refused);
    return this.#session.exclusive(async (identity) => {
      const { entries } = await this.#session.api
        .snapshot(identity, pathSubjects([cloudPath]))
        .catch((error: unknown) => {
          throw beforeCreation(error);
        });
      const view = new SnapshotIndex(entries);
      const builder = new ManifestBuilder(view);
      try {
        builder.create('document_create', cloudPath, documentContentOf(page?.source ?? seed));
      } catch (error) {
        if (!(error instanceof ManifestProblemError)) throw error;
        if (error.problem.code === 'occupied') return 'exists';
        if (error.problem.code === 'unavailable') throw new FolderSyncSnapshotBusyError(relPath);
        throw error;
      }
      const decomposed = decomposedNewName(relPath, view);
      if (decomposed !== undefined && page === undefined)
        throw new PageNameNotComposedError(relPath, decomposed);
      const operations =
        page === undefined
          ? plan(builder)
          : builder.operations().map((operation) => ({
              operation: { ...operation, operationId: page.operationId },
              sourcePath: page.destination.localPath,
            }));
      await page?.verify();
      page?.assertAdmitted();
      const result = await this.#session
        .runAutomatic(identity, operations, {
          ...(page === undefined
            ? {}
            : { assertAdmitted: page.assertAdmitted, dispatched: page.dispatched }),
          admit: () => permit ?? this.#session.gate.require('remote-document-create', { relPath }),
          content: async () => {
            await page?.verify();
            return { kind: 'content', content: { kind: 'document', source: page?.source ?? seed } };
          },
        })
        .catch((error: unknown) => {
          if (
            error instanceof FolderSyncOperationFailedError &&
            error.stop.kind === 'refused' &&
            error.stop.reason === 'storage_full'
          )
            throw new FolderSyncCreateRefusedError(relPath, 'storage_full');
          throw error;
        });
      if (result.kind === 'applied') {
        if (page !== undefined) {
          const receipt = result.receipts[0];
          if (
            receipt?.item.kind !== 'document' ||
            receipt.result.state !== 'present' ||
            receipt.result.path !== cloudPath
          )
            throw new Error('The created page has no matching document receipt');
          return {
            kind: 'populated',
            destination: page.destination,
            itemId: receipt.item.itemId,
          };
        }
        return createdPage(result.receipts[0]);
      }
      const refusal = createRefusal(relPath, result.reason);
      if (refusal.kind === 'exists') return 'exists';
      throw refusal.error;
    });
  }
}

export function addReferrerRepairs(
  builder: ManifestBuilder,
  dependency: CompleteDependency,
  renamed: ItemRef,
  toPath: string,
  renameId: string,
): Map<string, ReferrerRepair> {
  const sources = new Map<string, ReferrerRepair>();
  for (const referrer of dependency.referrers) {
    const self = referrer.item.kind === renamed.kind && referrer.item.itemId === renamed.itemId;
    const id = builder.update(
      'document_update',
      self ? toPath : referrer.path,
      { kind: 'document', itemId: referrer.item.itemId },
      self ? null : referrer.version,
      { digest: referrer.rewritten.digest, length: referrer.rewritten.length },
      [renameId],
    );
    sources.set(id, { path: self ? toPath : referrer.path, source: referrer.rewritten.source });
  }
  return sources;
}

export interface ReferrerRepair {
  readonly path: string;
  readonly source: string;
}

export function contentFor(
  sources: ReadonlyMap<string, ReferrerRepair>,
  operationId: string,
): ContentResult {
  const source = sources.get(operationId)?.source;
  return source === undefined
    ? { kind: 'none' }
    : { kind: 'content', content: { kind: 'document', source } };
}

function plan(builder: ManifestBuilder): PlannedOperation[] {
  return builder.operations().map((operation) => ({ operation, sourcePath: null }));
}
