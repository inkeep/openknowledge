import { randomUUID } from 'node:crypto';
import {
  applyFastDiff,
  detectFmRegion,
  parseFrontmatterYaml,
  unwrapFrontmatterFences,
} from '@inkeep/openknowledge-core';
import { alignTokens, mergeAligned } from '@inkeep/openknowledge-core/bridge';
import {
  applyDiff,
  applySourceEdits,
  replaceChangedWords,
} from '@inkeep/openknowledge-core/bridge/apply-diff';
import {
  documentSourceBytes,
  documentSourceLimitDetail,
  documentStateLimitDetail,
} from '@inkeep/openknowledge-core/cloud-constants';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { contentAddressedAssetLeaf } from '@inkeep/openknowledge-core/uploads';
import * as Y from 'yjs';
import { walkYTextItems } from '../agent-activity.ts';
import { type RawWriterId, toBroadcasterKey } from '../agent-id.ts';
import type { AgentSessionIdentity, AgentSessionManager } from '../agent-sessions.ts';
import {
  assertBrainMutationAuthority,
  type BrainActionAccess,
  type BrainActionAuthority,
  holdBrainAction,
  withActionRenewal,
} from '../brain-action-authority.ts';
import { documentNameKeys } from '../brain-admission.ts';
import { OnlineFileConflict } from '../brain-operation-error.ts';
import { deriveFragmentFromYtext } from '../bridge-intake.ts';
import { isTextOnlyDoc } from '../cc1-broadcast.ts';
import {
  isContentScopeRefusal,
  isLinkEscape,
  isLinkLoop,
  nestedBrainPathOf,
} from '../content-scope-refusal.ts';
import { isSupportedDocFile } from '../doc-extensions.ts';
import {
  type AdmissionKey,
  type AdmissionOwner,
  type DocumentAdmission,
  DocumentAdmissionRefusedError,
  namespaceAdmissionKey,
} from '../document-admission.ts';
import { cloudflareMessageKind, UnconfirmedSaveError } from '../operation-error-kind.ts';
import { holdsPendingFragmentContent } from '../pending-fragment-content.ts';
import type { SettleReceivedEdits } from '../received-edits.ts';
import { inventsNumber } from '../rewrite-values.ts';
import { getLogger } from '../runtime-logger.ts';
import type { ContentPathAdmission } from '../server-content-policy.ts';
import { getConvergedFragmentWitness } from '../server-observers.ts';
import { type OpenLinkRenameWindow, withLinkRenameWindow } from '../services/link-rename-window.ts';
import type { StoreFileOps } from '../services/store-file-ops.ts';
import {
  type LinkRewriteReport,
  type LinkRewriteStop,
  linksNotRewritten,
} from '../services/store-rename-references.ts';
import { STAGED_DERIVE_ORIGIN, STAGED_SOURCE_ORIGIN } from '../staged-write-origin.ts';
import { foldAssetName, foldCatalogName } from '../storage/asset-naming-policy.ts';
import type { DocId } from '../storage/doc-id.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import { MAX_DOCUMENT_STATE_BYTES } from '../storage/document-size.ts';
import type {
  AgentWriteAttribution,
  CollaborationPersistence,
  CommittedCommand,
  CommittedDocumentVersion,
  DocumentMutationCondition,
  ExecCatalogPlan,
  ExecCatalogRefusal,
  ExecCatalogRequest,
  InsertionAnchor,
  ResidentDocuments,
  StagedDocumentWrite,
  StagedWriteFlash,
  StoredHeadVersion,
  StoredStateReplay,
} from '../storage/providers.ts';
import {
  QUARANTINED_PAGE_DETAIL,
  StagedTargetChangedError,
  StaleStagedWriteError,
  unloadResidents,
  wasRolledBack,
} from '../storage/providers.ts';
import {
  type DiskLinkFinder,
  findSymlinkedPath,
  type SymlinkedPath,
  type SymlinkedPathUse,
  type SymlinkFinder,
  symlinkAdvice,
} from '../symlinked-path-refusal.ts';
import {
  applyTextOnlySource,
  clearStaleFragment,
  stageTextOnlyContentInto,
} from '../text-only-write.ts';
import { captureTransactionUpdate } from '../transaction-update.ts';
import { shareWaitingSpelling } from '../waiting-spelling.ts';
import { wordsWithBlankBefore } from '../words-with-blank-before.ts';
import {
  type BrainConnection,
  type SeenDocument,
  type SeenHeadVersion,
  sessionsOf,
  shownShortOf,
} from './connection-views.ts';
import type {
  StagedCatalog,
  StagedChanges,
  StagedDocument,
  StagedPathRename,
  StagedStoredFile,
  SymlinkScopePath,
} from './crdt-fs.ts';
import { type Refusal, type RefusalCode, refusalOf } from './refusals.ts';

export interface StagedCommitDeps {
  readonly fileOps: Required<
    Pick<StoreFileOps, 'createDocument' | 'createFolder' | 'rename' | 'delete'>
  > &
    Pick<StoreFileOps, 'settleExecCommit' | 'rewriteRenameReferences' | 'tallyRenameReferences'>;
  readonly persistence: Required<
    Pick<CollaborationPersistence, 'commitStagedWrites' | 'replayStoredState'>
  > &
    Pick<CollaborationPersistence, 'unwrittenEmptyPageSeed' | 'linkRenameWindows'>;
  readonly maxDocBytes: number;
  readonly residents: ResidentDocuments;
  readonly shellSessions?: Pick<
    AgentSessionManager,
    'bindStagedWriter' | 'markUncapturedWrite' | 'reserveStagedPublications'
  >;
  readonly connectionPresence?: Pick<
    AgentSessionManager,
    'recordConnectionPresence' | 'linkPresence'
  >;
  readonly agentCreates?: Pick<AgentSessionManager, 'recordAgentCreate'>;
  readonly storeFile?: (file: StagedStoredFile) => Promise<StoredFileOutcome>;
  readonly releaseStoredFiles?: (files: readonly StagedStoredFile[]) => Promise<void>;
  readonly runExecCommit: <T>(
    commit: (plan: ExecCatalogPlan) => Promise<T>,
    request: ExecCatalogRequest,
  ) => Promise<T>;
  readonly admission?: DocumentAdmission;
  readonly settleReceivedEdits?: SettleReceivedEdits;
  readonly findSymlink?: SymlinkFinder;
  readonly findDiskLink?: DiskLinkFinder;
  readonly docsThroughLink?: (linkPath: string) => readonly string[];
  readonly admitContentPath?: ContentPathAdmission;
}

const STAGED_ADMISSION_ATTEMPTS = 3;

export const MAX_EXEC_WRITTEN_FILES = 100;

const CONCURRENT_FILE_STORES = 8;

export type StoredFileOutcome = 'created' | 'exists';

async function storeFiles(
  storeFile: (file: StagedStoredFile) => Promise<StoredFileOutcome>,
  files: readonly StagedStoredFile[],
  created: StagedStoredFile[],
): Promise<void> {
  const sameKey = new Map<string, StagedStoredFile[]>();
  for (const file of files) {
    const key = `${file.assetClass}:${file.sha256}`;
    const group = sameKey.get(key);
    if (group === undefined) sameKey.set(key, [file]);
    else group.push(file);
  }
  const queue = sameKey.values();
  let failure: { readonly error: unknown } | undefined;
  const worker = async () => {
    for (const group of queue) {
      for (const file of group) {
        if (failure !== undefined) return;
        try {
          if ((await storeFile(file)) === 'created') created.push(file);
        } catch (error) {
          failure ??= { error };
          return;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENT_FILE_STORES, sameKey.size) }, worker));
  if (failure !== undefined) throw failure.error;
}

async function releaseFiles(
  releaseStoredFiles: ((files: readonly StagedStoredFile[]) => Promise<void>) | undefined,
  files: readonly StagedStoredFile[],
  session: string | undefined,
): Promise<void> {
  if (releaseStoredFiles === undefined || files.length === 0) return;
  try {
    await releaseStoredFiles(files);
  } catch (error) {
    log.warn(
      {
        event: 'exec.commit.release-failed',
        err: error,
        session,
        storedKeys: files.map((file) => contentAddressedAssetLeaf(file.sha256, file.assetClass)),
      },
      'the command was not applied, and the stored files it uploaded were not queued for deletion, so they stay in the bucket',
    );
  }
}

class StagedAdmissionSetChanged extends Error {}

function stagedAdmissionKeys(
  admission: DocumentAdmission,
  changes: StagedChanges,
  renames: readonly PlannedRename[],
  expectedHeads: StagedCommitRequest['expectedHeads'],
): AdmissionKey[] {
  const { catalog } = changes;
  const documentPaths = [
    ...changes.documents.flatMap((document) => [
      document.path,
      ...(document.documentPath === undefined ? [] : [document.documentPath]),
    ]),
    ...catalog.deletedDocs.map((entry) => entry.path),
    ...renames.flatMap((rename) => [rename.from, rename.to]),
    ...(expectedHeads ?? []).map((head) => head.name),
  ];
  const paths = [
    ...catalog.createdFolders,
    ...catalog.renamedFolders.map((rename) => rename.to),
    ...catalog.deletedAssets,
    ...catalog.createdAssets.flatMap((copy) => [copy.from, copy.to]),
    ...catalog.renamedAssets.flatMap((rename) => [rename.from, rename.to]),
    ...(catalog.removedSymlinks ?? []),
    ...(catalog.renamedSymlinks ?? []).flatMap((rename) => [rename.from, rename.to]),
    ...(catalog.createdSymlinks ?? []).map((created) => created.path),
  ];
  return [
    ...documentPaths.flatMap((name) => documentNameKeys(admission, name)),
    ...admission.keysForSubtrees([
      ...catalog.deletedFolders,
      ...catalog.renamedFolders.map((rename) => rename.from),
    ]),
    ...paths.map(namespaceAdmissionKey),
  ];
}

async function admitStagedCommit(
  admission: DocumentAdmission | undefined,
  keys: () => AdmissionKey[],
  commit: (owner: AdmissionOwner | undefined) => Promise<StagedCommitOutcome>,
  refusalPath: string,
): Promise<StagedCommitOutcome> {
  if (admission === undefined) return commit(undefined);
  for (let attempt = 0; attempt < STAGED_ADMISSION_ATTEMPTS; attempt += 1) {
    let owner: AdmissionOwner;
    try {
      owner = await admission.admit(keys(), 'mutation');
    } catch (error) {
      if (error instanceof DocumentAdmissionRefusedError) {
        log.warn(
          { event: 'exec.commit.admission-refused', reason: error.reason, path: refusalPath },
          'An exec command was refused because a page it changes is held by other work or recovering',
        );
        return {
          kind: 'refused',
          refusal: refusalOf(
            error.reason === 'resident-changed' ? 'brain-changed' : 'document-busy',
            'commit',
            refusalPath,
          ),
        };
      }
      throw error;
    }
    try {
      return await commit(owner);
    } catch (error) {
      if (!(error instanceof StagedAdmissionSetChanged)) throw error;
    } finally {
      await owner.finish();
    }
  }
  return { kind: 'refused', refusal: refusalOf('brain-changed', 'commit', refusalPath) };
}

const log = getLogger('bash:commit-staged');

export function withDerivedFragment(
  live: Y.Doc | undefined,
  update: Uint8Array,
  seed: Uint8Array | undefined,
): Uint8Array {
  const witness = live && getConvergedFragmentWitness(live);
  if (!live || witness === undefined) return update;
  const fork = new Y.Doc();
  try {
    Y.applyUpdate(fork, Y.encodeStateAsUpdate(live));
    if (holdsPendingFragmentContent(fork, witness)) return update;
    shareWaitingSpelling(live, fork);
    const sourceBefore = fork.getText('source').toString();
    Y.applyUpdate(fork, update);
    const derived: Uint8Array[] = [];
    fork.on('update', (bytes: Uint8Array) => derived.push(bytes));
    fork.transact(() => {
      deriveFragmentFromYtext(fork, undefined, undefined, sourceBefore);
    }, STAGED_DERIVE_ORIGIN);
    if (derived.length === 0) return update;
    return Y.mergeUpdates(seed ? [seed, update, ...derived] : [update, ...derived]);
  } finally {
    fork.destroy();
  }
}

export function withClearedStaleFragment(live: Y.Doc, update: Uint8Array): Uint8Array {
  if (live.getXmlFragment('default').length === 0) return update;
  const fork = new Y.Doc();
  try {
    Y.applyUpdate(fork, Y.encodeStateAsUpdate(live));
    const cleared: Uint8Array[] = [];
    fork.on('update', (bytes: Uint8Array) => cleared.push(bytes));
    clearStaleFragment(fork);
    return Y.mergeUpdates([update, ...cleared]);
  } finally {
    fork.destroy();
  }
}

const BASE_REFUSALS = {
  'not-found': 'brain-changed',
  unavailable: 'base-unavailable',
  'version-unreadable': 'base-unreadable',
} as const satisfies Record<
  Exclude<StoredStateReplay, { readonly ok: true }>['reason'],
  RefusalCode
>;

function baseRefusal(
  refusal: Exclude<StoredStateReplay, { readonly ok: true }>,
  path: string,
): Refusal {
  if (refusal.reason === 'version-unreadable' && refusal.cause === 'quarantined')
    return { ...refusalOf('document-too-large', 'commit', path), detail: QUARANTINED_PAGE_DETAIL };
  return refusalOf(BASE_REFUSALS[refusal.reason], 'commit', path);
}

function joinsWord(left: string, right: string): boolean {
  return /[\p{L}\p{M}\p{N}]$/u.test(left) && /^[\p{L}\p{M}\p{N}]/u.test(right);
}

function sharesLine(left: string, right: string): boolean {
  return !/[\r\n]$/.test(left) && !/^[\r\n]/.test(right);
}

function itemText(item: Y.Item | null): string {
  return item?.content instanceof Y.ContentString ? item.content.str : '';
}

function lineBreakFrom(
  item: Y.Item,
  step: 'left' | 'right',
  isBaseText: (item: Y.Item) => boolean,
): Y.ID | undefined {
  for (let at: Y.Item | null = item; at; at = at[step]) {
    const text = isBaseText(at) ? itemText(at) : '';
    const nearest =
      step === 'left'
        ? Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'))
        : text.search(/[\r\n]/);
    if (nearest >= 0) return Y.createID(at.id.client, at.id.clock + nearest);
  }
  return undefined;
}

function insertionAnchor(
  left: Y.Item,
  right: Y.Item,
  isBaseText: (item: Y.Item) => boolean,
): InsertionAnchor {
  const onlySide = (belongs: typeof joinsWord) => {
    const toLeft = belongs(itemText(left), itemText(left.next));
    if (toLeft === belongs(itemText(right.prev), itemText(right))) return undefined;
    return toLeft ? 'before' : 'after';
  };
  const word = onlySide(joinsWord);
  if (word === 'before') return { before: left.lastId };
  if (word === 'after') return { after: right.id };
  const anchor = { before: left.lastId, after: right.id };
  const continues = onlySide(sharesLine);
  if (!continues) return anchor;
  const otherEnd =
    continues === 'before'
      ? lineBreakFrom(left, 'left', isBaseText)
      : lineBreakFrom(right, 'right', isBaseText);
  return { ...anchor, line: { continues, otherEnd } };
}

function insertionAnchors(event: Y.YTextEvent): InsertionAnchor[] {
  const anchors: InsertionAnchor[] = [];
  const isBaseText = (item: Y.Item) => !event.adds(item) && (!item.deleted || event.deletes(item));
  let left: Y.Item | undefined;
  let inserting = false;
  for (const item of walkYTextItems(event.target)) {
    if (event.adds(item)) {
      if (!item.deleted) inserting = true;
      continue;
    }
    if (!isBaseText(item)) continue;
    if (inserting && !item.deleted && !left?.deleted)
      anchors.push(left ? insertionAnchor(left, item, isBaseText) : { after: item.id });
    inserting = false;
    left = item;
  }
  if (inserting && left && !left.deleted) anchors.push({ before: left.lastId });
  return anchors;
}

interface StagedUpdate {
  readonly rewrite: StagedDocumentWrite['rewrite'];
  readonly update: Uint8Array;
  readonly insertionAnchors: readonly InsertionAnchor[];
  readonly heldPage?: StoredHeadVersion;
}

function editedUpdate(
  { path, appends }: StagedDocument,
  text: string,
  editSource: (source: Y.Text, before: string, after: string) => void,
  page: Y.Doc,
): StagedUpdate {
  const source = page.getText('source');
  const base = source.toString();
  const readState = Y.encodeStateVector(page);
  let anchors: InsertionAnchor[] = [];
  source.observe((event) => {
    anchors = insertionAnchors(event);
  });
  const update = captureTransactionUpdate(page, () =>
    page.transact(() => {
      editSource(source, base, text);
      if (isTextOnlyDoc(path)) clearStaleFragment(page);
    }, STAGED_SOURCE_ORIGIN),
  );
  return {
    update,
    insertionAnchors: appends ? [] : anchors,
    rewrite: appends ? undefined : { base, text, readState },
  };
}

const applyWordEdits: typeof applyFastDiff = (source, before, after) =>
  applyDiff(source, before, after, replaceChangedWords);

function joinAdditions(notShown: string[], added: string[]): string | undefined {
  const [above, below] = [notShown.join(''), added.join('')];
  if (notShown.every((word, i) => added[i] === word)) return below;
  if (notShown.at(-1) !== '\n' && added[0] !== '\n') return undefined;
  const [theirs, own] = [above, below].map((text) => text.split('\n'));
  const lines = new Set(theirs.filter((line) => line.trim() !== ''));
  if (!own.some((line) => lines.has(line))) return above + below;
  let found = 0;
  for (const line of own) if (line === theirs[found]) found += 1;
  return found === theirs.length ? below : undefined;
}

const SENTENCE_OR_LINE_END = /(?<=[.!?])(?<!^[^\S\n]*\d+\.)\s+|(?<=[。！？])|\n/mu;

function sentenceCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const part of text.split(SENTENCE_OR_LINE_END)) {
    const sentence = part.trim();
    if (/[\p{L}\p{N}]/u.test(sentence)) counts.set(sentence, (counts.get(sentence) ?? 0) + 1);
  }
  return counts;
}

function repeatsSentence(merged: string, held: string, own: string): boolean {
  const [counts, ...sides] = [merged, held, own].map(sentenceCounts);
  return [...counts].some(
    ([sentence, count]) => count > 1 && sides.every((side) => count > (side.get(sentence) ?? 0)),
  );
}

function hasReadableProperties(text: string): boolean {
  return parseFrontmatterYaml(unwrapFrontmatterFences(detectFmRegion(text).fenced)).map !== null;
}

function keepingTextNotShown(
  { path, text }: StagedDocument,
  shown: Y.Doc,
  page: Y.Doc,
): string | undefined {
  const [known, held] = [shown, page].map((doc) => doc.getText('source').toString());
  const [base, theirs, own] = [known, held, text].map(wordsWithBlankBefore);
  const merged: string[] = [];
  const [unseen, saved] = [theirs, own].map((side) => alignTokens(base, side));
  for (const { ok, conflict } of mergeAligned(theirs, base, own, unseen, saved)) {
    if (conflict && conflict.o.length > 0) return undefined;
    const part = conflict ? joinAdditions(conflict.a, conflict.b) : ok.join('');
    if (part === undefined) return undefined;
    merged.push(part);
  }
  const result = merged.join('');
  if (inventsNumber({ base: known, current: held, text, merged: result }, path)) return undefined;
  if (repeatsSentence(result, held, text)) return undefined;
  const losesProperties =
    !isTextOnlyDoc(path) && hasReadableProperties(held) && !hasReadableProperties(result);
  return losesProperties ? undefined : result;
}

function writersOfWaitingText(shown: Y.Doc, page: Y.Doc): Set<number> {
  const pending = shown.store.pendingStructs;
  const source = page.getText('source');
  const waiting = pending ? Y.decodeUpdateV2(pending.update).structs : [];
  return new Set(
    waiting
      .filter(
        (struct) => struct instanceof Y.Item && Y.getItem(page.store, struct.id).parent === source,
      )
      .map(({ id }) => id.client),
  );
}

function takesOutTextNotShown(
  update: Uint8Array,
  shown: Y.Doc,
  ownWriters: ReadonlySet<number>,
): boolean {
  return [...Y.decodeUpdate(update).ds.clients].some(
    ([client, removed]) =>
      !ownWriters.has(client) &&
      removed.some(({ clock, len }) => clock + len > Y.getState(shown.store, client)),
  );
}

function putsBackTextTakenOut(text: string, shown: Y.Doc, page: Y.Doc): boolean {
  const [known, held] = [shown, page].map((doc) => doc.getText('source').toString());
  const [base, theirs, own] = [known, held, text].map(wordsWithBlankBefore);
  const [unseen, saved] = [theirs, own].map((side) => alignTokens(base, side));
  const keeps = (index: number) =>
    !saved.some(({ baseStart, baseEnd }) => baseStart <= index && index < baseEnd);
  return unseen.some(({ baseStart, baseEnd }) =>
    base
      .slice(baseStart, baseEnd)
      .some((word, offset) => word.trim() !== '' && keeps(baseStart + offset)),
  );
}

export async function stagedUpdate(
  replay: Required<CollaborationPersistence>['replayStoredState'],
  document: StagedDocument,
  maxDocBytes: number,
  connectionId?: string,
  editSource = applyFastDiff,
  ownSessions: readonly string[] = [],
): Promise<StagedUpdate | { readonly refusal: Refusal }> {
  const pathOfPage = document.documentPath ?? document.path;
  const tooLarge = (text: string) => {
    const bytes = documentSourceBytes(text);
    return bytes > maxDocBytes
      ? {
          refusal: {
            ...refusalOf('document-too-large', 'commit', pathOfPage),
            detail: documentSourceLimitDetail(bytes, maxDocBytes),
          },
        }
      : undefined;
  };
  const refused = tooLarge(document.text);
  if (refused) return refused;
  const doc = new Y.Doc();
  const shown = new Y.Doc();
  const page = new Y.Doc();
  try {
    let heldPage: StoredHeadVersion | undefined;
    let ownWriters: ReadonlySet<number> | undefined;
    if (document.documentPath !== undefined) {
      const { epoch, seq, shownThrough } = document.baseVersion;
      let replayed: StoredStateReplay;
      try {
        replayed = await replay(document.documentPath, doc, document.baseVersion);
        if (replayed.ok && shownThrough !== undefined) {
          heldPage = { epoch, seq };
          const replayedShown = await replay(
            document.documentPath,
            shown,
            { epoch, seq: shownThrough },
            { sessions: ownSessions, through: seq },
          );
          if (!replayedShown.ok) return { refusal: baseRefusal(replayedShown, pathOfPage) };
          ownWriters = writersOfWaitingText(shown, doc);
        }
      } catch (error) {
        log.warn(
          {
            err: error,
            connectionId,
            documentPath: document.documentPath,
            baseVersion: document.baseVersion,
            op: 'commit',
            path: document.path,
          },
          'exec could not read the store',
        );
        return { refusal: refusalOf('read-failed', 'commit', pathOfPage) };
      }
      if (!replayed.ok) return { refusal: baseRefusal(replayed, pathOfPage) };
      if (
        replayed.version.epoch !== document.baseVersion.epoch ||
        replayed.version.seq !== document.baseVersion.seq
      )
        return { refusal: refusalOf('brain-changed', 'commit', pathOfPage) };
    }
    if (ownWriters) Y.applyUpdate(page, Y.encodeStateAsUpdate(doc));
    const staged = editedUpdate(
      document,
      document.text,
      isTextOnlyDoc(document.path) ? applyTextOnlySource : editSource,
      doc,
    );
    if (Y.encodeStateAsUpdate(doc).byteLength > MAX_DOCUMENT_STATE_BYTES)
      return {
        refusal: {
          ...refusalOf('document-too-large', 'commit', pathOfPage),
          detail: documentStateLimitDetail(MAX_DOCUMENT_STATE_BYTES),
        },
      };
    if (
      !ownWriters ||
      !(
        takesOutTextNotShown(staged.update, shown, ownWriters) ||
        putsBackTextTakenOut(document.text, shown, page)
      )
    )
      return { ...staged, heldPage };
    const text = ownWriters.size === 0 ? keepingTextNotShown(document, shown, page) : undefined;
    if (text === undefined) return { refusal: refusalOf('brain-changed', 'commit', pathOfPage) };
    const wasBlank = !page.getText('source').toString().trim();
    if (wasBlank && !text.trim() && document.text.trim())
      return { refusal: refusalOf('overwrite-unread', 'commit', pathOfPage) };
    return tooLarge(text) ?? editedUpdate(document, text, applyWordEdits, page);
  } finally {
    doc.destroy();
    shown.destroy();
    page.destroy();
  }
}

export interface StagedCommitRequest {
  readonly changes: StagedChanges;
  readonly documentCondition?: DocumentMutationCondition;
  readonly deletes?: 'trash' | 'none';
  readonly trashedFolderNames?: ExecCatalogRequest['trashedFolderNames'];
  readonly actionAccess?: BrainActionAccess;
  readonly onAuthorizedWrite?: () => void;
  readonly flash?: StagedWriteFlash;
  readonly writerIdentity?: AgentSessionIdentity;
  readonly suppliedWriterId?: RawWriterId;
  readonly publishedPages?: readonly string[];
  readonly keepaliveId?: string;
  readonly attribution: AgentWriteAttribution;
  readonly command: string;
  readonly enforceStorageQuota?: true;
  readonly limitWrittenFiles?: true;
  readonly stdinDigest?: string;
  readonly connection?: BrainConnection;
  readonly reads?: readonly SeenDocument[];
  readonly base?: ReadonlyMap<string, SeenHeadVersion>;
  readonly duplicateSince?: number;
  readonly expectedHeads?: readonly {
    readonly name: DocumentPath;
    readonly version: { readonly epoch: string; readonly seq: number };
  }[];
  readonly expectedFolders?: readonly {
    readonly path: string;
    readonly files: readonly string[];
  }[];
}

export interface ShownCommit extends CommittedDocumentVersion {
  readonly version: SeenHeadVersion;
}

export type StagedCommitOutcome =
  | {
      readonly kind: 'committed';
      readonly committed: readonly ShownCommit[];
      readonly docIds: Extract<ExecCatalogPlan, { ok: true }>['docIds'];
      readonly createdPaths: Extract<ExecCatalogPlan, { ok: true }>['createdPaths'];
      readonly links?: LinkRewriteReport;
    }
  | { readonly kind: 'duplicate'; readonly duplicateOf: CommittedCommand }
  | { readonly kind: 'refused'; readonly refusal: Refusal };

interface PlannedRename {
  readonly from: DocumentPath;
  readonly to: DocumentPath;
  readonly expectedId?: DocId;
}

function parkedBeside(path: DocumentPath): DocumentPath {
  const slash = path.lastIndexOf('/');
  return storedDocumentPath(`${path.slice(0, slash + 1)}${randomUUID()}.${path.slice(slash + 1)}`);
}

interface RenameSlots<Path extends string> {
  readonly slotOf: (path: Path) => string;
  readonly parkedPath: (path: Path) => Path;
}

function orderRenames<
  Path extends string,
  Rename extends { readonly from: Path; readonly to: Path },
>(renames: Iterable<Rename>, { slotOf, parkedPath }: RenameSlots<Path>): Rename[] {
  const pending = new Map<string, Rename>();
  for (const rename of renames) pending.set(slotOf(rename.from), rename);
  const staged = [...pending];
  const waitingFor = new Map<string, string[]>();
  const waitFor = (target: string, slot: string) => {
    const waiting = waitingFor.get(target);
    if (waiting === undefined) waitingFor.set(target, [slot]);
    else waiting.push(slot);
  };
  const ordered: Rename[] = [];
  const release = (freed: string) => {
    const ready = [freed];
    for (let slot = ready.pop(); slot !== undefined; slot = ready.pop()) {
      const rename = pending.get(slot);
      if (rename !== undefined) {
        ordered.push(rename);
        pending.delete(slot);
      }
      ready.push(...(waitingFor.get(slot) ?? []));
      waitingFor.delete(slot);
    }
  };
  for (const [slot, rename] of staged) {
    const target = slotOf(rename.to);
    if (target !== slot && pending.has(target)) waitFor(target, slot);
    else release(slot);
  }
  for (const [slot, rename] of staged) {
    if (!pending.delete(slot)) continue;
    const parked = parkedPath(rename.from);
    ordered.push({ ...rename, to: parked });
    pending.set(slotOf(parked), { ...rename, from: parked });
    waitFor(slotOf(rename.to), slotOf(parked));
    release(slot);
  }
  return ordered;
}

function planRenames(renames: StagedCatalog['renamedDocs']): PlannedRename[] {
  return orderRenames<DocumentPath, PlannedRename>(
    renames.map(({ from, to, expectedId }) => ({
      from,
      to,
      ...(expectedId === undefined ? {} : { expectedId }),
    })),
    { slotOf: (path) => path, parkedPath: parkedBeside },
  );
}

function assetSlotKey(path: string): string {
  const slash = path.lastIndexOf('/');
  return `${path.slice(0, slash + 1)}${foldAssetName(path.slice(slash + 1))}`;
}

function parkedAssetPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return `${path.slice(0, slash + 1)}${randomUUID()}-${path.slice(slash + 1)}`;
}

function planAssetRenames(renames: StagedCatalog['renamedAssets']): StagedPathRename[] {
  return orderRenames<string, StagedPathRename>(renames, {
    slotOf: assetSlotKey,
    parkedPath: parkedAssetPath,
  });
}

const PLAN_REFUSALS = {
  'not-found': 'brain-changed',
  duplicate: 'name-collision',
  'name-collision': 'name-collision',
  'reserved-name': 'reserved-path',
  'invalid-name': 'invalid-name',
  'asset-uploading': 'asset-uploading',
  'page-extension': 'page-extension',
  'symlink-unsupported': 'symlink-unsupported',
} as const satisfies Record<ExecCatalogRefusal, RefusalCode>;

function planRefusal(plan: Extract<ExecCatalogPlan, { ok: false }>): StagedCommitOutcome {
  const path = plan.subject;
  if (plan.reason === 'storage-quota-exceeded') {
    const { limitBytes, usedBytes, requestedBytes } = plan;
    return refused({
      ...refusalOf('storage-quota-exceeded', 'commit', path),
      storage: { limitBytes, usedBytes, requestedBytes },
    });
  }
  if (plan.reason === 'case-clash')
    return {
      kind: 'refused',
      refusal: { ...refusalOf('case-clash', 'commit', path), detail: plan.clashesWith },
    };
  return { kind: 'refused', refusal: refusalOf(PLAN_REFUSALS[plan.reason], 'commit', path) };
}

function storedContent(file: StagedStoredFile) {
  return {
    sha256: file.sha256,
    ext: file.assetClass,
    byteLength: file.bytes.byteLength,
    contentType: file.contentType,
  };
}

function refused(refusal: Refusal): StagedCommitOutcome {
  return { kind: 'refused', refusal };
}

function pageBecomesTextOnly(from: DocumentPath, to: DocumentPath): boolean {
  return !isTextOnlyDoc(from) && isTextOnlyDoc(to);
}

function residentsByOrigin(
  residents: ResidentDocuments,
  documents: StagedChanges['documents'],
): ResidentDocuments {
  const origins = new Map<DocumentPath, DocumentPath | undefined>(
    documents.map(({ path, documentPath: origin }) => [
      path,
      origin !== undefined && !pageBecomesTextOnly(origin, path) ? origin : undefined,
    ]),
  );
  const originOf = (name: DocumentPath) => (origins.has(name) ? origins.get(name) : name);
  return {
    open: async (name) => {
      const origin = originOf(name);
      return origin === undefined ? undefined : residents.open(origin);
    },
    unload: async (name, ...exact) => {
      const origin = originOf(name);
      if (origin !== undefined) await residents.unload(origin, ...exact);
    },
  };
}

function symlinkDestinations(catalog: StagedCatalog): string[] {
  return [
    ...(catalog.createdSymlinks ?? []).map(({ path }) => path),
    ...(catalog.renamedSymlinks ?? []).map(({ to }) => to),
  ];
}

function catalogDepartingSymlinks(catalog: StagedCatalog): string[] {
  return [
    ...(catalog.removedSymlinks ?? []),
    ...(catalog.renamedSymlinks ?? []).map(({ from }) => from),
  ];
}

function diskEntryAt(findDiskLink: DiskLinkFinder | undefined, path: string): string | undefined {
  const link = findDiskLink?.(path);
  return link?.path === path ? link.entry : undefined;
}

function soleDiskEntryAt(
  findDiskLink: DiskLinkFinder | undefined,
  path: string,
): string | undefined {
  const link = findDiskLink?.(path);
  return link?.path === path && !link.hardLinked ? link.entry : undefined;
}

function allDepartingLinks({ removedLinks = [], movedLinks = [] }: StagedChanges): string[] {
  return [...removedLinks, ...movedLinks.map(({ from }) => from)];
}

function vacatedDiskEntries(
  findDiskLink: DiskLinkFinder | undefined,
  changes: StagedChanges,
): Set<string> {
  const surviving = [
    ...(changes.catalog.createdSymlinks ?? []).map(({ path }) => path),
    ...(changes.movedLinks ?? []).map(({ to }) => to),
  ];
  const survivingNames = new Set(surviving.map(foldCatalogName));
  const kept = new Set(surviving.flatMap((path) => diskEntryAt(findDiskLink, path) ?? []));
  return new Set(
    allDepartingLinks(changes).flatMap((path) => {
      if (survivingNames.has(foldCatalogName(path))) return [];
      const entry = soleDiskEntryAt(findDiskLink, path);
      return entry === undefined || kept.has(entry) ? [] : [entry];
    }),
  );
}

function symlinkedDestination(
  { findSymlink, findDiskLink }: Pick<StagedCommitDeps, 'findSymlink' | 'findDiskLink'>,
  changes: StagedChanges,
): Refusal | undefined {
  const { documents, files, catalog, movedDocs, movedAssets } = changes;
  const edited = findSymlinkedPath(findSymlink, [
    ...documents.flatMap((document) =>
      document.documentPath === undefined ? [document.path] : [],
    ),
    ...files.map(({ path }) => path),
  ]);
  if (edited !== undefined) return symlinkRefusal(edited, 'edit');
  const departingPaths = new Set(allDepartingLinks(changes));
  const departingEntries = new Set(
    [...departingPaths].flatMap((path) => soleDiskEntryAt(findDiskLink, path) ?? []),
  );
  const departs = (link: string, entry?: string) => {
    if (departingPaths.has(link)) return true;
    const resolved = entry ?? diskEntryAt(findDiskLink, link);
    return resolved !== undefined && departingEntries.has(resolved);
  };
  const keptLink = (path: string) => {
    const onDisk = findDiskLink?.(path);
    if (onDisk !== undefined && !departs(onDisk.path, onDisk.entry)) return onDisk.path;
    const link = findSymlink?.(path);
    return link === undefined || departs(link) ? undefined : link;
  };
  const destination = findSymlinkedPath(keptLink, [
    ...catalog.createdFolders,
    ...catalog.renamedFolders.map(({ to }) => to),
    ...catalog.renamedDocs.map(({ to }) => to),
    ...movedDocs.map(({ to }) => to),
    ...catalog.renamedAssets.map(({ to }) => to),
    ...catalog.createdAssets.map(({ to }) => to),
    ...movedAssets.map(({ to }) => to),
    ...symlinkDestinations(catalog),
  ]);
  return destination === undefined ? undefined : symlinkRefusal(destination, 'destination');
}

function pathOutsideScope(
  { admitContentPath, findDiskLink }: Pick<StagedCommitDeps, 'admitContentPath' | 'findDiskLink'>,
  changes: StagedChanges,
): Refusal | undefined {
  if (admitContentPath === undefined) return undefined;
  const { documents, files, catalog, movedDocs, movedAssets, symlinkScopePaths = [] } = changes;
  const vacated = vacatedDiskEntries(findDiskLink, changes);
  const targets = symlinkScopePaths.filter(({ path }) => {
    const link = findDiskLink?.(path);
    return link === undefined || !vacated.has(link.entry);
  });
  const entries = [
    ...documents.map(({ path }) => path),
    ...files.map(({ path }) => path),
    ...catalog.createdFolders,
    ...catalog.deletedDocs.map(({ path }) => path),
    ...catalog.renamedDocs.flatMap(({ from, to }) => [from, to]),
    ...movedDocs.flatMap(({ from, to }) => [from, to]),
    ...catalog.renamedFolders.map(({ to }) => to),
    ...catalog.renamedAssets.flatMap(({ from, to }) => [from, to]),
    ...catalog.createdAssets.map(({ to }) => to),
    ...catalog.deletedAssets,
    ...movedAssets.flatMap(({ from, to }) => [from, to]),
  ];
  const sources = [...catalogDepartingSymlinks(catalog), ...symlinkDestinations(catalog)];
  const subtrees = [...catalog.deletedFolders, ...catalog.renamedFolders.map(({ from }) => from)];
  const checks: readonly ScopeCheck[] = [
    ...entries.map((path) => ({ path, extent: 'entry' as const })),
    ...sources.map((path) => ({ path, extent: 'source' as const })),
    ...targets.map((scope) => ({ ...scope, extent: 'target' as const })),
    ...subtrees.map((path) => ({ path, extent: 'subtree' as const })),
  ];
  for (const { path, extent, link } of checks) {
    try {
      admitContentPath(path, extent);
    } catch (error) {
      const refusal = scopeRefusal(error, path);
      return link === undefined
        ? refusal
        : { ...refusal, path: link.path, linkTarget: link.target };
    }
  }
  return undefined;
}

interface ScopeCheck extends SymlinkScopePath {
  readonly extent: Parameters<ContentPathAdmission>[1];
}

function onlineFileRefusal(error: OnlineFileConflict): Refusal {
  return { ...refusalOf('name-collision', 'commit', error.path), detail: error.detail };
}

function scopeRefusal(error: unknown, path: string): Refusal {
  if (error instanceof OnlineFileConflict) return onlineFileRefusal(error);
  if (isLinkLoop(error)) return refusalOf('symlink-loop', 'write', path);
  if (isLinkEscape(error)) return refusalOf('outside-brain', 'write', path);
  if (!isContentScopeRefusal(error)) throw error;
  const nestedBrain = nestedBrainPathOf(error);
  return {
    ...refusalOf('outside-brain', 'write', path),
    ...(nestedBrain === undefined ? {} : { detail: nestedBrain }),
  };
}

function symlinkRefusal(found: SymlinkedPath, use: SymlinkedPathUse): Refusal {
  return {
    ...refusalOf('symlink-unsupported', 'write', found.link),
    detail: symlinkAdvice(found, use),
  };
}

export function stagesWrites(changes: StagedChanges): boolean {
  const { catalog, documents, files } = changes;
  return (
    documents.length > 0 ||
    files.length > 0 ||
    Object.values(catalog).some((entries) => entries.length > 0)
  );
}

export type SerializeStagedCommit = (
  commit: () => Promise<StagedCommitOutcome>,
) => Promise<StagedCommitOutcome>;

export async function commitStagedChanges(
  deps: StagedCommitDeps,
  request: StagedCommitRequest,
  serialize: SerializeStagedCommit = (commit) => commit(),
): Promise<StagedCommitOutcome> {
  const { changes, attribution } = request;
  const { files } = changes;
  const mutating = stagesWrites(changes);
  const authority = mutating ? await holdBrainAction(request.actionAccess) : undefined;
  if (mutating) assertBrainMutationAuthority(authority);
  const refusedBeforeStoring = stagedRefusal(deps, request);
  if (refusedBeforeStoring !== undefined) return refusedBeforeStoring;
  const { storeFile } = deps;
  if (files.length > 0 && !storeFile)
    throw new Error('exec staged files on a store that keeps no file bytes');
  const storedHere: StagedStoredFile[] = [];
  let committed = false;
  try {
    if (storeFile) await storeFiles(storeFile, files, storedHere);
    const result = await serialize(() => commitStoredChanges(deps, request, authority));
    committed = result.kind === 'committed';
    return result;
  } finally {
    if (!committed) await releaseFiles(deps.releaseStoredFiles, storedHere, attribution.session);
  }
}

function stagedRefusal(
  deps: StagedCommitDeps,
  request: StagedCommitRequest,
): StagedCommitOutcome | undefined {
  const { changes } = request;
  const symlinked = symlinkedDestination(deps, changes);
  if (symlinked !== undefined) return { kind: 'refused', refusal: symlinked };
  const outside = pathOutsideScope(deps, changes);
  if (outside !== undefined) return { kind: 'refused', refusal: outside };
  if (request.limitWrittenFiles === true) {
    const { documents, files } = changes;
    const rewrittenOnly = Math.min(changes.linkRewriteOnlyDocuments ?? 0, documents.length);
    const written = documents.length - rewrittenOnly + files.length;
    if (written > MAX_EXEC_WRITTEN_FILES)
      return {
        kind: 'refused',
        refusal: { ...refusalOf('too-many-files', 'commit', ''), detail: String(written) },
      };
  }
  return undefined;
}

async function commitStoredChanges(
  deps: StagedCommitDeps,
  request: StagedCommitRequest,
  authority: BrainActionAuthority | undefined,
): Promise<StagedCommitOutcome> {
  const { persistence, fileOps } = deps;
  const { changes, attribution, command } = request;
  const { catalog, documents, files } = changes;
  const mutating = stagesWrites(changes);
  const refusedInTurn = stagedRefusal(deps, request);
  if (refusedInTurn !== undefined) return refusedInTurn;
  const residents = residentsByOrigin(deps.residents, documents);
  const createdDocuments = documents.filter((document) => document.documentPath === undefined);
  const created = createdDocuments.map((document) => document.path);
  const renames = planRenames(catalog.renamedDocs);
  const movedHeads = [
    ...catalog.renamedDocs.map(({ from, expectedVersion }) => ({ name: from, expectedVersion })),
    ...catalog.deletedDocs.map(({ path, expectedVersion }) => ({ name: path, expectedVersion })),
  ].flatMap(({ name, expectedVersion }) =>
    expectedVersion ? [{ name, version: expectedVersion }] : [],
  );
  const expectedHeads = movedHeads.length
    ? [...(request.expectedHeads ?? []), ...movedHeads]
    : request.expectedHeads;
  const moves = [
    ...changes.movedDocs.map(({ from, to }) => ({ from, to })),
    ...(catalog.renamedSymlinks ?? []).flatMap(({ from, to }) =>
      (deps.docsThroughLink?.(from) ?? []).map((rest) => ({
        from: storedDocumentPath(`${from}/${rest}`),
        to: storedDocumentPath(`${to}/${rest}`),
      })),
    ),
  ];
  const renamedAssets = () =>
    changes.movedAssets.map(({ from, to }) => ({ fromPath: from, toPath: to }));
  const renamedFolders = () =>
    catalog.renamedFolders.map(({ from, to }) => ({ fromFolder: from, toFolder: to }));
  const relink = moves.length > 0 || catalog.renamedFolders.length > 0;
  let notRewritten: LinkRewriteStop | undefined;
  if (relink) {
    try {
      notRewritten = await fileOps.tallyRenameReferences?.(
        moves,
        renamedAssets(),
        renamedFolders(),
      );
    } catch (error) {
      if (error instanceof LinkCandidatesOverCapError && error.retryable)
        return {
          kind: 'refused',
          refusal: refusalOf('links-not-ready', 'rename', changes.movedDocs[0]?.from ?? ''),
        };
      throw error;
    }
  }
  const catalogRequest = {
    origin: 'exec' as const,
    ...(request.enforceStorageQuota === true ? { enforceStorageQuota: true as const } : {}),
    ...(request.deletes === undefined ? {} : { deletes: request.deletes }),
    trashedFolderNames: request.trashedFolderNames,
    expectedFolders: request.expectedFolders,
    deletedDocs: catalog.deletedDocs.map((entry) => entry.path),
    expectedDeletedIds: new Map(
      catalog.deletedDocs.flatMap(({ path, expectedId }) =>
        expectedId === undefined ? [] : [[path, expectedId] as const],
      ),
    ),
    writtenDocs: documents.flatMap((document) =>
      document.documentPath === undefined
        ? []
        : [
            {
              name: document.documentPath,
              epoch: document.baseVersion.epoch,
              ...(document.expectedId && { expectedId: document.expectedId }),
            },
          ],
    ),
    deletedFolders: catalog.deletedFolders,
    renamedDocs: renames.map((rename) => ({
      from: rename.from,
      to: rename.to,
      ...(request.documentCondition && { assertContent: request.documentCondition.assertContent }),
      ...(rename.expectedId === undefined ? {} : { expectedId: rename.expectedId }),
    })),
    createdFolders: catalog.createdFolders,
    createdDocs: created,
    createdAssets: catalog.createdAssets,
    importedAssets: files.flatMap((file) =>
      file.replaces
        ? []
        : [
            {
              path: file.path,
              ...storedContent(file),
              ...(file.replacesDocument === undefined
                ? {}
                : { replacesDocument: file.replacesDocument }),
            },
          ],
    ),
    replacedAssets: files.flatMap((file) =>
      file.replaces
        ? [
            {
              path: file.replaces.path,
              expectedSha256: file.replaces.sha256,
              ...storedContent(file),
            },
          ]
        : [],
    ),
    renamedAssets: planAssetRenames(catalog.renamedAssets),
    assetLinkRewrites: changes.assetLinkRewrites,
    deletedAssets: catalog.deletedAssets,
    renamedFolders: catalog.renamedFolders,
    removedSymlinks: catalog.removedSymlinks,
    renamedSymlinks: catalog.renamedSymlinks,
    createdSymlinks: catalog.createdSymlinks,
    attribution: {
      actor: attribution.actor,
      session: attribution.session,
      summary: attribution.summary,
      onBehalfOf: attribution.onBehalfOf ?? null,
      ...(attribution.writer === undefined ? {} : { writer: attribution.writer }),
    },
  };
  const writer =
    deps.shellSessions && request.connection?.id === attribution.session
      ? {
          sessions: deps.shellSessions,
          id: toBroadcasterKey(attribution.session),
          paths: new Set(
            changes.wrote
              .filter((entry) => entry.op === 'update' && entry.kind !== 'asset')
              .map(({ path }) => path),
          ),
        }
      : undefined;
  const preparedWrites: {
    documentName: DocumentPath;
    document: StagedDocument;
    staged: StagedUpdate;
    writerEpoch: string | undefined;
  }[] = [];
  let encodedBytes = 0;
  if (deps.settleReceivedEdits && (changes.movedDocs.length || catalog.deletedDocs.length)) {
    const departing = new Set([
      ...changes.movedDocs.map(({ from }) => from),
      ...catalogRequest.deletedDocs,
    ]);
    for (const { name } of catalogRequest.writtenDocs) departing.delete(name);
    await Promise.all([...departing].map(deps.settleReceivedEdits));
  }
  for (const document of documents) {
    if (document.documentPath !== undefined)
      await deps.settleReceivedEdits?.(document.documentPath);
    const documentName = document.path;
    const writerEpoch =
      writer?.paths.has(documentName) === true &&
      document.documentPath === documentName &&
      isSupportedDocFile(documentName)
        ? document.baseVersion.epoch
        : undefined;
    const staged = await stagedUpdate(
      (name, into, at, laterWritesOf) =>
        persistence.replayStoredState(name, into, at, laterWritesOf),
      document,
      deps.maxDocBytes,
      request.connection?.id,
      writerEpoch === undefined ? applyFastDiff : applySourceEdits,
      request.connection && sessionsOf(request.connection),
    );
    if ('refusal' in staged) return refused(staged.refusal);
    encodedBytes += staged.update.byteLength;
    if (encodedBytes > MAX_DOCUMENT_STATE_BYTES)
      return refused(refusalOf('staged-too-large', 'commit', document.path));
    preparedWrites.push({ documentName, document, staged, writerEpoch });
  }
  const admission = deps.admission;
  const admissionKeys = () =>
    admission === undefined ? [] : stagedAdmissionKeys(admission, changes, renames, expectedHeads);
  const firstPath =
    catalog.deletedDocs[0]?.path ?? catalog.renamedDocs[0]?.from ?? documents[0]?.path ?? '';
  let saveBegan = false;
  const commitAdmitted = (owner: AdmissionOwner | undefined) =>
    deps.runExecCommit(async (plan): Promise<StagedCommitOutcome> => {
      if (owner && !admissionKeys().every((key) => owner.covers(key)))
        throw new StagedAdmissionSetChanged();
      if (!plan.ok) return planRefusal(plan);
      const storedPath = (path: DocumentPath) => plan.createdPaths.get(path) ?? path;

      const writes: StagedDocumentWrite[] = [];
      for (const { documentName: stagedPath, document, staged, writerEpoch } of preparedWrites) {
        const { update, insertionAnchors } = staged;
        const documentName = storedPath(stagedPath);
        const { documentPath, baseVersion } = document;
        const residentWriter =
          writerEpoch === undefined
            ? undefined
            : writer?.sessions.bindStagedWriter(
                documentName,
                writerEpoch,
                writer.id,
                request.writerIdentity,
              );
        if (residentWriter) {
          writes.push({
            documentName,
            baseVersion,
            ...staged,
            flash: request.flash,
            residentWriter,
          });
          continue;
        }
        const live = await residents.open(stagedPath);
        writes.push({
          documentName,
          baseVersion,
          insertionAnchors,
          rewrite: staged.rewrite,
          update:
            live && isTextOnlyDoc(document.path)
              ? withClearedStaleFragment(live, update)
              : withDerivedFragment(
                  live,
                  update,
                  documentPath === undefined
                    ? undefined
                    : persistence.unwrittenEmptyPageSeed?.(documentPath),
                ),
          ...(request.flash === undefined ? {} : { flash: request.flash }),
        });
      }
      const written = new Set(writes.map((write) => write.documentName));
      for (const rename of catalog.renamedDocs) {
        const documentName = rename.to;
        if (written.has(documentName) || !pageBecomesTextOnly(rename.from, rename.to)) continue;
        const staged = new Y.Doc();
        try {
          let replayed: StoredStateReplay;
          try {
            replayed = await persistence.replayStoredState(rename.from, staged);
          } catch (error) {
            log.warn(
              {
                err: error,
                connectionId: request.connection?.id,
                documentPath: rename.from,
                op: 'commit',
                path: rename.to,
              },
              'exec could not read the store',
            );
            return refused(refusalOf('read-failed', 'commit', rename.to));
          }
          if (!replayed.ok) return refused(baseRefusal(replayed, rename.to));
          const source = staged.getText('source').toString();
          writes.push({ documentName, update: stageTextOnlyContentInto(staged, source) });
        } finally {
          staged.destroy();
        }
      }
      if (request.documentCondition) await request.documentCondition.assertCurrent();
      authority?.assertCurrent();
      if (mutating && request.flash !== undefined && changes.documents.length > 0) {
        if (writer !== undefined)
          deps.connectionPresence?.linkPresence(request.flash.agentId, writer.id);
        if (request.keepaliveId !== undefined)
          deps.connectionPresence?.recordConnectionPresence(
            request.keepaliveId,
            request.flash.agentId,
          );
      }
      if (mutating) request.onAuthorizedWrite?.();
      saveBegan = mutating;
      let reachedCommit = false;
      let outcome: Awaited<ReturnType<typeof persistence.commitStagedWrites>>;
      try {
        outcome = await persistence.commitStagedWrites({
          writes,
          authority,
          attribution,
          command,
          stdinDigest: request.stdinDigest,
          residentDocument: residents.open,
          ...(writer === undefined
            ? {}
            : {
                onUncaptured: (name, document) => {
                  if (writer.paths.has(name))
                    writer.sessions.markUncapturedWrite(name, writer.id, document);
                },
                reserveResidentWriters: (residentWriters) =>
                  writer.sessions.reserveStagedPublications(
                    residentWriters.map(({ documentName }) => documentName),
                    writer.id,
                    request.keepaliveId,
                    request.flash?.agentId,
                  ),
              }),
          duplicateSince: request.duplicateSince,
          expectedHeads,
          catalog: mutating
            ? {
                sql: (conn) => plan.sql(conn as never),
                complete: () => {
                  reachedCommit = true;
                },
                lineage: plan.docIds,
              }
            : undefined,
          ...(catalog.renamedAssets.length === 0
            ? {}
            : {
                linkRewrite: {
                  rewritten: documents.map((document) => ({
                    documentName: storedPath(document.path),
                    markdown: document.text,
                    baseVersion: document.baseVersion,
                  })),
                },
              }),
        });
      } catch (error) {
        if (error instanceof OnlineFileConflict) return refused(onlineFileRefusal(error));
        if (error instanceof StaleStagedWriteError && movedHeads[0]) {
          const path = error.documentName ?? (movedHeads.length === 1 ? movedHeads[0].name : '.');
          return refused(refusalOf('brain-changed', 'commit', path));
        }
        const changed =
          error instanceof StagedTargetChangedError
            ? preparedWrites.find((write) => storedPath(write.documentName) === error.documentName)
            : undefined;
        if (changed === undefined)
          throw reachedCommit && !wasRolledBack(error)
            ? new UnconfirmedSaveError({ cause: error })
            : error;
        return {
          kind: 'refused' as const,
          refusal: refusalOf(
            'brain-changed',
            'commit',
            changed.document.documentPath ?? changed.document.path,
          ),
        };
      }
      if (outcome.kind === 'duplicate') return outcome;
      const { agentCreates } = deps;
      const { suppliedWriterId } = request;
      if (agentCreates !== undefined && suppliedWriterId !== undefined) {
        const createdPages = new Set<string>([
          ...createdDocuments
            .filter((document) => document.text !== '')
            .map((document) => storedPath(document.path)),
          ...(request.publishedPages ?? []),
        ]);
        for (const [name, { id }] of plan.docIds)
          if (createdPages.has(name)) agentCreates.recordAgentCreate(id, suppliedWriterId);
      }

      const { connection, base } = request;
      const preparedAs = new Map(
        preparedWrites.map((write) => [storedPath(write.documentName), write]),
      );
      const read = new Map(
        request.reads?.map(({ documentPath, version }) => [documentPath, version]),
      );
      const movedFrom = new Map(request.changes.movedDocs.map(({ from, to }) => [to, from]));
      const committed = outcome.committed.map((entry) => {
        const { documentName, version } = entry;
        const write = preparedAs.get(documentName);
        const origin = write?.document.documentPath ?? movedFrom.get(documentName);
        const before = { epoch: version.epoch, seq: version.seq - 1 };
        const alsoShown = origin && [
          base?.get(origin),
          read.get(origin),
          write?.staged.heldPage,
          write?.document.shownWhole ? write.document.baseVersion : undefined,
        ];
        const shown = origin && shownShortOf(connection, origin, before, alsoShown);
        return { ...entry, version: { ...version, ...shown } };
      });
      connection?.views.remember(
        connection.id,
        committed.map(({ documentName, version }) => ({ documentPath: documentName, version })),
      );
      await afterCommit(async () => {
        const settlement = plan.settle();
        await plan.repair?.();
        await fileOps.settleExecCommit?.({
          deleted: [...settlement.deletedDocs, ...settlement.removedDocs],
          renamed: [...renames, ...settlement.movedDocs].map(({ from, to }) => {
            const moved = plan.docIds.get(to);
            return moved === undefined
              ? { from, to }
              : { from, to, id: moved.id, epoch: moved.epoch };
          }),
          created: created.map(storedPath),
          changedFolders: [
            ...catalog.createdFolders,
            ...catalog.deletedFolders,
            ...catalog.renamedFolders.flatMap((rename) => [rename.from, rename.to]),
          ],
          changedAssets: [
            ...catalog.renamedAssets.flatMap((rename) => [rename.from, rename.to]),
            ...catalog.createdAssets.map((copy) => copy.to),
            ...files.map((file) => file.path),
            ...catalog.deletedAssets,
          ],
          changedSymlinks: [
            ...(catalog.removedSymlinks ?? []),
            ...(catalog.renamedSymlinks ?? []).flatMap((rename) => [rename.from, rename.to]),
            ...(catalog.createdSymlinks ?? []).map((created) => created.path),
          ],
          written: outcome.committed.map((entry) => entry.documentName),
        });
        await unloadResidents(residents, outcome.unsettled);
      });
      return {
        kind: 'committed',
        committed,
        docIds: plan.docIds,
        createdPaths: plan.createdPaths,
      };
    }, catalogRequest);
  const commitAndRelink = async (
    window: OpenLinkRenameWindow | undefined,
  ): Promise<StagedCommitOutcome> => {
    const result = await admitStagedCommit(admission, admissionKeys, commitAdmitted, firstPath);
    if (result.kind !== 'committed' || !relink || !fileOps.rewriteRenameReferences) return result;
    if (notRewritten !== undefined) return { ...result, links: linksNotRewritten(notRewritten) };
    const links = await fileOps.rewriteRenameReferences(
      moves,
      renamedAssets(),
      renamedFolders(),
      attribution,
      new Set(documents.map((document) => document.path)),
      authority,
      writer &&
        ((name, document) => writer.sessions.markUncapturedWrite(name, writer.id, document)),
      window?.extend,
    );
    return { ...result, links };
  };
  return withActionRenewal(authority, () => {
    saveBegan = false;
    return withLinkRenameWindow(
      relink && notRewritten === undefined ? persistence.linkRenameWindows : undefined,
      commitAndRelink,
    ).catch((error: unknown) => {
      throw saveBegan &&
        error instanceof Error &&
        cloudflareMessageKind(error.message) !== undefined
        ? new UnconfirmedSaveError({ cause: error })
        : error;
    });
  });
}

async function afterCommit(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    log.warn(
      { err: error },
      'the command committed, but settling open documents and the file tree afterwards failed',
    );
  }
}
