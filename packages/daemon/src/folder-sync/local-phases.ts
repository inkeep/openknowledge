import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core';
import type {
  FolderSyncOperation,
  FolderSyncOperationKind,
  FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import type { UnrepairedPage } from '../asset-custody.ts';
import {
  type AssetId,
  type AssetUploadRow,
  type CloudEtag,
  parseAssetId,
  pathFold,
  type RelPath,
  type Sha256Hex,
  type StatHints,
  settledEtag,
  wholeFileEtag,
} from '../asset-model.ts';
import { contentHash } from '../content-hash.ts';
import { type CustodyStore, type DocKey, EMPTY_REPLICA_UPDATE } from '../custody-store.ts';
import type { RecordedAssetChange } from '../events.ts';
import type { FileId } from '../file-id.ts';
import { fileStatHints } from '../fs-identity.ts';
import type { DaemonLogger } from '../logger.ts';
import { pageEpoch, replicaPage } from '../page-identity.ts';
import type { LocalPhase } from './journal.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ASSET_KINDS = [
  'asset_create',
  'asset_update',
  'asset_rename',
  'asset_delete',
] as const satisfies readonly FolderSyncOperationKind[];

export const ASSET_OPERATION_KINDS: ReadonlySet<FolderSyncOperationKind> = new Set(ASSET_KINDS);

export type AssetOperation = Extract<FolderSyncOperation, { kind: (typeof ASSET_KINDS)[number] }>;

type PublishedAssetOperation = Extract<AssetOperation, { kind: 'asset_create' | 'asset_update' }>;

type DocumentRename = Extract<FolderSyncOperation, { kind: 'document_rename' }>;

export function isAssetOperation(operation: FolderSyncOperation): operation is AssetOperation {
  return ASSET_OPERATION_KINDS.has(operation.kind);
}

export interface UploadedFile {
  readonly path: string;
  readonly hints: StatHints;
}

export interface SettledOperation {
  readonly origin: 'approved' | 'automatic';
  readonly operation: FolderSyncOperation;
  readonly receipt: FolderSyncReceipt;
  readonly localPath: string | null;
  readonly source: string | null;
  readonly localSource: string | null;
  readonly uploadId: string | null;
  readonly uploadedFile: UploadedFile | null;
  readonly assetEtag: CloudEtag | null;
  readonly assetByteLength: number | null;
  readonly unrepairedPages: readonly UnrepairedPage[];
}

export interface ApprovedLocalState {
  documentBase(relPath: string): string | null;
  assetBase(relPath: string): CloudEtag | null;
  assetCreateApplied(relPath: string): void;
  settle(settled: SettledOperation): Promise<LocalPhase>;
  settleAutomatic(
    operation: Exclude<FolderSyncOperation, AssetOperation>,
    receipt: FolderSyncReceipt,
    localPath?: string | null,
  ): Promise<LocalPhase>;
}

export type CreatedPageSettlement = 'settled' | 'identity-unconfirmed' | 'observation-unavailable';

const CREATED_PAGE_PHASE = {
  settled: 'done',
  'identity-unconfirmed': 'retained',
  'observation-unavailable': 'pending',
} as const satisfies Record<CreatedPageSettlement, LocalPhase>;

export interface AutomaticPageReceipt {
  readonly operation: Extract<FolderSyncOperation, { kind: 'document_create' }>;
  readonly receipt: FolderSyncReceipt;
  readonly localPath: string | null;
}

export interface RecoveredAsset {
  readonly uploadId: string | null;
  readonly assetId: AssetId;
  readonly path: RelPath;
  readonly etag: CloudEtag;
}

export interface LocalPhaseHost {
  readonly custody: CustodyStore;
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly assertAdmitted: (relPath: string) => void;
  readonly logger: DaemonLogger;
  nextSeq(key: DocKey): number;
  noteAssetCloudChange(assetId: AssetId, change?: RecordedAssetChange | null): void;
  settleRecoveredAsset(upload: AssetUploadRow, applied: RecoveredAsset): Promise<void>;
  dropBinding(docId: string): void;
  clearStuck(docId: string): void;
  relocateStuck(docId: string, relPath: string): void;
  documentKey(documentPath: string): string;
  notePageDestination?(cloudPath: string): void;
  settleCreatedPage(page: AutomaticPageReceipt): Promise<CreatedPageSettlement>;
  settleDiskLink(relPath: string, target: string | null): void;
}

function statHints(absPath: string): {
  readonly inode: FileId | null;
  readonly fileBirth: string | null;
  readonly size: number | null;
  readonly mtimeMs: number | null;
} {
  try {
    const { inode, fileBirth, size, mtimeMs } = fileStatHints(absPath);
    return { inode, fileBirth, size, mtimeMs };
  } catch {
    return { inode: null, fileBirth: null, size: null, mtimeMs: null };
  }
}

function hexOf(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

export class CustodyLocalPhases implements ApprovedLocalState {
  readonly #host: LocalPhaseHost;

  constructor(host: LocalPhaseHost) {
    this.#host = host;
  }

  documentBase(relPath: string): string | null {
    const { custody, workspaceId } = this.#host;
    const mapping = custody.findMappingByPath(workspaceId, relPath);
    if (mapping === null) return null;
    const base = custody.readBase({ workspaceId, docId: mapping.docId });
    return base === null ? null : createHash('sha256').update(base.baseBytes).digest('hex');
  }

  pagePaths(): DocumentPath[] {
    const { custody, workspaceId } = this.#host;
    return custody
      .allMappings(workspaceId)
      .map(({ relPath }) => storedDocumentPath(relPath.normalize('NFC')));
  }

  filePaths(): string[] {
    const { custody, workspaceId } = this.#host;
    return custody.assets.settlements(workspaceId).map(({ relPath }) => relPath.normalize('NFC'));
  }

  assetBase(relPath: string): CloudEtag | null {
    const settlement = this.#host.custody.assets.byFold(this.#host.workspaceId, pathFold(relPath));
    return settlement === null ? null : settledEtag(settlement);
  }

  assetCreateApplied(relPath: string): void {
    this.#host.custody.assets.forgetPageDemotion(this.#host.workspaceId, pathFold(relPath));
  }

  async settle(settled: SettledOperation): Promise<LocalPhase> {
    const { operation, receipt, localPath } = settled;
    const paths =
      'fromPath' in operation ? [operation.fromPath, operation.toPath] : [operation.path];
    if (localPath !== null) paths.push(localPath);
    for (const path of paths) this.#host.assertAdmitted(path);
    switch (operation.kind) {
      case 'document_create':
        return this.#documentWritten(
          operation.path,
          settled.source,
          null,
          settled.localSource,
          localPath,
          receipt.result.documentVersion,
        );
      case 'document_update':
        return this.#documentWritten(
          operation.path,
          settled.source,
          operation.path,
          settled.localSource,
          localPath,
          receipt.result.documentVersion,
        );
      case 'document_rename':
        return this.#documentRenamed(
          operation,
          receipt.result.documentVersion,
          'approved',
          localPath,
        );
      case 'document_delete':
        return this.#documentDeleted(localPath ?? operation.path);
      case 'asset_create':
      case 'asset_update':
        return settled.origin === 'approved'
          ? this.#assetPublished(receipt, operation, settled.assetEtag, settled.uploadedFile)
          : this.#assetRecovered(
              receipt,
              operation,
              localPath ?? operation.path,
              settled.uploadId,
              settled.assetEtag,
            );
      case 'asset_rename':
        return this.#assetMoved(
          receipt,
          operation.fromPath,
          operation.toPath,
          settled.origin === 'automatic',
          settled.unrepairedPages,
        );
      case 'asset_delete':
        return this.#assetDeleted(receipt, settled.origin === 'automatic');
      case 'document_mode':
      case 'symlink_create':
      case 'symlink_delete':
      case 'folder_create':
      case 'folder_delete':
        return 'not-required';
    }
  }

  async settleAutomatic(
    operation: Exclude<FolderSyncOperation, AssetOperation>,
    receipt: FolderSyncReceipt,
    localPath: string | null = null,
  ): Promise<LocalPhase> {
    const { assertAdmitted } = this.#host;
    switch (operation.kind) {
      case 'document_create':
        assertAdmitted(operation.path);
        if (localPath !== null) assertAdmitted(localPath);
        return CREATED_PAGE_PHASE[
          await this.#host.settleCreatedPage({ operation, receipt, localPath })
        ];
      case 'document_rename':
        assertAdmitted(operation.fromPath);
        assertAdmitted(operation.toPath);
        if (localPath !== null) assertAdmitted(localPath);
        return this.#documentRenamed(
          operation,
          receipt.result.documentVersion,
          'recovered',
          localPath,
        );
      case 'document_delete':
        assertAdmitted(operation.path);
        return this.#documentDeleted(operation.path);
      case 'symlink_create':
        assertAdmitted(operation.path);
        this.#host.settleDiskLink(operation.path, operation.target);
        return 'done';
      case 'symlink_delete':
        assertAdmitted(operation.path);
        this.#host.settleDiskLink(operation.path, null);
        return 'done';
      case 'document_update':
      case 'document_mode':
      case 'folder_create':
      case 'folder_delete':
        return 'not-required';
    }
  }

  #documentWritten(
    path: string,
    source: string | null,
    mappedAt: string | null,
    localSource: string | null,
    localPath: string | null,
    remoteRevision: string | undefined,
  ): LocalPhase {
    if (source === null) return 'retained';
    const diskPath = localPath ?? path;
    const { custody, workspaceId, boundFolder } = this.#host;
    const mapping = mappedAt === null ? null : custody.findMappingByPath(workspaceId, mappedAt);
    if (mappedAt !== null && mapping === null) return this.#retained('document');
    const key: DocKey = {
      workspaceId,
      docId: mapping?.docId ?? this.#host.documentKey(path),
    };
    custody.commit({
      key,
      seq: this.#host.nextSeq(key),
      replicaUpdate: custody.readReplica(key)?.updateBytes ?? EMPTY_REPLICA_UPDATE,
      baseBytes: encoder.encode(source),
      mapping: {
        relPath: diskPath,
        ...(remoteRevision && { remoteRevision }),
        contentHash: contentHash(localSource ?? source),
        ...statHints(join(boundFolder, diskPath)),
      },
    });
    if (localPath !== null) this.#host.notePageDestination?.(path);
    return 'done';
  }

  #documentRenamed(
    { fromPath, toPath: cloudPath, item }: DocumentRename,
    version: string | undefined,
    settlement: 'approved' | 'recovered',
    localPath: string | null,
  ): LocalPhase {
    const toPath = localPath ?? cloudPath;
    const { custody, workspaceId, boundFolder } = this.#host;
    const mapping = custody.findMappingByPath(workspaceId, fromPath);
    if (mapping === null) return this.#retained('document');
    const key: DocKey = { workspaceId, docId: mapping.docId };
    const saved = pageEpoch(mapping.remoteRevision);
    const renamed = pageEpoch(version);
    const replica = custody.readReplica(key);
    const pageId = replica && replicaPage(replica.updateBytes, this.#host.logger)?.pageId;
    if (saved && renamed ? saved !== renamed : pageId && pageId !== item.resource.itemId)
      return this.#retained('document');
    this.#host.dropBinding(mapping.docId);
    custody.commitMapping(key, this.#host.nextSeq(key), {
      relPath: toPath,
      contentHash: mapping.contentHash ?? null,
      ...(settlement === 'approved'
        ? statHints(join(boundFolder, toPath))
        : {
            inode: mapping.inode ?? null,
            fileBirth: mapping.fileBirth ?? null,
            size: null,
            mtimeMs: null,
          }),
    });
    if (localPath !== null) this.#host.notePageDestination?.(cloudPath);
    if (settlement === 'recovered') this.#host.relocateStuck(mapping.docId, toPath);
    return 'done';
  }

  #documentDeleted(path: string): LocalPhase {
    const { custody, workspaceId } = this.#host;
    const mapping = custody.findMappingByPath(workspaceId, path);
    if (mapping === null) return 'done';
    const key: DocKey = { workspaceId, docId: mapping.docId };
    const base = custody.readBase(key);
    this.#host.dropBinding(mapping.docId);
    this.#host.clearStuck(mapping.docId);
    custody.commitDeletion(
      key,
      {
        relPath: path,
        contentHash: contentHash(base === null ? '' : decoder.decode(base.baseBytes)),
      },
      this.#host.nextSeq(key),
    );
    return 'done';
  }

  async #assetRecovered(
    receipt: FolderSyncReceipt,
    operation: PublishedAssetOperation,
    localPath: string,
    uploadId: string | null,
    uploadEtag: CloudEtag | null,
  ): Promise<LocalPhase> {
    const { custody, workspaceId } = this.#host;
    const sha256 = hexOf(operation.content.digest);
    const assetId = parseAssetId(receipt.item.itemId);
    if (assetId === null) return this.#retained('asset');
    if (custody.assets.byAssetId(workspaceId, assetId)?.sha256 === sha256) return 'done';
    const upload = custody.assets.uploadAt(workspaceId, pathFold(localPath));
    if (upload?.sha256 !== sha256) return this.#retained('asset');
    await this.#host.settleRecoveredAsset(upload, {
      uploadId,
      assetId,
      path: (operation.kind === 'asset_create' ? receipt.result.path : operation.path) as RelPath,
      etag: uploadEtag ?? wholeFileEtag(upload.sha256),
    });
    return 'done';
  }

  #assetPublished(
    receipt: FolderSyncReceipt,
    operation: PublishedAssetOperation,
    etag: CloudEtag | null,
    uploadedFile: UploadedFile | null,
  ): LocalPhase {
    const assetId = parseAssetId(receipt.item.itemId);
    if (assetId === null) return this.#retained('asset');
    this.#host.custody.assets.settle(this.#host.workspaceId, {
      assetId,
      relPath: operation.path as RelPath,
      sha256: hexOf(operation.content.digest) as Sha256Hex,
      byteLength: operation.content.length,
      hints: uploadedFile?.path === operation.path ? uploadedFile.hints : null,
      ...(etag === null ? {} : { etag }),
    });
    this.#host.noteAssetCloudChange(assetId);
    return 'done';
  }

  #assetMoved(
    receipt: FolderSyncReceipt,
    fromPath: string,
    toPath: string,
    automatic: boolean,
    unrepairedPages: readonly UnrepairedPage[],
  ): LocalPhase {
    const assetId = parseAssetId(receipt.item.itemId);
    if (assetId === null) return this.#retained('asset');
    const { custody, workspaceId } = this.#host;
    const to = toPath as RelPath;
    const held = automatic ? custody.assets.byAssetId(workspaceId, assetId) : null;
    if (!custody.assets.recoverRenameRepairs(workspaceId, assetId, fromPath, to, unrepairedPages))
      custody.assets.move(workspaceId, assetId, to);
    this.#host.noteAssetCloudChange(
      assetId,
      held === null || held.relPathFold === pathFold(to)
        ? null
        : { kind: 'renamed', from: held.relPath, to, direction: 'local' },
    );
    return 'done';
  }

  #assetDeleted(receipt: FolderSyncReceipt, automatic: boolean): LocalPhase {
    const assetId = parseAssetId(receipt.item.itemId);
    if (assetId === null) return 'retained';
    const { custody, workspaceId } = this.#host;
    const held = automatic ? custody.assets.byAssetId(workspaceId, assetId) : null;
    custody.assets.forget(workspaceId, assetId);
    this.#host.noteAssetCloudChange(
      assetId,
      held === null
        ? null
        : { kind: 'deleted', relPath: held.relPath, direction: 'local', trashedPath: null },
    );
    return 'done';
  }

  #retained(lane: 'document' | 'asset'): LocalPhase {
    this.#host.logger.warn(
      { lane },
      'a folder sync change applied in the cloud but its local record was not found',
    );
    return 'retained';
  }
}
