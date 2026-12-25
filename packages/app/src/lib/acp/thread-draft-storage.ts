import {
  type AttachmentPart,
  isValidAttachmentPart,
  isValidPassageNoteMentions,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { type ScopedStorageScope, storageName } from '@inkeep/openknowledge-core/names';
import { t } from '@lingui/core/macro';
import type { JSONContent } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { StepMap } from '@tiptap/pm/transform';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import type { ComposerContentEdit } from '@/editor/ComposerMentionInput';
import { composerDocHasContent } from '@/editor/composer-mention/composer-doc';
import { type ShownBrain, useShownBrain } from '@/lib/brain-scope';
import { baseWithTail, localItemsWithBase } from '@/lib/browser-storage/scoped-names';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { placeStorageScope } from '@/lib/storage-scope';
import { toast } from '@/lib/toast';
import { isPassageAttachment, type PassageAttachment } from './passage-attachment';
import { removedOpenFile, saveRemovedOpenFile } from './removed-open-files';
import type { AgentThreadClient } from './thread-client';
import { threadHasUserMessage } from './thread-event-model';

const THREAD_DRAFTS_BASE = 'agent-chat-drafts-v1';
const THREAD_DRAFTS_EVICTED_BASE = 'agent-chat-drafts-evicted-v1';
const PRUNED_DRAFT_EVENT = 'ok:thread-draft-pruned';
const SAVE_DELAY_MS = 400;
export const KEPT_THREAD_DRAFTS = 50;
export const THREAD_DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const questionOfAnyLengthSchema = z.looseObject({
  note: z.string().optional(),
  noteMentions: z.array(z.custom((mention) => isValidPassageNoteMentions([mention]))).optional(),
});

function isPassageWithItsQuestion(value: unknown): value is PassageAttachment {
  const { data } = questionOfAnyLengthSchema.safeParse(value);
  const passage: unknown = { ...data, note: undefined, noteMentions: undefined };
  return isValidAttachmentPart(passage) && isPassageAttachment(passage);
}

const storedThreadDraftSchema = z.object({
  savedAt: z.number(),
  leftInUnsentChat: z.literal(true).optional(),
  doc: z.looseObject({ type: z.literal('doc') }),
  passages: z.array(z.custom<PassageAttachment>(isPassageWithItsQuestion)).optional(),
});
type StoredThreadDraft = z.infer<typeof storedThreadDraftSchema>;

export interface StoredThreadDraftContent {
  readonly doc: JSONContent;
  readonly passages: readonly PassageAttachment[];
}

const EMPTY_DOC: JSONContent = { type: 'doc', content: [] };

function contentOf(draft: StoredThreadDraft): StoredThreadDraftContent {
  return { doc: draft.doc, passages: draft.passages ?? [] };
}

export interface ThreadDraftPlace {
  readonly scope: ScopedStorageScope;
  readonly threadId: string;
}

export function threadDraftPlace(
  threadId: string,
  shown: ShownBrain | null,
): ThreadDraftPlace | null {
  const scope = placeStorageScope(shown);
  return scope === undefined ? null : { scope, threadId };
}

function itemAt(place: ThreadDraftPlace): StoredItem | undefined {
  return localItem(baseWithTail(THREAD_DRAFTS_BASE, [place.threadId]), place.scope);
}

function parseStoredDraftRaw(raw: string): StoredThreadDraft | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const parsed = storedThreadDraftSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function readStored(item: StoredItem): StoredThreadDraft | null {
  const raw = item.read();
  return raw === null ? null : parseStoredDraftRaw(raw);
}

function isFresh(draft: StoredThreadDraft, now: number): boolean {
  return now - draft.savedAt < THREAD_DRAFT_MAX_AGE_MS;
}

interface PrunedDraftDetail {
  readonly key: string;
  readonly rev: string;
}

interface EvictedDraftNotice {
  readonly threadId: string;
  readonly rev: string;
  readonly persist: boolean;
}

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function draftRevisionTag(draft: StoredThreadDraft): string {
  const canonical = encodeStoredThreadDraft(draft.doc, {
    now: draft.savedAt,
    passages: draft.passages,
  });
  return `${draft.savedAt}:${fnv1a32(canonical, 0x811c9dc5)}${fnv1a32(canonical, 0x9e3779b9)}`;
}

function revisionTimestamp(rev: string): number | null {
  const colon = rev.indexOf(':');
  if (colon <= 0) return null;
  const parsed = Number(rev.slice(0, colon));
  return Number.isFinite(parsed) ? parsed : null;
}

function draftStorageKey(place: ThreadDraftPlace): string | undefined {
  return storageName(baseWithTail(THREAD_DRAFTS_BASE, [place.threadId]), place.scope);
}

function evictedKeyItem(scope: ScopedStorageScope, threadId: string): StoredItem | undefined {
  return localItem(baseWithTail(THREAD_DRAFTS_EVICTED_BASE, [threadId]), scope);
}

function clearEvictedRevision(scope: ScopedStorageScope, threadId: string): void {
  evictedKeyItem(scope, threadId)?.remove();
}

function wasRevisionEvicted(place: ThreadDraftPlace, rev: string | null): boolean {
  if (rev === null) return false;
  return evictedKeyItem(place.scope, place.threadId)?.read() === rev;
}

function pruneEvictedRevisions(
  scope: ScopedStorageScope,
  now: number,
  incomingPersistedCount: number,
): void {
  const kept: { readonly item: StoredItem; readonly savedAt: number }[] = [];
  for (const { item } of localItemsWithBase(THREAD_DRAFTS_EVICTED_BASE, scope)) {
    const rev = item.read();
    const savedAt = rev === null ? null : revisionTimestamp(rev);
    if (savedAt === null || now - savedAt >= THREAD_DRAFT_MAX_AGE_MS) {
      item.remove();
    } else {
      kept.push({ item, savedAt });
    }
  }
  const keepLimit = Math.max(0, KEPT_THREAD_DRAFTS - incomingPersistedCount);
  if (kept.length <= keepLimit) return;
  kept.sort((left, right) => right.savedAt - left.savedAt);
  for (const { item } of kept.slice(keepLimit)) {
    item.remove();
  }
}

function publishDraftEviction(scope: ScopedStorageScope, notice: EvictedDraftNotice): void {
  if (notice.persist) {
    const marker = evictedKeyItem(scope, notice.threadId);
    const existingRev = marker?.read() ?? null;
    const existingTs = existingRev === null ? null : revisionTimestamp(existingRev);
    const noticeTs = revisionTimestamp(notice.rev);
    if (existingTs === null || noticeTs === null || noticeTs >= existingTs) {
      marker?.write(notice.rev);
    }
  }
  const key = draftStorageKey({ scope, threadId: notice.threadId });
  if (key === undefined || typeof window === 'undefined') return;
  const detail: PrunedDraftDetail = { key, rev: notice.rev };
  window.dispatchEvent(new CustomEvent<PrunedDraftDetail>(PRUNED_DRAFT_EVENT, { detail }));
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(PRUNED_DRAFT_EVENT);
    channel.postMessage(detail);
    channel.close();
  }
}

function pruneThreadDrafts(scope: ScopedStorageScope, now: number): EvictedDraftNotice[] {
  const evicted: EvictedDraftNotice[] = [];
  const kept: { item: StoredItem; savedAt: number; threadId: string; raw: string; rev: string }[] =
    [];
  for (const { item, tail } of localItemsWithBase(THREAD_DRAFTS_BASE, scope)) {
    const raw = item.read();
    const draft = readStored(item);
    const threadId = tail[0];
    if (draft === null || !isFresh(draft, now)) {
      if (raw !== null && item.read() !== raw) continue;
      item.remove();
      if (threadId !== undefined && draft !== null) {
        evicted.push({ threadId, rev: draftRevisionTag(draft), persist: false });
      }
    } else if (raw !== null) {
      kept.push({
        item,
        savedAt: draft.savedAt,
        threadId: threadId ?? '',
        raw,
        rev: draftRevisionTag(draft),
      });
    }
  }
  kept.sort((left, right) => right.savedAt - left.savedAt);
  let persistedCount = 0;
  for (const { item, threadId, raw, rev } of kept.slice(KEPT_THREAD_DRAFTS - 1)) {
    if (item.read() !== raw) continue;
    item.remove();
    if (threadId !== '') {
      evicted.push({ threadId, rev, persist: true });
      persistedCount += 1;
    }
  }
  pruneEvictedRevisions(scope, now, persistedCount);
  return evicted;
}

function encodeStoredThreadDraft(
  doc: JSONContent,
  options: {
    readonly leftInUnsentChat?: true;
    readonly passages?: readonly PassageAttachment[];
    readonly now: number;
  },
): string {
  const passages = options.passages ?? [];
  const record: StoredThreadDraft = storedThreadDraftSchema.parse({
    savedAt: options.now,
    ...(options.leftInUnsentChat === undefined ? {} : { leftInUnsentChat: true }),
    doc,
    ...(passages.length === 0 ? {} : { passages }),
  });
  return JSON.stringify(record);
}

function writeStoredThreadDraft(
  place: ThreadDraftPlace,
  doc: JSONContent,
  options: {
    readonly leftInUnsentChat?: true;
    readonly passages?: readonly PassageAttachment[];
    readonly now?: number;
    readonly skipPrune?: true;
    readonly deferEvictions?: EvictedDraftNotice[];
  } = {},
): boolean {
  const item = itemAt(place);
  if (item === undefined) return false;
  const passages = options.passages ?? [];
  if (!composerDocHasContent(doc) && passages.length === 0) {
    item.remove();
    clearEvictedRevision(place.scope, place.threadId);
    return true;
  }
  const now = options.now ?? Date.now();
  const encoded = encodeStoredThreadDraft(doc, {
    leftInUnsentChat: options.leftInUnsentChat,
    passages,
    now,
  });
  const evicted =
    options.skipPrune !== true && item.read() === null ? pruneThreadDrafts(place.scope, now) : [];
  const written = item.write(encoded);
  if (written) clearEvictedRevision(place.scope, place.threadId);
  if (options.deferEvictions !== undefined) {
    options.deferEvictions.push(...evicted);
  } else {
    for (const notice of evicted) {
      publishDraftEviction(place.scope, notice);
    }
  }
  if (written) return true;
  console.warn('[thread-draft-storage] the browser refused to save a chat draft', {
    threadId: place.threadId,
  });
  return false;
}

export function saveStoredThreadDraft(
  place: ThreadDraftPlace,
  doc: JSONContent,
  options: {
    readonly leftInUnsentChat?: true;
    readonly passages?: readonly PassageAttachment[];
    readonly now?: number;
  } = {},
): boolean {
  return writeStoredThreadDraft(place, doc, options);
}

export function keepHandedOverThreadDraft(
  place: ThreadDraftPlace,
  content: {
    readonly doc?: JSONContent;
    readonly attachments: readonly AttachmentPart[];
    readonly removedOpenFilePath?: string | null;
  },
): boolean {
  saveRemovedOpenFile(place, content.removedOpenFilePath ?? null);
  return saveStoredThreadDraft(place, content.doc ?? EMPTY_DOC, {
    leftInUnsentChat: true,
    passages: content.attachments.filter(isPassageAttachment),
  });
}

export function releaseHandedOverThreadDraft(place: ThreadDraftPlace | null): void {
  const item = place === null ? undefined : itemAt(place);
  if (place === null || item === undefined) return;
  const draft = readStored(item);
  if (draft?.leftInUnsentChat !== true) return;
  saveStoredThreadDraft(place, draft.doc, { now: draft.savedAt, passages: draft.passages });
}

export function loadStoredThreadDraft(
  place: ThreadDraftPlace | null,
  now = Date.now(),
): StoredThreadDraftContent | null {
  const item = place === null ? undefined : itemAt(place);
  if (place === null || item === undefined) return null;
  const draft = readStored(item);
  if (draft === null) return null;
  if (isFresh(draft, now)) return contentOf(draft);
  item.remove();
  publishDraftEviction(place.scope, {
    threadId: place.threadId,
    rev: draftRevisionTag(draft),
    persist: false,
  });
  return null;
}

export function adoptDraftLeftInUnsentChat(
  place: ThreadDraftPlace | null,
  client: Pick<AgentThreadClient, 'getThread'>,
): (StoredThreadDraftContent & { readonly removedOpenFilePath?: string }) | null {
  if (place === null) return null;
  const { threadId } = place;
  const now = Date.now();
  let newest: { item: StoredItem; draft: StoredThreadDraft; threadId: string } | null = null;
  for (const { item, tail } of localItemsWithBase(THREAD_DRAFTS_BASE, place.scope)) {
    const draft = readStored(item);
    const leftThreadId = tail[0];
    if (draft?.leftInUnsentChat !== true || !isFresh(draft, now)) continue;
    if (
      leftThreadId === undefined ||
      leftThreadId === threadId ||
      client.getThread(leftThreadId) !== null
    )
      continue;
    if (newest === null || draft.savedAt > newest.draft.savedAt)
      newest = { item, draft, threadId: leftThreadId };
  }
  if (newest === null) return null;
  newest.item.remove();
  const adopted = contentOf(newest.draft);
  saveStoredThreadDraft(place, adopted.doc, { now, passages: adopted.passages });
  const leftPlace = { scope: place.scope, threadId: newest.threadId };
  const removedOpenFilePath = removedOpenFile(place) ?? removedOpenFile(leftPlace);
  saveRemovedOpenFile(leftPlace, null);
  saveRemovedOpenFile(place, removedOpenFilePath);
  return removedOpenFilePath === null ? adopted : { ...adopted, removedOpenFilePath };
}

export function forgetStoredThreadDraft(place: ThreadDraftPlace): void {
  itemAt(place)?.remove();
  clearEvictedRevision(place.scope, place.threadId);
  saveRemovedOpenFile(place, null);
}

interface ComposerDraftSeen {
  readonly doc: JSONContent;
  readonly passages: readonly PassageAttachment[];
}

function samePassage(left: PassageAttachment, right: PassageAttachment): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

const PEER_TOMBSTONE = '\0peer';

interface PosInterval {
  readonly blockId: number;
  readonly from: number;
  readonly to: number;
}

interface TrackedAtom {
  readonly atomId: number;
  readonly blockId: number;
  readonly from: number;
  readonly to: number;
}

interface BlockBridge {
  readonly leftBlockId: number;
  readonly rightBlockId: number;
  readonly minNewlines: number;
}

interface ProvenanceSnapshot {
  intervals: PosInterval[];
  atoms: TrackedAtom[];
  bridges: BlockBridge[];
  withdrawn: boolean;
  removedAtomIds: Set<number>;
  whitespaceTouchedBlocks: Set<number>;
}

interface TrackerHistoryEntry {
  readonly doc: PmNode;
  readonly snapshot: ProvenanceSnapshot;
}

interface DocTracker {
  savedDoc: JSONContent | null;
  anchored: boolean;
  lastPmDoc: PmNode | null;
  lastUndoDepth: number;
  snapshot: ProvenanceSnapshot;
  history: Map<number, TrackerHistoryEntry>;
}

type DocUnit =
  | { readonly kind: 'char'; readonly value: string }
  | { readonly kind: 'atom'; readonly key: string };

function isInlineAtom(node: JSONContent): boolean {
  return (
    typeof node.text !== 'string' &&
    !Array.isArray(node.content) &&
    node.type !== undefined &&
    node.type !== 'doc' &&
    node.type !== 'paragraph' &&
    node.type !== 'hardBreak'
  );
}

function isInlinePmAtom(node: PmNode): boolean {
  return (
    node.isLeaf &&
    !node.isText &&
    node.type.name !== 'hardBreak' &&
    node.type.name !== 'paragraph' &&
    node.type.name !== 'doc'
  );
}

function canonicalAtomKey(
  type: string | undefined,
  attrs: Record<string, unknown> | null | undefined,
): string {
  if (type === 'composerCommand') {
    return JSON.stringify({
      type: 'composerCommand',
      name: String(attrs?.name ?? ''),
    });
  }
  if (type === 'composerMention') {
    return JSON.stringify({
      type: 'composerMention',
      path: String(attrs?.path ?? ''),
      label: String(attrs?.label ?? ''),
      mentionKind: attrs?.mentionKind === 'folder' ? 'folder' : 'file',
    });
  }
  return JSON.stringify({ type, attrs: attrs ?? null });
}

function collectDocUnits(node: JSONContent): DocUnit[] {
  const units: DocUnit[] = [];
  const walk = (current: JSONContent): void => {
    if (typeof current.text === 'string') {
      for (const ch of current.text) units.push({ kind: 'char', value: ch });
      return;
    }
    if (current.type === 'hardBreak') {
      units.push({ kind: 'char', value: '\n' });
      return;
    }
    if (Array.isArray(current.content)) {
      for (let index = 0; index < current.content.length; index += 1) {
        if (current.type === 'doc' && index > 0) units.push({ kind: 'char', value: '\n' });
        const child = current.content[index];
        if (child !== undefined) walk(child);
      }
      return;
    }
    if (isInlineAtom(current)) {
      units.push({ kind: 'atom', key: canonicalAtomKey(current.type, current.attrs) });
    }
  };
  walk(node);
  return units;
}

function sameDocUnits(left: readonly DocUnit[], right: readonly DocUnit[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined || b === undefined || a.kind !== b.kind) return false;
    if (a.kind === 'char' && b.kind === 'char' && a.value !== b.value) return false;
    if (a.kind === 'atom' && b.kind === 'atom' && a.key !== b.key) return false;
  }
  return true;
}

function sameCanonicalJsonDoc(left: JSONContent, right: JSONContent): boolean {
  return sameDocUnits(collectDocUnits(left), collectDocUnits(right));
}

function sameCanonicalPmNode(left: PmNode, right: PmNode): boolean {
  if (left === right) return true;
  if (left.type.name !== right.type.name) return false;
  if (left.isText) return left.text === right.text;
  if (isInlinePmAtom(left)) {
    return (
      canonicalAtomKey(left.type.name, left.attrs) ===
      canonicalAtomKey(right.type.name, right.attrs)
    );
  }
  if (left.childCount !== right.childCount) return false;
  for (let index = 0; index < left.childCount; index += 1) {
    if (!sameCanonicalPmNode(left.child(index), right.child(index))) return false;
  }
  return true;
}

function nodeHasVisiblePiece(node: JSONContent): boolean {
  if (typeof node.text === 'string') return /\S/.test(node.text);
  if (node.type === 'hardBreak') return false;
  if (Array.isArray(node.content)) return node.content.some(nodeHasVisiblePiece);
  return isInlineAtom(node);
}

function stripAtomsById(
  node: JSONContent,
  droppedIds: ReadonlySet<number>,
): { readonly doc: JSONContent; readonly prunedBlockIds: ReadonlySet<number> } {
  let nextAtomId = 0;
  const prunedBlockIds = new Set<number>();
  const walk = (
    current: JSONContent,
    topLevelBlockIndex: number | null,
  ): { readonly node: JSONContent | null; readonly stripped: boolean } => {
    if (typeof current.text === 'string' || current.type === 'hardBreak') {
      return { node: current, stripped: false };
    }
    if (Array.isArray(current.content)) {
      let strippedHere = false;
      const nextContent: JSONContent[] = [];
      for (let index = 0; index < current.content.length; index += 1) {
        const child = current.content[index];
        if (child === undefined) continue;
        const result = walk(child, current.type === 'doc' ? index : null);
        if (result.stripped) strippedHere = true;
        if (result.node !== null) nextContent.push(result.node);
      }
      if (current.type !== 'doc' && strippedHere && !nextContent.some(nodeHasVisiblePiece)) {
        if (topLevelBlockIndex !== null) prunedBlockIds.add(topLevelBlockIndex);
        return { node: null, stripped: true };
      }
      return {
        node: strippedHere ? { ...current, content: nextContent } : current,
        stripped: strippedHere,
      };
    }
    if (isInlineAtom(current)) {
      const atomId = nextAtomId;
      nextAtomId += 1;
      if (droppedIds.has(atomId)) return { node: null, stripped: true };
    }
    return { node: current, stripped: false };
  };
  return { doc: walk(node, null).node ?? EMPTY_DOC, prunedBlockIds };
}

function emptySnapshot(): ProvenanceSnapshot {
  return {
    intervals: [],
    atoms: [],
    bridges: [],
    withdrawn: false,
    removedAtomIds: new Set(),
    whitespaceTouchedBlocks: new Set(),
  };
}

function withdrawSnapshot(snapshot: ProvenanceSnapshot): void {
  snapshot.withdrawn = true;
  snapshot.intervals = [];
  snapshot.atoms = [];
  snapshot.bridges = [];
  snapshot.whitespaceTouchedBlocks.clear();
}

function cloneSnapshot(source: ProvenanceSnapshot): ProvenanceSnapshot {
  return {
    intervals: source.intervals.map((interval) => ({
      blockId: interval.blockId,
      from: interval.from,
      to: interval.to,
    })),
    atoms: source.atoms.map((atom) => ({
      atomId: atom.atomId,
      blockId: atom.blockId,
      from: atom.from,
      to: atom.to,
    })),
    bridges: source.bridges.map((bridge) => ({
      leftBlockId: bridge.leftBlockId,
      rightBlockId: bridge.rightBlockId,
      minNewlines: bridge.minNewlines,
    })),
    withdrawn: source.withdrawn,
    removedAtomIds: new Set(source.removedAtomIds),
    whitespaceTouchedBlocks: new Set(source.whitespaceTouchedBlocks),
  };
}

function leafAsWhitespaceOrMarker(node: PmNode): string {
  return node.type.name === 'hardBreak' ? '\n' : 'x';
}

function countNewlinesBetween(doc: PmNode, from: number, to: number): number {
  if (to <= from) return 0;
  const text = doc.textBetween(from, to, '\n', leafAsWhitespaceOrMarker);
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') count += 1;
  }
  return count;
}

function collectSavedRanges(doc: PmNode): {
  readonly intervals: PosInterval[];
  readonly atoms: TrackedAtom[];
  readonly bridges: BlockBridge[];
} {
  const blocks: {
    readonly blockId: number;
    readonly contentStart: number;
    readonly contentEnd: number;
    readonly firstVisible: number;
    readonly lastVisible: number;
    readonly atoms: TrackedAtom[];
    readonly hardBreaks: number;
  }[] = [];
  let nextAtomId = 0;
  doc.forEach((block, blockOffset, blockIndex) => {
    let firstVisible = Number.POSITIVE_INFINITY;
    let lastVisible = -1;
    let hardBreaks = 0;
    const blockAtoms: TrackedAtom[] = [];
    const contentStart = blockOffset + 1;
    const contentEnd = blockOffset + block.nodeSize - 1;
    block.descendants((node, relPos) => {
      const pos = contentStart + relPos;
      if (node.isText && node.text !== undefined) {
        const start = node.text.search(/\S/);
        if (start !== -1) {
          if (pos + start < firstVisible) firstVisible = pos + start;
          let end = node.text.length;
          while (end > start && /\s/.test(node.text[end - 1] ?? '')) end -= 1;
          if (pos + end > lastVisible) lastVisible = pos + end;
        }
        return;
      }
      if (node.type.name === 'hardBreak') {
        hardBreaks += 1;
        return;
      }
      if (isInlinePmAtom(node)) {
        const from = pos;
        const to = pos + node.nodeSize;
        if (from < firstVisible) firstVisible = from;
        if (to > lastVisible) lastVisible = to;
        blockAtoms.push({ atomId: nextAtomId, blockId: blockIndex, from, to });
        nextAtomId += 1;
      }
    });
    blocks.push({
      blockId: blockIndex,
      contentStart,
      contentEnd,
      firstVisible,
      lastVisible,
      atoms: blockAtoms,
      hardBreaks,
    });
  });
  const visibleIndices: number[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block !== undefined && block.firstVisible < block.lastVisible) {
      visibleIndices.push(index);
    }
  }
  const intervals: PosInterval[] = [];
  const atoms: TrackedAtom[] = [];
  for (let position = 0; position < visibleIndices.length; position += 1) {
    const blockIndex = visibleIndices[position];
    const block = blockIndex === undefined ? undefined : blocks[blockIndex];
    if (block === undefined) continue;
    const start = position === 0 ? block.firstVisible : block.contentStart;
    const end = position === visibleIndices.length - 1 ? block.lastVisible : block.contentEnd;
    let cursor = start;
    for (const atom of block.atoms) {
      if (atom.from > cursor) {
        intervals.push({ blockId: block.blockId, from: cursor, to: atom.from });
      }
      atoms.push(atom);
      cursor = Math.max(cursor, atom.to);
    }
    if (end > cursor) {
      intervals.push({ blockId: block.blockId, from: cursor, to: end });
    }
  }
  const bridges: BlockBridge[] = [];
  for (let position = 0; position + 1 < visibleIndices.length; position += 1) {
    const leftIndex = visibleIndices[position];
    const rightIndex = visibleIndices[position + 1];
    if (leftIndex === undefined || rightIndex === undefined) continue;
    let betweenHardBreaks = 0;
    for (let middle = leftIndex + 1; middle < rightIndex; middle += 1) {
      betweenHardBreaks += blocks[middle]?.hardBreaks ?? 0;
    }
    bridges.push({
      leftBlockId: leftIndex,
      rightBlockId: rightIndex,
      minNewlines: rightIndex - leftIndex + betweenHardBreaks,
    });
  }
  return { intervals, atoms, bridges };
}

function createEmptyDocTracker(): DocTracker {
  return {
    savedDoc: null,
    anchored: false,
    lastPmDoc: null,
    lastUndoDepth: 0,
    snapshot: emptySnapshot(),
    history: new Map(),
  };
}

function clearDocTracker(tracker: DocTracker): void {
  tracker.savedDoc = null;
  tracker.anchored = false;
  tracker.snapshot = emptySnapshot();
  tracker.history.clear();
}

function anchorTrackerToPmDoc(
  tracker: DocTracker,
  savedDoc: JSONContent,
  pmDoc: PmNode,
  depth: number,
): void {
  const { intervals, atoms, bridges } = collectSavedRanges(pmDoc);
  tracker.savedDoc = savedDoc;
  tracker.anchored = true;
  tracker.lastPmDoc = pmDoc;
  tracker.snapshot = {
    intervals,
    atoms,
    bridges,
    withdrawn: false,
    removedAtomIds: new Set(),
    whitespaceTouchedBlocks: new Set(),
  };
  tracker.history = new Map([[depth, { doc: pmDoc, snapshot: cloneSnapshot(tracker.snapshot) }]]);
}

function resetDocTracker(tracker: DocTracker, savedDoc: JSONContent | null): void {
  const hasSaved = savedDoc !== null && composerDocHasContent(savedDoc);
  if (!hasSaved || savedDoc === null) {
    clearDocTracker(tracker);
    return;
  }
  if (tracker.lastPmDoc !== null && sameCanonicalJsonDoc(savedDoc, tracker.lastPmDoc.toJSON())) {
    anchorTrackerToPmDoc(tracker, savedDoc, tracker.lastPmDoc, tracker.lastUndoDepth);
    return;
  }
  tracker.savedDoc = savedDoc;
  tracker.anchored = false;
  tracker.snapshot = emptySnapshot();
  tracker.history.clear();
}

function trimOuterDocIntervals(
  doc: PmNode,
  intervals: readonly PosInterval[],
  atoms: readonly TrackedAtom[],
): PosInterval[] {
  const firstAtomFrom = atoms[0]?.from ?? Number.POSITIVE_INFINITY;
  const lastAtomTo = atoms[atoms.length - 1]?.to ?? -1;
  const next = intervals.map((interval) => ({
    blockId: interval.blockId,
    from: interval.from,
    to: interval.to,
  }));
  while (next.length > 0) {
    const first = next[0];
    if (first === undefined || first.from >= firstAtomFrom) break;
    while (
      first.from < first.to &&
      first.from < firstAtomFrom &&
      doc.textBetween(first.from, first.from + 1, ' ', leafAsWhitespaceOrMarker).trim() === ''
    ) {
      first.from += 1;
    }
    if (first.from >= first.to) next.shift();
    else break;
  }
  while (next.length > 0) {
    const last = next[next.length - 1];
    if (last === undefined || last.to <= lastAtomTo) break;
    while (
      last.to > last.from &&
      last.to > lastAtomTo &&
      doc.textBetween(last.to - 1, last.to, ' ', leafAsWhitespaceOrMarker).trim() === ''
    ) {
      last.to -= 1;
    }
    if (last.from >= last.to) next.pop();
    else break;
  }
  return next;
}

function buildBlockRemapper(
  sortedBlockIds: readonly number[],
  prunedBlockIds: ReadonlySet<number>,
): Map<number, number> {
  const sortedPruned = Array.from(prunedBlockIds).sort((left, right) => left - right);
  const map = new Map<number, number>();
  let prunedIndex = 0;
  for (const blockId of sortedBlockIds) {
    while (prunedIndex < sortedPruned.length) {
      const pruned = sortedPruned[prunedIndex];
      if (pruned === undefined || pruned >= blockId) break;
      prunedIndex += 1;
    }
    map.set(blockId, blockId - prunedIndex);
  }
  return map;
}

function rebuildBridges(
  previousBridges: readonly BlockBridge[],
  survivingOldBlockIds: readonly number[],
  remap: (oldId: number) => number,
): BlockBridge[] {
  const nextBridges: BlockBridge[] = [];
  let bridgeIndex = 0;
  for (let index = 0; index + 1 < survivingOldBlockIds.length; index += 1) {
    const oldLeft = survivingOldBlockIds[index];
    const oldRight = survivingOldBlockIds[index + 1];
    if (oldLeft === undefined || oldRight === undefined) continue;
    while (bridgeIndex < previousBridges.length) {
      const candidate = previousBridges[bridgeIndex];
      if (candidate === undefined || candidate.leftBlockId >= oldLeft) break;
      bridgeIndex += 1;
    }
    let totalNewlines = 0;
    let spanned = 0;
    let cursor = oldLeft;
    while (bridgeIndex < previousBridges.length) {
      const bridge = previousBridges[bridgeIndex];
      if (bridge === undefined || bridge.leftBlockId > cursor || bridge.rightBlockId > oldRight) {
        break;
      }
      if (bridge.leftBlockId === cursor) {
        totalNewlines += bridge.minNewlines;
        spanned += 1;
        cursor = bridge.rightBlockId;
        bridgeIndex += 1;
        if (cursor === oldRight) break;
        continue;
      }
      bridgeIndex += 1;
    }
    const nextLeft = remap(oldLeft);
    const nextRight = remap(oldRight);
    const minNewlines =
      cursor === oldRight && spanned > 0
        ? Math.max(1, totalNewlines - (spanned - 1))
        : Math.max(1, nextRight - nextLeft);
    nextBridges.push({ leftBlockId: nextLeft, rightBlockId: nextRight, minNewlines });
  }
  return nextBridges;
}

function reanchorDocTracker(
  tracker: DocTracker,
  writtenDoc: JSONContent,
  prunedBlockIds: ReadonlySet<number>,
): void {
  tracker.savedDoc = writtenDoc;
  tracker.snapshot.withdrawn = false;
  tracker.snapshot.removedAtomIds.clear();
  tracker.snapshot.whitespaceTouchedBlocks.clear();
  const keptIntervals = tracker.snapshot.intervals.filter(
    (interval) => !prunedBlockIds.has(interval.blockId),
  );
  const keptAtoms = tracker.snapshot.atoms.filter((atom) => !prunedBlockIds.has(atom.blockId));
  const trimmedIntervals =
    tracker.lastPmDoc === null
      ? keptIntervals
      : trimOuterDocIntervals(tracker.lastPmDoc, keptIntervals, keptAtoms);
  const survivingBlockIds = Array.from(
    new Set([
      ...trimmedIntervals.map((interval) => interval.blockId),
      ...keptAtoms.map((atom) => atom.blockId),
    ]),
  ).sort((left, right) => left - right);
  const remappedIds = buildBlockRemapper(survivingBlockIds, prunedBlockIds);
  const remap = (oldId: number): number => remappedIds.get(oldId) ?? oldId;
  const nextBridges = rebuildBridges(tracker.snapshot.bridges, survivingBlockIds, remap);
  tracker.snapshot.intervals = trimmedIntervals.map((interval) => ({
    blockId: remap(interval.blockId),
    from: interval.from,
    to: interval.to,
  }));
  tracker.snapshot.atoms = keptAtoms.map((atom, index) => ({
    atomId: index,
    blockId: remap(atom.blockId),
    from: atom.from,
    to: atom.to,
  }));
  tracker.snapshot.bridges = nextBridges;
  if (tracker.lastPmDoc !== null) {
    tracker.history = new Map([
      [
        tracker.lastUndoDepth,
        { doc: tracker.lastPmDoc, snapshot: cloneSnapshot(tracker.snapshot) },
      ],
    ]);
  } else {
    tracker.history.clear();
  }
}

function collectBlockSpanBounds(
  snapshot: ProvenanceSnapshot,
): Map<number, { from: number; to: number }> {
  const bounds = new Map<number, { from: number; to: number }>();
  const include = (blockId: number, from: number, to: number): void => {
    const existing = bounds.get(blockId);
    if (existing === undefined) {
      bounds.set(blockId, { from, to });
      return;
    }
    if (from < existing.from) existing.from = from;
    if (to > existing.to) existing.to = to;
  };
  for (const interval of snapshot.intervals) include(interval.blockId, interval.from, interval.to);
  for (const atom of snapshot.atoms) include(atom.blockId, atom.from, atom.to);
  return bounds;
}

function applyStepMap(
  snapshot: ProvenanceSnapshot,
  stepMap: StepMap,
  beforeDoc: PmNode,
  afterDoc: PmNode,
): void {
  if (snapshot.withdrawn) return;
  const deletions: { readonly from: number; readonly to: number }[] = [];
  const splitPoints: number[] = [];
  stepMap.forEach((oldStart, oldEnd, newStart, newEnd) => {
    if (oldEnd > oldStart) {
      if (oldEnd - oldStart === 1 && newEnd - newStart === 1) {
        const prevNode = beforeDoc.nodeAt(oldStart);
        const nextNode = afterDoc.nodeAt(newStart);
        if (
          prevNode !== null &&
          nextNode !== null &&
          isInlinePmAtom(prevNode) &&
          isInlinePmAtom(nextNode) &&
          canonicalAtomKey(prevNode.type.name, prevNode.attrs) ===
            canonicalAtomKey(nextNode.type.name, nextNode.attrs)
        ) {
          return;
        }
      }
      deletions.push({ from: oldStart, to: oldEnd });
    } else {
      splitPoints.push(oldStart);
    }
  });
  const survivingAtoms: TrackedAtom[] = [];
  const survivingAtomBlocks = new Set<number>();
  const removedAtoms: TrackedAtom[] = [];
  const blocksLosingAtoms = new Set<number>();
  for (const atom of snapshot.atoms) {
    const removed = deletions.some((del) => del.from < atom.to && del.to > atom.from);
    if (removed) {
      removedAtoms.push(atom);
      blocksLosingAtoms.add(atom.blockId);
    } else {
      survivingAtomBlocks.add(atom.blockId);
      survivingAtoms.push({
        atomId: atom.atomId,
        blockId: atom.blockId,
        from: stepMap.map(atom.from, 1),
        to: stepMap.map(atom.to, -1),
      });
    }
  }
  const nonWhitespaceBlocks = new Set<number>();
  const overlappedBlocks = new Set<number>();
  if (deletions.length > 0) {
    for (const interval of snapshot.intervals) {
      const overlapped = deletions.some((del) => del.from < interval.to && del.to > interval.from);
      if (overlapped) overlappedBlocks.add(interval.blockId);
      if (!overlapped && !blocksLosingAtoms.has(interval.blockId)) continue;
      if (nonWhitespaceBlocks.has(interval.blockId)) {
        if (overlapped) {
          withdrawSnapshot(snapshot);
          return;
        }
        continue;
      }
      const hasVisible =
        beforeDoc.textBetween(interval.from, interval.to, ' ', leafAsWhitespaceOrMarker).trim() !==
        '';
      if (hasVisible) {
        nonWhitespaceBlocks.add(interval.blockId);
        if (overlapped) {
          withdrawSnapshot(snapshot);
          return;
        }
      }
    }
    for (const blockId of overlappedBlocks) {
      if (nonWhitespaceBlocks.has(blockId)) {
        withdrawSnapshot(snapshot);
        return;
      }
    }
  }
  const omittedBlocks = new Set<number>();
  for (const blockId of blocksLosingAtoms) {
    if (!survivingAtomBlocks.has(blockId) && !nonWhitespaceBlocks.has(blockId)) {
      omittedBlocks.add(blockId);
    }
  }
  for (const blockId of overlappedBlocks) {
    if (omittedBlocks.has(blockId)) continue;
    if (survivingAtomBlocks.has(blockId)) {
      snapshot.whitespaceTouchedBlocks.add(blockId);
    } else {
      withdrawSnapshot(snapshot);
      return;
    }
  }
  for (const atom of removedAtoms) snapshot.removedAtomIds.add(atom.atomId);
  for (const blockId of omittedBlocks) snapshot.whitespaceTouchedBlocks.delete(blockId);
  let splitIntervals =
    omittedBlocks.size === 0
      ? snapshot.intervals
      : snapshot.intervals.filter((interval) => !omittedBlocks.has(interval.blockId));
  if (splitPoints.length > 0) {
    const nextSplit: PosInterval[] = [];
    for (const interval of splitIntervals) {
      const cuts = splitPoints
        .filter((pos) => pos > interval.from && pos < interval.to)
        .sort((a, b) => a - b);
      if (cuts.length === 0) {
        nextSplit.push(interval);
        continue;
      }
      let start = interval.from;
      for (const cut of cuts) {
        if (cut > start) nextSplit.push({ blockId: interval.blockId, from: start, to: cut });
        start = cut;
      }
      if (interval.to > start) {
        nextSplit.push({ blockId: interval.blockId, from: start, to: interval.to });
      }
    }
    splitIntervals = nextSplit;
  }
  const mappedIntervals: PosInterval[] = [];
  for (const interval of splitIntervals) {
    const from = stepMap.map(interval.from, 1);
    const to = stepMap.map(interval.to, -1);
    if (from < to) mappedIntervals.push({ blockId: interval.blockId, from, to });
  }
  snapshot.intervals = mappedIntervals;
  snapshot.atoms = survivingAtoms;
  if (omittedBlocks.size > 0) {
    const trimmed = trimOuterDocIntervals(afterDoc, mappedIntervals, survivingAtoms);
    const survivingIds = Array.from(
      new Set([
        ...trimmed.map((interval) => interval.blockId),
        ...survivingAtoms.map((atom) => atom.blockId),
      ]),
    ).sort((left, right) => left - right);
    snapshot.intervals = trimmed;
    snapshot.bridges = rebuildBridges(snapshot.bridges, survivingIds, (id) => id);
  }
  if (deletions.length > 0 && snapshot.bridges.length > 0) {
    const mappedDeletionPoints = deletions.map((del) => stepMap.map(del.from, -1));
    const bounds = collectBlockSpanBounds(snapshot);
    for (const bridge of snapshot.bridges) {
      const left = bounds.get(bridge.leftBlockId);
      const right = bounds.get(bridge.rightBlockId);
      if (left === undefined || right === undefined) continue;
      const touchesBridge = mappedDeletionPoints.some(
        (point) => point >= left.to && point <= right.from,
      );
      if (!touchesBridge) continue;
      if (countNewlinesBetween(afterDoc, left.to, right.from) < bridge.minNewlines) {
        withdrawSnapshot(snapshot);
        return;
      }
    }
  }
}

function advanceDocTracker(
  tracker: DocTracker,
  nextDoc: JSONContent,
  edit?: ComposerContentEdit,
): void {
  if (edit === undefined) {
    if (tracker.savedDoc === null) return;
    if (tracker.lastPmDoc !== null && sameCanonicalJsonDoc(tracker.lastPmDoc.toJSON(), nextDoc)) {
      return;
    }
    if (!sameCanonicalJsonDoc(tracker.savedDoc, nextDoc)) {
      withdrawSnapshot(tracker.snapshot);
    }
    return;
  }
  const { transactions, undoDepth: nextDepth, prevUndoDepth, historyDirection } = edit;
  const lastTr = transactions[transactions.length - 1];
  const firstTr = transactions[0];
  if (lastTr === undefined || firstTr === undefined) return;
  const pmDoc = lastTr.doc;
  tracker.lastPmDoc = pmDoc;
  tracker.lastUndoDepth = nextDepth;
  if (tracker.savedDoc === null) return;
  if (!tracker.anchored) {
    if (sameCanonicalJsonDoc(tracker.savedDoc, firstTr.before.toJSON())) {
      anchorTrackerToPmDoc(tracker, tracker.savedDoc, firstTr.before, prevUndoDepth);
      tracker.lastPmDoc = pmDoc;
    } else if (sameCanonicalJsonDoc(tracker.savedDoc, nextDoc)) {
      anchorTrackerToPmDoc(tracker, tracker.savedDoc, pmDoc, nextDepth);
      return;
    } else {
      tracker.anchored = true;
      tracker.snapshot = {
        intervals: [],
        atoms: [],
        bridges: [],
        withdrawn: true,
        removedAtomIds: new Set(),
        whitespaceTouchedBlocks: new Set(),
      };
      tracker.history = new Map([
        [nextDepth, { doc: pmDoc, snapshot: cloneSnapshot(tracker.snapshot) }],
      ]);
      return;
    }
  }
  if (historyDirection !== null) {
    const existing = tracker.history.get(nextDepth);
    if (existing !== undefined && sameCanonicalPmNode(existing.doc, pmDoc)) {
      tracker.snapshot = cloneSnapshot(existing.snapshot);
      return;
    }
  }
  for (const transaction of transactions) {
    if (!transaction.docChanged) continue;
    for (let index = 0; index < transaction.steps.length; index += 1) {
      const step = transaction.steps[index];
      const beforeStepDoc = transaction.docs[index];
      const afterStepDoc = transaction.docs[index + 1] ?? transaction.doc;
      if (step !== undefined && beforeStepDoc !== undefined) {
        applyStepMap(tracker.snapshot, step.getMap(), beforeStepDoc, afterStepDoc);
      }
    }
  }
  const addsToHistory = transactions.some(
    (tr) => tr.docChanged && tr.getMeta('addToHistory') !== false,
  );
  if (historyDirection !== null) {
    tracker.history.set(nextDepth, { doc: pmDoc, snapshot: cloneSnapshot(tracker.snapshot) });
  } else if (addsToHistory) {
    if (nextDepth < prevUndoDepth) {
      const shift = prevUndoDepth + 1 - nextDepth;
      const shifted = new Map<number, TrackerHistoryEntry>();
      for (const [depth, entry] of tracker.history) {
        const nextKey = depth - shift;
        if (nextKey >= 0 && nextKey < nextDepth) shifted.set(nextKey, entry);
      }
      tracker.history = shifted;
    } else {
      for (const depth of Array.from(tracker.history.keys())) {
        if (depth > nextDepth) tracker.history.delete(depth);
      }
    }
    tracker.history.set(nextDepth, { doc: pmDoc, snapshot: cloneSnapshot(tracker.snapshot) });
  }
}

interface DocPreservation {
  readonly doc: JSONContent;
  readonly changed: boolean;
  readonly unchanged: boolean;
  readonly prunedBlockIds: ReadonlySet<number>;
}

const EMPTY_BLOCK_SET: ReadonlySet<number> = new Set();

function preservedFromTracker(
  tracker: DocTracker,
  existingDoc: JSONContent,
  currentDoc: JSONContent,
): DocPreservation {
  if (sameCanonicalJsonDoc(existingDoc, currentDoc)) {
    return { doc: existingDoc, changed: false, unchanged: true, prunedBlockIds: EMPTY_BLOCK_SET };
  }
  if (tracker.snapshot.withdrawn || tracker.snapshot.whitespaceTouchedBlocks.size > 0) {
    return { doc: EMPTY_DOC, changed: true, unchanged: false, prunedBlockIds: EMPTY_BLOCK_SET };
  }
  if (tracker.snapshot.removedAtomIds.size === 0) {
    return { doc: existingDoc, changed: false, unchanged: false, prunedBlockIds: EMPTY_BLOCK_SET };
  }
  const { doc: stripped, prunedBlockIds } = stripAtomsById(
    existingDoc,
    tracker.snapshot.removedAtomIds,
  );
  if (!nodeHasVisiblePiece(stripped)) {
    return { doc: EMPTY_DOC, changed: true, unchanged: false, prunedBlockIds };
  }
  return { doc: stripped, changed: true, unchanged: false, prunedBlockIds };
}

interface OwnedDraftRecord {
  readonly raw: string | null;
  readonly releasedRaw: string | null;
  readonly rev: string | null;
  readonly savedAt: number | null;
  readonly evictedSavedAt: number | null;
  readonly doc: JSONContent | null;
}

const EMPTY_OWNED_RECORD: OwnedDraftRecord = {
  raw: null,
  releasedRaw: null,
  rev: null,
  savedAt: null,
  evictedSavedAt: null,
  doc: null,
};

const PEER_OWNED_RECORD: OwnedDraftRecord = {
  raw: PEER_TOMBSTONE,
  releasedRaw: null,
  rev: null,
  savedAt: null,
  evictedSavedAt: null,
  doc: null,
};

function evictedOwnedRecord(savedAt: number | null): OwnedDraftRecord {
  return {
    raw: null,
    releasedRaw: null,
    rev: null,
    savedAt: null,
    evictedSavedAt: savedAt,
    doc: null,
  };
}

function readOwnedRecord(item: StoredItem | undefined): OwnedDraftRecord {
  if (item === undefined) return EMPTY_OWNED_RECORD;
  const raw = item.read();
  if (raw === null) return EMPTY_OWNED_RECORD;
  const parsed = readStored(item);
  if (parsed === null) {
    return { raw, releasedRaw: null, rev: null, savedAt: null, evictedSavedAt: null, doc: null };
  }
  const rev = draftRevisionTag(parsed);
  if (parsed.leftInUnsentChat !== true) {
    return {
      raw,
      releasedRaw: null,
      rev,
      savedAt: parsed.savedAt,
      evictedSavedAt: null,
      doc: parsed.doc,
    };
  }
  return {
    raw,
    releasedRaw: encodeStoredThreadDraft(parsed.doc, {
      now: parsed.savedAt,
      passages: parsed.passages,
    }),
    rev,
    savedAt: parsed.savedAt,
    evictedSavedAt: null,
    doc: parsed.doc,
  };
}

function saveComposerDraft(
  place: ThreadDraftPlace,
  draft: ComposerDraftSeen,
  owned: { current: OwnedDraftRecord },
  tracker: DocTracker,
  unsent: { readonly leftInUnsentChat?: true } = {},
): boolean {
  const item = itemAt(place);
  const rememberWritten = (
    writtenDoc: JSONContent | null,
    isPreserved: boolean,
    prunedBlockIds: ReadonlySet<number> = EMPTY_BLOCK_SET,
  ): void => {
    owned.current = readOwnedRecord(item);
    if (isPreserved && writtenDoc !== null) {
      reanchorDocTracker(tracker, writtenDoc, prunedBlockIds);
    } else {
      resetDocTracker(tracker, writtenDoc);
    }
  };
  const preExistingRaw = item?.read() ?? null;
  if (
    preExistingRaw === null &&
    owned.current.raw !== null &&
    owned.current.raw !== PEER_TOMBSTONE &&
    ((owned.current.savedAt !== null &&
      Date.now() - owned.current.savedAt >= THREAD_DRAFT_MAX_AGE_MS) ||
      wasRevisionEvicted(place, owned.current.rev))
  ) {
    owned.current = evictedOwnedRecord(owned.current.savedAt);
    clearDocTracker(tracker);
  }
  const pendingEvictions: EvictedDraftNotice[] = [];
  const flushPendingEvictions = (): void => {
    for (const notice of pendingEvictions) {
      publishDraftEviction(place.scope, notice);
    }
  };
  try {
    if (
      writeStoredThreadDraft(place, draft.doc, {
        ...unsent,
        passages: draft.passages,
        deferEvictions: pendingEvictions,
      })
    ) {
      rememberWritten(composerDocHasContent(draft.doc) ? draft.doc : null, false);
      return true;
    }
    const currentRaw = item?.read() ?? null;
    const existing = item === undefined ? null : readStored(item);
    const isOwned =
      currentRaw === owned.current.raw ||
      (owned.current.releasedRaw !== null && currentRaw === owned.current.releasedRaw);
    if (!isOwned) return false;
    const hasText = composerDocHasContent(draft.doc);
    const existingPassages = existing?.passages ?? [];
    const remaining = [...draft.passages];
    const keptPassages = existingPassages.filter((saved) => {
      const index = remaining.findIndex((current) => samePassage(saved, current));
      if (index === -1) return false;
      remaining.splice(index, 1);
      return true;
    });
    if (!hasText && keptPassages.length === 0) {
      item?.remove();
      owned.current = EMPTY_OWNED_RECORD;
      clearDocTracker(tracker);
      return false;
    }
    const passageRemoved = existing !== null && keptPassages.length < existingPassages.length;
    const existingHasDoc = existing !== null && composerDocHasContent(existing.doc);
    const preservation =
      existingHasDoc && existing !== null
        ? preservedFromTracker(tracker, existing.doc, draft.doc)
        : { doc: EMPTY_DOC, changed: false, unchanged: !hasText, prunedBlockIds: EMPTY_BLOCK_SET };
    const docChanged = existingHasDoc && preservation.changed;
    const needsUnsentMark = unsent.leftInUnsentChat === true && existing?.leftInUnsentChat !== true;
    const retryOptions = { skipPrune: true as const };

    if (existing !== null && !passageRemoved && preservation.unchanged) {
      if (
        needsUnsentMark &&
        writeStoredThreadDraft(place, existing.doc, {
          ...unsent,
          ...retryOptions,
          now: existing.savedAt,
          passages: keptPassages,
        })
      ) {
        rememberWritten(existingHasDoc ? existing.doc : null, true);
      }
      return false;
    }

    const preservedDoc = preservation.doc;
    const preservedHasDoc = composerDocHasContent(preservedDoc);
    const preservedTime = existing === null ? {} : { now: existing.savedAt };
    const markRequired = unsent.leftInUnsentChat === true;

    if (
      keptPassages.length > 0 &&
      keptPassages.length < draft.passages.length &&
      writeStoredThreadDraft(place, hasText ? draft.doc : EMPTY_DOC, {
        ...unsent,
        ...retryOptions,
        passages: keptPassages,
      })
    ) {
      rememberWritten(hasText ? draft.doc : null, false);
      return false;
    }
    if (
      hasText &&
      draft.passages.length > 0 &&
      writeStoredThreadDraft(place, draft.doc, { ...unsent, ...retryOptions })
    ) {
      rememberWritten(draft.doc, false);
      return false;
    }
    if (!passageRemoved && !docChanged && !needsUnsentMark) return false;
    if (
      (preservedHasDoc || keptPassages.length > 0) &&
      writeStoredThreadDraft(place, preservedDoc, {
        ...unsent,
        ...retryOptions,
        ...preservedTime,
        passages: keptPassages,
      })
    ) {
      rememberWritten(preservedHasDoc ? preservedDoc : null, true, preservation.prunedBlockIds);
      return false;
    }
    if (!passageRemoved && !docChanged) {
      if (markRequired && existing?.leftInUnsentChat !== true) {
        if (
          keptPassages.length > 0 &&
          writeStoredThreadDraft(place, hasText ? draft.doc : EMPTY_DOC, {
            ...retryOptions,
            passages: keptPassages,
          })
        ) {
          rememberWritten(hasText ? draft.doc : null, false);
        } else if (
          keptPassages.length === 0 &&
          hasText &&
          writeStoredThreadDraft(place, draft.doc, retryOptions)
        ) {
          rememberWritten(draft.doc, false);
        }
      }
      return false;
    }
    if (markRequired) {
      if (
        keptPassages.length > 0 &&
        writeStoredThreadDraft(place, hasText ? draft.doc : EMPTY_DOC, {
          ...retryOptions,
          passages: keptPassages,
        })
      ) {
        rememberWritten(hasText ? draft.doc : null, false);
        return false;
      }
      if (hasText && writeStoredThreadDraft(place, draft.doc, retryOptions)) {
        rememberWritten(draft.doc, false);
        return false;
      }
      if (
        (preservedHasDoc || keptPassages.length > 0) &&
        writeStoredThreadDraft(place, preservedDoc, {
          ...retryOptions,
          ...preservedTime,
          passages: keptPassages,
        })
      ) {
        rememberWritten(preservedHasDoc ? preservedDoc : null, true, preservation.prunedBlockIds);
        return false;
      }
    }
    if (
      keptPassages.length > 0 &&
      preservedHasDoc &&
      (writeStoredThreadDraft(place, EMPTY_DOC, {
        ...unsent,
        ...retryOptions,
        ...preservedTime,
        passages: keptPassages,
      }) ||
        (markRequired &&
          writeStoredThreadDraft(place, EMPTY_DOC, {
            ...retryOptions,
            ...preservedTime,
            passages: keptPassages,
          })))
    ) {
      rememberWritten(null, false);
      return false;
    }
    item?.remove();
    owned.current = EMPTY_OWNED_RECORD;
    clearDocTracker(tracker);
    return false;
  } finally {
    flushPendingEvictions();
  }
}

function warnOnceWhenUnsaved(warned: { current: boolean }, saved: boolean): void {
  if (saved) {
    warned.current = false;
    return;
  }
  if (warned.current) return;
  warned.current = true;
  toast.show({
    title: t`Couldn't save all of this chat's draft on this device. Copy anything you need to keep.`,
    tone: 'warning',
  });
}

function syncOwnedDraft(
  place: ThreadDraftPlace | null,
  owned: { current: OwnedDraftRecord },
  tracker: DocTracker,
  initialized: { current: boolean },
): void {
  const record = place === null ? EMPTY_OWNED_RECORD : readOwnedRecord(itemAt(place));
  owned.current = record;
  resetDocTracker(tracker, record.doc);
  initialized.current = true;
}

export function useThreadDraftAutosave(
  threadId: string,
  client: AgentThreadClient,
): (draft: ComposerDraftSeen, edit?: ComposerContentEdit) => void {
  const shown = useShownBrain();
  const latest = useRef<{
    readonly place: ThreadDraftPlace;
    readonly draft: ComposerDraftSeen;
  } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const warned = useRef(false);
  const initialized = useRef(false);
  const owned = useRef<OwnedDraftRecord>(EMPTY_OWNED_RECORD);
  const tracker = useRef<DocTracker>(createEmptyDocTracker());
  useEffect(() => {
    const ownPlace = threadDraftPlace(threadId, shown);
    if (!initialized.current) {
      syncOwnedDraft(ownPlace, owned, tracker.current, initialized);
    }
    const save = (pageLeaving: boolean) => {
      const seen = latest.current;
      if (seen === null) return;
      const detached = client.getThread(threadId)?.detachedDraft === true;
      if (!pageLeaving && !detached && timer.current === null) return;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      const model = pageLeaving ? client.getThreadModel(threadId) : null;
      const unsent = detached || (pageLeaving && (model === null || !threadHasUserMessage(model)));
      const saved = saveComposerDraft(
        seen.place,
        seen.draft,
        owned,
        tracker.current,
        unsent ? { leftInUnsentChat: true } : {},
      );
      if (!pageLeaving) warnOnceWhenUnsaved(warned, saved);
    };
    const saveAsPageLeaves = () => save(true);
    const handlePruned = (data: unknown) => {
      if (typeof data !== 'object' || data === null) return;
      const detail = data as { readonly key?: unknown; readonly rev?: unknown };
      if (typeof detail.key !== 'string' || typeof detail.rev !== 'string') return;
      if (owned.current.rev === null || owned.current.raw === PEER_TOMBSTONE) return;
      const activePlace = latest.current?.place ?? ownPlace;
      if (activePlace === null || detail.key !== draftStorageKey(activePlace)) return;
      if (detail.rev !== owned.current.rev) return;
      owned.current = evictedOwnedRecord(owned.current.savedAt);
      clearDocTracker(tracker.current);
    };
    const onPruned = (event: Event) => {
      if (event instanceof CustomEvent) handlePruned(event.detail);
    };
    const channel =
      typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(PRUNED_DRAFT_EVENT);
    if (channel !== null) {
      channel.onmessage = (event: MessageEvent<unknown>) => handlePruned(event.data);
    }
    const watchPlace = latest.current?.place ?? ownPlace;
    const watchItem = watchPlace === null ? undefined : itemAt(watchPlace);
    const stopWatching = watchItem?.watch((value) => {
      if (value === null) return;
      if (value === owned.current.raw || value === owned.current.releasedRaw) return;
      const liveRaw = watchItem.read();
      if (
        owned.current.raw !== null &&
        owned.current.raw !== PEER_TOMBSTONE &&
        (liveRaw === owned.current.raw ||
          (owned.current.releasedRaw !== null && liveRaw === owned.current.releasedRaw))
      ) {
        return;
      }
      if (liveRaw !== null) {
        owned.current = PEER_OWNED_RECORD;
        clearDocTracker(tracker.current);
        return;
      }
      if (
        watchPlace !== null &&
        owned.current.rev !== null &&
        owned.current.raw !== PEER_TOMBSTONE &&
        wasRevisionEvicted(watchPlace, owned.current.rev)
      ) {
        owned.current = evictedOwnedRecord(owned.current.savedAt);
        clearDocTracker(tracker.current);
        return;
      }
      const eventDraft = parseStoredDraftRaw(value);
      const watermark = owned.current.savedAt ?? owned.current.evictedSavedAt;
      if (
        owned.current.raw !== PEER_TOMBSTONE &&
        watermark !== null &&
        eventDraft !== null &&
        eventDraft.savedAt <= watermark
      ) {
        return;
      }
      owned.current = PEER_OWNED_RECORD;
      clearDocTracker(tracker.current);
    });
    window.addEventListener('pagehide', saveAsPageLeaves);
    window.addEventListener(PRUNED_DRAFT_EVENT, onPruned);
    return () => {
      window.removeEventListener('pagehide', saveAsPageLeaves);
      window.removeEventListener(PRUNED_DRAFT_EVENT, onPruned);
      channel?.close();
      stopWatching?.();
      save(false);
      initialized.current = false;
      owned.current = EMPTY_OWNED_RECORD;
      latest.current = null;
      tracker.current.lastPmDoc = null;
      clearDocTracker(tracker.current);
    };
  }, [client, threadId, shown]);
  return (draft, edit) => {
    const place = threadDraftPlace(threadId, shown);
    if (place === null) return;
    if (!initialized.current) syncOwnedDraft(place, owned, tracker.current, initialized);
    advanceDocTracker(tracker.current, draft.doc, edit);
    latest.current = { place, draft };
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      warnOnceWhenUnsaved(warned, saveComposerDraft(place, draft, owned, tracker.current));
    }, SAVE_DELAY_MS);
  };
}
