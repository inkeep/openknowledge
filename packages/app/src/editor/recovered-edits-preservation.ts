import {
  composeWithSourceHead,
  fnv1aDigest,
  normalizeBridge,
} from '@inkeep/openknowledge-core/bridge';
import { cloudBrainStorageKey } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import * as Y from 'yjs';
import type { DocumentEditorKind } from '../components/document-editor-kind';
import { computeUnsyncedUpdate, lineageEpochOf } from './client-persistence';
import { markdownOfFragment } from './fragment-markdown';
import {
  type HeldPageResume,
  isHeldByServer,
  isServerSnapshot,
  type RecoveredEdit,
  type RecoveredEditReason,
  type RecoveryScope,
  type StoredDocument,
  saveRecoveredEdit,
} from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import {
  consumeReplayOutboxEntry,
  queueReplayOutboxEntry,
  type ReplayOutboxEntry,
  type ReplayOutboxKey,
  readReplayOutboxEntry,
  replayLineageEpoch,
} from './replay-outbox';
import { carriesOtherLineageEpoch } from './server-sync-update';

function firstEndingAfter<T>(
  items: readonly T[],
  clock: number,
  start: (item: T) => number,
  length: (item: T) => number,
): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const item = items[middle];
    if (item !== undefined && start(item) + length(item) <= clock) low = middle + 1;
    else high = middle;
  }
  return low;
}

function rangesNotCovered(
  from: number,
  to: number,
  covered: readonly { readonly clock: number; readonly len: number }[],
): [number, number][] {
  const gaps: [number, number][] = [];
  let cursor = from;
  for (
    let index = firstEndingAfter(
      covered,
      from,
      (range) => range.clock,
      (range) => range.len,
    );
    cursor < to;
    index++
  ) {
    const range = covered[index];
    if (range === undefined || range.clock >= to) {
      gaps.push([cursor, to]);
      break;
    }
    if (range.clock > cursor) gaps.push([cursor, range.clock]);
    cursor = Math.max(cursor, range.clock + range.len);
  }
  return gaps;
}

export function liveDeletedShownText(saved: Y.Text | Y.XmlFragment, live: Y.Doc): boolean {
  const liveDeleted = Y.createDeleteSetFromStructStore(live.store);
  const deletedLive = (item: Y.Item): boolean => {
    const ranges = liveDeleted.clients.get(item.id.client);
    if (ranges === undefined) return false;
    const range =
      ranges[
        firstEndingAfter(
          ranges,
          item.id.clock,
          (deleted) => deleted.clock,
          (deleted) => deleted.len,
        )
      ];
    return range !== undefined && range.clock < item.id.clock + item.length;
  };
  const shownDeletedLive = (start: Y.Item | null): boolean => {
    for (let item = start; item !== null; item = item.right) {
      if (item.deleted) continue;
      if (deletedLive(item)) return true;
      if (item.content instanceof Y.ContentType && shownDeletedLive(item.content.type._start))
        return true;
    }
    return false;
  };
  return shownDeletedLive(saved._start);
}

export function selectionFromDelta(
  doc: Y.Doc,
  delta: Uint8Array | null | undefined,
  live?: Y.Doc,
): RecoveryCopySelection {
  if (delta === null || delta === undefined) return { baseline: null, unsentDeletions: new Set() };
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(delta);
  } catch {
    return { baseline: null, unsentDeletions: new Set() };
  }
  const baseline = Y.decodeStateVector(Y.encodeStateVector(doc));
  for (const struct of decoded.structs) {
    const current = baseline.get(struct.id.client);
    if (current === undefined || struct.id.clock < current)
      baseline.set(struct.id.client, struct.id.clock);
  }
  const unsentDeletions = new Set<string>();
  if (live !== undefined) {
    const names = new Map<object, string>();
    for (const [name, type] of doc.share) names.set(type, name);
    const liveDeleted = Y.createDeleteSetFromStructStore(live.store);
    for (const [client, deleted] of decoded.ds.clients) {
      const structs = doc.store.clients.get(client) ?? [];
      const acknowledged = liveDeleted.clients.get(client) ?? [];
      for (const { clock, len } of deleted) {
        for (const [from, to] of rangesNotCovered(clock, clock + len, acknowledged)) {
          for (
            let index = firstEndingAfter(
              structs,
              from,
              (struct) => struct.id.clock,
              (struct) => struct.length,
            );
            index < structs.length;
            index++
          ) {
            const struct = structs[index];
            if (struct === undefined || struct.id.clock >= to) break;
            if (!(struct instanceof Y.Item)) continue;
            const root = rootOf(struct);
            const name = root === null ? undefined : names.get(root);
            if (name !== undefined) unsentDeletions.add(name);
          }
        }
      }
    }
  }
  return { baseline: Y.encodeStateVector(baseline), unsentDeletions };
}

export function selectionFromConfirmedState(doc: Y.Doc, confirmed: Y.Snapshot | null) {
  if (confirmed === null) return undefined;
  const names = new Map<object, string>([
    [doc.getText('source'), 'source'],
    [doc.getXmlFragment('default'), 'default'],
  ]);
  const unsentDeletions = new Set<string>();
  for (const [client, structs] of doc.store.clients) {
    const held = confirmed.sv.get(client) ?? 0;
    const acknowledged = confirmed.ds.clients.get(client) ?? [];
    for (const struct of structs) {
      if (struct.id.clock >= held) break;
      if (!(struct instanceof Y.Item) || !struct.deleted) continue;
      const end = Math.min(struct.id.clock + struct.length, held);
      if (rangesNotCovered(struct.id.clock, end, acknowledged).length === 0) continue;
      const root = rootOf(struct);
      const name = root === null ? undefined : names.get(root);
      if (name !== undefined) unsentDeletions.add(name);
    }
  }
  return { baseline: Y.encodeStateVector(confirmed.sv), unsentDeletions };
}

function rootOf(struct: Y.Item): Y.AbstractType<unknown> | null {
  let type = struct.parent instanceof Y.AbstractType ? struct.parent : null;
  while (type?._item) type = type._item.parent instanceof Y.AbstractType ? type._item.parent : null;
  return type;
}

export class DocumentDeletionReceipts {
  private confirmed = Y.createDeleteSet();
  private readonly pending = new Map<string, ReturnType<typeof Y.createDeleteSet>>();
  private latest: { readonly client: number; readonly clock: number } | null = null;

  get roots(): ReadonlySet<string> {
    return new Set(this.pending.keys());
  }

  get confirmedDeletions(): ReturnType<typeof Y.createDeleteSet> {
    return this.confirmed;
  }

  followedByInsertionIn(clocks: ReadonlyMap<number, number>): boolean {
    return this.latest === null || (clocks.get(this.latest.client) ?? 0) > this.latest.clock;
  }

  record(transaction: Y.Transaction): void {
    if (transaction.deleteSet.clients.size === 0) return;
    const names = new Map<object, string>(
      [...transaction.doc.share].map(([name, type]) => [type, name] as const),
    );
    const changed = new Map<string, ReturnType<typeof Y.createDeleteSet>>();
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      const type = struct instanceof Y.Item ? rootOf(struct) : null;
      const name = type === null ? undefined : names.get(type);
      if (name !== 'source' && name !== 'default') return;
      const deleted = changed.get(name) ?? Y.createDeleteSet();
      const ranges = deleted.clients.get(struct.id.client) ?? [];
      ranges.push({ clock: struct.id.clock, len: struct.length });
      deleted.clients.set(struct.id.client, ranges);
      changed.set(name, deleted);
    });
    if (changed.size > 0) {
      const client = transaction.doc.clientID;
      this.latest = { client, clock: transaction.beforeState.get(client) ?? 0 };
    }
    for (const [name, deleted] of changed) {
      this.pending.set(
        name,
        Y.mergeDeleteSets([this.pending.get(name) ?? Y.createDeleteSet(), deleted]),
      );
    }
    this.removeConfirmed();
  }

  confirm(deleted: ReturnType<typeof Y.createDeleteSet>): void {
    if (deleted.clients.size === 0) return;
    this.confirmed = Y.mergeDeleteSets([this.confirmed, deleted]);
    this.removeConfirmed();
  }

  private removeConfirmed(): void {
    for (const [name, deleted] of this.pending) {
      const remaining = Y.createDeleteSet();
      for (const [client, ranges] of deleted.clients) {
        const unconfirmed = ranges.flatMap(({ clock, len }) => {
          const gaps: { clock: number; len: number }[] = [];
          const end = clock + len;
          let from = clock;
          for (const receipt of this.confirmed.clients.get(client) ?? []) {
            if (receipt.clock >= end) break;
            if (receipt.clock + receipt.len <= from) continue;
            if (receipt.clock > from) gaps.push({ clock: from, len: receipt.clock - from });
            from = Math.max(from, receipt.clock + receipt.len);
          }
          if (from < end) gaps.push({ clock: from, len: end - from });
          return gaps;
        });
        if (unconfirmed.length > 0) remaining.clients.set(client, unconfirmed);
      }
      if (remaining.clients.size === 0) this.pending.delete(name);
      else this.pending.set(name, remaining);
    }
  }
}

function rootsWithUnsentChanges(doc: Y.Doc, selection?: RecoveryCopySelection): Set<string> | null {
  const baseline = selection?.baseline;
  if (baseline === null || baseline === undefined) return null;
  let synced: Map<number, number>;
  try {
    synced = Y.decodeStateVector(baseline);
  } catch {
    return null;
  }
  const unsentDeletions = selection?.unsentDeletions;
  const deletionsUnknown = unsentDeletions === 'unknown';
  const roots = new Set<object>();
  for (const [client, structs] of doc.store.clients) {
    const from = synced.get(client) ?? 0;
    for (const struct of structs) {
      if (!(struct instanceof Y.Item)) continue;
      const insertedAfterBaseline = struct.id.clock + struct.length > from;
      if (!insertedAfterBaseline && !(deletionsUnknown && struct.deleted)) continue;
      const type = rootOf(struct);
      if (type !== null) roots.add(type);
    }
  }
  const names = new Set(deletionsUnknown ? undefined : unsentDeletions);
  for (const [name, type] of doc.share) if (roots.has(type)) names.add(name);
  return names;
}

export function clientsWithContentBeyond(
  doc: Y.Doc,
  clocks: ReadonlyMap<number, number>,
): ReadonlySet<number> {
  const roots = new Set<object>([doc.getText('source'), doc.getXmlFragment('default')]);
  const clients = new Set<number>();
  for (const [client, structs] of doc.store.clients) {
    const from = clocks.get(client) ?? 0;
    for (let index = structs.length - 1; index >= 0; index--) {
      const struct = structs[index];
      if (struct === undefined || struct.id.clock + struct.length <= from) break;
      const root = struct instanceof Y.Item ? rootOf(struct) : null;
      if (root === null || !roots.has(root)) continue;
      clients.add(client);
      break;
    }
  }
  return clients;
}

export function hasUnsentDocumentContent(
  doc: Y.Doc,
  serverHeldClocks: ReadonlyMap<number, number> | undefined,
  unsentDeletions: ReadonlySet<string>,
): boolean {
  return hasContentChanges(doc, {
    baseline:
      serverHeldClocks === undefined ? null : Y.encodeStateVector(new Map(serverHeldClocks)),
    unsentDeletions,
  });
}

export function hasContentChanges(doc: Y.Doc, selection?: RecoveryCopySelection): boolean {
  const edited = rootsWithUnsentChanges(doc, selection);
  return edited === null || edited.has('source') || edited.has('default');
}

export function sourceBodyHasTextBeyond(doc: Y.Doc, clocks: ReadonlyMap<number, number>): boolean {
  const source = doc.getText('source');
  const bodyStart = stripFrontmatter(source.toString()).frontmatter.length;
  let end = 0;
  for (let item = source._start; item !== null; item = item.right) {
    if (item.deleted || !item.countable) continue;
    end += item.length;
    if (end > bodyStart && item.lastId.clock >= (clocks.get(item.id.client) ?? 0)) return true;
  }
  return false;
}

export interface DocumentMarkdownForm {
  readonly view: 'source' | 'visual';
  readonly markdown: string;
}

function recoverableDocumentForms(
  doc: Y.Doc,
  selection?: RecoveryCopySelection,
): DocumentMarkdownForm[] {
  const source: DocumentMarkdownForm = {
    view: 'source',
    markdown: doc.getText('source').toString(),
  };
  let visual: DocumentMarkdownForm | null = null;
  if (doc.getXmlFragment('default').length > 0) {
    const body = markdownOfFragment(doc.getXmlFragment('default'));
    if (normalizeBridge(body) !== normalizeBridge(stripFrontmatter(source.markdown).body))
      visual = {
        view: 'visual',
        markdown: composeWithSourceHead(source.markdown, body).md,
      };
  }
  const edited = rootsWithUnsentChanges(doc, selection);
  const sourceEdited = edited?.has('source') === true;
  const fragmentEdited = edited?.has('default') === true;
  const forms =
    visual === null
      ? [source]
      : fragmentEdited && !sourceEdited
        ? [visual]
        : sourceEdited && !fragmentEdited
          ? [source]
          : [source, visual];
  return forms.filter((form) => form.markdown.length > 0);
}

export function everyEditedFormHasText(doc: Y.Doc, selection?: RecoveryCopySelection): boolean {
  const edited = rootsWithUnsentChanges(doc, selection);
  const sourceEdited = edited === null || edited.has('source');
  const fragmentEdited = edited?.has('default') === true;
  if (sourceEdited && doc.getText('source').length === 0) return false;
  const fragment = doc.getXmlFragment('default');
  if (fragmentEdited && (fragment.length === 0 || markdownOfFragment(fragment).trim() === ''))
    return false;
  return true;
}

export function documentMarkdownForms(doc: Y.Doc): readonly DocumentMarkdownForm[] {
  return recoverableDocumentForms(doc);
}

export function markdownForms(doc: Y.Doc): ReadonlySet<string> {
  return new Set(recoverableDocumentForms(doc).map((form) => form.markdown));
}

const wordBreaks = new Intl.Segmenter(undefined, { granularity: 'word' });

function holdsDigit({ segment }: Intl.SegmentData): boolean {
  return /\p{N}/u.test(segment);
}

function endOfNumber(
  pieces: Intl.Segments,
  from: Intl.SegmentData | undefined,
  beside: (piece: Intl.SegmentData) => number,
  reach: number,
) {
  let end = from;
  for (let steps = 0; end && holdsDigit(end) && steps < reach; steps++) {
    const next = pieces.containing(beside(end));
    if (!next || !holdsDigit(next)) break;
    end = next;
  }
  return end;
}

function wholeWords(
  pieces: Intl.Segments,
  at: number,
  typed: string,
  reach = Number.POSITIVE_INFINITY,
) {
  const end = at + typed.length;
  const first = pieces.containing(at);
  const last = pieces.containing(end - 1);
  const start = endOfNumber(pieces, first, ({ index }) => index - 1, reach);
  const stop = endOfNumber(pieces, last, ({ index, segment }) => index + segment.length, reach);
  const startsInWord = /^[\p{L}\p{M}]/u.test(typed) || (first && holdsDigit(first));
  const endsInWord = /[\p{L}\p{M}]$/u.test(typed) || (last && holdsDigit(last));
  return {
    from: start && startsInWord ? start.index : at,
    to: stop && endsInWord ? stop.index + stop.segment.length : end,
  };
}

function countWords(text: string, words: string): number {
  let at = text.indexOf(words);
  if (at < 0) return 0;
  const pieces = wordBreaks.segment(text);
  let count = 0;
  for (; at >= 0; at = text.indexOf(words, at + 1)) {
    const { from, to } = wholeWords(pieces, at, words, 1);
    if (from === at && to === at + words.length) count++;
  }
  return count;
}

function visibleText(doc: Y.Doc): string {
  const lines: string[] = [];
  for (const node of doc.getXmlFragment('default').createTreeWalker(() => true))
    if (node instanceof Y.XmlText) lines.push(Y.Text.prototype.toString.call(node));
  return lines.join('\n');
}

function quoteNumber(line: string, pieces: Intl.Segments, start: number, end: number) {
  let left = pieces.containing(start - 1);
  while (left && !left.isWordLike) left = pieces.containing(left.index - 1);
  let right = pieces.containing(end);
  while (right && !right.isWordLike) right = pieces.containing(right.index + right.segment.length);
  return line.slice(left?.index ?? start, right ? right.index + right.segment.length : end).trim();
}

export function missingOfflineWords(
  before: Y.Doc,
  confirmed: ReadonlyMap<number, number>,
  after: Y.Doc,
): string | undefined {
  let written: string | undefined;
  let synced: string | undefined;
  let markdown: string | undefined;
  const original = stripFrontmatter(before.getText('source').toString()).body;
  const deleted = Y.createDeleteSetFromStructStore(after.store);
  for (const node of before.getXmlFragment('default').createTreeWalker(() => true)) {
    if (!(node instanceof Y.XmlText)) continue;
    let line = '';
    const additions: { start: number; end: number; clock: number }[] = [];
    for (let item = node._start; item !== null; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentString)) continue;
      const { client, clock } = item.id;
      const start = Math.max(clock, confirmed.get(client) ?? 0);
      const offset = line.length + start - clock;
      line += item.content.str;
      if (
        offset >= line.length ||
        rangesNotCovered(start, clock + item.length, deleted.clients.get(client) ?? []).length > 0
      )
        continue;
      const last = additions.at(-1);
      if (last?.end === offset && !/\s/u.test(line.slice(offset - 1, offset + 1))) {
        last.end = line.length;
        last.clock = Math.min(start, last.clock);
      } else additions.push({ start: offset, end: line.length, clock: start });
    }
    for (const { start, end } of additions.sort((a, b) => a.clock - b.clock)) {
      const typed = line.slice(start, end);
      const pieces = wordBreaks.segment(line);
      const { from, to } = wholeWords(pieces, start, typed);
      const words = line.slice(from, to).trim();
      if (!/\p{N}/u.test(words) && !/\p{L}.*\p{L}/su.test(typed)) continue;
      written ??= visibleText(before);
      synced ??= visibleText(after);
      if (countWords(synced, words) >= countWords(written, words)) continue;
      if (original.includes(line)) {
        markdown ??= markdownOfFragment(before.getXmlFragment('default'));
        const linesWritten = Math.max(countWords(markdown, line), countWords(written, line));
        if (countWords(original, line) >= linesWritten) continue;
      }
      return /\p{L}/u.test(words) ? words : quoteNumber(line, pieces, from, to);
    }
  }
  return undefined;
}

function isCopyWithOneInsertion(text: string, copy: string): boolean {
  if (text.length < copy.length) return false;
  let head = 0;
  while (head < copy.length && copy[head] === text[head]) head += 1;
  let tail = 0;
  while (tail < copy.length - head && copy[copy.length - 1 - tail] === text[text.length - 1 - tail])
    tail += 1;
  return head + tail === copy.length;
}

export interface CopyAwaitingPage {
  readonly edit: RecoveredEdit;
  readonly deletesHeldText: boolean;
}

export function pageHasAllOf(page: Y.Doc, { edit, deletesHeldText }: CopyAwaitingPage): boolean {
  const source = page.getText('source').toString();
  const visual = composeWithSourceHead(source, markdownOfFragment(page.getXmlFragment('default')));
  return [source, visual.md].some((text) =>
    deletesHeldText ? text === edit.markdown : isCopyWithOneInsertion(text, edit.markdown),
  );
}

export interface KeptForm {
  readonly edit: RecoveredEdit;
  readonly view: DocumentMarkdownForm['view'];
  readonly state: Uint8Array;
}

export interface ClearedPageEdits {
  readonly id: string;
  readonly earlierStates: Set<KeptForm>;
  readonly supersededIds: Set<string>;
}

function supersededBy(
  { view, markdown }: DocumentMarkdownForm,
  snapshot: Y.Snapshot,
  earlierStates: ReadonlySet<KeptForm>,
): KeptForm[] {
  const kept = [...earlierStates];
  const holds = (earlier: KeptForm) =>
    earlier.view === view &&
    isCopyWithOneInsertion(markdown, earlier.edit.markdown) &&
    Y.snapshotContainsUpdate(snapshot, earlier.state);
  return kept.filter(({ edit }) =>
    kept.every((other) => other.edit.id !== edit.id || holds(other)),
  );
}

export function brainInLogs(namespace: string): string {
  return fnv1aDigest(cloudBrainStorageKey(namespace));
}

export type KeepingStep =
  | 'clear-earlier-page'
  | 'clear-open-page'
  | 'clear-queued-edits'
  | 'clear-stored-copy'
  | 'move-late-copy'
  | 'move-queued-edits'
  | 'move-stored-copy'
  | 'offline'
  | 'navigation'
  | 'new-page'
  | 'replaced-page'
  | 'replay-abandoned'
  | 'replay-backup'
  | 'replay-other-page'
  | 'server-restart'
  | 'teardown';

export async function preserveDocument(
  step: KeepingStep,
  scope: RecoveryScope,
  documentPath: string,
  branch: string,
  editorKind: DocumentEditorKind | undefined,
  doc: Y.Doc,
  liveText?: string,
  notify = true,
  reason: RecoveredEditReason = 'merge-unavailable',
  selection?: RecoveryCopySelection,
  serverHeld?: ReadonlySet<string>,
  held?: { readonly by: string; readonly resume: HeldPageResume | undefined },
  cleared?: ClearedPageEdits,
): Promise<RecoveredEdit[]> {
  const edits: RecoveredEdit[] = [];
  const candidates =
    step === 'offline'
      ? [
          {
            view: 'visual' as const,
            markdown: composeWithSourceHead(
              doc.getText('source').toString(),
              markdownOfFragment(doc.getXmlFragment('default')),
            ).md,
          },
        ]
      : recoverableDocumentForms(doc, selection);
  const heldState = held === undefined ? undefined : Y.encodeStateAsUpdate(doc);
  const clearing = cleared && {
    ...cleared,
    state: Y.encodeStateAsUpdate(doc),
    snapshot: Y.snapshot(doc),
  };
  for (const form of candidates) {
    const { markdown, view } = form;
    if (markdown === liveText || serverHeld?.has(markdown) === true) continue;
    const superseded =
      clearing === undefined ? [] : supersededBy(form, clearing.snapshot, clearing.earlierStates);
    const edit = await saveRecoveredEdit(
      scope,
      {
        documentPath,
        branch,
        markdown,
        reason,
        editorKind,
        replaceableBy: clearing?.id,
        ...(held === undefined ? {} : { heldBy: held.by, heldState }),
        ...(held?.resume === undefined ? {} : { resume: held.resume }),
      },
      superseded.map((earlier) => earlier.edit.id),
    );
    edits.push(edit);
    if (held === undefined)
      console.warn(
        JSON.stringify({
          event: 'ok-recovered-edit-kept',
          documentPath,
          ...(scope.namespace === null ? {} : { project: brainInLogs(scope.namespace) }),
          step,
          reason: edit.reason,
          view,
          copyId: edit.id,
        }),
      );
    for (const earlier of superseded) {
      if (earlier.edit.id === edit.id) continue;
      clearing?.earlierStates.delete(earlier);
      clearing?.supersededIds.add(earlier.edit.id);
    }
    if (!notify) continue;
    if (clearing !== undefined && edit.replaceableBy === clearing.id)
      clearing.earlierStates.add({ edit, view, state: clearing.state });
    else showRecoveredEdit(scope, edit);
  }
  return edits;
}

export interface ReplacedLineage {
  readonly unsentState: Uint8Array | null;
  readonly selection: RecoveryCopySelection;
}

export interface RecoveryCopySelection {
  readonly baseline: Uint8Array | null;
  readonly unsentDeletions: ReadonlySet<string> | 'unknown';
}

export function captureReplacedLineage(
  doc: Y.Doc,
  serverSnapshot: Uint8Array,
  durableBaseline: Uint8Array | null,
  selection: RecoveryCopySelection,
): ReplacedLineage | null {
  const epoch = doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
  if (typeof epoch !== 'string' || !carriesOtherLineageEpoch(serverSnapshot, epoch)) return null;
  const authored =
    durableBaseline === null ||
    Y.getState(doc.store, doc.clientID) >
      (Y.decodeStateVector(durableBaseline).get(doc.clientID) ?? 0);
  return { unsentState: authored ? Y.encodeStateAsUpdate(doc) : null, selection };
}

export async function preserveReplacedLineage(
  scope: RecoveryScope,
  documentPath: string,
  branch: string,
  editorKind: DocumentEditorKind | undefined,
  liveDoc: Y.Doc,
  replaced: ReplacedLineage,
  reason: RecoveredEditReason,
  cleared?: ClearedPageEdits,
): Promise<RecoveredEdit[]> {
  if (replaced.unsentState === null) return [];
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, replaced.unsentState);
    const authoredSince = Y.decodeStateVector(Y.encodeStateVector(liveDoc));
    authoredSince.set(liveDoc.clientID, Y.getState(doc.store, liveDoc.clientID));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(liveDoc, Y.encodeStateVector(authoredSince)));
    return await preserveDocument(
      'replaced-page',
      scope,
      documentPath,
      branch,
      editorKind,
      doc,
      undefined,
      true,
      reason,
      replaced.selection,
      undefined,
      undefined,
      cleared,
    );
  } finally {
    doc.destroy();
  }
}

export type RowsRead = readonly Uint8Array[] | 'overdue';

type ConfirmedStoredSource = { readonly epoch: string; readonly snapshot: Y.Snapshot };

export interface RenameRecoveryInput {
  scope: RecoveryScope;
  branch: string;
  fromDocumentPath: string;
  toDocumentPath: string;
  readStoredSource: () => Promise<StoredDocument | null | 'overdue'>;
  liveDoc: Y.Doc | null;
  hasPendingEdits: (stored: ConfirmedStoredSource | null) => boolean;
  hasWaitingSource: () => boolean;
  bufferedAtSource: Uint8Array | null | undefined;
  bufferedAtDestination: Uint8Array | null | undefined;
  queuedBefore: ReplayOutboxEntry | undefined;
  onServerHeldStoredSource: (forms: ReadonlySet<string>) => void;
}

function holdsAll(doc: Y.Doc, edits: Uint8Array): boolean {
  return Y.snapshotContainsUpdate(Y.snapshot(doc), edits);
}

async function preserveOtherPagesQueuedEdits(
  scope: RecoveryScope,
  { branch, documentPath }: ReplayOutboxKey,
  fullState: Uint8Array,
): Promise<void> {
  const otherPage = new Y.Doc();
  try {
    Y.applyUpdate(otherPage, fullState);
    await preserveDocument(
      'move-queued-edits',
      scope,
      documentPath,
      branch,
      undefined,
      otherPage,
      undefined,
      true,
      'document-changed',
    );
  } finally {
    otherPage.destroy();
  }
}

export function copyCanHoldAllOf(fullState: Uint8Array): boolean {
  const page = new Y.Doc();
  try {
    Y.applyUpdate(page, fullState);
    return everyEditedFormHasText(page, {
      baseline: Y.encodeStateVector(page),
      unsentDeletions: 'unknown',
    });
  } finally {
    page.destroy();
  }
}

export async function queueUnsentEdits(
  scope: RecoveryScope,
  key: ReplayOutboxKey,
  doc: Y.Doc,
  edits: ReplayOutboxEntry,
  queuedBefore?: ReplayOutboxEntry,
): Promise<boolean> {
  let replaces = queuedBefore;
  while (true) {
    const queued = await queueReplayOutboxEntry(key, edits, replaces);
    if (typeof queued === 'string') return queued === 'queued';
    replaces = queued.inTheWay;
    if (holdsAll(doc, replaces.fullState)) continue;
    if (!copyCanHoldAllOf(replaces.fullState)) return false;
    await preserveOtherPagesQueuedEdits(scope, key, replaces.fullState);
  }
}

export async function captureRestartEdits(
  scope: RecoveryScope,
  documentPath: string,
  branch: string,
  editorKind: DocumentEditorKind | undefined,
  doc: Y.Doc,
  baseline: Uint8Array | null,
  maxBytes: number,
  requireSameLineage = false,
) {
  const key = { ...scope, branch, documentPath };
  while (true) {
    const fullState = Y.encodeStateAsUpdate(doc);
    const delta = computeUnsyncedUpdate(doc, baseline);
    const edits = { fullState, delta, ...(requireSameLineage ? { requireSameLineage } : {}) };
    let durable = false;
    if (baseline !== null && fullState.length <= maxBytes && delta.length <= maxBytes) {
      try {
        durable = await queueUnsentEdits(scope, key, doc, edits);
      } catch {}
    }
    if (!durable) {
      await preserveDocument(
        'server-restart',
        scope,
        documentPath,
        branch,
        editorKind,
        doc,
        undefined,
        true,
        undefined,
        {
          baseline,
          unsentDeletions: 'unknown',
        },
      );
      const queued = await readReplayOutboxEntry(key);
      if (queued !== null && holdsAll(doc, queued.fullState))
        await consumeReplayOutboxEntry(key, undefined, queued);
    }
    const current = Y.encodeStateAsUpdate(doc);
    if (
      current.length === fullState.length &&
      current.every((byte, index) => byte === fullState[index])
    )
      return durable ? { ...edits, branch, durable } : null;
  }
}

interface RenamedEdits {
  readonly buffered: {
    readonly delta: Uint8Array;
    readonly fullState: Uint8Array;
    readonly branch: string;
    readonly durable: true;
    readonly requireSameLineage: true;
  } | null;
  readonly isCurrent: () => boolean;
  readonly queued: ReplayOutboxEntry | null;
  readonly rowsRead: RowsRead;
}

export async function captureRenamedEdits(input: RenameRecoveryInput): Promise<RenamedEdits> {
  const { scope, branch, fromDocumentPath, bufferedAtDestination, liveDoc } = input;
  const source = { ...scope, branch, documentPath: fromDocumentPath };
  const destination = { ...scope, branch, documentPath: input.toDocumentPath };
  const read = await input.readStoredSource();
  const stored = read === 'overdue' ? null : read;
  const storedDoc = stored?.document ?? null;
  const rowsRead = read === 'overdue' ? read : (stored?.rows ?? []);
  const storedHeldByServer = stored !== null && isHeldByServer(stored);
  const durable = await readReplayOutboxEntry(source);
  const scratch = new Y.Doc();
  let pending = false;
  let confirmedSource: ConfirmedStoredSource | null = null;
  try {
    if (liveDoc !== null) Y.applyUpdate(scratch, Y.encodeStateAsUpdate(liveDoc));
    if (storedDoc !== null) {
      const epoch = storedDoc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
      const sameEpoch =
        liveDoc === null || epoch === liveDoc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
      if (sameEpoch) {
        const confirmed = await isServerSnapshot(storedDoc, stored);
        if (confirmed) input.onServerHeldStoredSource(markdownForms(storedDoc));
        Y.applyUpdate(scratch, Y.encodeStateAsUpdate(storedDoc));
        pending = storedDoc.store.pendingStructs !== null || storedDoc.store.pendingDs !== null;
        if (liveDoc === null) {
          pending ||=
            typeof epoch !== 'string' ||
            epoch.length === 0 ||
            input.hasWaitingSource() ||
            !storedHeldByServer;
        } else if (storedHeldByServer) {
          if (typeof epoch === 'string' && epoch.length > 0)
            confirmedSource = { epoch, snapshot: Y.snapshot(storedDoc) };
        } else {
          const delta = computeUnsyncedUpdate(storedDoc, Y.encodeStateVector(liveDoc));
          pending ||= hasContentChanges(storedDoc, selectionFromDelta(storedDoc, delta, liveDoc));
        }
      } else if (!holdsAll(liveDoc, Y.encodeStateAsUpdate(storedDoc)))
        await preserveDocument(
          'move-stored-copy',
          scope,
          fromDocumentPath,
          branch,
          undefined,
          storedDoc,
          liveDoc.getText('source').toString(),
          true,
          'document-changed',
        );
    }
    const belongs = (edits: Uint8Array, gatheredByThisMove: boolean) => {
      const lineage = lineageEpochOf(scratch);
      return lineage === null ? gatheredByThisMove : replayLineageEpoch(edits) === lineage;
    };
    const join = (edits: Uint8Array) => {
      Y.applyUpdate(scratch, edits);
      pending = true;
    };
    for (const edits of [input.bufferedAtSource, durable?.fullState]) {
      if (edits == null) continue;
      if (belongs(edits, true)) join(edits);
      else if (!holdsAll(scratch, edits)) await preserveOtherPagesQueuedEdits(scope, source, edits);
    }
    let inTheWay: Uint8Array | null = null;
    if (bufferedAtDestination != null) {
      const gatheredByThisMove = bufferedAtDestination === input.queuedBefore?.fullState;
      if (belongs(bufferedAtDestination, gatheredByThisMove)) join(bufferedAtDestination);
      else if (!gatheredByThisMove) inTheWay = bufferedAtDestination;
      else if (!holdsAll(scratch, bufferedAtDestination))
        await preserveOtherPagesQueuedEdits(scope, source, bufferedAtDestination);
    }
    if (!pending) {
      const isCurrent = () => !input.hasPendingEdits(confirmedSource);
      if (isCurrent()) return { buffered: null, isCurrent, queued: durable, rowsRead };
    }
    if (inTheWay !== null) await preserveOtherPagesQueuedEdits(scope, destination, inTheWay);
    let { queuedBefore } = input;
    while (true) {
      const liveEpoch = liveDoc === null ? null : lineageEpochOf(liveDoc);
      if (liveEpoch !== null && liveEpoch !== lineageEpochOf(scratch)) {
        if (queuedBefore !== input.queuedBefore)
          await consumeReplayOutboxEntry(destination, undefined, queuedBefore);
        return captureRenamedEdits(input);
      }
      const liveState = liveDoc === null ? null : Y.encodeStateAsUpdate(liveDoc);
      if (liveState !== null) Y.applyUpdate(scratch, liveState);
      const fullState = Y.encodeStateAsUpdate(scratch);
      const buffered = {
        delta: fullState,
        fullState,
        branch,
        durable: true,
        requireSameLineage: true,
      } as const;
      if (!(await queueUnsentEdits(scope, destination, scratch, buffered, queuedBefore)))
        throw new Error('Cannot durably preserve renamed edits');
      queuedBefore = buffered;
      const isCurrent = () => {
        if (liveDoc === null || liveState === null) return true;
        const current = Y.encodeStateAsUpdate(liveDoc);
        return (
          liveState.length === current.length &&
          liveState.every((byte, index) => byte === current[index])
        );
      };
      if (isCurrent()) return { buffered, isCurrent, queued: durable, rowsRead };
    }
  } finally {
    storedDoc?.destroy();
    scratch.destroy();
  }
}
