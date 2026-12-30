import { createHash, randomUUID } from 'node:crypto';
import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  epochMillisToIso,
  parseDocumentVersion,
} from '@inkeep/openknowledge-core';
import {
  SKILL_FILE_ASSET_EXT,
  storedAssetMediaKind,
  TEXT_ASSET_CLASS,
} from '@inkeep/openknowledge-core/asset-type';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  compareNamespaceBytes,
  namespaceCaseRanks,
  namespaceNaturalKey,
  namespaceSortExtension,
  namespaceUnicodeKey,
} from '@inkeep/openknowledge-core/namespace/order';
import type {
  FileGroup,
  FileNameOrder,
  FileSortField,
  FileSortOrder,
} from '@inkeep/openknowledge-core/public-api';
import { isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import type {
  KnownAssetItem as AssetItem,
  FileKind,
  FolderItem,
  KnownFileEntry,
  KnownFileListEntry,
  KnownFilePage,
  KnownFileReference,
  StoredFileReason,
  SymlinkItem,
} from '@inkeep/openknowledge-core/schemas/api';
import { publishedUploadState } from '@inkeep/openknowledge-core/uploads';
import { type DocumentItemReaderOptions, documentItemsOf } from './document-listing.ts';
import { parseDocId } from './storage/doc-id.ts';
import {
  DirectoryNotFoundError,
  type FileChangePosition,
  type FileListingScope,
  type NamespaceRepository,
  type StoredFileReference,
  type StoredFileRow,
  type StoredFileTree,
  type StoredListedFileLeaf,
  type StoredListedFileRow,
} from './storage/providers.ts';

export interface DownloadLink {
  readonly link: string;
  readonly expiresAt: string;
}

type WithoutBrain<T> = T extends unknown ? Omit<T, 'brainId'> : never;

export type ListedFileEntry = WithoutBrain<KnownFileEntry>;

export type FileListItem = WithoutBrain<KnownFileListEntry>;

type ListedFilePage = Omit<KnownFilePage, 'items'> & {
  readonly items: FileListItem[];
};

type FileEntry = ListedFileEntry;
type WithoutPath<T> = T extends unknown ? Omit<T, 'path'> : never;
type HeldEntry = WithoutPath<FileEntry>;
type FilePage = ListedFilePage;

export interface FileItemOptions
  extends Pick<
    DocumentItemReaderOptions,
    'stats' | 'pageIdentityFallback' | 'pageReads' | 'resolveLaggingPageIdentity'
  > {
  readonly failedConversionAssetIds?: () => ReadonlySet<string>;
  readonly downloadLinks?: (
    assetIds: readonly string[],
  ) => Promise<ReadonlyMap<string, DownloadLink | null>>;
}

interface ListingRevision {
  readonly value: string;
  readonly tree: string;
  readonly uploadTimes: Map<string, number>;
  readonly historyBytes: Map<string, number>;
  changeToken?: string;
}

export type ReadListingRevision = () => ListingRevision;

const CHANGE_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 32);
}

export function createListingRevisionReader(
  read: () => string,
  readTree: () => string = read,
): ReadListingRevision {
  let latest: string | undefined;
  let current: ListingRevision | undefined;
  let startedAt = 0;
  let renewals = 0;
  return () => {
    const revision = read();
    const ended = Date.now() - startedAt > CHANGE_TOKEN_LIFETIME_MS / 2;
    if (current === undefined || latest !== revision || ended) {
      renewals = latest === revision ? renewals + 1 : 0;
      startedAt = Date.now();
      latest = revision;
      current = {
        value: digest(renewals === 0 ? revision : `${revision}|${renewals}`),
        tree: digest(readTree()),
        uploadTimes: new Map(),
        historyBytes: new Map(),
      };
    }
    return current;
  };
}

function isUploading(row: Pick<StoredFileRow, 'kind'> & { readonly state?: string }): boolean {
  return row.kind === 'asset' && row.state === 'uploading';
}

function listedUploadTime(
  view: ListingRevision,
  upload: { readonly id: string; readonly updatedAt: number },
): number {
  const listed = view.uploadTimes.get(upload.id);
  if (listed !== undefined) return listed;
  view.uploadTimes.set(upload.id, upload.updatedAt);
  return upload.updatedAt;
}

export interface FileListingOptions extends FileItemOptions {
  readonly namespace: Pick<
    NamespaceRepository,
    'listFileTree' | 'resolveDirectory' | 'changePosition' | 'changesSince'
  >;
  readonly memoBytes?: number;
  readonly revision?: ReadListingRevision;
}

export type FileListingFolder = FileListingScope['folder'];

export interface FileListingQuery {
  readonly kinds: readonly FileKind[] | undefined;
  readonly folder: FileListingFolder;
  readonly recursive: boolean;
  readonly sortBy: FileSortField;
  readonly sortOrder: FileSortOrder;
  readonly group: FileGroup;
  readonly nameOrder: FileNameOrder;
  readonly cursor: string | undefined;
  readonly limit: number;
  readonly includeTotalCount: boolean;
  readonly includeDownloadLink: boolean;
  readonly ifNoneMatch: string | undefined;
  readonly changeToken?: string;
}

export type FileListingAnswer =
  | { readonly kind: 'unchanged'; readonly etag: string }
  | { readonly kind: 'page'; readonly etag: string | undefined; readonly page: FilePage };

export class ListingChangedError extends Error {
  constructor() {
    super('The listing changed or is no longer available; list it again from the first page.');
    this.name = 'ListingChangedError';
  }
}

export class ChangesUnavailableError extends Error {
  constructor() {
    super(
      '`changeToken` goes only with `recursive=true` and `limit`: it lists the whole brain, in the default order.',
    );
    this.name = 'ChangesUnavailableError';
  }
}

export class CursorMismatchError extends Error {
  constructor() {
    super('This cursor was issued for other filters, sorting or grouping.');
    this.name = 'CursorMismatchError';
  }
}

export class DownloadLinkRefusedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super('A download link could not be made for an asset in this listing.');
    this.name = 'DownloadLinkRefusedError';
    this.reason = reason;
  }
}

export class InvalidListingCursorError extends Error {
  constructor() {
    super('This cursor was not issued by this server.');
    this.name = 'InvalidListingCursorError';
  }
}

function referenceOf(reference: StoredFileReference | null): KnownFileReference | null {
  return reference === null ? null : knownReferenceOf(reference);
}

function knownReferenceOf(reference: StoredFileReference): KnownFileReference {
  switch (reference.kind) {
    case 'document':
      return { kind: 'document', documentId: reference.id };
    case 'asset':
      return { kind: 'asset', assetId: reference.id };
    case 'folder':
      return { kind: 'folder', folderId: reference.id };
  }
}

function assetReasonOf(
  row: Extract<StoredFileRow, { readonly kind: 'asset'; readonly state: 'complete' }>,
  options: FileItemOptions,
): StoredFileReason | null {
  if (row.path.toLowerCase().endsWith('.svg')) return 'svg';
  if (!isDocumentName(row.path)) return null;
  if (row.size > DOCUMENT_OPEN_BYTE_LIMIT) return 'over_edit_limit';
  if (row.assetClass !== TEXT_ASSET_CLASS && row.assetClass !== SKILL_FILE_ASSET_EXT)
    return 'not_utf8';
  return options.failedConversionAssetIds?.().has(row.id) === true
    ? 'conversion_failed'
    : 'retained_as_asset';
}

function linkFields(
  links: ReadonlyMap<string, DownloadLink | null> | undefined,
  id: string,
): Pick<AssetItem, 'link' | 'expiresAt'> {
  if (links === undefined) return {};
  const link = links.get(id) ?? null;
  return { link: link?.link ?? null, expiresAt: link?.expiresAt ?? null };
}

function documentFacts(rows: readonly StoredFileRow[]) {
  return rows.flatMap((row) =>
    row.kind === 'document'
      ? [
          {
            id: parseDocId(row.id),
            path: row.path,
            executable: row.executable,
            createdAt: row.createdAt,
          },
        ]
      : [],
  );
}

export async function fileItemsOf(
  options: FileItemOptions,
  rows: readonly StoredFileRow[],
  includeDownloadLink: boolean,
): Promise<FileEntry[]> {
  const documents = await documentItemsOf(options, documentFacts(rows));
  const complete = rows.flatMap((row) =>
    row.kind === 'asset' && row.state === 'complete' ? [row.id] : [],
  );
  const links = !includeDownloadLink
    ? undefined
    : complete.length === 0 || options.downloadLinks === undefined
      ? new Map<string, DownloadLink | null>()
      : await options.downloadLinks(complete);
  let nextDocument = 0;
  const itemOf = (row: StoredFileRow): FileEntry => {
    const times = {
      createdAt: epochMillisToIso(row.createdAt),
      updatedAt: epochMillisToIso(row.updatedAt),
    };
    switch (row.kind) {
      case 'document': {
        const item = documents[nextDocument];
        nextDocument += 1;
        if (item === undefined) throw new Error(`No document item was built for ${row.path}`);
        return item;
      }
      case 'folder':
        return {
          kind: 'folder',
          id: row.id,
          path: row.path,
          ...times,
          hasChildren: row.hasChildren,
        } satisfies WithoutBrain<FolderItem>;
      case 'symlink':
        return {
          kind: 'symlink',
          id: row.id,
          path: row.path,
          ...times,
          linkTarget: row.linkTarget,
          resolved: referenceOf(row.resolved),
        } satisfies WithoutBrain<SymlinkItem>;
      case 'asset':
        return row.state === 'complete'
          ? ({
              kind: 'asset',
              id: row.id,
              path: row.path,
              ...times,
              size: row.size,
              contentType: row.contentType,
              assetClass: row.assetClass,
              mediaKind: storedAssetMediaKind({ assetClass: row.assetClass, name: row.path }),
              sha256: row.sha256,
              etag: row.etag,
              executable: row.executable,
              status: 'complete',
              assetReason: assetReasonOf(row, options),
              ...linkFields(links, row.id),
            } satisfies WithoutBrain<AssetItem>)
          : ({
              kind: 'asset',
              id: row.id,
              path: row.path,
              ...times,
              size: row.size,
              contentType: null,
              assetClass: row.assetClass,
              mediaKind: storedAssetMediaKind({ assetClass: row.assetClass, name: row.path }),
              sha256: null,
              etag: null,
              executable: false,
              status: publishedUploadState(row.state),
              assetReason: null,
              ...linkFields(links, row.id),
            } satisfies WithoutBrain<AssetItem>);
    }
  };
  return rows.map(itemOf);
}

const ESTIMATED_NAME_OVERHEAD = 384;
const ESTIMATED_ROW_OVERHEAD = 256;
const DOCUMENT_BATCH_SIZE = 256;

interface NameKey {
  readonly name: string;
  readonly natural: Uint8Array;
  readonly unicode: Uint8Array;
  readonly upperRank: number;
  readonly lowerRank: number;
  readonly extension: string;
}

interface IndexedFile {
  readonly row: StoredListedFileLeaf;
  readonly parent: IndexedFile | null;
  readonly key: NameKey;
  pathRank: number;
}

interface FileIndex {
  readonly files: readonly IndexedFile[];
  readonly materialize: StoredFileTree['materialize'];
  readonly readProgress: StoredFileTree['readProgress'];
  readonly folderPath: string;
  readonly folderId: string | null;
  readonly folderRevision: number;
  readonly bytes: number;
}

interface Edge {
  readonly file: IndexedFile;
  readonly bytes: Uint8Array;
  readonly subtree: boolean;
}

function indexOf(listed: StoredFileTree): FileIndex {
  const files: IndexedFile[] = [];
  const names = new Map<string, NameKey>();
  let bytes = 2 * (listed.folderPath.length + (listed.folderId?.length ?? 0));
  function edgesOf(parent: IndexedFile | null) {
    const edges: Edge[] = [];
    function add(row: StoredListedFileLeaf) {
      const { name } = row;
      let key = names.get(name);
      if (key === undefined) {
        key = {
          name,
          ...namespaceCaseRanks(name),
          natural: namespaceNaturalKey(name),
          unicode: namespaceUnicodeKey(name),
          extension: namespaceSortExtension(name).toLowerCase(),
        };
        names.set(name, key);
        bytes +=
          ESTIMATED_NAME_OVERHEAD +
          key.natural.byteLength +
          key.unicode.byteLength +
          2 * key.extension.length;
      }
      const file: IndexedFile = { row, parent, key, pathRank: 0 };
      edges.push({ file, bytes: key.unicode, subtree: false });
      if (row.kind === 'folder' && listed.children.has(row.id)) {
        const subtree = new Uint8Array(key.unicode.length + 1);
        subtree.set(key.unicode);
        subtree[key.unicode.length] = 0x2f;
        edges.push({ file, bytes: subtree, subtree: true });
      }
      bytes += ESTIMATED_ROW_OVERHEAD;
      for (const value of Object.values(row))
        if (typeof value === 'string') bytes += value.length * 2;
    }
    for (const row of listed.children.get(parent === null ? listed.folderId : parent.row.id) ?? [])
      add(row);
    edges.sort((a, b) => compareNamespaceBytes(a.bytes, b.bytes));
    return { edges, next: 0 };
  }
  const stack = [edgesOf(null)];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.next === frame.edges.length) {
      stack.pop();
      continue;
    }
    const previous = frame.edges[frame.next - 1];
    const edge = frame.edges[frame.next++];
    if (edge.subtree) {
      stack.push(edgesOf(edge.file));
      continue;
    }
    edge.file.pathRank =
      previous !== undefined && compareNamespaceBytes(previous.bytes, edge.bytes) === 0
        ? previous.file.pathRank
        : files.length;
    files.push(edge.file);
  }
  return {
    files,
    bytes,
    materialize: listed.materialize,
    readProgress: listed.readProgress,
    folderId: listed.folderId,
    folderPath: listed.folderPath,
    folderRevision: listed.folderRevision,
  };
}

async function readIndex(
  namespace: FileListingOptions['namespace'],
  scope: FileListingScope,
): Promise<FileIndex> {
  const input = { folder: scope.folder, recursive: scope.recursive };
  return indexOf(await namespace.listFileTree(input));
}

function pathAt(index: FileIndex, ordinal: number): string {
  const file = index.files[ordinal];
  const parts = [file.row.name];
  for (let parent = file.parent; parent !== null; parent = parent.parent) {
    parts.push(parent.key.name);
  }
  if (index.folderPath !== '') parts.push(index.folderPath);
  return parts.reverse().join('/');
}

function rowAt(index: FileIndex, ordinal: number): StoredFileRow {
  return index.materialize(index.files[ordinal].row, pathAt(index, ordinal));
}

function heldAt(index: FileIndex, ordinal: number, entry: HeldEntry): FileEntry {
  const path = pathAt(index, ordinal);
  return entry.kind === 'document'
    ? { ...entry, path: storedDocumentPath(path) }
    : { ...entry, path };
}

function compareScalars(left: number | string, right: number | string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareNames(left: NameKey, right: NameKey, nameOrder: FileNameOrder): number {
  if (nameOrder === 'unicode') return compareNamespaceBytes(left.unicode, right.unicode);
  const rank =
    nameOrder === 'upper'
      ? left.upperRank - right.upperRank
      : nameOrder === 'lower'
        ? left.lowerRank - right.lowerRank
        : 0;
  return (
    Math.sign(rank) ||
    compareNamespaceBytes(left.natural, right.natural) ||
    compareNamespaceBytes(left.unicode, right.unicode)
  );
}

function groupRank(key: IndexedFile, group: FileGroup): number {
  if (group === 'none') return 0;
  return (key.row.kind === 'folder') === (group === 'folders') ? 0 : 1;
}

function sortsBySize(query: FileListingQuery): boolean {
  return query.sortBy === 'size' || query.sortBy === 'sizeWithHistory';
}

function sortsByContent(query: FileListingQuery): boolean {
  return sortsBySize(query) || query.sortBy === 'updatedAt';
}

function primaryOf(file: IndexedFile, query: FileListingQuery, value: number | undefined) {
  if (query.sortBy === 'extension') return file.key.extension;
  if (sortsBySize(query) && file.row.kind !== 'document' && file.row.kind !== 'asset')
    return undefined;
  return value;
}

function historyBytesOf(row: StoredListedFileLeaf | StoredListedFileRow): number {
  if (row.kind === 'folder' || row.kind === 'symlink')
    throw new Error(`No history was read for the ${row.kind} ${row.id}`);
  return row.historyBytes;
}

function sortedSizeOf(leaf: StoredListedFileLeaf, size: number, query: FileListingQuery): number {
  return query.sortBy === 'sizeWithHistory' ? size + historyBytesOf(leaf) : size;
}

function listedItemOf(
  row: StoredListedFileLeaf | StoredListedFileRow,
  item: FileEntry,
  historyBytes?: ReadonlyMap<string, number>,
): FileListItem {
  if (item.kind === 'folder' || item.kind === 'symlink') return item;
  return { ...item, historyBytes: historyBytes?.get(row.id) ?? historyBytesOf(row) };
}

function compareFileOrder(
  left: IndexedFile,
  right: IndexedFile,
  order: FileListingQuery,
  a: number | undefined,
  b: number | undefined,
): number {
  const grouped = groupRank(left, order.group) - groupRank(right, order.group);
  if (grouped !== 0) return grouped;
  const x = primaryOf(left, order, a);
  const y = primaryOf(right, order, b);
  if (sortsBySize(order)) {
    const unsized = Number(x === undefined) - Number(y === undefined);
    if (unsized !== 0) return unsized;
  }
  const direction = order.sortOrder === 'desc' ? -1 : 1;
  const primary = x === undefined || y === undefined ? 0 : compareScalars(x, y);
  return (
    direction *
    (primary ||
      compareNames(left.key, right.key, order.nameOrder) ||
      left.pathRank - right.pathRank ||
      compareScalars(left.row.id, right.row.id))
  );
}

interface BuiltListing {
  readonly index: FileIndex;
  readonly revision: string | undefined;
  readonly order: Uint32Array;
  readonly values?: Float64Array;
  readonly held?: ReadonlyMap<number, HeldEntry>;
  readonly lagging: ReadonlySet<number>;
  readonly reasons?: ReadonlyMap<number, StoredFileReason | null>;
}

async function buildListing(
  options: FileListingOptions,
  index: FileIndex,
  query: FileListingQuery,
  { view, hold = false }: { readonly view?: ListingRevision; readonly hold?: boolean } = {},
): Promise<BuiltListing> {
  const kinds = query.kinds === undefined ? undefined : new Set(query.kinds);
  const selected: number[] = [];
  const values = sortsByContent(query) ? new Float64Array(index.files.length) : undefined;
  const held = hold ? new Map<number, HeldEntry>() : undefined;
  const reasons = hold ? new Map<number, StoredFileReason | null>() : undefined;
  const lagging = new Set<number>();
  const documents: number[] = [];
  const symlinks =
    held === undefined || (kinds !== undefined && !kinds.has('symlink'))
      ? []
      : index.files.flatMap(({ row }, ordinal) => (row.kind === 'symlink' ? [ordinal] : []));
  const symlinkRows = symlinks.map((ordinal) => rowAt(index, ordinal));
  const readStats = async () => {
    const rows = documents.map((ordinal) => rowAt(index, ordinal));
    const unread = new Set<string>();
    const reader: FileItemOptions = sortsBySize(query)
      ? options
      : held === undefined
        ? { stats: options.stats }
        : {
            ...options,
            pageIdentityFallback: async (paths) => {
              for (const path of paths) unread.add(path);
              return new Map();
            },
          };
    const items = await documentItemsOf(reader, documentFacts(rows));
    for (const [i, { path, ...item }] of items.entries()) {
      const ordinal = documents[i];
      if (unread.has(path)) lagging.add(ordinal);
      if (values !== undefined)
        values[ordinal] =
          query.sortBy === 'updatedAt'
            ? Date.parse(item.updatedAt)
            : sortedSizeOf(index.files[ordinal].row, item.size, query);
      held?.set(ordinal, item);
    }
    documents.length = 0;
  };
  for (const [ordinal, { row }] of index.files.entries()) {
    if (kinds !== undefined && !kinds.has(row.kind)) continue;
    selected.push(ordinal);
    if (row.kind === 'document') {
      if (values === undefined && held === undefined) continue;
      documents.push(ordinal);
      if (documents.length === DOCUMENT_BATCH_SIZE) await readStats();
      continue;
    }
    if (reasons !== undefined && row.kind === 'asset' && row.state === 'complete') {
      const stored = rowAt(index, ordinal);
      if (stored.kind === 'asset' && stored.state === 'complete' && isDocumentName(stored.path))
        reasons.set(ordinal, assetReasonOf(stored, options));
    }
    if (values === undefined) continue;
    if (query.sortBy === 'updatedAt') {
      values[ordinal] =
        view !== undefined && isUploading(row) ? listedUploadTime(view, row) : row.updatedAt;
    } else if (row.kind === 'asset') values[ordinal] = sortedSizeOf(row, row.size, query);
  }
  if (documents.length > 0) await readStats();
  if (held !== undefined && symlinks.length > 0) {
    const items = await fileItemsOf(options, symlinkRows, false);
    for (const [i, { path: _path, ...item }] of items.entries()) held.set(symlinks[i], item);
  }
  const order = Uint32Array.from(selected);
  order.sort((a, b) =>
    compareFileOrder(index.files[a], index.files[b], query, values?.[a], values?.[b]),
  );
  return { index, revision: view?.value, order, values, held, lagging, reasons };
}

async function refreshProgress(
  index: FileIndex,
  view: ListingRevision,
  rows: readonly StoredFileRow[],
): Promise<void> {
  const documents = rows.flatMap((row) =>
    row.kind === 'document' && !view.historyBytes.has(row.id) ? [row.id] : [],
  );
  const uploads = rows.flatMap((row) =>
    isUploading(row) && !view.uploadTimes.has(row.id) ? [row.id] : [],
  );
  if (documents.length === 0 && uploads.length === 0) return;
  const progress = await index.readProgress({ documents, uploads });
  for (const [id, bytes] of progress.historyBytes)
    if (!view.historyBytes.has(id)) view.historyBytes.set(id, bytes);
  for (const [id, updatedAt] of progress.uploadTimes) listedUploadTime(view, { id, updatedAt });
}

async function pageOf(
  options: FileListingOptions,
  built: BuiltListing,
  query: FileListingQuery,
  offset: number,
  next: (end: number) => string,
  view?: ListingRevision,
): Promise<FilePage> {
  const { index, revision, order, values, held, lagging, reasons } = built;
  const ordinals = order.subarray(offset, offset + query.limit);
  const read: StoredFileRow[] = [];
  for (const ordinal of ordinals)
    if (!held?.has(ordinal) || lagging.has(ordinal)) read.push(rowAt(index, ordinal));
  const edited = view !== undefined && revision !== view.value;
  if (edited) await refreshProgress(index, view, read);
  const rows = read.map((row) =>
    view === undefined || !isUploading(row)
      ? row
      : { ...row, updatedAt: listedUploadTime(view, row) },
  );
  const fresh = await fileItemsOf(options, rows, query.includeDownloadLink);
  let unheld = 0;
  const items = Array.from(ordinals, (ordinal) => {
    const entry = held?.get(ordinal);
    if (entry !== undefined && !lagging.has(ordinal)) return heldAt(index, ordinal, entry);
    const item = fresh[unheld++];
    if (
      entry?.kind === 'document' &&
      item.kind === 'document' &&
      parseDocumentVersion(item.version)?.epoch !== parseDocumentVersion(entry.version)?.epoch
    )
      return heldAt(index, ordinal, entry);
    const reason = reasons?.get(ordinal);
    return reason === undefined || item.kind !== 'asset' ? item : { ...item, assetReason: reason };
  });
  if (values !== undefined) {
    for (const [i, item] of items.entries()) {
      const value = values[ordinals[i]];
      if (query.sortBy === 'updatedAt') items[i] = { ...item, updatedAt: epochMillisToIso(value) };
      else if (item.kind === 'document' || item.kind === 'asset') {
        const { row } = index.files[ordinals[i]];
        const sorted = query.sortBy === 'sizeWithHistory' ? value - historyBytesOf(row) : value;
        items[i] = { ...item, size: sorted || item.size };
      }
    }
  }
  const end = offset + items.length;
  const shownHistory = values === undefined ? view?.historyBytes : undefined;
  return {
    items: items.map((item, i) => listedItemOf(index.files[ordinals[i]].row, item, shownHistory)),
    nextCursor: end < order.length ? next(end) : null,
    ...(query.includeTotalCount ? { totalCount: order.length } : {}),
    folderRevision: query.recursive ? null : String(index.folderRevision),
  };
}

function queryKeyOf(query: FileListingQuery): string {
  return JSON.stringify([
    query.kinds === undefined ? null : [...new Set(query.kinds)].sort(),
    query.folder,
    query.recursive,
    query.sortBy,
    query.sortOrder,
    query.group,
    query.nameOrder,
    query.includeDownloadLink,
  ]);
}

type CursorMode = 'brain' | 'folder' | 'snapshot';

interface ListingCursor {
  readonly query: string;
  readonly mode: CursorMode;
  readonly validator: string;
  readonly offset: number;
}

function encodeCursor(cursor: ListingCursor): string {
  return `f1.${Buffer.from(JSON.stringify([cursor.query, cursor.mode, cursor.validator, cursor.offset])).toString('base64url')}`;
}

function decodeCursor(raw: string): ListingCursor {
  if (!raw.startsWith('f1.')) throw new InvalidListingCursorError();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw.slice(3), 'base64url').toString('utf8'));
  } catch {
    throw new InvalidListingCursorError();
  }
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    typeof value[0] !== 'string' ||
    (value[1] !== 'brain' && value[1] !== 'folder' && value[1] !== 'snapshot') ||
    typeof value[2] !== 'string' ||
    !Number.isSafeInteger(value[3]) ||
    value[3] < 1
  )
    throw new InvalidListingCursorError();
  return { query: value[0], mode: value[1], validator: value[2], offset: value[3] };
}

interface ChangeToken {
  readonly since: FileChangePosition;
  readonly completeAt: number;
}

function encodeChangeToken({ since, completeAt }: ChangeToken): string {
  const value = JSON.stringify([since.history, since.position, since.readAt, completeAt]);
  return `c1.${Buffer.from(value).toString('base64url')}`;
}

function decodeChangeToken(raw: string): ChangeToken | undefined {
  if (!raw.startsWith('c1.')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw.slice(3), 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const [history, position, readAt, completeAt] = value;
  if (
    typeof history !== 'string' ||
    !Number.isSafeInteger(position) ||
    !Number.isSafeInteger(readAt) ||
    !Number.isSafeInteger(completeAt)
  )
    return undefined;
  return { since: { history, position, readAt }, completeAt };
}

function coversBrain(query: FileListingQuery): boolean {
  return (
    query.recursive &&
    query.folder === null &&
    query.kinds === undefined &&
    query.cursor === undefined &&
    !query.includeTotalCount &&
    !query.includeDownloadLink
  );
}

function isDefaultOrder(query: FileListingQuery): boolean {
  return (
    query.sortBy === 'name' &&
    query.sortOrder === 'asc' &&
    query.group === 'none' &&
    query.nameOrder === 'natural'
  );
}

function byName(rows: readonly StoredListedFileRow[]): StoredListedFileRow[] {
  return rows
    .map((row) => {
      const name = row.path.slice(row.path.lastIndexOf('/') + 1);
      return {
        row,
        keys: [namespaceNaturalKey(name), namespaceUnicodeKey(name), namespaceUnicodeKey(row.path)],
      };
    })
    .sort((left, right) =>
      left.keys.reduce((order, key, i) => order || compareNamespaceBytes(key, right.keys[i]), 0),
    )
    .map(({ row }) => row);
}

async function trackedRevision({ namespace, revision }: FileListingOptions): Promise<{
  readonly view: ListingRevision | undefined;
  readonly changeToken: string | undefined;
}> {
  const known = revision?.();
  if (known?.changeToken !== undefined) return { view: known, changeToken: known.changeToken };
  const since = await namespace.changePosition?.();
  const view = revision?.();
  const token =
    since === undefined ? undefined : encodeChangeToken({ since, completeAt: since.readAt });
  if (view === undefined) return { view, changeToken: token };
  view.changeToken ??= token;
  return { view, changeToken: view.changeToken };
}

async function changesPage(
  options: FileListingOptions,
  changeToken: string,
  limit: number,
): Promise<FilePage> {
  const token = decodeChangeToken(changeToken);
  const changes =
    token === undefined || Date.now() - token.completeAt > CHANGE_TOKEN_LIFETIME_MS
      ? undefined
      : await options.namespace.changesSince?.(token.since, limit);
  if (token === undefined || changes === undefined) throw new ListingChangedError();
  const { removed, position } = changes;
  const rows = byName(changes.rows);
  const items = await fileItemsOf(options, rows, false);
  return {
    items: items.map((item, i) => listedItemOf(rows[i], item)),
    nextCursor: null,
    folderRevision: null,
    changeToken: encodeChangeToken({ since: position, completeAt: token.completeAt }),
    changes: { removed: removed.map(knownReferenceOf) },
  };
}

function matchesNoneOf(ifNoneMatch: string, etag: string): boolean {
  const listed = ifNoneMatch.split(',').map((value) => value.trim().replace(/^W\//, ''));
  return !listed.some((value) => value === '*' || value === etag);
}

const MEMOIZED_LISTINGS = 8;
const MEMO_BYTES = 8 * 1024 * 1024;

interface IndexRead {
  readonly scope: string;
  readonly revision: string;
  readonly index: Promise<FileIndex>;
}

function treeMemo(options: FileListingOptions, tree: string) {
  const indexes = new Map<string, IndexRead>();
  const pending = new Map<string, { read: IndexRead; build: Promise<BuiltListing> }>();
  const completed = new Map<string, { read: IndexRead; listing: BuiltListing }>();

  function trim() {
    const used = new Set<IndexRead>();
    let bytes = 0;
    let count = 0;
    for (const [key, { read, listing }] of Array.from(completed).reverse()) {
      bytes +=
        2 * (key.length + read.scope.length) +
        listing.order.byteLength +
        (listing.values?.byteLength ?? 0);
      if (!used.has(read)) bytes += listing.index.bytes;
      if (count > 0 && (count >= MEMOIZED_LISTINGS || bytes > (options.memoBytes ?? MEMO_BYTES))) {
        completed.delete(key);
      } else {
        used.add(read);
        count++;
      }
    }
    for (const { read } of pending.values()) used.add(read);
    for (const [scope, read] of indexes) if (!used.has(read)) indexes.delete(scope);
  }

  async function get(query: FileListingQuery, reading: FileListingOptions, view: ListingRevision) {
    const ordersContent = sortsByContent(query);
    const key = `${ordersContent ? view.value : ''}|${queryKeyOf({ ...query, includeDownloadLink: false })}`;
    const hit = completed.get(key);
    if (hit !== undefined) {
      completed.delete(key);
      completed.set(key, hit);
      return hit.listing;
    }
    const active = pending.get(key);
    if (active !== undefined) return active.build;
    if (query.cursor !== undefined && query.sortBy === 'sizeWithHistory')
      throw new ListingChangedError();
    let folder = query.folder;
    if (folder !== null && 'path' in folder) {
      const resolved = await options.namespace.resolveDirectory(folder.path);
      if (!resolved) throw new DirectoryNotFoundError();
      folder = resolved.folderId === null ? null : { id: resolved.folderId };
      const shared = completed.get(key)?.listing ?? pending.get(key)?.build;
      if (shared !== undefined) return shared;
    }
    const scope = JSON.stringify([folder, query.recursive]);
    const latest = indexes.get(scope);
    const read =
      latest !== undefined && (!ordersContent || latest.revision === view.value)
        ? latest
        : {
            scope,
            revision: view.value,
            index: readIndex(options.namespace, { folder, recursive: query.recursive }),
          };
    indexes.set(scope, read);
    const build = read.index.then(async (index) => ({
      ...(await buildListing(reading, index, query, { view })),
      revision: read.revision,
    }));
    pending.set(key, { read, build });
    try {
      const listing = await build;
      completed.set(key, { read, listing });
      return listing;
    } finally {
      if (pending.get(key)?.build === build) pending.delete(key);
      trim();
    }
  }
  return { tree, get };
}

const SNAPSHOTS = 8;
const SNAPSHOT_TTL_MS = 60_000;

export interface FileListing {
  list(query: FileListingQuery): Promise<FileListingAnswer>;
}

export function createFileListing(listingOptions: FileListingOptions): FileListing {
  let memo: ReturnType<typeof treeMemo> | undefined;
  const snapshots = new Map<
    string,
    { readonly query: string; readonly listing: BuiltListing; expiresAt: number }
  >();

  return {
    async list(query) {
      const options = { ...listingOptions, pageReads: { historyBytes: 0, pages: new Map() } };
      if (query.changeToken !== undefined && !(coversBrain(query) && isDefaultOrder(query)))
        throw new ChangesUnavailableError();
      const queryKey = queryKeyOf(query);
      const queryDigest = digest(queryKey);
      const etagOf = (view: ListingRevision | undefined) =>
        view === undefined || query.includeDownloadLink
          ? undefined
          : `"${digest(`${view.value}|${queryKey}|${query.includeTotalCount}`)}"`;
      const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
      if (cursor !== undefined && cursor.query !== queryDigest) throw new CursorMismatchError();
      if (cursor === undefined && query.ifNoneMatch !== undefined) {
        const view = options.revision?.();
        const etag = etagOf(view);
        const isSameListing =
          query.changeToken === undefined || query.changeToken === view?.changeToken;
        if (etag !== undefined && isSameListing && !matchesNoneOf(query.ifNoneMatch, etag))
          return { kind: 'unchanged', etag };
      }
      if (query.changeToken !== undefined) {
        const page = await changesPage(options, query.changeToken, query.limit);
        return { kind: 'page', etag: undefined, page };
      }
      const { view, changeToken } = coversBrain(query)
        ? await trackedRevision(options)
        : { view: options.revision?.(), changeToken: undefined };
      const etag = etagOf(view);
      const tracked = changeToken === undefined ? {} : { changeToken };
      const offset = cursor?.offset ?? 0;
      const wholeListing = query.recursive || sortsByContent(query);

      if (wholeListing && view !== undefined) {
        const validator = cursor?.validator ?? `${view.tree}|${view.value}`;
        const [tree, listed] = validator.split('|');
        const unedited = listed === view.value;
        if (
          (cursor !== undefined && cursor.mode !== 'brain') ||
          !listed ||
          tree !== view.tree ||
          (sortsByContent(query) && !unedited)
        )
          throw new ListingChangedError();
        if (memo?.tree !== view.tree) memo = treeMemo(listingOptions, view.tree);
        const built = await memo.get(query, options, view);
        if (cursor !== undefined && options.revision?.().tree !== view.tree)
          throw new ListingChangedError();
        const page = await pageOf(
          options,
          built,
          query,
          offset,
          (end) => encodeCursor({ query: queryDigest, mode: 'brain', validator, offset: end }),
          view,
        );
        return {
          kind: 'page',
          etag: unedited ? etag : undefined,
          page: { ...page, ...tracked },
        };
      }

      if (wholeListing) {
        const now = performance.now();
        for (const [token, held] of snapshots) if (held.expiresAt <= now) snapshots.delete(token);
        let token: string;
        let built: BuiltListing;
        if (cursor !== undefined) {
          const held = cursor.mode === 'snapshot' ? snapshots.get(cursor.validator) : undefined;
          if (held === undefined || held.query !== queryDigest) throw new ListingChangedError();
          token = cursor.validator;
          built = held.listing;
          held.expiresAt = now + SNAPSHOT_TTL_MS;
        } else {
          token = randomUUID();
          built = await buildListing(options, await readIndex(options.namespace, query), query, {
            hold: true,
          });
        }
        const answered = await pageOf(options, built, query, offset, (end) =>
          encodeCursor({ query: queryDigest, mode: 'snapshot', validator: token, offset: end }),
        );
        snapshots.delete(token);
        if (answered.nextCursor !== null) {
          snapshots.set(token, {
            query: queryDigest,
            listing: built,
            expiresAt: performance.now() + SNAPSHOT_TTL_MS,
          });
          for (const oldest of snapshots.keys()) {
            if (snapshots.size <= SNAPSHOTS) break;
            snapshots.delete(oldest);
          }
        }
        return { kind: 'page', etag, page: { ...answered, ...tracked } };
      }

      const index = await readIndex(options.namespace, query);
      const validator = JSON.stringify([index.folderId, index.folderRevision]);
      if (cursor !== undefined && (cursor.mode !== 'folder' || cursor.validator !== validator))
        throw new ListingChangedError();
      const built = await buildListing(options, index, query, { view });
      return {
        kind: 'page',
        etag,
        page: await pageOf(
          options,
          built,
          query,
          offset,
          (end) => encodeCursor({ query: queryDigest, mode: 'folder', validator, offset: end }),
          view,
        ),
      };
    },
  };
}
