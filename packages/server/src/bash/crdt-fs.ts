import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  cloudAssetContentType,
  decodeWholeFileUtf8,
  isNonTextAssetClass,
  isTextKind,
  SKILL_FILE_ASSET_EXT,
  TEXT_ASSET_CLASS,
  TEXT_KIND_PROBE_BYTES,
} from '@inkeep/openknowledge-core/asset-type';
import {
  applyFastDiff,
  detectFmRegion,
  parseFencedFmRegion,
} from '@inkeep/openknowledge-core/bridge';
import {
  documentSourceBytes,
  documentSourceLimitDetail,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  ASSET_RENAME_REFERENCE_CEILING,
  LINK_CANDIDATE_PAGE_CAP,
} from '@inkeep/openknowledge-core/constants/asset-links';
import { isReservedCatalogPath } from '@inkeep/openknowledge-core/constants/cc1';
import {
  growsPastPageLine,
  pageGrowthLimitDetail,
} from '@inkeep/openknowledge-core/constants/document-open';
import { isReservedBrainStatePath } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type FinalSegment,
  type LinkLanding,
  type LinkResolution,
  type LinkTree,
  linkResolvesAlike,
  resolveLinkLanding,
  resolveLinkPath,
} from '@inkeep/openknowledge-core/link-resolution';
import {
  fileRouteOfName,
  isAbsoluteLinkTarget,
  isDocumentName,
  type OutOfScopeReason,
  routeAndAdmit,
  routedBytes,
} from '@inkeep/openknowledge-core/route-admit';
import {
  AgentWriteMdRequestSchema,
  formatDocumentVersion,
} from '@inkeep/openknowledge-core/schemas/api';
import {
  isHeldSecretPath,
  isSecretPath,
  isSecretStoredFile,
  movesIntoSecretPath,
  newlyEntersSecretPath,
  pathHasSecretBearingDirSegment,
  SECRET_FILE_HEAD_BYTES,
} from '@inkeep/openknowledge-core/secret-paths';
import { skillCompanionDocumentPaths } from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { OUT_OF_SCOPE_NAME_REFUSALS } from '@inkeep/openknowledge-core/uploads';
import {
  destinationMessage,
  validateDestinationPath,
} from '@inkeep/openknowledge-core/util/doc-name';
import type { ByteString } from 'just-bash';
import type {
  CpOptions,
  FileContent,
  FsKind,
  FsStat,
  IFileSystem,
  MkdirOptions,
  RmOptions,
} from 'just-bash/browser';
import type { AgentWriteDisk } from '../agent-write-disk.ts';
import { assetNameSpellings, mentionAssetReferences } from '../asset-reference-candidates.ts';
import { changedLines } from '../line-forms.ts';
import type {
  createAssetMoveRewriteContext,
  rewriteAssetLinksForMoves,
} from '../managed-rename-rewrite.ts';
import { longerThan, MAX_MOUNTED_PATH_LENGTH } from '../mcp/brain/shared/mount-root.ts';
import { getLogger } from '../runtime-logger.ts';
import { isAdmissibleDocumentName } from '../storage/admit-doc-name.ts';
import { foldAssetName, isStoredAssetPath } from '../storage/asset-naming-policy.ts';
import type { DocId } from '../storage/doc-id.ts';
import type { DocumentCorpusReadService } from '../storage/document-corpus-read-service.ts';
import { MAX_DOCUMENT_STATE_BYTES } from '../storage/document-size.ts';
import type {
  CatalogSnapshotEntry,
  CollaborationPersistence,
  DocRegistry,
  ExecCreatedSymlink,
  ExecSymlinkTargetKind,
  FolderAssetNode,
  RecordedTimes,
  StoredHeadResult,
  StoredHeadStat,
  StoredHeadVersion,
  StoredTextAt,
} from '../storage/providers.ts';
import { QUARANTINED_PAGE_DETAIL, QuarantinedDocumentError } from '../storage/providers.ts';
import { decodeByteRuns, recalledTexts } from './brain-read-text.ts';
import {
  type BrainConnection,
  docsWrittenRecentlyBy,
  type SeenHeadVersion,
  shownShortOf,
} from './connection-views.ts';
import { type GivenPages, sameVersion } from './given-pages.ts';
import { isPlainCat } from './named-operands.ts';
import { type RefusalCode, type RefusalLog, refusedNamePreview } from './refusals.ts';
import { isReplicaOverloaded } from './remote-shell/contract.ts';
import type { SearchClock } from './search-clock.ts';

interface ExecAssetReader {
  read(storedLeaf: string): Promise<Uint8Array>;
  readHead(storedLeaf: string, byteLength: number): Promise<Uint8Array>;
}

export interface StoredFileDeps {
  readonly settledHead?: (name: DocumentPath) => Promise<StoredHeadResult>;
}

export interface CrdtFileSystemDeps {
  readonly takeInClearedPage?: AgentWriteDisk['takeInClearedPage'];
  readonly pendingAssetPaths?: AgentWriteDisk['pendingAssetPaths'];
  readonly registry: Required<Pick<DocRegistry, 'catalogSnapshot' | 'folderGraph'>> &
    Pick<DocRegistry, 'listSymlinks'> &
    Partial<Pick<DocRegistry, 'idForPath' | 'recordedTimes'>>;
  readonly corpus: Pick<
    DocumentCorpusReadService,
    'readMirroredHead' | 'statStoredHeads' | 'readStoredHeadsMentioning'
  > &
    Partial<Pick<DocumentCorpusReadService, 'mirroredHeadsMentioning'>>;
  readonly ledger: Pick<CollaborationPersistence, 'readStoredHead'> &
    Required<Pick<CollaborationPersistence, 'recentlyWrittenDocs'>> & {
      readonly readStoredTextAt: (
        name: DocumentPath,
        at?: StoredHeadVersion,
      ) => Promise<StoredTextAt>;
    };
  readonly refusals: RefusalLog;
  readonly maxDocBytes: number;
  readonly pageGrowthLimit?: number;
  readonly createAssetMoveRewriteContext: typeof createAssetMoveRewriteContext;
  readonly rewriteAssetLinks: typeof rewriteAssetLinksForMoves;
  readonly assets?: ExecAssetReader;
  readonly storesFiles?: StoredFileDeps;
  readonly guardsFrontmatter?: boolean;
  readonly connection?: BrainConnection;
  readonly base?: ReadonlyMap<string, SeenHeadVersion>;
  readonly expectedHeads?: ReadonlyMap<DocumentPath, StoredHeadVersion>;
  readonly givenPages?: GivenPages;
  readonly readBudget?: ReadBudget;
  readonly linkCandidateCap?: number;
  readonly searchClock?: SearchClock;
  readonly signal?: AbortSignal;
}

export interface ReadBudget {
  readonly files: number;
  readonly bytes: number;
}

const log = getLogger('bash:crdt-fs');

const EXEC_READ_BUDGET: ReadBudget = { files: LINK_CANDIDATE_PAGE_CAP, bytes: 64 * 1024 * 1024 };
const READ_BUDGET_LIMIT = `${EXEC_READ_BUDGET.files.toLocaleString('en-US')} files or ${EXEC_READ_BUDGET.bytes / (1024 * 1024)} MiB read in one call`;
const SEARCH_BUDGET_LIMIT =
  '20 seconds of grep, egrep, fgrep or rg, including the folders they walk, counted across the whole call. Text a search reads before the server can time it counts toward the 20 seconds at 20 seconds per 32 MiB, so a search through a lot of text can be refused sooner';
const MOVE_DEADLINE_LIMIT = '60 seconds of running time, including updating links to moved files';
export const ASSET_LINK_SEARCH_LIMIT = 10;
const READS_PER_YIELD = 25;
const LONGEST_HOLD_MS = 50;
const RESERVED_APP_FOLDER_DEPTH = 2;

export interface ReadLogEntry {
  readonly limit?: Pick<SeenHeadVersion, 'shownThrough' | 'unshown'>;
  readonly path: string;
  readonly documentPath: DocumentPath;
  readonly version: StoredHeadVersion | undefined;
}

export type AssetReadOutcome =
  | 'binary'
  | 'not-utf8'
  | 'not-ready'
  | 'stopped'
  | 'unreadable'
  | 'not-copied'
  | 'stopped-not-copied';

export interface AssetReadNote {
  readonly path: string;
  readonly outcome: AssetReadOutcome;
  readonly type: string;
  readonly size: number;
}

export interface StoredAssetRef {
  readonly leaf: string;
  readonly ext: string;
}

type WroteOp = 'create' | 'update' | 'delete' | 'rename' | 'mkdir';

interface WroteEntry {
  readonly path: string;
  readonly op: WroteOp;
  readonly from?: string;
  readonly bytes?: number;
  readonly kind?: 'asset';
}

export interface UnchangedEntry {
  readonly path: string;
  readonly op: 'update' | 'chmod' | 'utimes';
}

export type StagedDocument = {
  readonly path: DocumentPath;
  readonly text: string;
  readonly bytes: number;
  readonly digest: string;
  readonly appends?: boolean;
  readonly shownWhole?: boolean;
} & (
  | {
      readonly documentPath: DocumentPath;
      readonly expectedId?: DocId;
      readonly baseVersion: SeenHeadVersion;
    }
  | { readonly documentPath: undefined; readonly baseVersion: undefined }
);

interface StagedDocDelete {
  readonly path: DocumentPath;
  readonly expectedId?: DocId;
  readonly expectedVersion?: StoredHeadVersion;
}

interface StagedRename {
  readonly from: DocumentPath;
  readonly to: DocumentPath;
  readonly expectedId?: DocId;
  readonly expectedVersion?: StoredHeadVersion;
}

export interface StagedPathRename {
  readonly from: string;
  readonly to: string;
}

export interface StagedCatalog {
  readonly deletedDocs: readonly StagedDocDelete[];
  readonly renamedDocs: readonly StagedRename[];
  readonly deletedFolders: readonly string[];
  readonly createdFolders: readonly string[];
  readonly renamedFolders: readonly StagedPathRename[];
  readonly renamedAssets: readonly StagedPathRename[];
  readonly deletedAssets: readonly string[];
  readonly createdAssets: readonly StagedPathRename[];
  readonly removedSymlinks?: readonly string[];
  readonly renamedSymlinks?: readonly StagedPathRename[];
  readonly createdSymlinks?: readonly ExecCreatedSymlink[];
}

export interface StagedStoredFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly assetClass: string;
  readonly contentType: string;
  readonly replaces?: {
    readonly path: string;
    readonly sha256: string;
  };
  readonly replacesDocument?: DocumentPath;
}

export interface SymlinkScopePath {
  readonly path: string;
  readonly link?: { readonly path: string; readonly target: string };
}

export interface StagedChanges {
  readonly wrote: readonly WroteEntry[];
  readonly unchanged: readonly UnchangedEntry[];
  readonly documents: readonly StagedDocument[];
  readonly files: readonly StagedStoredFile[];
  readonly catalog: StagedCatalog;
  readonly movedDocs: readonly StagedRename[];
  readonly movedAssets: readonly StagedPathRename[];
  readonly movedLinks?: readonly StagedPathRename[];
  readonly removedLinks?: readonly string[];
  readonly symlinkScopePaths?: readonly SymlinkScopePath[];
  readonly stagedBytes: number;
  readonly assetLinkRewrites: number;
  readonly linkRewriteOnlyDocuments?: number;
}

interface StagedContent {
  readonly text: string;
  readonly bytes: number;
  readonly digest: string;
  readonly modifiedAt: number;
  readonly keepsBase: boolean;
  readonly appends?: boolean;
  readonly changedBytes: number;
}

interface PageBase {
  readonly documentPath: DocumentPath;
  readonly version: SeenHeadVersion;
  readonly text: string;
  readonly read: boolean;
}

interface FileOrigin {
  readonly id: DocId;
  readonly path: DocumentPath;
}

interface FileNode {
  readonly kind: 'file';
  readonly origin: FileOrigin | undefined;
  base: PageBase | undefined;
  staged: StagedContent | undefined;
  touched: number;
}

interface DirNode {
  readonly kind: 'dir';
  readonly createdAt: number;
  readonly children: Map<string, TreeNode>;
  readonly links: Map<string, LinkNode>;
  readonly foldedChildren: Map<string, Set<string>>;
  readonly foldedAssets: Map<string, Set<string>>;
  readonly foldedLinks: Map<string, Set<string>>;
  touched: number;
}

interface LinkNode {
  readonly createdAt: number;
  readonly target: string;
  readonly origin: string | undefined;
}

interface MissingNode {
  readonly kind: 'missing';
  reported: boolean;
}

interface LinkWalk {
  readonly proposed?: { readonly path: string; readonly target: string };
  readonly quiet?: boolean;
}

interface StagedFileBytes {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly assetClass: string;
  readonly contentType: string;
  readonly modifiedAt: number;
}

interface AssetNode {
  readonly kind: 'asset';
  readonly origin: FolderAssetNode | undefined;
  readonly copied: boolean;
  readonly replacesDocument?: { readonly documentPath: DocumentPath; readonly at: number };
  staged: StagedFileBytes | undefined;
  touched: number;
}

type TreeNode = FileNode | DirNode | AssetNode;

interface PlacedCommon {
  readonly path: string;
  readonly carried: string | undefined;
  readonly key: number;
}

type Placement =
  | (PlacedCommon & {
      readonly kind: 'dir';
      readonly node: DirNode;
      readonly origin: string | undefined;
    })
  | (PlacedCommon & { readonly kind: 'file'; readonly node: FileNode })
  | (PlacedCommon & { readonly kind: 'asset'; readonly node: AssetNode });

interface FolderDestination {
  readonly path: string;
  readonly name: string;
  readonly parent: DirNode;
  readonly depth: number;
  readonly inNew: boolean;
}

interface Located {
  readonly path: string;
  readonly parent: DirNode | undefined;
  readonly name: string;
  readonly node: TreeNode | undefined;
}

type ReadFileOptions = Parameters<IFileSystem['readFile']>[1];
type DirentEntry = Awaited<ReturnType<NonNullable<IFileSystem['readdirWithFileTypes']>>>[number];
type WriteFileOptions = Parameters<IFileSystem['writeFile']>[2];

const FILE_MODE = 0o644;
const DIR_MODE = 0o755;
const LINK_MODE = 0o777;
const MAX_STAGED_BYTES = MAX_DOCUMENT_STATE_BYTES;
const OP_RANK: Readonly<Record<WroteOp, number>> = {
  mkdir: 0,
  delete: 1,
  rename: 2,
  create: 3,
  update: 4,
};
const UNKNOWN_ASSET_TYPE = 'application/octet-stream';
const UTF8 = new TextEncoder();
const OUT_OF_SCOPE_REFUSALS = {
  ...OUT_OF_SCOPE_NAME_REFUSALS,
  size: 'staged-too-large',
} as const satisfies Record<OutOfScopeReason, RefusalCode>;

function mayReadAsText(asset: FolderAssetNode): boolean {
  return asset.state === undefined && (asset.byteLength === 0 || !isNonTextAssetClass(asset.ext));
}

function bytesDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function joinBytes(head: Uint8Array, tail: Uint8Array): Uint8Array {
  const joined = new Uint8Array(head.byteLength + tail.byteLength);
  joined.set(head);
  joined.set(tail, head.byteLength);
  return joined;
}

function skippedCopy(asset: FolderAssetNode): AssetReadOutcome {
  return asset.state === 'unfinished' ? 'stopped-not-copied' : 'not-copied';
}

function isProtectedPath(path: string): boolean {
  return isReservedCatalogPath(path);
}

function isReservedPath(path: string): boolean {
  return isProtectedPath(path);
}

function nameRefusal(path: string, reserved: (path: string) => boolean): RefusalCode | undefined {
  if (reserved(path)) return 'reserved-path';
  return isAdmissibleDocumentName(path) ? undefined : 'invalid-name';
}

function storedFileNameRefusal(path: string): RefusalCode | undefined {
  if (isReservedPath(path)) return 'reserved-path';
  return isStoredAssetPath(path) ? undefined : 'invalid-name';
}

function secretRefusal(secret: boolean): RefusalCode | undefined {
  return secret ? 'secret-path' : undefined;
}

function movedFolderNameRefusal(fromPath: string, path: string): RefusalCode | undefined {
  return (
    nameRefusal(path, isReservedPath) ??
    secretRefusal(pathHasSecretBearingDirSegment(path) && !pathHasSecretBearingDirSegment(fromPath))
  );
}

const MISSED_PATH_LIMIT = 64;

function segmentsOf(path: string): string[] {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return segments;
}

function normalize(path: string): string {
  return `/${segmentsOf(path).join('/')}`;
}

function fileBecomesPage(from: string, to: string): boolean {
  return fileRouteOfName(from) === 'file' && fileRouteOfName(to) === 'page';
}

function frontmatterRepair(parseError: string): string {
  const error = parseError.trimEnd();
  if (error === 'top-level value is not a mapping')
    return `${error}. Properties are \`key: value\` lines. If the page should open with a horizontal rule instead, start it with a blank line or use \`***\`.`;
  if (error.startsWith('value at "') || error.startsWith('schema validation failed')) return error;
  return `${error}\nQuote a value that contains \`: \` or \` #\` or starts with a YAML symbol, such as \`description: "Guide: setup"\`.`;
}

export function resolveShellPath(base: string, path: string): string {
  return normalize(path.startsWith('/') ? path : `${base}/${path}`);
}

function parentOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

function joinPath(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`;
}

function landingOf(resolution: LinkLanding): string | undefined {
  return resolution.kind === 'resolved' || resolution.kind === 'dangling-landing'
    ? resolution.path
    : undefined;
}

function isWithin(path: string, ancestor: string): boolean {
  return ancestor === '' || path === ancestor || path.startsWith(`${ancestor}/`);
}

function fsError(code: string, description: string, op: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${description}, ${op} '${path}'`), { code });
}

export function noEntry(op: string, path: string): Error {
  return fsError('ENOENT', 'no such file or directory', op, path);
}

function unreadable(op: string, path: string): Error {
  return fsError('EACCES', 'permission denied', op, path);
}

const LINK_REWRITE_YIELD_INTERVAL = 256;

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function stopRequested(signal: AbortSignal | undefined): Promise<boolean> {
  if (signal === undefined) return false;
  await nextTurn();
  return signal.aborted;
}

export function textDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isUnicodeString(content: string, encoding: string | undefined): boolean {
  if (!encoding || encoding === 'utf8' || encoding === 'utf-8') return true;
  // UPSTREAM(just-bash@3.6.5+da9829769ae9): stdout redirection uses explicit byte tags (cat, base64 -d, and printf and echo -e escape bytes that are not UTF-8); stderr redirection still samples its first 8192 characters and can mislabel later Unicode text as binary. Preserve those text tails while decoding real byte strings as UTF-8.
  if (encoding !== 'binary') return false;
  for (let index = 0; index < content.length; index++) {
    if (content.charCodeAt(index) > 0xff) return true;
  }
  return false;
}

const MISLABEL_PROBE = 8192;
const PRINTABLE_LATIN1_RE = /^[\t\n\f\r\x20-\x7e\xa0-\xff]*$/;
const NON_ASCII = /[^\p{ASCII}]/u;

function isMislabeledText(content: string): boolean {
  if (content.length <= MISLABEL_PROBE) return false;
  for (let index = 0; index < MISLABEL_PROBE; index++) {
    if (content.charCodeAt(index) > 0x7f) return false;
  }
  return PRINTABLE_LATIN1_RE.test(content.slice(MISLABEL_PROBE));
}

function contentBytes(content: FileContent, options: WriteFileOptions): Uint8Array | undefined {
  if (typeof content !== 'string') return content;
  const encoding = typeof options === 'string' ? options : options?.encoding;
  if (isUnicodeString(content, encoding))
    return content.isWellFormed() ? UTF8.encode(content) : undefined;
  const bytes = new Uint8Array(Buffer.from(content, encoding));
  if (encoding !== 'binary' || !isMislabeledText(content)) return bytes;
  return decodeWholeFileUtf8(bytes) === undefined ? UTF8.encode(content) : bytes;
}

function decodeText(content: FileContent, options: WriteFileOptions): string | undefined {
  const encoding = typeof options === 'string' ? options : options?.encoding;
  if (typeof content === 'string' && isUnicodeString(content, encoding)) {
    return content.isWellFormed() ? content : undefined;
  }
  const bytes = typeof content === 'string' ? Buffer.from(content, encoding) : content;
  const text = decodeWholeFileUtf8(bytes);
  if (text !== undefined) return text;
  return typeof content === 'string' && encoding === 'binary' && isMislabeledText(content)
    ? content
    : undefined;
}

function diffShape(base: string, target: string): { deletes: boolean; insertedBytes: number } {
  const shape = { deletes: false, insertedBytes: 0 };
  applyFastDiff(
    {
      insert: (_index, text) => {
        shape.insertedBytes += documentSourceBytes(text);
      },
      delete: () => {
        shape.deletes = true;
      },
    },
    base,
    target,
  );
  return shape;
}

function addFolded(map: Map<string, Set<string>>, fold: string, name: string): void {
  let bucket = map.get(fold);
  if (!bucket) {
    bucket = new Set();
    map.set(fold, bucket);
  }
  bucket.add(name);
}

function deleteFolded(map: Map<string, Set<string>>, fold: string, name: string): void {
  const bucket = map.get(fold);
  if (!bucket) return;
  bucket.delete(name);
  if (bucket.size === 0) map.delete(fold);
}

function newDir(touched: number, createdAt = 0): DirNode {
  return {
    kind: 'dir',
    createdAt,
    children: new Map(),
    links: new Map(),
    foldedChildren: new Map(),
    foldedAssets: new Map(),
    foldedLinks: new Map(),
    touched,
  };
}

function sortedChildren(dir: DirNode): [string, TreeNode][] {
  return [...dir.children].sort(([a], [b]) => (a < b ? -1 : 1));
}

const readKey = (path: DocumentPath, { epoch, seq }: StoredHeadVersion) =>
  JSON.stringify([path, epoch, seq]);

function showsNumberedPage(output: string, text: string): boolean {
  const lines = text.replace(/\n$/, '').split('\n');
  const first = `${lines[0]}\n`;
  for (let at = output.indexOf(first); at >= 0; at = output.indexOf(first, at + 1)) {
    let start = output.lastIndexOf('\n', at - 1) + 1;
    const isWhole = lines.every((line, index) => {
      const row = output.slice(start, output.indexOf('\n', start));
      start += row.length + 1;
      const label = row.endsWith(line) ? row.slice(0, row.length - line.length) : '';
      return Number(/^[^\p{L}\d]*(\d+)[^\p{L}\d]+$/u.exec(label)?.[1]) === index + 1;
    });
    if (isWhole) return true;
  }
  return false;
}

function showsChanges(
  output: string,
  path: string,
  text: string,
  otherPaths: () => readonly string[],
  before?: string,
): boolean {
  if (!text.trim()) return false;
  if (!output.endsWith('\n')) output += '\n';
  let lines = text.split('\n');
  const edits = before === undefined ? undefined : changedLines(before.split('\n'), lines, 256);
  const displayed = decodeByteRuns(text);
  if (displayed !== text) lines = displayed.split('\n');
  if (lines.length > 1 && `\n${output}`.includes(`\n${displayed}`)) return true;
  const indent = /^[ \t]+/.exec(output)?.[0];
  if (
    indent &&
    output.length === displayed.length + (lines.length - 1) * indent.length &&
    output.slice(indent.length).replaceAll(`\n${indent}`, '\n') === displayed
  )
    return true;
  if (showsNumberedPage(output, displayed)) return true;
  const offsets = new Map<string, number>();
  const written = (from: number, to: number) =>
    lines.slice(from, to).filter((line) => line.trim()).length;
  if (edits?.every(({ from, to, nowFrom, nowTo }) => to - from <= written(nowFrom, nowTo))) {
    for (const { nowFrom, nowTo } of edits)
      for (const line of lines.slice(nowFrom, nowTo)) offsets.set(line, 0);
    if (!offsets.size) return true;
  }
  const page = new Set(lines);
  const numbers = new Set<number>();
  let next = 0;
  for (const line of lines) {
    if (!line || (offsets.size && !offsets.has(line))) continue;
    let start = offsets.get(line) ?? next;
    for (;;) {
      const at = output.indexOf(`${line}\n`, start);
      if (at < 0) return false;
      const prefix = output.slice(output.lastIndexOf('\n', at - 1) + 1, at);
      start = at + line.length + 1;
      if (!prefix) break;
      if (page.has(prefix + line) || (prefix.endsWith(' ') && page.has(` ${line}`))) continue;
      const [, hitIn = '', place = ''] = /^(.+?)[:-](\d+[:-])?$/.exec(prefix) ?? [];
      const file = posix.normalize(hitIn).replace(/^(?:(?:\.\.\/)+|\/brain\/)/, '');
      const names = (page: string) => page === file || page.endsWith(`/${file}`);
      const labelled =
        file === '(standard input)' ||
        file === path ||
        (names(path) && !otherPaths().some((other) => names(other)));
      const label = labelled ? place : prefix;
      if (!label) break;
      if (labelled && page.has(label + line)) continue;
      if (/^(?:[+<>] ?|-)$/.test(label)) break;
      const number = /^[ \t]*(\d+)(?:[:\t|-] ?| +)$/.exec(label);
      if (!number || numbers.has(Number(number[1]))) continue;
      numbers.add(Number(number[1]));
      break;
    }
    if (offsets.size) offsets.set(line, start);
    else next = start;
  }
  return true;
}

interface SearchScope {
  readonly summary?: boolean;
  readonly needles: readonly string[] | undefined;
  readonly skipBinary: boolean;
  hits?: Promise<ReadonlyMap<DocumentPath, boolean> | undefined>;
}

const searching = new AsyncLocalStorage<SearchScope>();
export type ReaderSizing = 'streaming' | 'bounded';

const readerSizing = new AsyncLocalStorage<ReaderSizing>();
const namesOnly = new AsyncLocalStorage<true>();

function kindOf(node: TreeNode, path: string): FsStat {
  const isDirectory = node.kind === 'dir';
  return {
    isFile: !isDirectory,
    isDirectory,
    isSymbolicLink: false,
    mode: isDirectory ? DIR_MODE : FILE_MODE,
    size: 0,
    mtime: new Date(0),
    identity: normalize(path),
  };
}

const FIRST_STATS_READ = 128;
const LISTED_FOLDER_STATS_READ = 1_000;
const STATS_READ_GROWTH = 8;

export class CrdtFileSystem implements IFileSystem {
  private readonly deps: CrdtFileSystemDeps;
  private tree: DirNode | undefined;
  private readonly originalFiles = new Map<string, FileNode>();
  private readonly missedPaths = new Set<string>();
  private missedOverLimit = false;
  private readonly listedDirs = new Set<string>();
  private readonly incompleteDirs = new Set<DirNode>();
  listingIncomplete = false;
  private readonly originalAssets = new Map<string, AssetNode>();
  private readonly originalDirs = new Map<string, DirNode>();
  private readonly originalLinks = new Map<string, LinkNode>();
  private linked = false;
  private recordedTimes: RecordedTimes | undefined;
  private structureVersion = 0;
  private readonly removed = new Set<FileNode>();
  private readonly dirOrigins = new Map<DirNode, string>();
  private readonly stats = new Map<DocumentPath, StoredHeadStat | undefined>();
  private statsRead: Promise<void> | undefined;
  private statsPerRead = FIRST_STATS_READ;
  private readonly inputVersions = new Map<DocumentPath, StoredHeadVersion>();
  private readonly reads: ReadLogEntry[] = [];
  private readonly readTexts = recalledTexts<string>();
  private readonly replaced = new Map<FileNode, { readonly op: string; readonly path: string }>();
  private wantedNewestText = false;
  private readonly readSizes = new Map<
    DocumentPath,
    { readonly version: StoredHeadVersion | undefined; readonly bytes: number }
  >();
  private readonly seenWhole = new Set<FileNode>();
  private readonly shownBases = new Set<PageBase>();
  private readonly storedFrontmatter = new Set<string>();
  private readonly promotedText = new Map<
    FileNode,
    { readonly text: string; readonly version: StoredHeadVersion | undefined }
  >();
  private readonly copiedVersions = new Map<DocumentPath, StoredHeadVersion>();
  private readonly assetNotes: { readonly note: AssetReadNote; readonly order: number }[] = [];
  private readonly notedAssets = new Set<`${AssetReadOutcome}:${string}`>();
  private readonly assetReadStarts = new Map<string, number>();
  private readonly storedAssets = new Map<string, StoredAssetRef>();
  private readonly noOps: UnchangedEntry[] = [];
  private readonly textVerdicts = new Map<AssetNode, Promise<boolean>>();
  private recentWrites: Promise<ReadonlySet<DocumentPath>> | undefined;
  private lastWrite: { readonly path: string; readonly opened: boolean } | undefined;
  private clock = 0;
  private stagedByteCount = 0;
  private assetLinkRewriteCount = 0;
  private linkRewriteOnlyCount = 0;
  private readFiles = 0;
  private readsSinceYield = 0;
  private heldSince = performance.now();
  private readBytes = 0;

  constructor(deps: CrdtFileSystemDeps) {
    this.deps = deps;
  }

  missed(): readonly string[] {
    return [...this.missedPaths];
  }

  missedPastLimit(): boolean {
    return this.missedOverLimit;
  }

  listed(): readonly string[] {
    return [...this.listedDirs];
  }

  private noteListed(path: string, tree?: DirNode): void {
    const listed = segmentsOf(path).join('/');
    this.listedDirs.add(listed);
    if (tree !== undefined) this.noteListedWithin(tree, listed);
  }

  private noteListedWithin(dir: DirNode, path: string): void {
    for (const [name, child] of dir.children) {
      if (child.kind !== 'dir') continue;
      const childPath = joinPath(path, name);
      this.listedDirs.add(childPath);
      this.noteListedWithin(child, childPath);
    }
  }

  async readsShown(output: string, command: string): Promise<readonly ReadLogEntry[]> {
    const { connection, base, ledger } = this.deps;
    if (!output && isPlainCat(command)) return this.reads.map((read) => ({ ...read, limit: {} }));
    if (!output || (!connection && !base)) return this.reads;
    let offset = 0;
    const complete = this.reads.every(({ documentPath, version }) => {
      const read = version && this.readTexts.recall(readKey(documentPath, version), version);
      if (!read?.content || !output.startsWith(read.content, offset)) return false;
      offset += read.content.length;
      return true;
    });
    if (complete && offset === output.length) return this.reads;
    const checked = new Map<string, ReadLogEntry['limit']>();
    const check = async (read: ReadLogEntry | PageBase) => {
      const { documentPath: path, version } = read;
      if (!version) return;
      const key = readKey(path, version);
      if (checked.has(key)) return checked.get(key);
      await this.letOthersIn();
      this.refuseStopped();
      const limit = shownShortOf(connection, path, version, [base?.get(path)]);
      if (!limit.unshown && limit.shownThrough === undefined) return;
      const content = 'text' in read ? read.text : this.readTexts.recall(key, version)?.content;
      if (content === undefined) return limit;
      const at = { epoch: version.epoch, seq: limit.shownThrough ?? version.seq };
      const earlier = limit.unshown
        ? null
        : await ledger.readStoredTextAt(path, at).catch((err: unknown) => {
            if (!isReplicaOverloaded(err))
              log.warn({ err, documentPath: path, version: at }, 'exec could not read history');
          });
      this.refuseStopped();
      const before = earlier?.ok ? earlier.content : undefined;
      const name = 'path' in read ? read.path : path;
      const others = this.readsBeside(path);
      const remaining = showsChanges(output, name, content, others, before) ? undefined : limit;
      checked.set(key, remaining);
      return remaining;
    };
    for (const { base: page } of this.seenWhole)
      if (page && !(await check(page))) this.shownBases.add(page);
    const reads: ReadLogEntry[] = [];
    for (const entry of this.reads) {
      const limit = await check(entry);
      reads.push(limit ? { ...entry, limit } : entry);
    }
    return reads;
  }

  private readsBeside(path: DocumentPath): () => string[] {
    return () => this.reads.flatMap((read) => (read.documentPath === path ? [] : read.path));
  }

  readLog(): readonly ReadLogEntry[] {
    return this.reads;
  }

  assetReads(): readonly AssetReadNote[] {
    return this.assetNotes.toSorted((a, b) => a.order - b.order).map(({ note }) => note);
  }

  storedAsset(path: string): StoredAssetRef | undefined {
    return this.storedAssets.get(path);
  }

  openedWriteTarget(): string | undefined {
    return this.lastWrite?.opened === true ? this.lastWrite.path : undefined;
  }

  searchingFor<T>(scope: SearchScope, run: () => Promise<T>): Promise<T> {
    return searching.run(scope, run);
  }

  private async cannotMatch(documentPath: DocumentPath): Promise<boolean> {
    const scope = searching.getStore();
    const mentioning = this.deps.corpus.mirroredHeadsMentioning;
    if (!scope?.needles || !mentioning) return false;
    const { needles } = scope;
    const given = this.deps.givenPages?.search(documentPath, needles);
    if (given !== undefined) return given === 'cannot-match';
    scope.hits ??= mentioning(needles).catch((error: unknown) => {
      if (!isReplicaOverloaded(error))
        log.warn(
          { err: error, needles: needles.length },
          'search prefilter scan failed; the search reads every document',
        );
      return undefined;
    });
    return (await scope.hits)?.get(documentPath) === false;
  }

  listingNames<T>(run: () => Promise<T>): Promise<T> {
    return namesOnly.run(true, run);
  }

  statKind(path: string): Promise<FsKind> {
    return this.listingNames(() => this.stat(path));
  }

  sizedForReading<T>(run: () => Promise<T>, sizing: ReaderSizing = 'streaming'): Promise<T> {
    return readerSizing.run(sizing, run);
  }

  stagedBytes(): number {
    return this.stagedByteCount;
  }

  private root(): DirNode {
    if (this.tree) return this.tree;
    const root = newDir(0);
    this.originalDirs.set('', root);
    this.dirOrigins.set(root, '');
    const dirAt = (segments: readonly string[]): DirNode | undefined => {
      let dir = root;
      for (const [index, segment] of segments.entries()) {
        let child = dir.children.get(segment);
        if (!child) {
          child = newDir(0);
          this.setChild(dir, segment, child);
          const path = segments.slice(0, index + 1).join('/');
          this.originalDirs.set(path, child);
          this.dirOrigins.set(child, path);
        }
        if (child.kind !== 'dir') return undefined;
        dir = child;
      }
      return dir;
    };
    const folders = this.deps.registry.folderGraph();
    for (const folder of folders) {
      if (folder.path !== '' && !isReservedBrainStatePath(folder.path)) {
        dirAt(segmentsOf(folder.path));
      }
    }
    for (const entry of this.deps.registry.catalogSnapshot()) {
      this.insertFile(entry, dirAt);
    }
    for (const folder of folders) {
      for (const asset of folder.assets ?? []) this.insertAsset(asset, dirAt);
    }
    for (const link of this.deps.registry.listSymlinks?.() ?? []) {
      const segments = segmentsOf(link.path);
      const leaf = segments.pop();
      const dir = leaf === undefined ? undefined : dirAt(segments);
      if (leaf === undefined || !dir || dir.children.has(leaf)) continue;
      const node: LinkNode = { target: link.target, origin: link.path, createdAt: 0 };
      this.setLink(dir, leaf, node);
      this.originalLinks.set(link.path, node);
      this.linked = true;
    }
    for (const path of this.deps.pendingAssetPaths?.() ?? []) {
      if (this.originalAssets.has(path) || this.originalFiles.has(path)) continue;
      let dir = parentOf(path);
      while (dir && !this.originalDirs.has(dir)) dir = parentOf(dir);
      this.incompleteDirs.add(this.originalDirs.get(dir) ?? root);
    }
    this.tree = root;
    return root;
  }

  private linkTree({ proposed, quiet = false }: LinkWalk = {}): LinkTree<TreeNode | MissingNode> {
    const missing = new Map<DirNode | MissingNode, Map<string, MissingNode>>();
    const report = (node: MissingNode, segments: readonly string[]) => {
      if (node.reported) return;
      if (!quiet) this.noteMissing(segments);
      node.reported = true;
    };
    return {
      root: this.root(),
      proposedLink: proposed,
      lookupChild: (parent, name, ancestors) => {
        if (parent.kind === 'dir') {
          const link = parent.links.get(name);
          if (link !== undefined) return link;
          const node = parent.children.get(name);
          if (node !== undefined) return { node };
        } else if (parent.kind === 'missing') {
          report(parent, ancestors);
        } else return undefined;
        if (this.missedOverLimit) return undefined;
        let children = missing.get(parent);
        if (children === undefined) {
          children = new Map();
          missing.set(parent, children);
        }
        let node = children.get(name);
        if (node === undefined) {
          node = { kind: 'missing', reported: false };
          children.set(name, node);
        }
        return { node };
      },
      targetExists: (node, segments) => {
        if (node?.kind === 'missing') report(node, segments);
        return node !== undefined && node.kind !== 'missing';
      },
    };
  }

  private resolveLinks(path: string, final: FinalSegment, walk: LinkWalk = {}): LinkResolution {
    return resolveLinkPath(this.linkTree(walk), segmentsOf(path).join('/'), { final });
  }

  private landingResolution(path: string, walk: LinkWalk = {}): LinkLanding {
    return resolveLinkLanding(this.linkTree(walk), segmentsOf(path).join('/'));
  }

  private linkPath(op: string, path: string, final: FinalSegment = 'follow'): string {
    this.root();
    if (!this.linked) return path;
    const resolution = this.resolveLinks(path, final);
    if (resolution.kind === 'loop')
      throw fsError('ELOOP', 'too many levels of symbolic links', op, path);
    if (resolution.kind === 'outside-project') throw noEntry(op, path);
    return `/${resolution.path}`;
  }

  private linkNodeAt(path: string): LinkNode | undefined {
    const segments = segmentsOf(path);
    const leaf = segments.pop();
    if (leaf === undefined) return undefined;
    const parent = this.lookup(segments.join('/'));
    return parent?.kind === 'dir' ? parent.links.get(leaf) : undefined;
  }

  private kindAt(
    path: string,
    options: { quiet?: boolean } = {},
  ): Exclude<ExecSymlinkTargetKind, 'unknown'> | undefined {
    const node = this.lookup(path, options);
    if (node === undefined) return undefined;
    if (node.kind === 'dir') return 'folder';
    return node.kind === 'file' && fileRouteOfName(path) === 'page' ? 'page' : 'file';
  }

  private insertAsset(
    asset: FolderAssetNode,
    dirAt: (segments: readonly string[]) => DirNode | undefined,
  ): void {
    if (isReservedPath(asset.path)) return;
    const segments = segmentsOf(asset.path);
    const leaf = segments.pop();
    if (leaf === undefined) return;
    const dir = dirAt(segments);
    if (!dir || dir.children.has(leaf)) return;
    const node: AssetNode = {
      kind: 'asset',
      origin: asset,
      copied: false,
      staged: undefined,
      touched: 0,
    };
    this.setChild(dir, leaf, node);
    this.originalAssets.set(joinPath(segments.join('/'), leaf), node);
  }

  private insertFile(
    entry: CatalogSnapshotEntry,
    dirAt: (segments: readonly string[]) => DirNode | undefined,
  ): void {
    if (isReservedPath(entry.path)) return;
    const segments = segmentsOf(entry.path);
    const leaf = segments.pop();
    if (leaf === undefined) return;
    const dir = dirAt(segments);
    if (!dir || dir.children.has(leaf)) return;
    const node: FileNode = {
      kind: 'file',
      origin: { id: entry.id, path: entry.path },
      base: undefined,
      staged: undefined,
      touched: 0,
    };
    this.setChild(dir, leaf, node);
    this.originalFiles.set(entry.path, node);
  }

  private noteMissing(segments: readonly string[]): void {
    if (this.missedOverLimit) return;
    const path = segments.join('/');
    if (this.missedPaths.size < MISSED_PATH_LIMIT) this.missedPaths.add(path);
    else if (!this.missedPaths.has(path)) this.missedOverLimit = true;
  }

  private lookup(path: string, { quiet = false }: { quiet?: boolean } = {}): TreeNode | undefined {
    let node: TreeNode = this.root();
    const segments = segmentsOf(path);
    for (const segment of segments) {
      if (node.kind !== 'dir') return undefined;
      const child: TreeNode | undefined = node.children.get(segment);
      if (!child) {
        if (!quiet) this.noteMissing(segments);
        return undefined;
      }
      node = child;
    }
    return node;
  }

  private locate(path: string): Located {
    const segments = segmentsOf(path);
    const name = segments.pop();
    if (name === undefined) {
      return { path: '', parent: undefined, name: '', node: this.root() };
    }
    const parentPath = segments.join('/');
    const parent = this.lookup(parentPath);
    const dir = parent?.kind === 'dir' ? parent : undefined;
    return { path: joinPath(parentPath, name), parent: dir, name, node: dir?.children.get(name) };
  }

  private parentFor(op: string, target: Located, displayPath: string): DirNode {
    if (target.parent) return target.parent;
    if (target.path === '') throw fsError('EBUSY', 'resource busy or locked', op, displayPath);
    const segments = segmentsOf(target.path);
    segments.pop();
    if (this.lookup(segments.join('/'))) {
      throw fsError('ENOTDIR', 'not a directory', op, displayPath);
    }
    throw noEntry(op, displayPath);
  }

  private tick(): number {
    this.clock += 1;
    return this.clock;
  }

  private refuse(code: RefusalCode, op: string, path: string, detail?: string): Error {
    return this.deps.refusals.refuse(code, op, segmentsOf(path).join('/'), detail);
  }

  private refuseLinkTarget(code: RefusalCode, op: string, path: string, target: string): Error {
    return this.deps.refusals.refuse(code, op, segmentsOf(path).join('/'), undefined, target);
  }

  private replayRefusal(
    refusal: Exclude<StoredTextAt, { readonly ok: true }>,
    op: string,
    path: string,
    suppliedBase: StoredHeadVersion | undefined,
  ): Error {
    switch (refusal.reason) {
      case 'not-found':
        return noEntry(op, path);
      case 'unavailable':
        return this.refuse('base-unavailable', op, path);
      case 'version-unreadable':
        if (refusal.cause === 'quarantined')
          return this.refuse('document-too-large', op, path, QUARANTINED_PAGE_DETAIL);
        return this.refuse(
          'base-unreadable',
          op,
          path,
          suppliedBase && formatDocumentVersion(suppliedBase.epoch, suppliedBase.seq),
        );
    }
  }

  private async readStore<T>(
    op: string,
    path: string,
    read: () => Promise<T>,
    documentPath?: DocumentPath,
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof QuarantinedDocumentError)
        throw this.refuse('document-too-large', op, path, QUARANTINED_PAGE_DETAIL);
      if (!isReplicaOverloaded(error))
        log.warn(
          { err: error, op, documentPath, connectionId: this.deps.connection?.id },
          'exec could not read the store',
        );
      throw this.refuse('read-failed', op, path);
    }
  }

  get searchClock(): SearchClock | undefined {
    return this.deps.searchClock;
  }

  private refuseStopped(): void {
    if (this.deps.signal?.aborted) throw this.refuse('exec-budget-exceeded', 'exec', '');
  }

  async letOthersIn(): Promise<void> {
    if (performance.now() - this.heldSince < LONGEST_HOLD_MS) return;
    await nextTurn();
    this.heldSince = performance.now();
  }

  private async takeReadTurn(): Promise<void> {
    if (++this.readsSinceYield >= READS_PER_YIELD) {
      this.readsSinceYield = 0;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    this.refuseStopped();
  }

  private refuseSpentSearch(op: string, path: string): void {
    if (this.deps.searchClock?.overLimit())
      throw this.refuse('exec-budget-exceeded', op, path, SEARCH_BUDGET_LIMIT);
  }

  private async admitToSearch(chars: number, op: string, path: string): Promise<void> {
    const clock = this.deps.searchClock;
    if (clock && !(await clock.admit(chars)))
      throw this.refuse('exec-budget-exceeded', op, path, SEARCH_BUDGET_LIMIT);
  }

  private spendReadBudget(bytes: number, op: string, path: string): void {
    const budget = this.deps.readBudget ?? EXEC_READ_BUDGET;
    this.readFiles += 1;
    this.readBytes += bytes;
    if (this.readFiles > budget.files || this.readBytes > budget.bytes) {
      throw this.refuse('exec-budget-exceeded', op, path, READ_BUDGET_LIMIT);
    }
  }

  private setChild(dir: DirNode, name: string, node: TreeNode): void {
    const prior = dir.children.get(name);
    const fold = foldAssetName(name);
    if (prior === undefined) addFolded(dir.foldedChildren, fold, name);
    else if (prior.kind === 'asset' && node.kind !== 'asset')
      deleteFolded(dir.foldedAssets, fold, name);
    if (node.kind === 'asset' && prior?.kind !== 'asset') addFolded(dir.foldedAssets, fold, name);
    dir.children.set(name, node);
    this.structureVersion += 1;
  }

  private deleteChild(dir: DirNode, name: string): boolean {
    const prior = dir.children.get(name);
    if (prior === undefined) return false;
    const fold = foldAssetName(name);
    dir.children.delete(name);
    deleteFolded(dir.foldedChildren, fold, name);
    if (prior.kind === 'asset') deleteFolded(dir.foldedAssets, fold, name);
    this.structureVersion += 1;
    return true;
  }

  private setLink(dir: DirNode, name: string, link: LinkNode): void {
    if (!dir.links.has(name)) addFolded(dir.foldedLinks, foldAssetName(name), name);
    dir.links.set(name, link);
    this.structureVersion += 1;
  }

  private deleteLink(dir: DirNode, name: string): boolean {
    if (!dir.links.delete(name)) return false;
    deleteFolded(dir.foldedLinks, foldAssetName(name), name);
    this.structureVersion += 1;
    return true;
  }

  private assertDirAttached(dir: DirNode, path: string, op: string, displayPath: string): void {
    if (this.lookup(path, { quiet: true }) !== dir) throw noEntry(op, displayPath);
  }

  private assertNoCollision(
    parent: DirNode,
    name: string,
    subject: TreeNode['kind'],
    moving: TreeNode | undefined,
    op: string,
    path: string,
    folder = segmentsOf(path).slice(0, -1).join('/'),
  ): void {
    const fold = foldAssetName(name);
    const links = parent.foldedLinks.get(fold);
    if (links) {
      for (const leaf of links) {
        throw leaf === name
          ? this.refuse('name-collision', op, path)
          : this.refuse('case-clash', op, path, joinPath(folder, leaf));
      }
    }
    const siblings =
      subject === 'asset' ? parent.foldedChildren.get(fold) : parent.foldedAssets.get(fold);
    if (siblings) {
      for (const leaf of siblings) {
        if (leaf === name) continue;
        if (parent.children.get(leaf) === moving) continue;
        throw this.refuse('case-clash', op, path, joinPath(folder, leaf));
      }
    }
  }

  private checkIntroducedName(
    op: string,
    path: string,
    kind: 'file' | 'folder' = 'file',
    displayPath = path,
  ): void {
    const result = validateDestinationPath(path, kind);
    if (result.ok) return;
    if (result.reason === 'device-name') {
      const componentKind = parentOf(path).split('/').includes(result.segment) ? 'folder' : kind;
      const name = JSON.stringify(result.segment);
      const detail = result.segment.includes('.')
        ? `${name} uses a reserved Windows device name. Change the part of the ${componentKind} name before the first dot.`
        : `${name} is a reserved Windows device name. Choose another ${componentKind} name.`;
      throw this.refuse('invalid-name', op, displayPath, detail);
    }
    const detail = destinationMessage({
      ...result,
      segment: refusedNamePreview(result.segment, 'component'),
    });
    throw this.refuse('invalid-name', op, displayPath, detail);
  }

  private checkNewFolder(op: string, path: string, displayPath: string): void {
    this.checkIntroducedName(op, path, 'folder', displayPath);
    if (isReservedPath(path)) throw this.refuse('reserved-path', op, displayPath);
    if (pathHasSecretBearingDirSegment(path)) throw this.refuse('secret-path', op, displayPath);
  }

  private checkFolderInNewFolder(op: string, name: string, displayPath: string): void {
    this.checkIntroducedName(op, name, 'folder', displayPath);
    if (isReservedBrainStatePath(name)) throw this.refuse('reserved-path', op, displayPath);
    if (pathHasSecretBearingDirSegment(name)) throw this.refuse('secret-path', op, displayPath);
  }

  private checkNewFolderLength(op: string, path: string, displayPath: string): void {
    if (!longerThan(path, MAX_MOUNTED_PATH_LENGTH)) return;
    throw this.refuse(
      'invalid-name',
      op,
      displayPath,
      `Shorten the path to ${MAX_MOUNTED_PATH_LENGTH} characters or fewer.`,
    );
  }

  private fileNameRefusal(node: TreeNode, path: string): RefusalCode | undefined {
    return this.deps.storesFiles !== undefined && node.kind === 'asset'
      ? storedFileNameRefusal(path)
      : nameRefusal(path, isReservedPath);
  }

  private refuseDestination(
    code: RefusalCode,
    op: string,
    target: Located,
    source?: TreeNode,
  ): Error {
    const refuse = (detail?: string) => this.refuse(code, op, target.path, detail);
    if (code !== 'invalid-name' || !target.node) return refuse();
    if (source?.kind === 'asset')
      return refuse('An asset cannot replace an existing file. Choose another destination.');
    if (op === 'rename' && target.node.kind === 'asset')
      return refuse('A move cannot overwrite an existing asset. Choose another destination.');
    const segment = target.path.split('/').find((part) => part.includes('\\'));
    if (!segment) return refuse();
    const name = JSON.stringify(refusedNamePreview(segment, 'component'));
    return refuse(`Invalid path component ${name}. Remove the backslash.`);
  }

  private movedFileRefusal(
    node: FileNode | AssetNode,
    path: string,
    fromPath: string,
  ): RefusalCode | undefined {
    return this.fileNameRefusal(node, path) ?? secretRefusal(newlyEntersSecretPath(fromPath, path));
  }

  private async movedFolderRefusal(
    dir: DirNode,
    to: { readonly path: string; readonly depth: number },
    fromPath: string,
  ): Promise<RefusalCode | undefined> {
    await this.takeReadTurn();
    const depth = to.depth + 1;
    for (const [name, child] of dir.children) {
      const path = joinPath(to.path, name);
      const childFrom = joinPath(fromPath, name);
      if (child.kind !== 'dir') {
        const refusal = this.movedFileRefusal(child, path, childFrom);
        if (refusal) return refusal;
        continue;
      }
      this.checkNewFolderLength('rename', path, path);
      const refusal =
        (depth > RESERVED_APP_FOLDER_DEPTH
          ? nameRefusal(name, isReservedBrainStatePath)
          : movedFolderNameRefusal(childFrom, path)) ??
        (await this.movedFolderRefusal(child, { path, depth }, childFrom));
      if (refusal) return refusal;
    }
    return undefined;
  }

  private touch(node: TreeNode, at: number): void {
    if (node.touched === 0) node.touched = at;
  }

  private filesUnder(node: TreeNode, into: FileNode[] = []): FileNode[] {
    if (node.kind === 'file') into.push(node);
    else if (node.kind === 'dir')
      for (const child of node.children.values()) this.filesUnder(child, into);
    return into;
  }

  private assetsUnder(node: TreeNode, into: AssetNode[] = []): AssetNode[] {
    if (node.kind === 'asset') into.push(node);
    else if (node.kind === 'dir')
      for (const child of node.children.values()) this.assetsUnder(child, into);
    return into;
  }

  private setStaged(node: FileNode, staged: StagedContent | undefined): void {
    this.stagedByteCount += (staged?.changedBytes ?? 0) - (node.staged?.changedBytes ?? 0);
    node.staged = staged;
  }

  private stageContent(node: FileNode, staged: StagedContent, op: string, path: string): void {
    const total = this.stagedByteCount + staged.changedBytes - (node.staged?.changedBytes ?? 0);
    if (total > MAX_STAGED_BYTES) throw this.refuse('staged-too-large', op, path);
    this.setStaged(node, staged);
  }

  private detach(target: Located, at: number): void {
    if (!target.parent || !target.node) return;
    this.deleteChild(target.parent, target.name);
    target.node.touched = at;
    for (const file of this.filesUnder(target.node)) {
      this.setStaged(file, undefined);
      if (file.origin) this.removed.add(file);
    }
    for (const asset of this.assetsUnder(target.node)) this.setFileStaged(asset, undefined);
  }

  private noteCopied({ origin, base, staged }: FileNode): void {
    if (!origin || this.copiedVersions.has(origin.path)) return;
    const version = staged ? base?.version : this.lastReadVersion(origin.path);
    if (version) this.copiedVersions.set(origin.path, version);
  }

  private revive(
    parent: DirNode,
    name: string,
    path: string,
    op: string,
    display: string,
  ): FileNode | undefined {
    const node = this.originalFiles.get(path);
    if (!node || !this.removed.has(node)) return undefined;
    this.assertNoCollision(parent, name, 'file', node, op, display);
    this.removed.delete(node);
    this.setChild(parent, name, node);
    return node;
  }

  private async statsFor(
    files: readonly FileNode[],
    path: string,
  ): Promise<(StoredHeadStat | undefined)[]> {
    const wanted = files.flatMap(({ staged, origin }) => (staged || !origin ? [] : [origin]));
    await this.loadStats(wanted, path);
    return files.map(({ staged, origin }) =>
      staged
        ? { size: staged.bytes, modifiedAt: staged.modifiedAt }
        : origin && this.stats.get(origin.path),
    );
  }

  private async loadStats(
    wanted: readonly FileOrigin[],
    path: string,
    widens = true,
  ): Promise<void> {
    for (const { path: name } of wanted) {
      const given = this.stats.has(name) ? undefined : this.deps.givenPages?.stat(name);
      if (given !== undefined) this.stats.set(name, given);
    }
    for (;;) {
      const missing = wanted.filter((origin) => !this.stats.has(origin.path));
      if (missing.length === 0) return;
      this.refuseStopped();
      this.statsRead ??= this.readStats(missing, path, widens).finally(() => {
        this.statsRead = undefined;
      });
      await this.statsRead;
    }
  }

  private async readStats(
    missing: readonly FileOrigin[],
    path: string,
    widens: boolean,
  ): Promise<void> {
    const asked = this.withPagesBeside(missing, widens);
    const names = asked.map((origin) => origin.path);
    const found = await this.readStore(
      'stat',
      path,
      () =>
        this.deps.corpus.statStoredHeads(
          names,
          asked.map((origin) => origin.id),
        ),
      missing.length === 1 ? missing[0]?.path : undefined,
    );
    for (const name of names) this.stats.set(name, found.get(name));
  }

  private withPagesBeside(missing: readonly FileOrigin[], widens: boolean): readonly FileOrigin[] {
    const folder = posix.dirname(missing.at(-1)?.path ?? '');
    const unread = [...this.originalFiles.values()].flatMap(({ origin }) =>
      origin && !this.stats.has(origin.path) ? [origin] : [],
    );
    const { beside = [], elsewhere = [] } = Object.groupBy(unread, (origin) =>
      posix.dirname(origin.path) === folder ? 'beside' : 'elsewhere',
    );
    const listed = this.listedDirs.has(folder === '.' ? '' : folder);
    const inFolder = listed ? Math.min(beside.length, LISTED_FOLDER_STATS_READ) : 0;
    const perRead = widens ? this.statsPerRead : FIRST_STATS_READ;
    const wanted = Math.max(missing.length, perRead, inFolder);
    if (widens) this.statsPerRead *= STATS_READ_GROWTH;
    return [...new Set([...missing, ...beside, ...elsewhere])].slice(0, wanted);
  }

  private lastReadVersion(path: DocumentPath): SeenHeadVersion | undefined {
    const read = this.reads.findLast((entry) => entry.documentPath === path);
    if (read?.version) return read.version;
    const { connection, base } = this.deps;
    return base?.get(path) ?? connection?.views.lastSeen(connection.id, path);
  }

  private async versionToEdit(
    path: DocumentPath,
    fromHead: boolean,
  ): Promise<SeenHeadVersion | undefined> {
    const read = this.reads.findLast((entry) => entry.documentPath === path)?.version;
    if ((!read || fromHead) && (await this.deps.takeInClearedPage?.(path, 'write')))
      return read ?? this.deps.base?.get(path);
    const { connection, base } = this.deps;
    const prior = base?.get(path) ?? connection?.views.lastSeen(connection.id, path);
    return this.inputVersions.get(path) ?? prior ?? read;
  }

  private forgetMeasured(path: DocumentPath): void {
    this.stats.delete(path);
    this.readSizes.delete(path);
  }

  private async writtenRecently(
    documentPath: DocumentPath,
    op: string,
    path: string,
  ): Promise<boolean> {
    const { connection } = this.deps;
    if (!connection) return false;
    this.recentWrites ??= this.readStore(
      op,
      path,
      async () => new Set(await docsWrittenRecentlyBy(connection, this.deps.ledger)),
    );
    return (await this.recentWrites).has(documentPath);
  }

  private async mirrorAtNewestVersion(origin: FileOrigin, op: string, path: string) {
    const wantsOnlyOnePage = !this.wantedNewestText;
    this.wantedNewestText = true;
    if (wantsOnlyOnePage && !this.stats.has(origin.path)) return undefined;
    await this.loadStats([origin], path, false);
    const newest = this.stats.get(origin.path)?.version;
    if (newest === undefined) return undefined;
    const mirrored = await this.deps.corpus
      .readMirroredHead(origin.path, { waits: false })
      .catch((err: unknown) => {
        log.warn({ err, op, documentPath: origin.path }, 'exec could not read the copy of a page');
        return undefined;
      });
    return mirrored?.ok && sameVersion(mirrored.version, newest) ? mirrored : undefined;
  }

  private async baseOf(
    node: FileNode,
    origin: FileOrigin,
    op: string,
    path: string,
    fromHead: boolean,
  ): Promise<PageBase> {
    if (node.base) return node.base;
    const read = await this.versionToEdit(origin.path, fromHead);
    const at = fromHead || !read ? undefined : { epoch: read.epoch, seq: read.seq };
    const stored = await this.readStore(
      op,
      path,
      () => this.deps.ledger.readStoredTextAt(origin.path, at),
      origin.path,
    );
    if (!stored.ok)
      throw this.replayRefusal(
        stored,
        op,
        path,
        read && read === this.deps.base?.get(origin.path) ? read : undefined,
      );
    this.spendReadBudget(documentSourceBytes(stored.content), op, path);
    const isVersionRead = read?.epoch === stored.version.epoch && read.seq === stored.version.seq;
    const limit = read && shownShortOf(this.deps.connection, origin.path, stored.version, [read]);
    node.base = {
      documentPath: origin.path,
      version: isVersionRead ? read : { ...stored.version, ...limit },
      text: stored.content,
      read: isVersionRead,
    };
    return node.base;
  }

  private async clearedSince(base: PageBase, op: string, path: string): Promise<boolean> {
    if (!base.text.trim() || this.inputVersions.has(base.documentPath)) return false;
    return !(await this.headText(base.documentPath, op, path, false)).trim();
  }

  private async textOf(node: TreeNode, op: string, path: string, record = true): Promise<string> {
    if (node.kind === 'dir') {
      throw fsError('EISDIR', 'illegal operation on a directory', 'read', path);
    }
    if (node.kind === 'asset') throw unreadable(op, path);
    if (node.staged) {
      if (record && node.staged.keepsBase) {
        if (node.base && searching.getStore()?.summary) node.base = { ...node.base, read: true };
        else this.seenWhole.add(node);
        if (node.base) this.noteStoredFrontmatter(node.base.documentPath, node.base.text);
      }
      return node.staged.text;
    }
    if (!node.origin) throw noEntry(op, path);
    const logPath = segmentsOf(path).join('/');
    const documentPath = node.origin.path;
    if (await this.deps.takeInClearedPage?.(documentPath, 'read')) {
      this.forgetMeasured(documentPath);
      return this.headText(documentPath, op, path, record);
    }
    const ownWrite = await this.writtenRecently(documentPath, op, path);
    if (!ownWrite && record && (await this.cannotMatch(documentPath))) return '';
    await this.takeReadTurn();
    const mirrored = ownWrite
      ? await this.mirrorAtNewestVersion(node.origin, op, path)
      : await this.readStore(
          op,
          path,
          () => this.deps.corpus.readMirroredHead(documentPath),
          documentPath,
        );
    const expected = this.deps.expectedHeads?.get(documentPath);
    if (mirrored?.ok && (!expected || sameVersion(mirrored.version, expected))) {
      this.noteReadSize(documentPath, mirrored, op, path);
      const { needles } = searching.getStore() ?? {};
      const unlikely =
        needles !== undefined && this.deps.givenPages?.search(documentPath, needles) === 'unlikely';
      if (!record || unlikely) return mirrored.content;
      if (mirrored.version && !searching.getStore()?.summary)
        this.inputVersions.set(documentPath, mirrored.version);
      this.reads.push({ path: logPath, documentPath: documentPath, version: mirrored.version });
      return this.noteStoredFrontmatter(documentPath, mirrored.content);
    }
    return this.headText(documentPath, op, path, record);
  }

  private async newestText(node: FileNode, op: string, path: string): Promise<string> {
    const source = node.staged ? undefined : node.origin?.path;
    if (source === undefined) return this.textOf(node, op, path);
    const settledHead = this.deps.storesFiles?.settledHead;
    return this.headText(source, op, path, true, settledHead && (() => settledHead(source)));
  }

  private async headText(
    documentPath: DocumentPath,
    op: string,
    path: string,
    record = true,
    read: () => Promise<StoredHeadResult> = () => this.deps.ledger.readStoredHead(documentPath),
  ): Promise<string> {
    const head = await this.readStore(op, path, read, documentPath);
    if (!head.ok) throw noEntry(op, path);
    this.noteReadSize(documentPath, head, op, path);
    if (!record) return head.content;
    if (head.version && !searching.getStore()?.summary)
      this.inputVersions.set(documentPath, head.version);
    this.reads.push({ path: segmentsOf(path).join('/'), documentPath, version: head.version });
    return this.noteStoredFrontmatter(documentPath, head.content);
  }

  private noteReadSize(
    documentPath: DocumentPath,
    { content, version }: { readonly content: string; readonly version?: StoredHeadVersion },
    op: string,
    path: string,
  ): void {
    const bytes = documentSourceBytes(content);
    this.spendReadBudget(bytes, op, path);
    this.readSizes.set(documentPath, { version, bytes });
    if (version) this.readTexts.remember(readKey(documentPath, version), { version, content });
  }

  private noteStoredFrontmatter(documentPath: DocumentPath, text: string): string {
    if (!this.deps.guardsFrontmatter || fileRouteOfName(documentPath) !== 'page') return text;
    const { fenced } = detectFmRegion(text);
    if (fenced !== '') this.storedFrontmatter.add(textDigest(fenced.trimEnd()));
    return text;
  }

  private async readContent(op: string, path: string): Promise<string> {
    await this.letOthersIn();
    const node = this.lookup(path);
    if (!node) throw noEntry(op, path);
    this.refuseSpentSearch(op, path);
    const content = await this.textOf(node, op, path);
    await this.admitToSearch(content.length, op, path);
    return content;
  }

  private assetReadStart(notePath: string): number {
    const started = this.assetReadStarts.get(notePath);
    if (started !== undefined) return started;
    const order = this.assetReadStarts.size;
    this.assetReadStarts.set(notePath, order);
    return order;
  }

  private noteAsset(node: AssetNode, outcome: AssetReadOutcome, op: string, path: string): Error {
    if (searching.getStore()?.skipBinary && (outcome === 'binary' || outcome === 'not-utf8'))
      return fsError('EILSEQ', 'not a text file', op, path);
    const notePath = segmentsOf(path).join('/');
    const order = this.assetReadStart(notePath);
    const { origin, staged } = node;
    if (!this.notedAssets.has(`${outcome}:${notePath}`)) {
      this.notedAssets.add(`${outcome}:${notePath}`);
      this.assetNotes.push({
        note: {
          path: notePath,
          outcome,
          type: staged?.contentType ?? origin?.contentType ?? UNKNOWN_ASSET_TYPE,
          size: staged?.bytes.byteLength ?? origin?.byteLength ?? 0,
        },
        order,
      });
    }
    if (!staged && origin?.storedLeaf !== undefined)
      this.storedAssets.set(notePath, { leaf: origin.storedLeaf, ext: origin.ext });
    return unreadable(op, path);
  }

  private readStored(
    node: AssetNode,
    op: string,
    path: string,
    read: (reader: ExecAssetReader, storedLeaf: string) => Promise<Uint8Array>,
  ): Promise<Uint8Array> {
    const reader = this.deps.assets;
    const storedLeaf = node.origin?.storedLeaf;
    if (!reader || storedLeaf === undefined) throw this.noteAsset(node, 'unreadable', op, path);
    return read(reader, storedLeaf).catch((error: unknown) => {
      log.warn(
        { err: error, op, assetId: node.origin?.assetId, connectionId: this.deps.connection?.id },
        'exec could not read an asset',
      );
      throw this.noteAsset(node, 'unreadable', op, path);
    });
  }

  private storedHeadIsText(
    node: AssetNode,
    origin: FolderAssetNode,
    op: string,
    path: string,
  ): Promise<boolean> {
    if (origin.ext === TEXT_ASSET_CLASS || origin.byteLength === 0) return Promise.resolve(true);
    const known = this.textVerdicts.get(node);
    if (known) return known;
    const length = Math.min(TEXT_KIND_PROBE_BYTES, origin.byteLength);
    const verdict = this.readStored(node, op, path, (reader, storedLeaf) =>
      reader.readHead(storedLeaf, length),
    ).then(isTextKind);
    this.textVerdicts.set(node, verdict);
    verdict.catch(() => this.textVerdicts.delete(node));
    return verdict;
  }

  private readStoredBytes(
    node: AssetNode,
    origin: FolderAssetNode,
    op: string,
    path: string,
  ): Promise<Uint8Array> {
    this.spendReadBudget(origin.byteLength, op, path);
    return this.readStored(node, op, path, (reader, storedLeaf) => reader.read(storedLeaf));
  }

  private async readAsset(node: AssetNode, op: string, path: string): Promise<Uint8Array> {
    this.assetReadStart(segmentsOf(path).join('/'));
    await this.takeReadTurn();
    const { origin, staged } = node;
    if (staged) {
      if (!isTextKind(staged.bytes)) throw this.noteAsset(node, 'binary', op, path);
      return staged.bytes;
    }
    if (origin === undefined) throw noEntry(op, path);
    if (origin.state !== undefined)
      throw this.noteAsset(node, origin.state === 'unfinished' ? 'stopped' : 'not-ready', op, path);
    this.refuseSpentSearch(op, path);
    if (!mayReadAsText(origin) || !(await this.storedHeadIsText(node, origin, op, path)))
      throw this.noteAsset(node, 'binary', op, path);
    const bytes = await this.readStoredBytes(node, origin, op, path);
    await this.admitToSearch(bytes.byteLength, op, path);
    return bytes;
  }

  private async assetBytes(node: AssetNode, op: string, path: string): Promise<Uint8Array> {
    const { origin, staged } = node;
    if (staged) return staged.bytes;
    if (origin === undefined) throw noEntry(op, path);
    if (origin.state !== undefined) throw this.refuse('asset-uploading', op, path);
    return this.readStoredBytes(node, origin, op, path);
  }

  private setFileStaged(node: AssetNode, staged: StagedFileBytes | undefined): void {
    this.stagedByteCount += (staged?.bytes.byteLength ?? 0) - (node.staged?.bytes.byteLength ?? 0);
    node.staged = staged;
  }

  private async stageFileBytes(
    node: AssetNode,
    name: string,
    bytes: Uint8Array,
    at: number,
    op: string,
    path: string,
  ): Promise<void> {
    const sha256 = bytesDigest(bytes);
    if (!node.copied && node.origin !== undefined && node.origin.sha256 === sha256) {
      this.setFileStaged(node, undefined);
      this.noOps.push({ path: segmentsOf(path).join('/'), op: 'update' });
      return;
    }
    const total = this.stagedByteCount + bytes.byteLength - (node.staged?.bytes.byteLength ?? 0);
    if (total > MAX_STAGED_BYTES) throw this.refuse('staged-too-large', op, path);
    const assetClass = this.inSkillFolder(segmentsOf(path).join('/'))
      ? SKILL_FILE_ASSET_EXT
      : await cloudAssetClassFor(name, bytes.subarray(0, ASSET_CLASS_PROBE_BYTES));
    this.setFileStaged(node, {
      bytes,
      sha256,
      assetClass,
      contentType: cloudAssetContentType(assetClass),
      modifiedAt: Date.now(),
    });
    this.touch(node, at);
  }

  private inSkillFolder(relPath: string): boolean {
    return skillCompanionDocumentPaths(relPath).some(
      (manifest) => this.lookup(manifest)?.kind === 'file',
    );
  }

  private isRemovedDoc(path: string): boolean {
    const node = this.originalFiles.get(path);
    return node !== undefined && this.removed.has(node);
  }

  private async putFile(
    op: string,
    path: string,
    target: Located,
    content: FileContent,
    options: WriteFileOptions,
    append: boolean,
    moved?: { readonly fromPath: string; readonly document: DocumentPath | undefined },
  ): Promise<boolean> {
    const { node: existing } = target;
    if (existing?.kind === 'dir' || (existing?.kind === 'file' && existing.origin)) return false;
    if (!existing && this.isRemovedDoc(target.path)) return false;
    const bytes = contentBytes(content, options);
    if (bytes === undefined) throw this.refuse('binary-unsupported', op, path);
    const refusal = storedFileNameRefusal(target.path);
    if (refusal) throw this.refuse(refusal, op, path);
    const at = this.tick();
    if (existing?.kind === 'asset') {
      const next = append ? joinBytes(await this.assetBytes(existing, op, path), bytes) : bytes;
      await this.stageFileBytes(existing, target.name, next, at, op, path);
      return true;
    }
    const whole =
      existing && append
        ? joinBytes(UTF8.encode(await this.textOf(existing, op, path, false)), bytes)
        : bytes;
    const movesHeldSecret = moved !== undefined && isHeldSecretPath(moved.fromPath);
    const verdict = routeAndAdmit(routedBytes(target.path, whole), {
      refusal: () => undefined,
      ...(movesHeldSecret ? { isSecret: () => false } : {}),
      isSkillFolderFile: (relPath) => this.inSkillFolder(relPath),
    });
    const awaitsBytes =
      verdict.route === 'out-of-scope' &&
      verdict.reason === 'secret' &&
      whole.byteLength === 0 &&
      !isSecretStoredFile(target.path, true);
    if (verdict.route === 'out-of-scope' && !awaitsBytes)
      throw this.refuse(OUT_OF_SCOPE_REFUSALS[verdict.reason], op, path);
    if (verdict.route === 'page') return false;
    if (existing && target.parent) {
      this.setStaged(existing, undefined);
      const node: AssetNode = {
        kind: 'asset',
        origin: undefined,
        copied: false,
        staged: undefined,
        touched: existing.touched,
      };
      const versionBefore = this.structureVersion;
      await this.stageFileBytes(node, target.name, whole, at, op, path);
      if (this.structureVersion !== versionBefore)
        this.assertDirAttached(target.parent, parentOf(target.path), op, path);
      this.setChild(target.parent, target.name, node);
      return true;
    }
    const parentPath = segmentsOf(target.path).slice(0, -1).join('/');
    const parentNode = this.lookup(parentPath);
    if (parentNode && parentNode.kind !== 'dir')
      throw fsError('ENOTDIR', 'not a directory', op, path);
    if (!parentNode) await this.mkdir(`/${parentPath}`, { recursive: true });
    const parent = this.parentFor(op, this.locate(target.path), path);
    this.assertNoCollision(parent, target.name, 'asset', undefined, op, path);
    const node: AssetNode = {
      kind: 'asset',
      origin: undefined,
      copied: false,
      ...(moved?.document === undefined
        ? {}
        : { replacesDocument: { documentPath: moved.document, at } }),
      staged: undefined,
      touched: at,
    };
    const versionBefore = this.structureVersion;
    await this.stageFileBytes(node, target.name, bytes, at, op, path);
    if (this.structureVersion !== versionBefore)
      this.assertDirAttached(parent, parentOf(target.path), op, path);
    this.setChild(parent, target.name, node);
    return true;
  }

  private createFile(
    parent: DirNode,
    name: string,
    text: string,
    at: number,
    op: string,
    path: string,
  ): void {
    this.assertNoCollision(parent, name, 'file', undefined, op, path);
    const bytes = documentSourceBytes(text);
    this.assertWithinSizeLimits(0, bytes, op, path);
    const node: FileNode = {
      kind: 'file',
      origin: undefined,
      base: undefined,
      staged: undefined,
      touched: at,
    };
    this.stageContent(
      node,
      {
        text,
        bytes,
        digest: textDigest(text),
        modifiedAt: Date.now(),
        keepsBase: true,
        changedBytes: bytes,
      },
      op,
      path,
    );
    this.setChild(parent, name, node);
  }

  private assertWithinSizeLimits(
    storedBytes: number,
    bytes: number,
    op: string,
    path: string,
  ): void {
    if (bytes > this.deps.maxDocBytes) {
      throw this.refuse(
        'document-too-large',
        op,
        path,
        documentSourceLimitDetail(bytes, this.deps.maxDocBytes),
      );
    }
    const line = this.deps.pageGrowthLimit;
    if (line !== undefined && growsPastPageLine(storedBytes, bytes, line))
      throw this.refuse('document-too-large', op, path, pageGrowthLimitDetail(bytes, line));
  }

  private async stage(
    node: FileNode,
    path: string,
    next: (current: string) => string | undefined,
    at: number,
    op: string,
    mode: 'edit' | 'append' | 'replace' = 'edit',
  ): Promise<void> {
    const versionBefore = this.structureVersion;
    const base = node.origin
      ? await this.baseOf(node, node.origin, op, path, mode === 'append')
      : undefined;
    if (this.structureVersion !== versionBefore && this.lookup(path, { quiet: true }) !== node)
      throw noEntry(op, path);
    const current = node.staged?.text ?? base?.text ?? '';
    const target = next(current);
    if (target === undefined) return;
    if (mode === 'replace' && target === base?.text && (await this.clearedSince(base, op, path)))
      throw this.refuse('overwrite-unread', op, path);
    if (target === current) {
      this.noOps.push({ path, op: 'update' });
      return;
    }
    this.touch(node, at);
    if (mode === 'replace' && node.origin) this.replaced.set(node, { op, path });
    if (base && target === base.text) {
      this.setStaged(node, undefined);
      this.noOps.push({ path, op: 'update' });
      return;
    }
    const bytes = documentSourceBytes(target);
    this.assertWithinSizeLimits(base ? documentSourceBytes(base.text) : 0, bytes, op, path);
    const shape = diffShape(base?.text ?? '', target);
    this.stageContent(
      node,
      {
        text: target,
        bytes,
        digest: textDigest(target),
        modifiedAt: Date.now(),
        keepsBase: !shape.deletes,
        appends: mode === 'append' && (!node.staged || node.staged.appends === true),
        changedBytes: shape.insertedBytes,
      },
      op,
      path,
    );
  }

  private checkIncomingText(op: string, path: string, text: string): void {
    if (fileRouteOfName(path) === 'file') return;
    const admission = AgentWriteMdRequestSchema.shape.markdown.safeParse(text);
    if (admission.success) return;
    const issue = admission.error.issues
      .filter((issue) => issue.code === 'custom')
      .find((issue) => issue.params?.contentControlAdmission === true);
    if (issue) {
      throw this.refuse(
        issue.params?.contentControlCodePoint === 0
          ? 'binary-unsupported'
          : 'invalid-markdown-content',
        op,
        path,
        issue.message,
      );
    }
  }

  private async put(
    op: string,
    path: string,
    content: FileContent,
    options: WriteFileOptions,
    append: boolean,
  ): Promise<void> {
    const target = this.locate(path);
    if (target.path === '' || target.node?.kind === 'dir') {
      throw fsError('EISDIR', 'illegal operation on a directory', op, path);
    }
    if (!target.node) this.checkIntroducedName(op, target.path);
    if (this.deps.storesFiles && (await this.putFile(op, path, target, content, options, append)))
      return;
    if (target.node?.kind === 'asset') throw this.refuse('name-collision', op, path);
    const refusal =
      nameRefusal(target.path, isReservedPath) ?? secretRefusal(isSecretPath(target.path));
    if (refusal) throw this.refuseDestination(refusal, op, target);
    const text = decodeText(content, options);
    if (text === undefined) throw this.refuse('binary-unsupported', op, path);
    const hasNul = text.includes('\0');
    this.checkIncomingText(op, target.path, text);
    if (hasNul) throw this.refuse('binary-unsupported', op, path);
    const at = this.tick();
    if (!target.node) {
      const parentPath = segmentsOf(target.path).slice(0, -1).join('/');
      const parentNode = this.lookup(parentPath);
      if (parentNode?.kind === 'file') throw fsError('ENOTDIR', 'not a directory', op, path);
      if (!parentNode) await this.mkdir(`/${parentPath}`, { recursive: true });
      const parent = this.parentFor(op, this.locate(target.path), path);
      const revived = this.revive(parent, target.name, target.path, op, path);
      if (revived) {
        await this.stage(revived, target.path, () => text, at, op, 'replace');
      } else this.createFile(parent, target.name, text, at, op, path);
      return;
    }
    await this.stage(
      target.node,
      target.path,
      (current) => (append ? current + text : text),
      at,
      op,
      append ? 'append' : 'replace',
    );
  }

  private async readAssetText(node: AssetNode, path: string): Promise<Uint8Array> {
    const bytes = await this.readAsset(node, 'open', path);
    if (decodeWholeFileUtf8(bytes) === undefined)
      throw this.noteAsset(node, 'not-utf8', 'open', path);
    return bytes;
  }

  async readFile(linked: string, options?: ReadFileOptions): Promise<string> {
    const path = this.linkPath('open', linked);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const node = this.lookup(path);
    if (node?.kind === 'asset') {
      const bytes = await this.readAsset(node, 'open', path);
      if (encoding && encoding !== 'utf8' && encoding !== 'utf-8')
        return Buffer.from(bytes).toString(encoding);
      const text = decodeWholeFileUtf8(bytes);
      if (text === undefined) throw this.noteAsset(node, 'not-utf8', 'open', path);
      return text;
    }
    const content = await this.readContent('open', path);
    if (!encoding || encoding === 'utf8' || encoding === 'utf-8') return content;
    return Buffer.from(content, 'utf8').toString(encoding);
  }

  async readFileBytes(linked: string): Promise<ByteString> {
    const path = this.linkPath('open', linked);
    const node = this.lookup(path);
    const content =
      node?.kind === 'asset'
        ? await this.readAssetText(node, path)
        : await this.readContent('open', path);
    if (typeof content === 'string' && !NON_ASCII.test(content))
      return content as unknown as ByteString;
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
      'latin1',
    ) as unknown as ByteString;
  }

  async readFileBuffer(linked: string): Promise<Uint8Array> {
    const path = this.linkPath('open', linked);
    const node = this.lookup(path);
    if (node?.kind === 'asset') return this.readAssetText(node, path);
    return new TextEncoder().encode(await this.readContent('open', path));
  }

  async exists(path: string): Promise<boolean> {
    try {
      const node = this.lookup(this.linkPath('access', path));
      return node !== undefined && !(node.kind === 'file' && this.foundMissing(node));
    } catch {
      return false;
    }
  }

  private async sizeOf(
    node: TreeNode,
    stat: StoredHeadStat | undefined,
    path: string,
  ): Promise<number> {
    if (node.kind === 'asset') {
      if (node.staged) return node.staged.bytes.byteLength;
      const origin = node.origin;
      if (origin === undefined) return 0;
      if (readerSizing.getStore() === undefined) return origin.byteLength;
      const readable =
        mayReadAsText(origin) &&
        (await this.storedHeadIsText(node, origin, 'stat', path).catch(() => false));
      return readable ? origin.byteLength : 0;
    }
    if (node.kind === 'dir') return 0;
    if (stat && stat.size > 0 && !(await this.readsPastMirror(node, path))) return stat.size;
    const read = node.origin && !node.staged ? this.readSizes.get(node.origin.path) : undefined;
    if (read?.version && sameVersion(read.version, stat?.version)) return read.bytes;
    if (readerSizing.getStore() === 'streaming') return 0;
    return documentSourceBytes(await this.textOf(node, 'stat', path, false));
  }

  private async readsPastMirror(node: FileNode, path: string): Promise<boolean> {
    if (node.staged || !node.origin) return false;
    const documentPath = node.origin.path;
    if (this.deps.expectedHeads?.has(documentPath)) return true;
    if (await this.deps.takeInClearedPage?.(documentPath, 'read')) {
      this.forgetMeasured(documentPath);
      return true;
    }
    return await this.writtenRecently(documentPath, 'stat', path);
  }

  stat(path: string): Promise<FsStat> {
    return this.statAt(this.linkPath('stat', path));
  }

  holdsFolder(path: string): boolean {
    try {
      return this.lookup(this.linkPath('stat', path))?.kind === 'dir';
    } catch {
      return false;
    }
  }

  private madeAt(kind: 'folders' | 'links', origin: string | undefined, createdAt: number): number {
    if (origin === undefined) return createdAt;
    if (namesOnly.getStore()) return 0;
    this.recordedTimes ??= this.deps.registry.recordedTimes?.();
    return this.recordedTimes?.[kind].get(origin) ?? 0;
  }

  private foundMissing({ staged, origin }: FileNode): boolean {
    if (staged || !origin) return false;
    return this.stats.has(origin.path) && this.stats.get(origin.path) === undefined;
  }

  private async statAt(path: string): Promise<FsStat> {
    await this.letOthersIn();
    const node = this.lookup(path);
    if (!node) throw noEntry('stat', path);
    this.refuseSpentSearch('stat', path);
    if (namesOnly.getStore()) {
      if (node.kind === 'file' && this.foundMissing(node)) throw noEntry('stat', path);
      return kindOf(node, path);
    }
    const stats = await this.statsFor(this.filesUnder(node), path);
    if (node.kind === 'file' && stats[0] === undefined) throw noEntry('stat', path);
    const newest = this.assetsUnder(node).reduce(
      (max, asset) =>
        Math.max(max, asset.staged?.modifiedAt ?? asset.origin?.contentModifiedAt ?? 0),
      stats.reduce((max, stat) => Math.max(max, stat?.modifiedAt ?? 0), 0),
    );
    const dated =
      node.kind === 'dir' && newest === 0
        ? this.madeAt('folders', this.dirOrigins.get(node), node.createdAt)
        : newest;
    return {
      isFile: node.kind !== 'dir',
      isDirectory: node.kind === 'dir',
      isSymbolicLink: false,
      mode: node.kind === 'dir' ? DIR_MODE : FILE_MODE,
      size: await this.sizeOf(node, stats[0], path),
      mtime: new Date(dated),
      identity: normalize(path),
    };
  }

  async lstat(linked: string): Promise<FsStat> {
    const path = this.linkPath('lstat', linked, 'nofollow');
    const link = this.linkNodeAt(path);
    if (link === undefined) return this.statAt(path);
    return {
      isFile: false,
      isDirectory: false,
      isSymbolicLink: true,
      mode: LINK_MODE,
      size: UTF8.encode(link.target).byteLength,
      mtime: new Date(this.madeAt('links', link.origin, link.createdAt)),
      identity: normalize(path),
    };
  }

  private dirAt(linked: string): { readonly path: string; readonly dir: DirNode } {
    const path = this.linkPath('scandir', linked);
    const node = this.lookup(path);
    if (!node) throw noEntry('scandir', linked);
    if (node.kind !== 'dir') throw fsError('ENOTDIR', 'not a directory', 'scandir', linked);
    this.refuseSpentSearch('scandir', linked);
    this.noteListed(path);
    this.listingIncomplete ||= this.incompleteDirs.has(node);
    return { path, dir: node };
  }

  async readdir(linked: string): Promise<string[]> {
    await this.letOthersIn();
    const { dir } = this.dirAt(linked);
    return [...dir.children.keys(), ...dir.links.keys()].sort();
  }

  async readdirWithFileTypes(linked: string): Promise<DirentEntry[]> {
    await this.letOthersIn();
    const { dir } = this.dirAt(linked);
    return [
      ...[...dir.children].map(([name, child]) => ({
        name,
        isFile: child.kind !== 'dir',
        isDirectory: child.kind === 'dir',
        isSymbolicLink: false,
      })),
      ...[...dir.links.keys()].map((name) => ({
        name,
        isFile: false,
        isDirectory: false,
        isSymbolicLink: true,
      })),
    ].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async realpath(linked: string): Promise<string> {
    const path = this.linkPath('realpath', linked);
    if (!this.lookup(path)) throw noEntry('realpath', linked);
    return normalize(path);
  }

  async readlink(linked: string): Promise<string> {
    const path = this.linkPath('readlink', linked, 'nofollow');
    const target = this.linkNodeAt(path)?.target;
    if (target !== undefined) return target;
    if (!this.lookup(path)) throw noEntry('readlink', linked);
    throw fsError('EINVAL', 'invalid argument', 'readlink', linked);
  }

  resolvePath(base: string, path: string): string {
    return resolveShellPath(base, path);
  }

  getAllPaths(): string[] {
    this.noteListed('', this.root());
    this.listingIncomplete ||= this.incompleteDirs.size > 0;
    return this.paths();
  }

  originalPaths(): string[] {
    const { originalDirs, originalFiles, originalAssets, originalLinks } = this;
    const groups = [originalDirs, originalFiles, originalAssets, originalLinks];
    return groups.flatMap((group) => [...group.keys()]);
  }

  paths(): string[] {
    const paths: string[] = ['/'];
    const walk = (dir: DirNode, prefix: string): void => {
      for (const name of dir.links.keys()) paths.push(`${prefix}/${name}`);
      for (const [name, child] of dir.children) {
        const path = `${prefix}/${name}`;
        paths.push(path);
        if (child.kind === 'dir') walk(child, path);
      }
    };
    walk(this.root(), '');
    return paths;
  }

  namesWhere(test: (name: string) => boolean): string[] {
    const names: string[] = [];
    const walk = (dir: DirNode): void => {
      for (const [name, child] of dir.children) {
        if (test(name)) names.push(name);
        if (child.kind === 'dir') walk(child);
      }
    };
    walk(this.root());
    return names;
  }

  writeFile(linked: string, content: FileContent, options?: WriteFileOptions): Promise<void> {
    const path = this.linkPath('open', linked);
    this.noteWrite(path, content);
    return this.put('open', path, content, options, false);
  }

  appendFile(linked: string, content: FileContent, options?: WriteFileOptions): Promise<void> {
    const path = this.linkPath('open', linked);
    this.noteWrite(path, content);
    return this.put('open', path, content, options, true);
  }

  private noteWrite(path: string, content: FileContent): void {
    this.lastWrite = { path: segmentsOf(path).join('/'), opened: content.length === 0 };
  }

  async mkdir(linked: string, options?: MkdirOptions): Promise<void> {
    this.refuseStopped();
    const path = this.linkPath('mkdir', linked);
    const recursive = options?.recursive === true;
    const segments = segmentsOf(path);
    if (segments.length === 0) {
      if (recursive) return;
      throw fsError('EEXIST', 'file already exists', 'mkdir', path);
    }
    const at = this.tick();
    let dir = this.root();
    let inNewFolder = false;
    for (const [index, segment] of segments.entries()) {
      const last = index === segments.length - 1;
      const child = dir.children.get(segment);
      if (child?.kind === 'asset') throw this.refuse('name-collision', 'mkdir', path);
      if (!child) {
        if (!recursive && !last) throw noEntry('mkdir', path);
        if (!inNewFolder) {
          const parentPath = segments.slice(0, index).join('/');
          this.checkNewFolderLength('mkdir', segments.join('/'), path);
          this.checkNewFolder('mkdir', joinPath(parentPath, segment), path);
          this.assertNoCollision(dir, segment, 'dir', undefined, 'mkdir', path, parentPath);
        } else if (index < RESERVED_APP_FOLDER_DEPTH)
          this.checkNewFolder('mkdir', segments.slice(0, index + 1).join('/'), path);
        else this.checkFolderInNewFolder('mkdir', segment, path);
        inNewFolder = true;
        const created = newDir(at, Date.now());
        this.setChild(dir, segment, created);
        dir = created;
        continue;
      }
      if (child.kind !== 'dir') {
        throw last
          ? fsError('EEXIST', 'file already exists', 'mkdir', path)
          : fsError('ENOTDIR', 'not a directory', 'mkdir', path);
      }
      if (last && !recursive) throw fsError('EEXIST', 'file already exists', 'mkdir', path);
      dir = child;
    }
  }

  async rm(linked: string, options?: RmOptions): Promise<void> {
    const path = this.linkPath('rm', linked, 'nofollow');
    const target = this.locate(path);
    if (!target.node && target.parent && this.deleteLink(target.parent, target.name)) return;
    if (!target.node) {
      if (options?.force) return;
      throw noEntry('rm', path);
    }
    this.parentFor('rm', target, path);
    if (target.node.kind === 'dir') this.noteListed(target.path, target.node);
    if (target.node.kind === 'dir' && target.node.children.size > 0 && !options?.recursive) {
      throw fsError('ENOTEMPTY', 'directory not empty', 'rm', path);
    }
    this.detach(target, this.tick());
  }

  async cp(linkedSrc: string, linkedDest: string, options?: CpOptions): Promise<void> {
    const src = this.linkPath('cp', linkedSrc);
    const dest = this.linkPath('cp', linkedDest);
    const from = this.locate(src);
    if (!from.node) throw noEntry('cp', src);
    const to = this.locate(dest);
    const parent = this.parentFor('cp', to, dest);
    if (from.node.kind !== 'dir') return this.copyFile(from.node, from.path, src, to, parent, dest);
    this.noteListed(from.path, from.node);
    if (!options?.recursive) throw fsError('EISDIR', 'is a directory', 'cp', src);
    if (isWithin(to.path, from.path)) throw fsError('EINVAL', 'invalid argument', 'cp', dest);
    await this.copyFolder(
      from.node,
      from.path,
      { path: to.path, name: to.name, parent, depth: segmentsOf(to.path).length, inNew: false },
      dest,
    );
  }

  private async copyFolder(
    source: DirNode,
    fromPath: string,
    to: FolderDestination,
    dest: string,
  ): Promise<void> {
    const versionBefore = this.structureVersion;
    await this.takeReadTurn();
    if (this.structureVersion !== versionBefore)
      this.assertDirAttached(to.parent, parentOf(to.path), 'cp', dest);
    const existing = to.parent.children.get(to.name);
    if (existing && existing.kind !== 'dir')
      throw fsError('ENOTDIR', 'not a directory', 'cp', dest);
    const into = existing ?? this.makeCopiedFolder(to, dest);
    const inNew = existing === undefined;
    for (const [name, child] of sortedChildren(source)) {
      const childVersionBefore = this.structureVersion;
      await this.takeReadTurn();
      if (this.structureVersion !== childVersionBefore)
        this.assertDirAttached(into, to.path, 'cp', dest);
      const childFrom = joinPath(fromPath, name);
      if (child.kind === 'asset' && !child.staged && child.origin?.state !== undefined) {
        this.noteAsset(child, skippedCopy(child.origin), 'cp', childFrom);
        continue;
      }
      const path = joinPath(to.path, name);
      if (into.links.has(name)) {
        await this.cp(childFrom, path, { recursive: true });
        this.assertDirAttached(into, to.path, 'cp', dest);
      } else if (child.kind === 'dir')
        await this.copyFolder(
          child,
          childFrom,
          { path, name, parent: into, depth: to.depth + 1, inNew },
          path,
        );
      else
        await this.copyFile(
          child,
          childFrom,
          childFrom,
          { path, name, parent: into, node: into.children.get(name) },
          into,
          path,
        );
    }
    if (source.links.size > 0) {
      this.assertDirAttached(into, to.path, 'cp', dest);
      for (const [name, link] of [...source.links].sort(([a], [b]) => (a < b ? -1 : 1)))
        await this.placeSymlink(link.target, joinPath(to.path, name));
    }
  }

  private makeCopiedFolder(to: FolderDestination, dest: string): DirNode {
    this.checkNewFolderLength('cp', to.path, dest);
    if (to.inNew && to.depth > RESERVED_APP_FOLDER_DEPTH)
      this.checkFolderInNewFolder('cp', to.name, dest);
    else this.checkNewFolder('cp', to.path, dest);
    this.assertNoCollision(to.parent, to.name, 'dir', undefined, 'cp', dest, parentOf(to.path));
    const made = newDir(this.tick(), Date.now());
    this.setChild(to.parent, to.name, made);
    return made;
  }

  private async copyFile(
    source: FileNode | AssetNode,
    fromPath: string,
    src: string,
    to: Located,
    parent: DirNode,
    dest: string,
  ): Promise<void> {
    if (to.node?.kind === 'dir') throw fsError('EISDIR', 'is a directory', 'cp', dest);
    const writesFile = this.deps.storesFiles !== undefined && source.kind === 'file';
    if (to.node?.kind === 'asset' && !writesFile) throw this.refuse('name-collision', 'cp', dest);
    if (fromPath === to.path) return;
    const fileRefusal = this.fileNameRefusal(source, to.path);
    if (!to.node && fileRefusal !== 'reserved-path') this.checkIntroducedName('cp', to.path);
    const refusal = fileRefusal ?? secretRefusal(movesIntoSecretPath(fromPath, to.path));
    if (refusal) throw this.refuseDestination(refusal, 'cp', to, source);
    if (source.kind === 'asset') {
      this.copyAsset(source, parent, to, src, dest);
      return;
    }
    const versionBefore = this.structureVersion;
    const text = await this.textOf(source, 'cp', src);
    this.noteCopied(source);
    let target = to;
    if (this.structureVersion !== versionBefore) {
      this.assertDirAttached(parent, parentOf(to.path), 'cp', dest);
      const current = parent.children.get(to.name);
      if (current !== to.node) {
        if (current?.kind === 'dir') throw fsError('EISDIR', 'is a directory', 'cp', dest);
        if (current?.kind === 'asset' && !writesFile)
          throw this.refuse('name-collision', 'cp', dest);
        target = { ...to, node: current };
      }
    }
    if (writesFile && (await this.putFile('cp', dest, target, text, undefined, false))) return;
    if (target.node?.kind === 'dir') throw fsError('EISDIR', 'is a directory', 'cp', dest);
    if (target.node?.kind === 'asset') throw this.refuse('name-collision', 'cp', dest);
    if (fileRouteOfName(fromPath) === 'file') this.checkIncomingText('cp', target.path, text);
    const at = this.tick();
    const into = target.node ?? this.revive(parent, target.name, target.path, 'cp', dest);
    if (into) {
      await this.stage(into, target.path, () => text, at, 'cp', 'replace');
    } else this.createFile(parent, target.name, text, at, 'cp', dest);
  }

  private copyAsset(
    source: AssetNode,
    parent: DirNode,
    to: Located,
    src: string,
    dest: string,
  ): void {
    if (!source.staged && source.origin?.state !== undefined)
      throw this.noteAsset(source, skippedCopy(source.origin), 'cp', src);
    if (to.node) throw this.refuse('name-collision', 'cp', dest);
    this.assertNoCollision(parent, to.name, 'asset', undefined, 'cp', dest);
    const copy: AssetNode = {
      kind: 'asset',
      origin: source.origin,
      copied: source.origin !== undefined,
      staged: undefined,
      touched: this.tick(),
    };
    if (source.staged) {
      const total = this.stagedByteCount + source.staged.bytes.byteLength;
      if (total > MAX_STAGED_BYTES) throw this.refuse('staged-too-large', 'cp', dest);
      this.setFileStaged(copy, source.staged);
    }
    this.setChild(parent, to.name, copy);
  }

  async mv(linkedSrc: string, linkedDest: string): Promise<void> {
    const src = this.linkPath('rename', linkedSrc, 'nofollow');
    const dest = this.linkPath('rename', linkedDest, 'nofollow');
    const from = this.locate(src);
    const link = from.node ? undefined : from.parent?.links.get(from.name);
    if (link) return this.moveLink(from, link, dest);
    if (!from.node) throw noEntry('rename', src);
    const sourceParent = this.parentFor('rename', from, src);
    const to = this.locate(dest);
    const parent = this.parentFor('rename', to, dest);
    if (from.path === to.path) throw this.refuse('same-file', 'rename', dest);
    if (from.node.kind === 'dir') this.noteListed(from.path, from.node);
    if (from.node.kind === 'dir' && isWithin(to.path, from.path)) {
      throw fsError('EINVAL', 'invalid argument', 'rename', dest);
    }
    if (!to.node)
      this.checkIntroducedName('rename', to.path, from.node.kind === 'dir' ? 'folder' : 'file');
    if (from.node.kind === 'dir') {
      if (!to.node) this.checkNewFolderLength('rename', to.path, dest);
      const depth = segmentsOf(to.path).length;
      const versionBefore = this.structureVersion;
      const refusal =
        movedFolderNameRefusal(from.path, to.path) ??
        (await this.movedFolderRefusal(from.node, { path: to.path, depth }, from.path));
      if (this.structureVersion !== versionBefore) return this.mv(linkedSrc, linkedDest);
      if (refusal) throw this.refuseDestination(refusal, 'rename', to, from.node);
    } else {
      const refusal = this.movedFileRefusal(from.node, to.path, from.path);
      if (refusal) throw this.refuseDestination(refusal, 'rename', to, from.node);
    }
    if (
      this.deps.storesFiles &&
      from.node.kind === 'file' &&
      !to.node &&
      fileRouteOfName(to.path) === 'file' &&
      (await this.putFile(
        'rename',
        dest,
        to,
        isDocumentName(to.path)
          ? await this.textOf(from.node, 'rename', src)
          : await this.newestText(from.node, 'rename', src),
        undefined,
        false,
        { fromPath: from.path, document: from.node.origin?.path },
      ))
    ) {
      this.noteCopied(from.node);
      this.detach(from, this.tick());
      return;
    }
    let pageText: string | undefined;
    if (from.node.kind === 'file' && fileBecomesPage(from.path, to.path)) {
      pageText = await this.textOf(from.node, 'rename', src);
      this.checkIncomingText('rename', to.path, pageText);
      const { origin } = from.node;
      if (this.deps.guardsFrontmatter && origin && !from.node.staged) {
        const read = this.reads.findLast((entry) => entry.documentPath === origin.path);
        this.promotedText.set(from.node, { text: pageText, version: read?.version });
      }
    }
    const at = this.tick();
    if (to.node) {
      if (from.node.kind === 'dir' && to.node.kind !== 'dir') {
        throw fsError('ENOTDIR', 'not a directory', 'rename', dest);
      }
      if (from.node.kind !== 'dir' && to.node.kind === 'dir') {
        throw fsError('EISDIR', 'is a directory', 'rename', dest);
      }
      if (to.node.kind === 'dir' && (to.node.children.size > 0 || to.node.links.size > 0)) {
        throw fsError('ENOTEMPTY', 'directory not empty', 'rename', dest);
      }
      if (from.node.kind === 'asset' || to.node.kind === 'asset') {
        throw this.refuse('name-collision', 'rename', dest);
      }
    }
    if (from.node.kind === 'file') {
      const into = to.node ?? this.revive(parent, to.name, to.path, 'rename', dest);
      if (into?.kind === 'file') {
        const text = pageText ?? (await this.newestText(from.node, 'rename', src));
        await this.stage(into, to.path, () => text, at, 'rename', 'replace');
        this.noteCopied(from.node);
        this.detach(from, at);
        return;
      }
    }
    this.assertNoCollision(parent, to.name, from.node.kind, from.node, 'rename', dest);
    if (to.node) this.detach(to, at);
    this.deleteChild(sourceParent, from.name);
    this.setChild(parent, to.name, from.node);
    if (from.node.kind === 'dir' && this.linked) {
      try {
        this.checkMovedLinks(from.node, to.path);
      } catch (error) {
        this.setChild(sourceParent, from.name, from.node);
        if (to.node) this.setChild(parent, to.name, to.node);
        else this.deleteChild(parent, to.name);
        throw error;
      }
    }
    this.touch(from.node, at);
  }

  async chmod(linked: string): Promise<void> {
    const path = this.linkPath('chmod', linked);
    if (!this.lookup(path)) throw noEntry('chmod', path);
    this.noOps.push({ path: segmentsOf(path).join('/'), op: 'chmod' });
  }

  async symlink(target: string, linked: string): Promise<void> {
    return this.placeSymlink(target, linked);
  }

  private async placeSymlink(target: string, linked: string): Promise<void> {
    const path = this.linkPath('symlink', linked, 'nofollow');
    const at = this.locate(path);
    if (at.node || at.parent?.links.has(at.name))
      throw fsError('EEXIST', 'File exists', 'symlink', linked);
    this.checkIntroducedName('symlink', at.path);
    this.checkSymlink('symlink', at.path, target);
    const parent = this.parentFor('symlink', at, path);
    this.assertNoCollision(parent, at.name, 'file', undefined, 'symlink', at.path);
    this.setLink(parent, at.name, { target, origin: undefined, createdAt: Date.now() });
    this.linked = true;
  }

  private checkSymlink(op: 'symlink' | 'rename', path: string, target: string): void {
    if (isProtectedPath(path)) throw this.refuse('reserved-path', op, path);
    if (isSecretPath(path)) throw this.refuse('secret-path', op, path);
    if (target === '') throw noEntry(op, path);
    if (isAbsoluteLinkTarget(target))
      throw this.refuseLinkTarget('outside-brain', op, path, target);
    const landed = this.landingResolution(path, { proposed: { path, target } });
    const code = this.resolvedLinkRefusal(path, landed);
    if (code !== undefined) throw this.refuseLinkTarget(code, op, path, target);
  }

  private resolvedLinkRefusal(path: string, landed: LinkLanding): RefusalCode | undefined {
    if (landed.kind === 'loop') return 'symlink-loop';
    const landing = landingOf(landed);
    if (landing === undefined) return 'outside-brain';
    if (isProtectedPath(landing)) return 'reserved-path';
    if (isSecretPath(landing)) return 'secret-path';
    const kind = this.kindAt(landing);
    if (kind !== undefined && (fileRouteOfName(path) === 'page') !== (kind === 'page'))
      return 'symlink-kind-mismatch';
    if (kind === 'folder' && isWithin(parentOf(path), landing)) return 'symlink-loop';
    return undefined;
  }

  private originalLinkTree(): LinkTree<string> {
    return {
      root: '',
      lookupChild: (parent, name) => {
        const path = joinPath(parent, name);
        const link = this.originalLinks.get(path);
        if (link !== undefined) return link;
        return this.originalKindAt(path) === undefined ? undefined : { node: path };
      },
      targetExists: (node) => node !== undefined,
    };
  }

  private originalKindAt(path: string): Exclude<ExecSymlinkTargetKind, 'unknown'> | undefined {
    if (this.originalDirs.has(path)) return 'folder';
    if (this.originalFiles.has(path)) return fileRouteOfName(path) === 'page' ? 'page' : 'file';
    return this.originalAssets.has(path) ? 'file' : undefined;
  }

  private resolvesAsOriginally(path: string): boolean {
    const quiet = { quiet: true };
    if (!linkResolvesAlike(this.originalLinkTree(), this.linkTree(quiet), path)) return false;
    const landing = landingOf(this.landingResolution(path, quiet));
    return landing === undefined || this.kindAt(landing, quiet) === this.originalKindAt(landing);
  }

  private *linksIn(dir: DirNode, path: string): Generator<{ path: string; link: LinkNode }> {
    for (const [name, link] of dir.links) yield { path: joinPath(path, name), link };
    for (const [name, child] of dir.children)
      if (child.kind === 'dir') yield* this.linksIn(child, joinPath(path, name));
  }

  refuseInadmissibleLinks(): void {
    if (this.tree === undefined || !this.linked) return;
    for (const { path, link } of this.linksIn(this.tree, '')) {
      if (link.origin === path && this.resolvesAsOriginally(path)) continue;
      const code = this.resolvedLinkRefusal(path, this.landingResolution(path));
      if (code === undefined) continue;
      this.refuseLinkTarget(code, 'symlink', path, link.target);
      return;
    }
  }

  private checkMovedLinks(dir: DirNode, path: string): void {
    for (const [name, link] of dir.links)
      this.checkSymlink('rename', joinPath(path, name), link.target);
    for (const [name, child] of dir.children)
      if (child.kind === 'dir') this.checkMovedLinks(child, joinPath(path, name));
  }

  private moveLink(from: Located, link: LinkNode, dest: string): void {
    const to = this.locate(dest);
    const parent = this.parentFor('rename', to, dest);
    if (to.node || parent.links.has(to.name)) throw this.refuse('name-collision', 'rename', dest);
    this.checkIntroducedName('rename', to.path);
    if (from.parent) this.deleteLink(from.parent, from.name);
    try {
      this.checkSymlink('rename', to.path, link.target);
      this.assertNoCollision(parent, to.name, 'file', undefined, 'rename', dest);
    } catch (error) {
      if (from.parent) this.setLink(from.parent, from.name, link);
      throw error;
    }
    this.setLink(parent, to.name, link);
  }

  async link(_existingPath: string, newPath: string): Promise<void> {
    throw this.refuse('symlink-unsupported', 'link', newPath);
  }

  async utimes(linked: string): Promise<void> {
    const path = this.linkPath('utimes', linked);
    if (!this.lookup(path)) throw noEntry('utimes', path);
    this.noOps.push({ path: segmentsOf(path).join('/'), op: 'utimes' });
  }

  private placements(): Placement[] {
    const root = this.root();
    const presentDirs = new Set<DirNode>([root]);
    const collect = (dir: DirNode): void => {
      for (const child of dir.children.values()) {
        if (child.kind !== 'dir') continue;
        presentDirs.add(child);
        collect(child);
      }
    };
    collect(root);
    const placed: Placement[] = [];
    const walk = (dir: DirNode, prefix: string, carried: string | undefined, key: number): void => {
      for (const [name, child] of sortedChildren(dir)) {
        const path = joinPath(prefix, name);
        const carriedPath = carried === undefined ? undefined : joinPath(carried, name);
        const childKey = Math.max(key, child.touched);
        const common = { path, carried: carriedPath, key: childKey };
        if (child.kind === 'dir') {
          const replaced =
            carriedPath === undefined ? undefined : this.originalDirs.get(carriedPath);
          const origin =
            this.dirOrigins.get(child) ??
            (replaced && !presentDirs.has(replaced) ? carriedPath : undefined);
          placed.push({ ...common, kind: 'dir', node: child, origin });
          walk(child, path, origin, childKey);
        } else if (child.kind === 'asset') {
          placed.push({ ...common, kind: 'asset', node: child });
        } else {
          placed.push({ ...common, kind: 'file', node: child });
        }
      }
    };
    walk(root, '', '', root.touched);
    return placed;
  }

  async stageAssetLinkRewrites(signal?: AbortSignal): Promise<void> {
    const placed = this.placements();
    const renamedDirs = new Map<string, string>();
    for (const entry of placed)
      if (entry.kind === 'dir' && entry.origin !== undefined && entry.origin !== entry.carried)
        renamedDirs.set(entry.path, entry.origin);
    const carrierOf = (path: string): string | undefined => {
      const segments = segmentsOf(path);
      for (let depth = segments.length - 1; depth > 0; depth--) {
        const origin = renamedDirs.get(segments.slice(0, depth).join('/'));
        if (origin !== undefined) return origin;
      }
      return undefined;
    };
    const moves = new Map<string, string>();
    const searched = new Set<string>();
    const carriers = new Set<string>();
    for (const entry of placed) {
      if (entry.kind !== 'asset' || entry.node.copied || entry.node.origin === undefined) continue;
      const from = entry.node.origin.path;
      if (from === entry.path) continue;
      moves.set(from, entry.path);
      const carrier = from === entry.carried ? carrierOf(entry.path) : undefined;
      if (carrier === undefined) {
        searched.add(from);
      } else {
        searched.add(carrier);
        carriers.add(carrier);
      }
    }
    const [firstMoved] = moves.keys();
    if (firstMoved === undefined) return;
    const overBudget = () => this.refuse('exec-budget-exceeded', 'rename', firstMoved);
    const pastDeadline = () =>
      this.refuse('exec-budget-exceeded', 'rename', firstMoved, MOVE_DEADLINE_LIMIT);
    if (assetNameSpellings(searched).length > ASSET_LINK_SEARCH_LIMIT) throw overBudget();
    const mention = await this.readStore('rename', firstMoved, () =>
      mentionAssetReferences(this.deps.corpus, new Set([...searched, ...moves.keys()]), {
        cap: this.deps.linkCandidateCap,
        signal,
      }).catch((error: unknown) => {
        if (signal?.aborted && error === signal.reason) return undefined;
        throw error;
      }),
    );
    if (mention?.truncated && mention.unindexedCounted === true)
      throw this.refuse('links-not-ready', 'rename', firstMoved);
    if (mention === undefined || (await stopRequested(signal))) throw pastDeadline();
    if (mention.truncated) throw overBudget();
    const mentioned = new Set(mention.heads.map((head) => head.name));
    const mayLinkWithoutFolderName = (
      path: string,
      origin: FileOrigin,
      carried: string | undefined,
    ) => {
      if (carriers.size === 0) return false;
      if (origin.path !== carried) return true;
      const carrier = carrierOf(path);
      return (
        carrier !== undefined &&
        [...carriers].some((outer) => outer !== carrier && isWithin(carrier, outer))
      );
    };
    const filePaths = [...this.originalAssets.keys()];
    const afterPaths = placed.flatMap((entry) => (entry.kind === 'asset' ? [entry.path] : []));
    const rewriteContext = this.deps.createAssetMoveRewriteContext(moves, filePaths, afterPaths);
    let candidates = 0;
    const checkDeadline = async () => {
      candidates += 1;
      const stop =
        candidates % LINK_REWRITE_YIELD_INTERVAL === 0
          ? await stopRequested(signal)
          : signal?.aborted === true;
      if (stop) throw pastDeadline();
    };
    for (const { name, content } of mention.heads) {
      if (this.originalFiles.has(name) || isReservedPath(name)) continue;
      await checkDeadline();
      const page = { from: name, to: name };
      if (this.deps.rewriteAssetLinks(content, page, rewriteContext).rewrittenAssets.size > 0)
        throw this.refuse('brain-changed', 'rename', name);
    }
    const linking = new Map<string, number>();
    for (const entry of placed) {
      if (entry.kind !== 'file') continue;
      const { node, path, carried } = entry;
      const candidate =
        node.staged ||
        (node.origin &&
          (mentioned.has(node.origin.path) ||
            mayLinkWithoutFolderName(path, node.origin, carried)));
      if (!candidate) continue;
      await checkDeadline();
      const page = {
        from: node.origin?.path ?? path,
        to: path,
      };
      const writtenByCommand = node.staged !== undefined;
      await this.stage(
        node,
        path,
        (current) => {
          const rewritten = this.deps.rewriteAssetLinks(current, page, rewriteContext);
          if (rewritten.rewrittenAssets.size === 0) return undefined;
          for (const asset of rewritten.rewrittenAssets) {
            const pages = (linking.get(asset) ?? 0) + 1;
            if (pages > ASSET_RENAME_REFERENCE_CEILING) {
              throw this.refuse('asset-rename-too-many-references', 'rename', asset);
            }
            linking.set(asset, pages);
          }
          if (rewritten.markdown === current) return undefined;
          this.assetLinkRewriteCount += 1;
          return rewritten.markdown;
        },
        this.tick(),
        'rename',
      );
      if (!writtenByCommand && node.staged !== undefined) this.linkRewriteOnlyCount += 1;
    }
  }

  refuseSecretFiles(): void {
    for (const placed of this.placements()) {
      if (placed.kind !== 'asset' || !placed.node.staged) continue;
      const { bytes } = placed.node.staged;
      if (isSecretPath(placed.path, () => bytes.subarray(0, SECRET_FILE_HEAD_BYTES)))
        this.refuse('secret-path', 'open', placed.path);
    }
  }

  refuseUnreadableFrontmatter(): void {
    for (const placed of this.placements()) {
      if (placed.kind !== 'file' || fileRouteOfName(placed.path) !== 'page') continue;
      if (!placed.node.staged) {
        const { origin, base } = placed.node;
        if (!origin || !fileBecomesPage(origin.path, placed.path)) continue;
        const text = base?.text ?? this.promotedText.get(placed.node)?.text;
        if (text !== undefined) this.unreadableFrontmatter(placed.path, text);
        continue;
      }
      const block = detectFmRegion(placed.node.staged.text).fenced.trimEnd();
      if (block === '' || this.storedFrontmatter.has(textDigest(block))) continue;
      const { base } = placed.node;
      if (
        base &&
        fileRouteOfName(base.documentPath) === 'page' &&
        detectFmRegion(base.text).fenced.trimEnd() === block
      )
        continue;
      this.unreadableFrontmatter(placed.path, placed.node.staged.text);
    }
  }

  private unreadableFrontmatter(path: string, text: string): Error | undefined {
    const { fenced } = detectFmRegion(text);
    if (fenced === '') return undefined;
    const { parseError } = parseFencedFmRegion(fenced);
    if (parseError === undefined) return undefined;
    return this.refuse('invalid-frontmatter', 'write', path, frontmatterRepair(parseError));
  }

  refuseUnreadOverwrites(): void {
    for (const [node, { op, path }] of this.replaced) {
      const { origin, base, staged } = node;
      if (!staged || !origin || !base) continue;
      if (base.read || staged.keepsBase || this.seenWhole.has(node)) continue;
      if (
        this.reads.some(
          (entry) =>
            entry.documentPath === origin.path &&
            entry.version?.epoch === base.version.epoch &&
            entry.version.seq === base.version.seq,
        )
      )
        continue;
      this.refuse('overwrite-unread', op, path);
    }
  }

  stagedChanges(printed = ''): StagedChanges {
    const ranked: { readonly key: number; readonly entry: WroteEntry }[] = [];
    const documents: StagedDocument[] = [];
    const files: StagedStoredFile[] = [];
    const catalog = {
      deletedDocs: [] as StagedDocDelete[],
      renamedDocs: [] as StagedRename[],
      deletedFolders: [] as string[],
      createdFolders: [] as string[],
      renamedFolders: [] as StagedPathRename[],
      renamedAssets: [] as StagedPathRename[],
      deletedAssets: [] as string[],
      createdAssets: [] as StagedPathRename[],
    };
    const removedSymlinks: string[] = [];
    const renamedSymlinks: StagedPathRename[] = [];
    const createdSymlinks: ExecCreatedSymlink[] = [];
    const symlinkScopePaths = new Map<string, SymlinkScopePath>();
    const addScopePath = (entry: SymlinkScopePath) => {
      if (!symlinkScopePaths.has(entry.path)) symlinkScopePaths.set(entry.path, entry);
    };
    const movedDocs: StagedRename[] = [];
    const movedAssets: StagedPathRename[] = [];
    const keptDirs = new Set<string>(['']);
    const presentDocs = new Set<DocumentPath>();
    const presentAssets = new Set<AssetNode>();
    const claims = new Map<DocumentPath, { readonly index: number; readonly at: number }>();
    const linkDirs: { readonly node: DirNode; readonly path: string; readonly origin?: string }[] =
      [{ node: this.root(), path: '', origin: '' }];

    for (const placed of this.placements()) {
      const { path, carried, key } = placed;
      if (placed.kind === 'dir') {
        const { origin } = placed;
        linkDirs.push({ node: placed.node, path, origin });
        if (origin === undefined) {
          ranked.push({ key, entry: { path, op: 'mkdir' } });
          catalog.createdFolders.push(path);
        } else {
          keptDirs.add(origin);
          if (origin !== carried) {
            ranked.push({ key, entry: { path, op: 'rename', from: origin } });
            catalog.renamedFolders.push({ from: origin, to: path });
          }
        }
        continue;
      }
      if (placed.kind === 'asset') {
        const { node } = placed;
        const { origin, staged } = node;
        const stagedFile = staged && {
          path,
          bytes: staged.bytes,
          sha256: staged.sha256,
          assetClass: staged.assetClass,
          contentType: staged.contentType,
        };
        if (stagedFile && (node.copied || origin === undefined)) {
          ranked.push({
            key,
            entry: { path, op: 'create', kind: 'asset', bytes: stagedFile.bytes.byteLength },
          });
          const claim = node.replacesDocument;
          if (claim !== undefined && (claims.get(claim.documentPath)?.at ?? -1) < claim.at)
            claims.set(claim.documentPath, { index: files.length, at: claim.at });
          files.push(stagedFile);
          continue;
        }
        if (origin === undefined) continue;
        const from = origin.path;
        if (node.copied) {
          ranked.push({ key, entry: { path, op: 'create', kind: 'asset' } });
          catalog.createdAssets.push({ from, to: path });
          continue;
        }
        presentAssets.add(node);
        if (from !== path) movedAssets.push({ from, to: path });
        if (from !== carried) {
          ranked.push({ key, entry: { path, op: 'rename', from, kind: 'asset' } });
          catalog.renamedAssets.push({ from, to: path });
        }
        if (stagedFile) {
          ranked.push({
            key,
            entry: { path, op: 'update', kind: 'asset', bytes: stagedFile.bytes.byteLength },
          });
          files.push({
            ...stagedFile,
            replaces: { path: from, sha256: origin.sha256 ?? '' },
          });
        }
        continue;
      }
      const { origin, base, staged } = placed.node;
      const documentPath = storedDocumentPath(path);
      if (origin) presentDocs.add(origin.path);
      if (origin && origin.path !== path) movedDocs.push({ from: origin.path, to: documentPath });
      if (origin && origin.path !== carried) {
        ranked.push({ key, entry: { path, op: 'rename', from: origin.path } });
        const expectedVersion =
          this.deps.guardsFrontmatter && fileBecomesPage(origin.path, path)
            ? (base?.version ?? this.promotedText.get(placed.node)?.version)
            : undefined;
        catalog.renamedDocs.push({
          from: origin.path,
          to: documentPath,
          ...(expectedVersion ? { expectedVersion } : {}),
        });
      }
      if (!staged) continue;
      ranked.push({
        key,
        entry: { path, op: origin ? 'update' : 'create', bytes: staged.bytes },
      });
      const shownWhole =
        printed &&
        base &&
        (this.shownBases.has(base) ||
          showsChanges(printed, path, staged.text, this.readsBeside(documentPath)));
      const readWhole = this.seenWhole.has(placed.node);
      const replacesFromMemory = this.replaced.has(placed.node) && !readWhole;
      documents.push({
        path: documentPath,
        ...(base
          ? {
              documentPath: base.documentPath,
              ...(origin && { expectedId: origin.id }),
              baseVersion: replacesFromMemory
                ? base.version
                : { epoch: base.version.epoch, seq: base.version.seq },
            }
          : { documentPath: undefined, baseVersion: undefined }),
        text: staged.text,
        bytes: staged.bytes,
        digest: staged.digest,
        ...(staged.appends ? { appends: true } : {}),
        ...(shownWhole ? { shownWhole: true } : {}),
      });
    }

    const originalKey = (path: string): number => {
      const segments = segmentsOf(path);
      let key = (this.originalFiles.get(path) ?? this.originalAssets.get(path))?.touched ?? 0;
      for (let depth = 0; depth <= segments.length; depth++) {
        key = Math.max(
          key,
          this.originalDirs.get(segments.slice(0, depth).join('/'))?.touched ?? 0,
        );
      }
      return key;
    };
    for (const [path, node] of this.originalFiles) {
      if (node.origin && !presentDocs.has(node.origin.path)) {
        ranked.push({ key: originalKey(path), entry: { path, op: 'delete' } });
        const expectedVersion = this.copiedVersions.get(node.origin.path);
        catalog.deletedDocs.push({
          path: node.origin.path,
          expectedId: node.origin.id,
          ...(expectedVersion ? { expectedVersion } : {}),
        });
      }
    }
    for (const { path } of catalog.deletedDocs) {
      const claim = claims.get(path);
      const file = claim && files[claim.index];
      if (claim && file) files[claim.index] = { ...file, replacesDocument: path };
    }
    for (const [path, node] of this.originalAssets) {
      if (presentAssets.has(node)) continue;
      ranked.push({ key: originalKey(path), entry: { path, op: 'delete', kind: 'asset' } });
      catalog.deletedAssets.push(path);
    }
    for (const path of this.originalDirs.keys()) {
      if (keptDirs.has(path)) continue;
      ranked.push({ key: originalKey(path), entry: { path, op: 'delete' } });
      if (keptDirs.has(path.slice(0, Math.max(0, path.lastIndexOf('/')))))
        catalog.deletedFolders.push(path);
    }

    const presentLinks = new Set<LinkNode>();
    const placedLinks = new Set<LinkNode>();
    const movedLinks: StagedPathRename[] = [];
    for (const dir of linkDirs) {
      for (const [name, link] of dir.node.links) {
        const path = joinPath(dir.path, name);
        const carried = dir.origin === undefined ? undefined : joinPath(dir.origin, name);
        const kept = link.origin !== undefined && keptDirs.has(parentOf(link.origin));
        placedLinks.add(link);
        if (kept) presentLinks.add(link);
        if (link.origin !== undefined && link.origin !== path)
          movedLinks.push({ from: link.origin, to: path });
        const unchanged = kept && link.origin === carried && path === carried;
        if (unchanged && this.resolvesAsOriginally(path)) continue;
        const landing = landingOf(this.landingResolution(path));
        if (landing !== undefined)
          addScopePath({ path: landing, link: { path, target: link.target } });
        if (unchanged) continue;
        if (!kept) {
          const resolution = this.resolveLinks(path, 'follow');
          const targetKind =
            resolution.kind === 'resolved'
              ? (this.kindAt(resolution.path) ?? 'unknown')
              : 'unknown';
          createdSymlinks.push({ path, target: link.target, targetKind, hops: resolution.hops });
        } else if (link.origin !== carried) {
          renamedSymlinks.push({ from: link.origin, to: path });
        } else {
          addScopePath({ path });
        }
      }
    }
    const removedLinks: string[] = [];
    for (const [path, link] of this.originalLinks) {
      if (!placedLinks.has(link)) removedLinks.push(path);
      if (!presentLinks.has(link) && keptDirs.has(parentOf(path))) removedSymlinks.push(path);
    }

    const wrote = ranked
      .map((item, index) => ({ ...item, index }))
      .sort(
        (a, b) => a.key - b.key || OP_RANK[a.entry.op] - OP_RANK[b.entry.op] || a.index - b.index,
      )
      .map((item) => item.entry);
    const written = new Set(
      wrote.filter((entry) => entry.op !== 'delete').map((entry) => entry.path),
    );
    const seen = new Set<string>();
    const unchanged = this.noOps.filter((entry) => {
      const key = `${entry.op} ${entry.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return entry.op === 'chmod' || !written.has(entry.path);
    });
    return {
      wrote,
      unchanged,
      documents,
      files,
      catalog: {
        ...catalog,
        ...(removedSymlinks.length === 0 ? {} : { removedSymlinks }),
        ...(renamedSymlinks.length === 0 ? {} : { renamedSymlinks }),
        ...(createdSymlinks.length === 0 ? {} : { createdSymlinks }),
      },
      movedDocs,
      movedAssets,
      ...(movedLinks.length === 0 ? {} : { movedLinks }),
      ...(removedLinks.length === 0 ? {} : { removedLinks }),
      ...(symlinkScopePaths.size === 0
        ? {}
        : { symlinkScopePaths: [...symlinkScopePaths.values()] }),
      stagedBytes: this.stagedByteCount,
      assetLinkRewrites: this.assetLinkRewriteCount,
      linkRewriteOnlyDocuments: this.linkRewriteOnlyCount,
    };
  }
}
