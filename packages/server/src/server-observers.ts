/**
 * Client observer cross-CRDT write paths are deleted (not gated) — see precedent #single-writer-cross-crdt-sync. Dispatch
 * model (precedent #bridge-invariants-enforced(settlement-based-propagation)): the observers use `doc.on('afterAllTransactions', ...)` — per-drain,
 * not per-transaction, and not a wall-clock `setTimeout` debounce.
 */

import type { LocalTransactionOrigin } from '@hocuspocus/server';
import type {
  BridgeComposition,
  MarkdownManager,
  PmStructuralNode,
  SerializeBlockMemo,
  StructuralDivergenceReason,
} from '@inkeep/openknowledge-core';
import {
  addsBlankLines,
  applyFastDiff,
  applyIncrementalDiff,
  authoredTextOf,
  BridgeInvariantViolationError,
  BridgeMergeContentLossError,
  bodyEdgeEmpties,
  comparePmStructural,
  composeWithDerivedBody,
  createCodeFenceTracker,
  createMergeBoundarySpace,
  createSerializeBlockMemo,
  DUPLICATION_GATE_MIN_LINE_LENGTH,
  diffLinesFast,
  docEdgeRunsDiffer,
  documentBodyLineEnding,
  documentSourceBytes,
  findDroppedSourceContentInRange,
  fnv1aDigest,
  fragmentHoldsPendingContent,
  growsPastPageLine,
  isParseEquivalentBridge,
  keepsAuthoredText,
  keepsTextPastFormatSigns,
  LEADING_LINE_BREAKS_RE,
  MIN_CARRIED_LEADING_EMPTIES,
  mergeThreeWay,
  normalizeBridge,
  opensWithLineBreak,
  overMultipliedBodyLines,
  parsedBodyOf,
  pendingContentLines,
  prependFrontmatter,
  spellLineEndings,
  splitDocumentHeadBom,
  splitFmBoundarySlot,
  splitUncarriedDocHead,
  stripFrontmatter,
  structuralDivergence,
} from '@inkeep/openknowledge-core';
import {
  applyDiff,
  applySourceEdits,
  isSomebodyWritingIn,
  replaceChangedWords,
  replaceKeepingLetters,
  tryDeleteLines,
} from '@inkeep/openknowledge-core/bridge/apply-diff';
import { composesAmbiguously } from '@inkeep/openknowledge-core/bridge/compose';
import { trimTrailingSpacesAndTabs } from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import { createRegistry } from '@inkeep/openknowledge-core/registry';
import type { JSONContent } from '@tiptap/core';
import type { Node as PMNode, Schema } from '@tiptap/pm/model';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { forgetEditCaches, registerEditCaches } from './bridge-edit-caches.ts';
import {
  hasListBreak,
  noteTypingInSourceBlocks,
  withPreservedFragmentOnlyState,
  withSourceBlocksBeingTypedIn,
} from './bridge-fragment-only-state.ts';
import { detectApplyArmDrop } from './bridge-loss-detector.ts';
import { createBridgeNormalizer } from './bridge-normalizer.ts';
import { attachQuiescenceTracker } from './bridge-quiescence.ts';
import {
  assertBridgeInvariant,
  type BridgeSplitBrainSite,
  emitBridgeSplitBrainRederive,
  emitObserverAPathBFired,
} from './bridge-watchdog.ts';
import { isSystemDoc } from './cc1-broadcast.ts';
import { connectionTraceLinks } from './connection-trace-registry.ts';
import { createDocCanonicalizer, createPageCanonicalizer } from './doc-canonicalizer.ts';
import { withoutEscapeMarks } from './escape-marks.ts';
import {
  escapedTextBesideFormatting,
  readsBackAll,
  readsBackAsPage,
} from './escaped-text-readback.ts';
import { recordFrontmatterEditSurface } from './frontmatter-telemetry.ts';
import {
  LOSS_EVENT_BACKSTOP_TRIP,
  LOSS_EVENT_CHECKPOINT_WRITE,
  LOSS_EVENT_DETECTOR_TRIP,
  LOSS_EVENT_GUARD_DEFER,
  type LossCaptureEventInput,
  type LossCaptureSink,
} from './loss-capture-model.ts';
import {
  computeCapturedSourceSplice,
  computeMapDrivenBodySplice,
  computePublicationLeafSplices,
  createEditorMdastMemo,
  type EditorMdastMemo,
  type SerializedEditorBody,
  serializeEditorBody,
} from './map-driven-splice.ts';
import { mergeCarriesEdits, mergeHoldsNewWords } from './merge-carries-edits.ts';
import {
  incrementBridgeMergeContentGrowth,
  incrementBridgeMergeContentLoss,
  incrementBridgeSplitBrainRederives,
  incrementDeriveTimingDeferForceResolved,
  incrementMapDrivenSpliceApplied,
  incrementMapDrivenSpliceFallback,
  incrementMapDrivenSpliceMemoHit,
  incrementMapDrivenSpliceMemoSkip,
  incrementObserverAApplyLoss,
  incrementObserverADuplicationRederives,
  incrementObserverAMergesInDoubt,
  incrementObserverAPathBFires,
  incrementObserverAResidualMergeRuns,
  incrementObserverAResidualMergeSpliceBlockedLossy,
  incrementObserverAResidualMergeSpliceLanded,
  incrementObserverAResidualMergeSpliceUnavailable,
  incrementProducerGuardFires,
  incrementProducerGuardFiresSuppressed,
  incrementReDeriveBackstopTripped,
  incrementRederivesBeforeAgentWrite,
  incrementServerObserverError,
  incrementServerObserverFire,
  type MapDrivenSpliceFallbackReason,
  type ResidualMergeSpliceUnavailableReason,
  recordSerializeBlockMemoReport,
} from './metrics.ts';
import { createObserverTelemetry, type ObserverTelemetryMode } from './observer-telemetry.ts';
import { type ParseEquivalenceMemo, watchEmbedLookups } from './parse-equivalence-memo.ts';
import {
  type PreDrainController,
  type PreDrainOpInput,
  type PreDrainVerdict,
  planPreDrain,
} from './pre-drain-discriminator.ts';
import { createPrintedTextReader, type PrintedTextReader } from './printed-text.ts';
import { getLogger, LOG_PATH } from './runtime-logger.ts';
import { noteSourceWriters, recentSourceWriters, spacesBeingTyped } from './source-writers.ts';
import { returnStrandedProperties } from './stranded-properties.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';
import {
  awaitsSpelling,
  mayAwaitSpelling,
  readSource,
  stopSpellingWait,
} from './waiting-spelling.ts';

const log = getLogger('server-observers');

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

const totalLength = (parts: readonly string[]): number =>
  parts.reduce((n, part) => n + part.length, 0);

/**
 * Transaction origin for server observer cross-CRDT writes: an object reference per precedent #typed-transaction-origins,
 * because identity matching in `Set.has`, `trackedOrigins` and the bridge watcher's enforcing sets
 * needs the exact ref. `skipStoreHooks` breaks the observer-persistence-watcher feedback loop.
 */
export const OBSERVER_SYNC_ORIGIN = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'observer-sync' },
} as const satisfies LocalTransactionOrigin;

/** Compile-time extension of precedent #typed-transaction-origins. */
export type PairedWriteOrigin = LocalTransactionOrigin & {
  readonly context: {
    readonly origin: string;
    readonly paired: true;
  };
};

/** Semantic match (precedent #typed-transaction-origins extension). */
export const isPairedWriteOrigin = (origin: unknown): origin is PairedWriteOrigin => {
  if (origin == null || typeof origin !== 'object') return false;
  const ctx = (origin as { context?: { paired?: boolean } }).context;
  return ctx?.paired === true;
};

const isConnectionOrigin = (origin: unknown): boolean =>
  origin != null &&
  typeof origin === 'object' &&
  (origin as { source?: unknown }).source === 'connection';

export function shouldRethrowBridgeMergeLoss(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'test' || env.OK_RETHROW_BRIDGE_LOSS === '1';
}

export interface ProducerGuardViolationInfo {
  documentPath?: string;
  reason: StructuralDivergenceReason;
  detail: string;
}

export class ProducerGuardViolationError extends Error {
  readonly info: ProducerGuardViolationInfo;
  constructor(info: ProducerGuardViolationInfo) {
    super(
      `Observer-A producer guard: serialize output failed structural legality (${info.reason}: ${info.detail})`,
    );
    this.name = 'ProducerGuardViolationError';
    this.info = info;
  }
}

const PRODUCER_GUARD_DANGER_TYPES = new Set(['jsxComponent', 'table', 'tableCell', 'tableHeader']);

const isSpellingAttr = (name: string) =>
  name.startsWith('source') || name === 'position' || name === 'originalSpan';

function withoutNotes(node: PmStructuralNode): PmStructuralNode {
  const isNote = ({ type, marks }: PmStructuralNode) =>
    type === 'commentBlock' || marks?.some((mark) => mark.type === 'comment');
  const content = node.content?.filter((child) => !isNote(child)).map(withoutNotes);
  return content === undefined ? node : { ...node, content };
}

/**
 * Drain-count based, so it stays honest under the no-wall-clock rule (precedent #bridge-invariants-enforced(settlement-based-propagation)): the bound
 * is "how many re-derive drains have been withheld," never elapsed time.
 */
const MAX_DERIVE_TIMING_DEFERS = 8;

/** Drain-count based (never wall-clock, precedent #bridge-invariants-enforced(settlement-based-propagation)). */
const MAX_REDERIVE_ROUNDS = 8;

const MERGE_BOUNDARY_SITE = 'merge-boundary';

const componentRegistry = createRegistry();

function hasRegisteredComponent(node: PmStructuralNode): boolean {
  if (node.type === 'jsxComponent') {
    const name = node.attrs?.componentName;
    return typeof name === 'string' && componentRegistry.has(name);
  }
  return node.content?.some(hasRegisteredComponent) ?? false;
}

function fragmentContainsDangerSpace(node: PmStructuralNode): boolean {
  if (node.type && PRODUCER_GUARD_DANGER_TYPES.has(node.type)) return true;
  if (node.content) {
    for (const child of node.content) {
      if (fragmentContainsDangerSpace(child)) return true;
    }
  }
  return false;
}

function dangerSpaceLocator(node: PmStructuralNode): string {
  const present = new Set<string>();
  const walk = (n: PmStructuralNode): void => {
    if (n.type && PRODUCER_GUARD_DANGER_TYPES.has(n.type)) present.add(n.type);
    if (n.content) for (const child of n.content) walk(child);
  };
  walk(node);
  return [...present].sort().join(',');
}

interface YTextMapDrivenSplice {
  readonly spliceStart: number;
  readonly spliceEnd: number;
  readonly newSlice: string;
  readonly keepsOtherBlockSpelling?: true;
}

interface TryComputeMapDrivenSpliceArgs {
  readonly editorHolds?: (body: string) => boolean;
  readonly currentText: string;
  readonly lastSyncedXmlMd: string;
  readonly mdManager: MarkdownManager;
  readonly documentPath: string | undefined;
  readonly mdastMemo: EditorMdastMemo;
  readonly serializedNewPm: SerializedEditorBody;
  readonly normalized: (text: string) => string;
  readonly normalizedTarget: string;
  readonly onResidualFallback?: (reason: MapDrivenSpliceFallbackReason) => void;
  readonly telemetry: boolean;
}

let mapDrivenParseErrorWarned = false;

export function __resetMapDrivenParseErrorWarnForTests(): void {
  mapDrivenParseErrorWarned = false;
}

function warnOnceMapDrivenParseError(documentPath: string | undefined, err: unknown): void {
  if (mapDrivenParseErrorWarned) return;
  mapDrivenParseErrorWarned = true;
  log.warn(
    { documentPath: documentPath ?? 'unknown', err: toError(err) },
    `[Server Observer A] Map-driven splice parse/serialize threw (doc: ${documentPath ?? 'unknown'}); drains fall back to the incremental diff (warned once; further failures count in mapDrivenSpliceFallback only)`,
  );
}

let memoComposeFailureWarned = false;

export function __resetMemoComposeFailureWarnForTests(): void {
  memoComposeFailureWarned = false;
}

function warnOnceMemoComposeFailure(documentPath: string | undefined, err: unknown): void {
  if (memoComposeFailureWarned) return;
  memoComposeFailureWarned = true;
  log.warn(
    { documentPath: documentPath ?? 'unknown', err: toError(err) },
    `[Server Observer A] Spliced-body memo composition threw (doc: ${documentPath ?? 'unknown'}); the splice is unaffected and the next drain re-parses (warned once; further failures count in mapDrivenSpliceMemoSkips only)`,
  );
}

function tryComputeMapDrivenSplice(
  args: TryComputeMapDrivenSpliceArgs,
): YTextMapDrivenSplice | null {
  const {
    currentText,
    lastSyncedXmlMd,
    mdManager,
    documentPath,
    mdastMemo,
    serializedNewPm,
    normalized,
    normalizedTarget,
    onResidualFallback,
    telemetry,
  } = args;
  const countsSpliceMetrics = telemetry && onResidualFallback === undefined;
  const countFallback = (reason: MapDrivenSpliceFallbackReason): void => {
    if (onResidualFallback) onResidualFallback(reason);
    else if (telemetry) incrementMapDrivenSpliceFallback(reason);
  };
  const newPmJson = serializedNewPm.json;
  if (currentText !== lastSyncedXmlMd) {
    countFallback('text-mismatch');
    return null;
  }
  if (documentPath !== undefined && isSystemDoc(documentPath)) {
    countFallback('synthetic-doc');
    return null;
  }

  const oldBody = parsedBodyOf(currentText);
  const bodyOffset = currentText.length - oldBody.length;
  const splice = computeMapDrivenBodySplice(oldBody, newPmJson, mdManager, {
    editorHolds: args.editorHolds,
    onFallback: (reason, err) => {
      countFallback(reason);
      if (telemetry && reason === 'parse-error') warnOnceMapDrivenParseError(documentPath, err);
    },
    onMemoHit: () => {
      if (countsSpliceMetrics) incrementMapDrivenSpliceMemoHit();
    },
    onMemoSkip: (reason, err) => {
      if (countsSpliceMetrics) incrementMapDrivenSpliceMemoSkip(reason);
      if (telemetry && reason === 'compose-failed') warnOnceMemoComposeFailure(documentPath, err);
    },
    memo: mdastMemo,
    serializedNewPm,
    reparse: {
      accept: (candidate) =>
        normalized(
          currentText.slice(0, bodyOffset + candidate.spliceStart) +
            candidate.newSlice +
            currentText.slice(bodyOffset + candidate.spliceEnd),
        ) === normalizedTarget,
      onOutcome: (outcome) => {
        if (telemetry) setActiveSpanAttributes({ 'observer.a.splice.reparse': outcome });
      },
    },
    lineEnding: documentBodyLineEnding(currentText),
  });
  if (!splice) return null;

  return {
    ...splice,
    spliceStart: bodyOffset + splice.spliceStart,
    spliceEnd: bodyOffset + splice.spliceEnd,
  };
}

function paragraphTextEdit(event: Y.YTextEvent) {
  const [block, child] = event.path;
  if (event.path.length !== 2 || typeof block !== 'number' || typeof child !== 'number') return;
  const delta = event.delta;
  let start = 0;
  let removed = 0;
  let inserted = '';
  for (const [index, op] of delta.entries()) {
    if (op.attributes) return;
    if (index === 0 && op.retain !== undefined) start = op.retain;
    else if (op.delete !== undefined && removed === 0) removed = op.delete;
    else if (typeof op.insert === 'string' && inserted === '') inserted = op.insert;
    else return;
  }
  if ((removed === 0 && inserted === '') || /[\r\n]/.test(inserted)) return;
  return { block, child, start, removed, inserted };
}

function editedOnlyByPeers(transactions: readonly Y.Transaction[]): boolean {
  return transactions.every(
    (transaction) =>
      transaction.origin !== OBSERVER_SYNC_ORIGIN && !isPairedWriteOrigin(transaction.origin),
  );
}

function interiorGapSplices(source: string, before: string, after: string) {
  const body = parsedBodyOf(source);
  const [parts, was, now] = [body, before, after].map((text) => text.split(/(^.*\S.*$)/m));
  if (parts.length !== was.length || was.length !== now.length) return;
  const splices: YTextMapDrivenSplice[] = [];
  let spliceEnd = source.length - body.length + parts[0].length;
  for (let i = 1; i < now.length - 1; i++) {
    const gap = parts[i];
    spliceEnd += gap.length;
    if (now[i] === was[i]) continue;
    if (i % 2 === 1) return;
    if (was[i] !== gap.replaceAll('\r\n', '\n')) continue;
    const endings = gap.match(/\r?\n/g) ?? ['\n'];
    let line = 0;
    const next = now[i].replaceAll('\n', () => endings[line++] ?? endings[0]);
    let kept = 0;
    while (gap[kept] === next[kept]) kept++;
    const spliceStart = spliceEnd - gap.length + kept;
    splices.push({ spliceStart, spliceEnd, newSlice: next.slice(kept) });
  }
  return splices;
}

function leadingParagraphs(fragment: Y.XmlFragment): Y.XmlElement[] {
  const paragraphs: Y.XmlElement[] = [];
  let child = fragment.firstChild;
  while (child instanceof Y.XmlElement && child.nodeName === 'paragraph' && child.length === 0) {
    paragraphs.push(child);
    child = child.nextSibling;
  }
  return child === null ? [] : paragraphs;
}

interface HeadWitness {
  readonly count: number;
  readonly run: string;
  readonly usual: string;
  readonly exceptions: ReadonlyMap<Y.XmlElement, string> | undefined;
}

function leadingBreakRun(source: string): string | undefined {
  return LEADING_LINE_BREAKS_RE.exec(splitDocumentHeadBom(parsedBodyOf(source)).source)?.[0];
}

function readHeadWitness(source: string, fragment: Y.XmlFragment): HeadWitness | undefined {
  const run = leadingBreakRun(source);
  if (run === undefined) return;
  const paragraphs = leadingParagraphs(fragment);
  const endings = run.match(/\r?\n/g) ?? [];
  if (endings.length < MIN_CARRIED_LEADING_EMPTIES && paragraphs.length !== endings.length) return;
  const count = paragraphs.length === endings.length ? paragraphs.length : 0;
  const usual = count > 0 && source.includes('\r\n') ? documentBodyLineEnding(source) : '\n';
  const exceptions = endings.flatMap((ending, i): [Y.XmlElement, string][] =>
    count > 0 && ending !== usual ? [[paragraphs[i], ending]] : [],
  );
  return {
    count,
    run,
    usual,
    exceptions: exceptions.length ? new Map(exceptions) : undefined,
  };
}

function takesOutLineBeingWritten(
  ytext: Y.Text,
  currentText: string,
  { spliceStart, spliceEnd, newSlice }: YTextMapDrivenSplice,
): boolean {
  const linesOfWords = (text: string) => text.match(/[\p{L}\p{N}].*/gu)?.length ?? 0;
  const taken = currentText.slice(spliceStart, spliceEnd);
  if (linesOfWords(newSlice) >= linesOfWords(taken)) return false;
  return isSomebodyWritingIn(ytext, spliceStart, spliceEnd, recentSourceWriters(ytext.doc));
}

function readsTheSame(mdManager: MarkdownManager, text: string, other: string): boolean {
  return (
    text === other ||
    !structuralDivergence(mdManager.parseWithFallback(text), mdManager.parseWithFallback(other))
  );
}

function applyMapDrivenSplice(
  ytext: Y.Text,
  currentText: string,
  splice: YTextMapDrivenSplice,
  mdManager: MarkdownManager,
  keepsWords = false,
): void {
  const removed = currentText.slice(splice.spliceStart, splice.spliceEnd);
  const left = currentText.slice(0, splice.spliceStart);
  const right = currentText.slice(splice.spliceEnd);
  const typed = spacesBeingTyped(ytext, splice.spliceStart, removed, splice.newSlice);
  const spaced = typed.reduceRight(
    (text, { to }) => `${text.slice(0, to)} ${text.slice(to)}`,
    splice.newSlice,
  );
  const kept = readsTheSame(mdManager, splice.newSlice, spaced) ? typed : [];
  const added = kept.length ? spaced : splice.newSlice;
  const line = { left, removed, added, right };
  const writers = recentSourceWriters(ytext.doc);
  if (tryDeleteLines(ytext, splice.spliceStart, line, writers)) return;
  if (
    splice.spliceEnd === currentText.length &&
    removed.endsWith('\n') &&
    added.length > removed.length &&
    added.startsWith(removed) &&
    /\S/.test(removed)
  ) {
    ytext.insert(splice.spliceEnd, added.slice(removed.length));
    return;
  }
  const replace: typeof replaceChangedWords = keepsWords
    ? replaceChangedWords
    : replaceKeepingLetters;
  let oldEnd = removed.length;
  let newEnd = splice.newSlice.length;
  for (const { from, to } of [{ from: -1, to: 0 }, ...kept].toReversed()) {
    const before = removed.slice(from + 1, oldEnd);
    const after = splice.newSlice.slice(to, newEnd);
    if (before !== after) replace(ytext, splice.spliceStart + from + 1, before, after, writers);
    oldEnd = from;
    newEnd = to;
  }
}

const preDrainControllers = new WeakMap<Y.Doc, PreDrainController>();

export function getPreDrainController(doc: Y.Doc): PreDrainController | undefined {
  return preDrainControllers.get(doc);
}

const convergedFragmentWitnesses = new WeakMap<Y.Doc, () => string>();

export function getConvergedFragmentWitness(doc: Y.Doc): string | undefined {
  return convergedFragmentWitnesses.get(doc)?.();
}

const externalEditorRecencies = new WeakMap<Y.Doc, () => number | undefined>();

export function getLastExternalEditorChangeMs(doc: Y.Doc): number | undefined {
  return externalEditorRecencies.get(doc)?.();
}

export type ObservedBridgeState = 'clean' | 'dirty' | 'deferred' | 'failed';

interface BridgeSettlementProbe {
  readonly state: () => ObservedBridgeState;
  readonly clearFailure: (converged: () => boolean) => boolean;
  readonly settlePendingFragment: () => boolean;
  readonly publicationReady: () => boolean;
}

const bridgeSettlementProbes = new WeakMap<Y.Doc, BridgeSettlementProbe>();

export function readObservedBridgeState(doc: Y.Doc): ObservedBridgeState | undefined {
  return bridgeSettlementProbes.get(doc)?.state();
}

export function settlePendingFragmentForPublication(doc: Y.Doc): boolean {
  return bridgeSettlementProbes.get(doc)?.settlePendingFragment() === true;
}

export function isFragmentSettledForPublication(doc: Y.Doc): boolean {
  return bridgeSettlementProbes.get(doc)?.publicationReady() === true;
}

export function clearObservedBridgeFailure(doc: Y.Doc, converged: () => boolean): boolean {
  return bridgeSettlementProbes.get(doc)?.clearFailure(converged) ?? true;
}

type ObserverLoss = Omit<LossCaptureEventInput, 'documentPath' | 'writerId'>;

export type ObserverDispatchKind = 'none' | 'a' | 'b';

type ObserverDispatchHook = (kind: ObserverDispatchKind) => void;

export interface AttachedFragment {
  readonly fragmentBody: string;
  readonly canonicalSource?: { readonly body: string; readonly canonical: string };
  readonly beforeUnwrittenEdits?: { readonly page: Y.XmlFragment; readonly isTextAsThen: boolean };
}

export interface SetupServerObserversOpts {
  maxMergedSourceBytes?: number;
  doc: Y.Doc;
  xmlFragment: Y.XmlFragment;
  ytext: Y.Text;
  mdManager: MarkdownManager;
  schema: Schema;
  documentPath?: string;
  telemetry?: ObserverTelemetryMode;
  resolveEmbed?: (basename: string, sourcePath: string) => string | null;
  resolveSize?: (basename: string, sourcePath: string) => number | null;
  onDispatch?: ObserverDispatchHook;
  mergeThreeWay?: typeof mergeThreeWay;
  deferGuardEnabled?: boolean;
  lossDetectorEnabled?: boolean;
  fixedPointBackstopEnabled?: boolean;
  preDrainEnabled?: boolean;
  lossRing?: LossCaptureSink;
  onDeriveTimingDefer?: (snapshot: { canonicalWitness: string; rawWitness: string }) => void;
  onReDeriveBackstop?: (rounds: number) => void;
  onSaveHeld?: (isHeld: boolean) => void;
  attachedFragment?: AttachedFragment;
  isPageReadFromText?: boolean;
  parseEquivalenceMemo?: ParseEquivalenceMemo;
  __testApplyLossInjector?: (ytext: Y.Text) => void;
}

/**
 * Split-brain settlement predicate (the precedent #ytext-is-truth comparison): true when a drain is about to
 * settle with Y.Text and the canonical fragment serialization (`md`) diverged beyond
 * `normalizeBridge` tolerance.
 */
function settlesSplitBrain(
  settledText: string,
  md: string,
  normMdPre?: string,
  normSettledPre?: string,
): boolean {
  return (
    settledText !== md &&
    (normSettledPre ?? normalizeBridge(settledText)) !== (normMdPre ?? normalizeBridge(md))
  );
}

const holdsHighlightTag = (text: string): boolean => text.includes('<mark');

function highlightsLineBreak(page: PMNode): boolean {
  let found = false;
  page.descendants((node) => {
    const breaks = node.type.name === 'hardBreak' || node.text?.includes('\n');
    if (breaks && node.marks.some(({ type }) => type.name === 'highlight')) found = true;
  });
  return found;
}

function carrierKind(child: Y.XmlElement | Y.XmlText | Y.XmlHook): string {
  if (child instanceof Y.XmlElement) return child.nodeName;
  if (child instanceof Y.XmlText) return '#text';
  return '#hook';
}

function mintingClientId(child: Y.XmlElement | Y.XmlText | Y.XmlHook): number | undefined {
  return child._item?.id.client;
}

function keepUnprintedTrailingSpaces(base: string, previous: string, printed: string): string {
  if (base === previous || !/[ \t]$/m.test(base)) return printed;
  const lines = base.split('\n');
  const trimmed = lines.map(trimTrailingSpacesAndTabs);
  const comparable = trimmed.join('\n');
  const matches = (page: string) => {
    const matched = new Map<number, number>();
    let raw = 0;
    let shown = 0;
    for (const { added, removed, value } of diffLinesFast(`${comparable}\n`, `${page}\n`)) {
      const count = value.split('\n').length - 1;
      if (!added && !removed) {
        for (let i = 0; i < count; i++) {
          if (lines[raw + i] !== trimmed[raw + i]) matched.set(raw + i, shown + i);
        }
      }
      if (!added) raw += count;
      if (!removed) shown += count;
    }
    return matched;
  };
  const before = matches(previous);
  if (before.size === 0) return printed;
  const result = printed.split('\n');
  for (const [raw, shown] of matches(printed)) {
    if (before.has(raw)) result[shown] = lines[raw];
  }
  return result.join('\n');
}

const holdsText = (line: string): boolean => /[^\s>]/.test(line);

function withoutUnwrittenBlanks(base: string, page: string, source: string): string {
  const [before, now, written] = [base, page, source].map((text) =>
    text.split('\n').filter(holdsText),
  );
  if (written.length !== before.length) return base;
  const shift = now.length - before.length;
  const goesOn = (line: string, at: number): boolean =>
    [now[at], now[at + shift]].some((shown = '') => shown !== line && shown.startsWith(line));
  let at = -1;
  return base
    .split('\n')
    .map((line) => {
      if (!holdsText(line)) return line;
      at += 1;
      const isUnwritten =
        line.endsWith(' ') && written[at] === trimTrailingSpacesAndTabs(written[at]);
      return isUnwritten && goesOn(line, at) ? trimTrailingSpacesAndTabs(line) : line;
    })
    .join('\n');
}

const collapseSpaces = (s: string): string => s.replace(/\s+/g, ' ').trim();

const HARD_BREAK_SPACES_RE = /(?<=[^ \t\n]) {2,}(?=\r?\n[ \t>]*[^ \t\r\n>])/g;

const collapseSpacesKeepingBreaks = (s: string): string =>
  collapseSpaces(s.replace(HARD_BREAK_SPACES_RE, '\\'));

const fencedLinesOf = (s: string): string =>
  s.split('\n').filter(createCodeFenceTracker()).join('\n');

const stripInlineMarkerChars = (s: string): string => s.replace(/[*_~`]+/g, '');

function xmlBareText(s: string): string {
  return collapseSpaces(
    stripInlineMarkerChars(
      s
        .replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&'),
    ),
  );
}

function markdownBareText(line: string): string {
  return collapseSpaces(
    stripInlineMarkerChars(
      line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\\([\\`*_{}[\]()#+\-.!><])/g, '$1'),
    ),
  );
}

export function findRaceDuplicatedSpans(
  xmlFragment: Y.XmlFragment,
  serverClientId: number,
  overMultipliedLines: readonly string[],
): boolean {
  if (overMultipliedLines.length === 0) return false;
  const children = xmlFragment
    .toArray()
    .map((child) => ({ child, bareText: xmlBareText(child.toString()) }));
  for (const line of overMultipliedLines) {
    const bareLine = markdownBareText(line);
    if (bareLine.length < DUPLICATION_GATE_MIN_LINE_LENGTH) continue;
    const serverKinds = new Set<string>();
    const foreignKinds = new Set<string>();
    for (const { child, bareText } of children) {
      if (!bareText.includes(bareLine)) continue;
      const client = mintingClientId(child);
      if (client === undefined) continue;
      if (client === serverClientId) serverKinds.add(carrierKind(child));
      else foreignKinds.add(carrierKind(child));
    }
    for (const s of serverKinds) {
      for (const f of foreignKinds) {
        if (s !== f) return true;
      }
    }
  }
  return false;
}

interface EditCaches {
  readonly mdast: EditorMdastMemo;
  readonly blocks: SerializeBlockMemo;
  readonly printedText: PrintedTextReader;
}

/** Dispatch (precedent #bridge-invariants-enforced(settlement-based-propagation)): Observer callbacks only flag dirty state. */
export function setupServerObservers(opts: SetupServerObserversOpts): () => void {
  const { doc, xmlFragment, ytext, mdManager, schema } = opts;
  const telemetry = createObserverTelemetry(opts.telemetry);
  const recordObserverLoss = (loss: ObserverLoss): void => {
    if (!telemetry.enabled) return;
    void opts.lossRing?.record({ ...loss, documentPath: opts.documentPath ?? '', writerId: null });
  };

  const handleBridgeMergeLoss = (err: BridgeMergeContentLossError): void => {
    const verbose = process.env.OK_TELEMETRY_VERBOSE === '1';
    telemetry.effect(() =>
      console.warn(
        JSON.stringify({
          ...err.toLog({ verbose }),
          [LOG_PATH]: opts.documentPath ?? null,
          timestamp: new Date().toISOString(),
        }),
      ),
    );
    if (err.info.which === 'growth') telemetry.effect(() => incrementBridgeMergeContentGrowth());
    else if (err.info.which !== 'page-limit')
      telemetry.effect(() => incrementBridgeMergeContentLoss());
    recordObserverLoss({
      event: LOSS_EVENT_DETECTOR_TRIP,
      direction: 'a',
      site: MERGE_BOUNDARY_SITE,
      ...(err.info.which === 'page-limit'
        ? { candidateBytes: err.info.candidateBytes }
        : { lostLen: totalLength(err.info.lostSubstrings) }),
      which: err.info.which,
    });
  };

  const recordSplitBrainRederive = (site: BridgeSplitBrainSite): void => {
    drainDidCorrectiveWork = true;
    pendingSplitBrainRederive = true;
    if (!telemetry.enabled) return;
    try {
      if (emitBridgeSplitBrainRederive(site, opts.documentPath)) {
        incrementBridgeSplitBrainRederives();
        console.warn(
          JSON.stringify({
            event: 'bridge-split-brain-rederive',
            'doc.name': opts.documentPath ?? null,
            site,
          }),
        );
      }
    } catch (telErr) {
      log.warn({ err: telErr }, '[Server Observer A] Split-brain telemetry failed');
    }
  };

  const recordGuardDefer = (pendingLines: readonly string[]): void => {
    void opts.lossRing?.record({
      event: LOSS_EVENT_GUARD_DEFER,
      documentPath: opts.documentPath ?? '',
      writerId: null,
      direction: 'b',
      lostLen: totalLength(pendingLines),
    });
  };

  const detectObserverAApplyLoss = (
    intendedMd: string,
    normIntended: string,
    appliedYText: string,
    normApplied: string,
  ): void => {
    if (opts.lossDetectorEnabled === false) return;
    const dropped = detectApplyArmDrop(intendedMd, normIntended, appliedYText, normApplied);
    if (dropped.length === 0) return;
    telemetry.effect(() => incrementObserverAApplyLoss());
    recordObserverLoss({
      event: LOSS_EVENT_DETECTOR_TRIP,
      direction: 'a',
      site: 'observer-a-apply',
      lostLen: totalLength(dropped),
      digest: fnv1aDigest(dropped.join('\n')),
    });
  };

  const forceResolveExhaustedDefer = (pendingLines: readonly string[]): void => {
    telemetry.effect(() => incrementDeriveTimingDeferForceResolved());
    recordObserverLoss({
      event: LOSS_EVENT_CHECKPOINT_WRITE,
      direction: 'b',
      site: 'derive-timing-exhaustion',
      lostLen: totalLength(pendingLines),
    });
  };

  const tripReDeriveBackstop = (rounds: number): void => {
    bDirectionFrozen = true;
    telemetry.effect(() => incrementReDeriveBackstopTripped());
    opts.onReDeriveBackstop?.(rounds);
    recordObserverLoss({
      event: LOSS_EVENT_BACKSTOP_TRIP,
      direction: 'b',
      site: 'rederive-backstop',
    });
  };

  const textEdits = new WeakMap<Y.Transaction, NonNullable<ReturnType<typeof paragraphTextEdit>>>();
  let lastSyncedCanonicalMd = '';
  let lastSyncedYTextBytes = '';
  let textsBesideStandingPage: readonly string[] = [];
  let headWitness: HeadWitness | undefined;
  const { normalized, forgetAllBut } = createBridgeNormalizer();
  let editCaches: EditCaches | undefined;
  let editCachesUsedAt = 0;
  const useEditCaches = (): EditCaches => {
    editCachesUsedAt = Date.now();
    if (editCaches === undefined) {
      const mdast = createEditorMdastMemo();
      editCaches = {
        mdast,
        blocks: createSerializeBlockMemo(
          telemetry.enabled ? recordSerializeBlockMemoReport : undefined,
        ),
        printedText: createPrintedTextReader(mdManager, mdast),
      };
    }
    return editCaches;
  };
  let canonicalWitnessCoherent = false;
  let xmlDirty = false;
  let textDirty = false;
  let lastExternalYtextChangeMs = 0;
  let lastExternalEditorChangeMs = 0;

  const deferGuardEnabled = opts.deferGuardEnabled !== false;
  let lastConvergedFragmentMd = '';
  let fragmentMutatedSinceConverge = false;
  let textLacksPageEdits = false;
  let consecutiveDeriveTimingDefers = 0;
  let pendingDuplicationRecovery = false;
  let pendingSplitBrainRederive = false;
  let didLastWriteFail = false;

  let isSaveHeld: boolean | undefined;
  const reportSaveHeld = (isHeld: boolean): void => {
    if (isHeld === isSaveHeld) return;
    isSaveHeld = isHeld;
    opts.onSaveHeld?.(isHeld);
  };

  const fixedPointBackstopEnabled = opts.fixedPointBackstopEnabled !== false;
  const preDrainEnabled = opts.preDrainEnabled !== false;
  const REDERIVE_DIGEST_RING = MAX_REDERIVE_ROUNDS;
  const recentSettledDigests: string[] = [];
  let oscillationRun = 0;
  let bDirectionFrozen = false;
  let drainDidCorrectiveWork = false;
  let drainReachedRawFixedPoint = false;
  let drainDeferred = false;
  let drainRefusedMerge = false;

  /**
   * STOP: the Path A/B router strict-compares this witness against
   * `ytext.toString()`, except on the first edit under `openedHighlight`, which
   * starts from the text as opened. The body of `mergeThreeWay`'s diverged-branch base
   * must be a true Y.Text ancestor. It must only ever hold a real Y.Text byte
   * snapshot — never assign a serialized/recomposed string here.
   * `recordDivergedAttachBaselines` is the one existing exception; its
   * reason and open follow-ups are recorded under precedent #minimal-crdt-mutation-in-bridges(diff3-dmp-merge).
   */
  const refreshRawWitness = (): void => {
    lastSyncedYTextBytes = ytext.toString();
    headWitness = readHeadWitness(lastSyncedYTextBytes, xmlFragment);
  };

  const refreshYTextWitness = (): void => {
    refreshRawWitness();
    canonicalWitnessCoherent = false;
  };

  const recordSettledBaselines = (canonicalMd: string): void => {
    lastSyncedCanonicalMd = canonicalMd;
    textsBesideStandingPage = [];
    refreshYTextWitness();
    canonicalWitnessCoherent = canonicalMd !== '';
    if (fixedPointBackstopEnabled && canonicalMd !== '' && lastSyncedYTextBytes === canonicalMd) {
      drainReachedRawFixedPoint = true;
    }
  };

  const recordDivergedAttachBaselines = (canonicalMd: string): void => {
    lastSyncedCanonicalMd = canonicalMd;
    lastSyncedYTextBytes = canonicalMd;
    headWitness = undefined;
    canonicalWitnessCoherent = false;
  };

  const refreshCanonicalWitnessOnly = (canonicalMd: string): void => {
    lastSyncedCanonicalMd = canonicalMd;
    canonicalWitnessCoherent = false;
  };

  /**
   * The same-drain Observer B re-derive the caller enqueues then rebuilds the fragment from Y.Text
   * (Y.Text-is-truth, precedent #ytext-is-truth), so the split-brain state converges.
   */
  const recordSplitBrainRecoveryBaselines = (canonicalMd: string): void => {
    lastSyncedCanonicalMd = canonicalMd;
    lastSyncedYTextBytes = ytext.toString();
    headWitness = undefined;
    canonicalWitnessCoherent = true;
  };

  const readCurrentFm = (): string => stripFrontmatter(ytext.toString()).frontmatter;

  const composeDerivedBodyMd = (frontmatter: string, derivedBody: string): BridgeComposition => {
    const { slot } = splitFmBoundarySlot(frontmatter, stripFrontmatter(ytext.toString()).body);
    return composeWithDerivedBody(frontmatter, slot + derivedBody);
  };

  const observerParseOpts =
    opts.resolveEmbed && opts.documentPath
      ? {
          resolveEmbed: opts.resolveEmbed,
          resolveSize: opts.resolveSize,
          sourcePath: opts.documentPath,
        }
      : undefined;

  const embedLookups = watchEmbedLookups(opts);
  const parseSurface = { ...embedLookups.resolvers, documentPath: opts.documentPath };
  const canonicalizeBody = createDocCanonicalizer(mdManager, parseSurface);
  const canonicalizeWithListBreaks = createPageCanonicalizer(mdManager, parseSurface, {
    schema,
    xmlFragment,
  });
  const readRespelledMarkup = (body: string) => mdManager.readRespelledMarkup(body);

  let memoParseEquivalentLeft = '';
  let memoParseEquivalentRight = '';
  let hasParseEquivalentMemo = false;
  const isRestingParseEquivalent = (
    left: string,
    right: string,
    canonicalize: (body: string) => string = canonicalizeBody,
  ): boolean => {
    if (
      hasParseEquivalentMemo &&
      left === memoParseEquivalentLeft &&
      right === memoParseEquivalentRight
    ) {
      return true;
    }
    const equivalent =
      isParseEquivalentBridge(left, right, canonicalize, readRespelledMarkup) ||
      (hasListBreak(xmlFragment) &&
        isParseEquivalentBridge(left, right, canonicalizeWithListBreaks, readRespelledMarkup));
    if (equivalent) {
      memoParseEquivalentLeft = left;
      memoParseEquivalentRight = right;
      hasParseEquivalentMemo = true;
    }
    return equivalent;
  };
  let lastReadAsPage: { readonly text: string; readonly print: string } | undefined;
  const wasReadAsPage = (text: string, print: string): boolean =>
    lastReadAsPage?.text === text && lastReadAsPage.print === print;
  const isSettledSpelling = (text: string, print: string): boolean =>
    wasReadAsPage(text, print) || isRestingParseEquivalent(text, print);

  const settlesSplitBrainChecked = (
    settledText: string,
    md: string,
    normMdPre?: string,
    normSettledPre?: string,
  ): boolean =>
    settlesSplitBrain(settledText, md, normMdPre, normSettledPre) &&
    !isSettledSpelling(settledText, md);

  const parsePage = (body: string, listBreaksFrom?: string): PMNode =>
    withPreservedFragmentOnlyState(
      xmlFragment,
      schema,
      withSourceBlocksBeingTypedIn(
        xmlFragment,
        schema,
        schema.nodeFromJSON(mdManager.parseWithFallback(body, observerParseOpts)),
        body,
        observerParseOpts,
      ),
      listBreaksFrom,
    );
  const isPageInText = (): boolean => {
    const text = ytext.toString();
    const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
    const body = mdManager.serialize(page.toJSON());
    const print = composeDerivedBodyMd(readCurrentFm(), body).md;
    if (!settlesSplitBrain(text, print) || wasReadAsPage(text, print)) return true;
    if (!readsBackAsPage(parsePage(parsedBodyOf(text)), page, () => parsePage(body)))
      return isRestingParseEquivalent(text, print);
    lastReadAsPage = { text, print };
    return true;
  };
  const readsBackAsFragment = (canonicalMd: string, fragment = xmlFragment): boolean => {
    const body = parsedBodyOf(canonicalMd);
    const read = schema.nodeFromJSON(mdManager.parseWithFallback(body, observerParseOpts));
    const page = yXmlFragmentToProseMirrorRootNode(fragment, schema);
    const besideNotes = (node: PMNode) => withoutNotes(withoutEscapeMarks(node).toJSON());
    return !structuralDivergence(
      besideNotes(withPreservedFragmentOnlyState(fragment, schema, read, body)),
      besideNotes(page),
      isSpellingAttr,
    );
  };

  try {
    const attached = opts.attachedFragment;
    const initialBody =
      attached?.fragmentBody ??
      mdManager.serialize(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON());
    const initialFrontmatter = readCurrentFm();
    const canonicalInit = composeDerivedBodyMd(initialFrontmatter, initialBody).md;
    const attachedCanonical = attached?.canonicalSource;
    const canonicalizeInit =
      attachedCanonical === undefined
        ? canonicalizeBody
        : (body: string) =>
            body === attachedCanonical.body ? attachedCanonical.canonical : canonicalizeBody(body);
    const restingSource = readSource(doc);
    const memo = opts.parseEquivalenceMemo;
    const memoName = opts.documentPath;
    const sourceSplit = stripFrontmatter(restingSource);
    const initSplit = stripFrontmatter(canonicalInit);
    const consultsMemo =
      memo !== undefined &&
      memoName !== undefined &&
      sourceSplit.frontmatter === initSplit.frontmatter &&
      sourceSplit.body !== initSplit.body;
    const remembered = consultsMemo
      ? memo.recall(memoName, restingSource, canonicalInit)
      : undefined;
    let settledAtInit: boolean;
    if (remembered === 'parse-equivalent') {
      memoParseEquivalentLeft = restingSource;
      memoParseEquivalentRight = canonicalInit;
      hasParseEquivalentMemo = true;
      settledAtInit = true;
    } else if (remembered !== undefined) {
      settledAtInit = false;
    } else {
      let canonicalizeAttempted = false;
      let canonicalizeCompleted = false;
      settledAtInit = isRestingParseEquivalent(restingSource, canonicalInit, (body) => {
        canonicalizeAttempted = true;
        const canonical = canonicalizeInit(body);
        canonicalizeCompleted = true;
        return canonical;
      });
      const canonicalizeThrew = canonicalizeAttempted && !canonicalizeCompleted;
      if (consultsMemo && !embedLookups.consulted() && !canonicalizeThrew)
        memo.remember(
          memoName,
          restingSource,
          canonicalInit,
          settledAtInit ? 'parse-equivalent' : 'diverges',
        );
    }
    const before = attached?.beforeUnwrittenEdits;
    if (settledAtInit) {
      recordSettledBaselines(canonicalInit);
    } else if (
      (opts.isPageReadFromText || before?.isTextAsThen) &&
      keepsTextPastFormatSigns(restingSource, canonicalInit) &&
      readsBackAsFragment(canonicalInit, before?.page)
    ) {
      refreshYTextWitness();
      refreshCanonicalWitnessOnly(canonicalInit);
    } else if (before?.isTextAsThen) {
      recordSettledBaselines(canonicalInit);
    } else {
      recordDivergedAttachBaselines(canonicalInit);
      textsBesideStandingPage = [ytext.toString(), restingSource];
    }
    lastConvergedFragmentMd = canonicalInit;
  } catch (err) {
    telemetry.effect(() => incrementServerObserverError('a'));
    telemetry.effect(() =>
      log.warn(
        { err: toError(err) },
        '[Server Observer A] Baseline init failed — starting from empty snapshot',
      ),
    );
    recordSettledBaselines('');
  }

  let lastGuardedBody: string | undefined;
  const PRODUCER_GUARD_LOG_COOLDOWN_MS = 5_000;
  const FRESHNESS_QUIESCENCE_MS = 2_000;
  const guardLogState = new Map<string, { lastMs: number; suppressed: number }>();

  /**
   * Never throws, never corrective-writes (precedent #ytext-is-truth): the drain still persists the bytes
   * as-computed.
   */
  const reportProducerGuardViolation = (
    verdict: {
      readonly reason: StructuralDivergenceReason | 'escaped-text-changed';
      readonly appliedDegrades: readonly string[];
    },
    construct: string,
  ): void => {
    if (!telemetry.enabled) return;
    const key = opts.documentPath ?? '__nodoc__';
    const now = Date.now();
    const prev = guardLogState.get(key);
    const throttled = prev !== undefined && now - prev.lastMs < PRODUCER_GUARD_LOG_COOLDOWN_MS;
    if (throttled) {
      prev.suppressed += 1;
      incrementProducerGuardFiresSuppressed();
    } else {
      const suppressedSincePrevious = prev?.suppressed ?? 0;
      guardLogState.set(key, { lastMs: now, suppressed: 0 });
      incrementProducerGuardFires();
      console.warn(
        JSON.stringify({
          event: 'producer-guard-violation',
          [LOG_PATH]: opts.documentPath ?? null,
          reason: verdict.reason,
          construct,
          appliedDegrades: verdict.appliedDegrades,
          suppressedSincePrevious,
          timestamp: new Date().toISOString(),
        }),
      );
    }
  };

  const runProducerGuard = (json: PmStructuralNode, body: string, settled: boolean): void => {
    if (body === lastGuardedBody) return;
    if (settled) lastGuardedBody = body;
    const escapedText = escapedTextBesideFormatting(json);
    const dangerSpace = fragmentContainsDangerSpace(json);
    if (!dangerSpace && escapedText.size === 0) {
      useEditCaches().mdast.read = null;
      return;
    }

    const printed = useEditCaches().printedText.read(body, observerParseOpts);
    if (!readsBackAll(escapedText, printed.blocks)) {
      reportProducerGuardViolation(
        { reason: 'escaped-text-changed', appliedDegrades: [] },
        'escaped-text',
      );
    }
    if (!dangerSpace || keepsAuthoredText(authoredTextOf(json), printed)) return;
    const reparsed = mdManager.parseWithFallback(body, observerParseOpts) as PmStructuralNode;
    const verdict = comparePmStructural(json, reparsed, { rawSourceSide: 'expected' });
    if (verdict.equivalent || verdict.reason !== 'content-loss') return;

    if (shouldRethrowBridgeMergeLoss()) {
      throw new ProducerGuardViolationError({
        documentPath: opts.documentPath,
        reason: verdict.reason,
        detail: verdict.detail,
      });
    }
    reportProducerGuardViolation(verdict, dangerSpaceLocator(json));
  };

  const recordConvergedFragment = (canonical: string): void => {
    lastConvergedFragmentMd = canonical;
    fragmentMutatedSinceConverge = false;
    textLacksPageEdits = false;
    consecutiveDeriveTimingDefers = 0;
  };

  const recordPublicationBaselines = (canonical: string): void => {
    recordSettledBaselines(canonical);
    recordConvergedFragment(canonical);
  };

  const forgetLastWritten = (): void => {
    lastSyncedCanonicalMd = '';
    lastSyncedYTextBytes = '';
    headWitness = undefined;
    canonicalWitnessCoherent = false;
  };

  const runObserverASyncImpl = (
    beforePublication: boolean,
    transactions: readonly Y.Transaction[] | undefined,
  ): boolean => {
    if (didLastWriteFail && ytext.toString() !== lastSyncedYTextBytes) forgetLastWritten();
    didLastWriteFail = false;
    try {
      const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
      const json = page.toJSON();
      const rawWitnessCoherent = ytext.toString() === lastSyncedYTextBytes;
      const ytextQuiescent = Date.now() - lastExternalYtextChangeMs >= FRESHNESS_QUIESCENCE_MS;
      const freshnessSafe = rawWitnessCoherent && ytextQuiescent;
      const comparesComponents =
        rawWitnessCoherent && (ytextQuiescent || hasRegisteredComponent(json));
      const isTextAsOpened = textsBesideStandingPage.includes(ytext.toString());
      const serializedNewPm = serializeEditorBody(
        mdManager,
        json as JSONContent,
        beforePublication
          ? undefined
          : {
              skipFreshnessDerive: !comparesComponents && !isTextAsOpened,
              blockMemo: useEditCaches().blocks,
            },
      );
      if (comparesComponents)
        runProducerGuard(json as PmStructuralNode, serializedNewPm.body, freshnessSafe);
      const frontmatter = readCurrentFm();
      const currentText = ytext.toString();
      const canonical = composeDerivedBodyMd(frontmatter, serializedNewPm.body);
      let body = serializedNewPm.body;
      let publicationSplice: YTextMapDrivenSplice | undefined;
      if (beforePublication) {
        if (
          !settlesSplitBrainChecked(currentText, canonical.md) &&
          !addsBlankLines(currentText, canonical.md) &&
          !docEdgeRunsDiffer(currentText, canonical.md)
        ) {
          recordPublicationBaselines(canonical.md);
          return true;
        }
        if (
          !rawWitnessCoherent &&
          (!canonicalWitnessCoherent ||
            settlesSplitBrainChecked(lastSyncedYTextBytes, lastConvergedFragmentMd))
        )
          return false;
        const rawBody = parsedBodyOf(lastSyncedYTextBytes);
        const currentBody = parsedBodyOf(currentText);
        const leafEdits = computePublicationLeafSplices(
          currentBody,
          rawBody,
          serializedNewPm.body,
          mdManager,
        );
        if (leafEdits && leafEdits.splices.length > 0) {
          const offset = currentText.length - currentBody.length;
          const expected = currentText.slice(0, offset) + leafEdits.body;
          doc.transact(() => {
            for (const { spliceStart, spliceEnd, newSlice } of leafEdits.splices.toReversed()) {
              if (spliceEnd > spliceStart)
                ytext.delete(offset + spliceStart, spliceEnd - spliceStart);
              if (newSlice !== '') ytext.insert(offset + spliceStart, newSlice);
            }
            opts.__testApplyLossInjector?.(ytext);
          }, OBSERVER_SYNC_ORIGIN);
          const applied = ytext.toString();
          if (applied !== expected) {
            detectObserverAApplyLoss(expected, normalized(expected), applied, normalized(applied));
            return false;
          }
          recordPublicationBaselines(canonical.md);
          if (settlesSplitBrainChecked(expected, canonical.md)) {
            textDirty = true;
            recordSplitBrainRederive('post-merge');
          }
          telemetry.effect(() => incrementServerObserverFire('a'));
          return true;
        }
        const splice = computeMapDrivenBodySplice(rawBody, serializedNewPm.json, mdManager, {
          serializedNewPm,
          lineEnding: documentBodyLineEnding(lastSyncedYTextBytes),
          onFallback: (reason, err) => {
            telemetry.effect(() => incrementMapDrivenSpliceFallback(reason));
            if (telemetry.enabled && reason === 'parse-error')
              warnOnceMapDrivenParseError(opts.documentPath, err);
          },
        });
        if (splice) {
          body =
            rawBody.slice(0, splice.spliceStart) +
            splice.newSlice +
            rawBody.slice(splice.spliceEnd);
          const offset = lastSyncedYTextBytes.length - rawBody.length;
          publicationSplice = {
            spliceStart: offset + splice.spliceStart,
            spliceEnd: offset + splice.spliceEnd,
            newSlice: splice.newSlice,
          };
        }
      }
      const composition =
        publicationSplice === undefined ? canonical : composeDerivedBodyMd(frontmatter, body);
      const md = composition.md;

      const settledHead = rawWitnessCoherent ? headWitness : undefined;
      const currentParagraphs = settledHead === undefined ? [] : leadingParagraphs(xmlFragment);
      let retainedHead: string | undefined;
      if (settledHead && settledHead.count > 0) {
        const { exceptions, usual } = settledHead;
        retainedHead = exceptions
          ? currentParagraphs.map((paragraph) => exceptions.get(paragraph) ?? usual).join('')
          : usual.repeat(currentParagraphs.length);
      }
      const changedHeadSpelling = retainedHead !== undefined && retainedHead !== settledHead?.run;
      const edgesDiffer = (): boolean =>
        settledHead === undefined
          ? docEdgeRunsDiffer(currentText, md)
          : changedHeadSpelling ||
            (settledHead.count === 0 && currentParagraphs.length >= MIN_CARRIED_LEADING_EMPTIES) ||
            bodyEdgeEmpties(currentText).trailing !== bodyEdgeEmpties(md).trailing;

      const overMultiplied = overMultipliedBodyLines(
        md,
        currentText,
        DUPLICATION_GATE_MIN_LINE_LENGTH,
      );
      if (
        overMultiplied.length > 0 &&
        findRaceDuplicatedSpans(xmlFragment, doc.clientID, overMultiplied)
      ) {
        if (beforePublication) return false;
        recordDivergedAttachBaselines(md);
        textDirty = true;
        pendingDuplicationRecovery = true;
        recordSplitBrainRederive('duplication-guard');
        telemetry.effect(() => incrementObserverADuplicationRederives());
        telemetry.attributes({ 'observer.a.path': 'gated-duplication-rederive' });
        return false;
      }

      const deriveDeferPending = consecutiveDeriveTimingDefers > 0;
      const previousFragmentMd = lastConvergedFragmentMd;
      if (freshnessSafe && !beforePublication) recordConvergedFragment(canonical.md);

      if (canonicalWitnessCoherent && lastSyncedCanonicalMd === md && !changedHeadSpelling) {
        if (settlesSplitBrainChecked(ytext.toString(), md)) {
          if (beforePublication) return false;
          recordDivergedAttachBaselines(md);
          textDirty = true;
          recordSplitBrainRederive('identity-gate');
          telemetry.attributes({ 'observer.a.path': 'gated-fragment-unchanged-rederive' });
        } else {
          telemetry.attributes({ 'observer.a.path': 'gated-fragment-unchanged' });
        }
        return !beforePublication;
      }

      const normCurrent = normalized(currentText);
      const normMd = normalized(md);
      const inSync = normCurrent === normMd && !edgesDiffer();
      const printBefore =
        inSync && !beforePublication
          ? lastSyncedCanonicalMd
            ? parsedBodyOf(lastSyncedCanonicalMd)
            : canonicalizeBody(splitDocumentHeadBom(parsedBodyOf(previousFragmentMd)).source)
          : undefined;
      const gapSplices =
        printBefore === undefined
          ? undefined
          : interiorGapSplices(currentText, printBefore, parsedBodyOf(md));
      if (gapSplices?.length) {
        doc.transact(() => {
          for (const splice of gapSplices.toReversed())
            applyMapDrivenSplice(ytext, currentText, splice, mdManager);
          opts.__testApplyLossInjector?.(ytext);
        }, OBSERVER_SYNC_ORIGIN);
        const applied = ytext.toString();
        detectObserverAApplyLoss(md, normMd, applied, normalized(applied));
        telemetry.effect(() => incrementServerObserverFire('a'));
        telemetry.attributes({ 'observer.a.path': 'respaced' });
        recordSettledBaselines(canonical.md);
        return true;
      }
      const textLacksEdit = (): boolean =>
        printBefore !== undefined &&
        currentText !== md &&
        structuralDivergence(
          mdManager.parseWithFallback(printBefore, observerParseOpts),
          mdManager.parseWithFallback(parsedBodyOf(md), observerParseOpts),
          isSpellingAttr,
        ) &&
        !isSettledSpelling(currentText, md);
      if (gapSplices || (inSync && !addsBlankLines(currentText, md) && !textLacksEdit())) {
        telemetry.attributes({
          'observer.a.path': 'gated-in-sync',
          'observer.a.gate_reason': currentText === md ? 'bytes-identical' : 'tolerance-equivalent',
        });
        recordSettledBaselines(canonical.md);
        if (beforePublication) recordPublicationBaselines(canonical.md);
        return true;
      }

      const openedHighlight =
        opts.isPageReadFromText &&
        isTextAsOpened &&
        transactions?.some((tx) => tx.changed.size > 0) &&
        /<mark\s/.test(currentText) &&
        !highlightsLineBreak(page) &&
        keepsTextPastFormatSigns(
          currentText.replace(/<mark\s(?:"[^"]*"|'[^']*'|[^<>"'])*>/g, ''),
          lastSyncedCanonicalMd,
        );
      const preMergeBaseline = openedHighlight ? currentText : lastSyncedYTextBytes;
      const ytextInSync = currentText === preMergeBaseline;
      const residualMergeEligible =
        ytextInSync &&
        (canonicalWitnessCoherent || openedHighlight) &&
        preMergeBaseline !== lastSyncedCanonicalMd &&
        normCurrent !== normalized(lastSyncedCanonicalMd);
      telemetry.attributes({
        'observer.a.path': ytextInSync
          ? residualMergeEligible
            ? 'residual-merge'
            : 'path-a'
          : 'path-b',
      });
      const pathBState: { mergedText: string | null } = { mergedText: null };

      const computeSplice = (
        onResidualFallback?: (reason: ResidualMergeSpliceUnavailableReason) => void,
      ): YTextMapDrivenSplice | null => {
        if (composition.adjusted !== 'none') {
          onResidualFallback?.('composition-adjusted');
          return null;
        }
        if (edgesDiffer()) {
          onResidualFallback?.('doc-edge-runs');
          return null;
        }
        const keepBlockSpelling =
          transactions &&
          editedOnlyByPeers(transactions) &&
          (!residualMergeEligible ||
            openedHighlight ||
            (transactions.length > 0 &&
              transactions.every((tx) =>
                [...tx.changed.keys()].every((type) => type instanceof Y.XmlText),
              )));
        const splice =
          publicationSplice && ytextInSync
            ? publicationSplice
            : tryComputeMapDrivenSplice({
                editorHolds: keepBlockSpelling ? readsAsPage : undefined,
                currentText,
                lastSyncedXmlMd: preMergeBaseline,
                mdManager,
                documentPath: opts.documentPath,
                mdastMemo: useEditCaches().mdast,
                serializedNewPm,
                normalized,
                normalizedTarget: normMd,
                onResidualFallback,
                telemetry: telemetry.enabled,
              });
        if (splice && settledHead?.exceptions) {
          const rawBody = splitDocumentHeadBom(parsedBodyOf(currentText)).source;
          const headEnd = currentText.length - rawBody.length + settledHead.run.length;
          if (splice.spliceStart < headEnd) {
            const overlap = currentText.slice(splice.spliceStart, headEnd);
            const respelled = spellLineEndings(overlap, documentBodyLineEnding(currentText));
            if (
              splice.spliceEnd < headEnd ||
              LEADING_LINE_BREAKS_RE.exec(overlap)?.[0] !== overlap ||
              !splice.newSlice.startsWith(respelled)
            ) {
              onResidualFallback?.('doc-edge-runs');
              return null;
            }
            return { ...splice, newSlice: overlap + splice.newSlice.slice(respelled.length) };
          }
        }
        return splice;
      };
      const printFragment = (): string => {
        const { slot } = splitFmBoundarySlot(frontmatter, stripFrontmatter(currentText).body);
        const derivedHead = splitDocumentHeadBom(composition.body.slice(slot.length));
        const derived = derivedHead.source;
        const current = splitUncarriedDocHead(parsedBodyOf(currentText));
        const ending = documentBodyLineEnding(currentText);
        const bom = current.bom || (derivedHead.hadBom ? '\uFEFF' : '');
        let headed: string;
        if (retainedHead === undefined) {
          headed =
            (opensWithLineBreak(derived) ? '' : current.leading) +
            spellLineEndings(derived, ending);
        } else {
          const unadjusted =
            retainedHead +
            spellLineEndings(
              splitDocumentHeadBom(body).source.slice(currentParagraphs.length),
              ending,
            );
          headed =
            composition.adjusted === 'body' &&
            composesAmbiguously(composition.frontmatter, slot + bom + unadjusted)
              ? retainedHead + spellLineEndings(derived, ending)
              : unadjusted;
        }
        return composition.frontmatter + slot + bom + headed;
      };
      const dropsSourceContent = (
        range: { readonly start: number; readonly end: number },
        replacement: string,
      ): boolean =>
        findDroppedSourceContentInRange(lastSyncedCanonicalMd, currentText, range, replacement)
          .length > 0 && !isRestingParseEquivalent(currentText, lastSyncedCanonicalMd);
      let residualRepair: 'map-driven-splice' | 'printed-fragment' | undefined;
      const landResidualMerge = (
        merged: string,
        lacksEdits: () => boolean,
        takesPage = false,
      ): string => {
        if (!residualMergeEligible || holdsThePage(merged)) return merged;
        let unavailable: ResidualMergeSpliceUnavailableReason = deriveDeferPending
          ? 'derive-defer-pending'
          : 'not-settled';
        const splice = deriveDeferPending
          ? null
          : computeSplice((reason) => {
              unavailable = reason;
            });
        if (splice !== null) {
          const spliced =
            currentText.slice(0, splice.spliceStart) +
            splice.newSlice +
            currentText.slice(splice.spliceEnd);
          if (holdsThePage(spliced)) {
            if (
              !takesPage &&
              dropsSourceContent(
                { start: splice.spliceStart, end: splice.spliceEnd },
                splice.newSlice,
              ) &&
              !openedHighlight &&
              !(holdsHighlightTag(currentText) && lacksEdits())
            ) {
              telemetry.effect(() => incrementObserverAResidualMergeSpliceBlockedLossy());
              telemetry.attributes({
                'observer.a.residual_merge_fallback': 'splice-blocked-lossy',
              });
              return merged;
            }
            residualRepair = 'map-driven-splice';
            return spliced;
          }
        }
        telemetry.attributes({ 'observer.a.residual_merge_fallback_reason': unavailable });
        if (!deriveDeferPending) {
          const printed = printFragment();
          if (
            !settlesSplitBrainChecked(printed, md, normMd) &&
            (takesPage || !dropsSourceContent({ start: 0, end: currentText.length }, printed))
          ) {
            residualRepair = 'printed-fragment';
            return printed;
          }
        }
        telemetry.effect(() => incrementObserverAResidualMergeSpliceUnavailable(unavailable));
        telemetry.attributes({ 'observer.a.residual_merge_fallback': 'splice-unavailable' });
        return merged;
      };

      const spliceComputeStart = performance.now();
      const readsAsPage = (body: string): boolean =>
        readsBackAsPage(parsePage(body), page, () => parsePage(serializedNewPm.body));
      const holdsThePage = (text: string, normText?: string): boolean => {
        if (!settlesSplitBrainChecked(text, md, normMd, normText)) return true;
        const isTagged = holdsHighlightTag(text) || holdsHighlightTag(currentText);
        if (!isTagged || !readsAsPage(parsedBodyOf(text))) return false;
        lastReadAsPage = { text, print: md };
        return true;
      };
      const ordinarySplice = residualMergeEligible ? null : computeSplice();
      const changed = transactions?.filter((transaction) => transaction.changed.size > 0);
      const textEdit = changed?.length === 1 ? textEdits.get(changed[0]) : undefined;
      const capturedSplice =
        textEdit &&
        (ordinarySplice !== null || residualMergeEligible) &&
        ytextInSync &&
        !deriveDeferPending &&
        !pendingDuplicationRecovery &&
        !pendingSplitBrainRederive &&
        composition.adjusted === 'none' &&
        !edgesDiffer() &&
        (opts.documentPath === undefined || !isSystemDoc(opts.documentPath))
          ? computeCapturedSourceSplice(
              currentText,
              textEdit,
              ordinarySplice,
              serializedNewPm.json,
              canonicalWitnessCoherent ? parsedBodyOf(lastSyncedCanonicalMd) : undefined,
              mdManager,
              (body) => parsePage(body, body).toJSON(),
              () => telemetry.attributes({ 'observer.a.captured_splice_declined': 'parse-error' }),
            )
          : null;
      const mapDrivenSplice = capturedSplice ?? ordinarySplice;
      if (mapDrivenSplice) {
        telemetry.attributes({
          'observer.a.path': 'map-driven-splice',
          'observer.a.splice.compute_ms': Math.round(performance.now() - spliceComputeStart),
        });
      }

      let publicationRefused = false;
      const applyTarget = (target: string, ordinary: typeof applyFastDiff): boolean => {
        if (beforePublication && settlesSplitBrainChecked(target, canonical.md)) {
          publicationRefused = true;
          return false;
        }
        (beforePublication ? applySourceEdits : ordinary)(ytext, currentText, target);
        return true;
      };
      doc.transact(() => {
        if (mapDrivenSplice) {
          if (beforePublication) {
            const { spliceStart, spliceEnd, newSlice } = mapDrivenSplice;
            const target =
              currentText.slice(0, spliceStart) + newSlice + currentText.slice(spliceEnd);
            if (!applyTarget(target, applyFastDiff)) return;
          } else {
            const insideComponent =
              comparesComponents &&
              (!ytextQuiescent || takesOutLineBeingWritten(ytext, currentText, mapDrivenSplice)) &&
              transactions?.some((tx) =>
                [...tx.changedParentTypes.keys()].some(
                  (type) => type instanceof Y.XmlElement && type.nodeName === 'jsxComponent',
                ),
              );
            applyMapDrivenSplice(ytext, currentText, mapDrivenSplice, mdManager, insideComponent);
          }
        } else if (ytextInSync && !residualMergeEligible) {
          const applyPrinted: typeof applyFastDiff = (text, before, after) =>
            applyIncrementalDiff(text, before, after, recentSourceWriters(doc));
          if (!applyTarget(printFragment(), applyPrinted)) return;
        } else {
          const unmarked = (text: string): string => splitDocumentHeadBom(text).source;
          const sourceText = unmarked(currentText);
          const byteOrderMark = currentText.slice(0, currentText.length - sourceText.length);
          const mergeBase = ytextInSync
            ? unmarked(lastSyncedCanonicalMd)
            : prependFrontmatter(
                unmarked(frontmatter),
                stripFrontmatter(unmarked(preMergeBaseline)).body,
              );
          const boundarySpace = createMergeBoundarySpace(body);
          const source = boundarySpace.project(sourceText);
          const printed = boundarySpace.project(unmarked(md));
          const projectedBase = boundarySpace.project(mergeBase);
          const base = ytextInSync
            ? withoutUnwrittenBlanks(projectedBase, printed, source)
            : projectedBase;
          const pageText = ytextInSync
            ? printed
            : keepUnprintedTrailingSpaces(
                base,
                boundarySpace.project(unmarked(lastSyncedCanonicalMd)),
                printed,
              );
          const projectMerged = (merged: string): string =>
            byteOrderMark + boundarySpace.unproject(merged, sourceText);
          const mergeThreeWayFn = opts.mergeThreeWay ?? mergeThreeWay;
          let mergedText: string;
          let loss: BridgeMergeContentLossError | undefined;
          try {
            const result = mergeThreeWayFn(base, pageText, source);
            mergedText = landResidualMerge(projectMerged(result), () => {
              const merge = { base, page: pageText, source, merged: result };
              return !mergeCarriesEdits(merge) && !mergeHoldsNewWords(merge);
            });
          } catch (mergeErr) {
            if (!(mergeErr instanceof BridgeMergeContentLossError)) throw mergeErr;
            const writesUnwrittenEdits = transactions?.length === 0;
            mergedText = landResidualMerge(
              projectMerged(mergeErr.info.result),
              () => true,
              writesUnwrittenEdits,
            );
            if (!residualMergeEligible || settlesSplitBrainChecked(mergedText, md, normMd))
              loss = mergeErr;
          }
          const limit = opts.maxMergedSourceBytes;
          if (limit !== undefined) {
            const candidateBytes = documentSourceBytes(mergedText);
            if (growsPastPageLine(documentSourceBytes(currentText), candidateBytes, limit)) {
              drainRefusedMerge = true;
              mergedText = currentText;
              if (loss) handleBridgeMergeLoss(loss);
              loss = new BridgeMergeContentLossError({
                baseline: mergeBase,
                userText: md,
                agentText: currentText,
                result: currentText,
                lostSubstrings: [],
                which: 'page-limit',
                candidateBytes,
                side: 'user',
              });
            }
          }
          const merged = boundarySpace.project(unmarked(mergedText));
          if (!loss && !mergeCarriesEdits({ base, page: pageText, source, merged })) {
            textLacksPageEdits = true;
            telemetry.effect(() => incrementObserverAMergesInDoubt());
          }
          if (loss) {
            textLacksPageEdits = true;
            handleBridgeMergeLoss(loss);
            if (shouldRethrowBridgeMergeLoss()) throw loss;
            if (beforePublication) {
              publicationRefused = true;
              return;
            }
          }
          const applyMerged: typeof applyFastDiff = (text, before, after) =>
            applyDiff(text, before, after, replaceKeepingLetters, recentSourceWriters(doc));
          if (!applyTarget(mergedText, applyMerged)) return;
          if (residualRepair && !drainRefusedMerge) {
            if (residualRepair === 'map-driven-splice') {
              telemetry.effect(() => incrementObserverAResidualMergeSpliceLanded());
            }
            telemetry.attributes({ 'observer.a.residual_merge_fallback': residualRepair });
          }
          pathBState.mergedText = mergedText;
        }
        opts.__testApplyLossInjector?.(ytext);
      }, OBSERVER_SYNC_ORIGIN);
      if (publicationRefused) return false;

      if (mapDrivenSplice) telemetry.effect(() => incrementMapDrivenSpliceApplied());

      const appliedYText = ytext.toString();
      const normApplied = normalized(appliedYText);
      if (mapDrivenSplice && (capturedSplice || mapDrivenSplice.keepsOtherBlockSpelling)) {
        const splicedText =
          currentText.slice(0, mapDrivenSplice.spliceStart) +
          mapDrivenSplice.newSlice +
          currentText.slice(mapDrivenSplice.spliceEnd);
        detectObserverAApplyLoss(splicedText, normalized(splicedText), appliedYText, normApplied);
      } else if (mapDrivenSplice || (ytextInSync && !residualMergeEligible)) {
        detectObserverAApplyLoss(md, normMd, appliedYText, normApplied);
      }

      const mergedText = pathBState.mergedText;
      if (mergedText !== null) {
        if (ytextInSync) {
          telemetry.effect(() => incrementObserverAResidualMergeRuns());
        } else if (telemetry.enabled && emitObserverAPathBFired(opts.documentPath)) {
          telemetry.effect(() => incrementObserverAPathBFires());
          telemetry.effect(() =>
            console.warn(
              JSON.stringify({
                event: 'observer-a-path-b-fired',
                'doc.name': opts.documentPath ?? null,
                xmlFragmentAdvanced: true,
                ytextDiverged: true,
                mergeBytesChanged: Math.abs(mergedText.length - currentText.length),
              }),
            ),
          );
        }
      }

      telemetry.effect(() => incrementServerObserverFire('a'));
      if (beforePublication) {
        if (settlesSplitBrainChecked(appliedYText, canonical.md)) return false;
        recordPublicationBaselines(canonical.md);
        return true;
      }
      if (drainRefusedMerge) {
        textDirty = true;
        recordSplitBrainRederive('post-merge');
        return true;
      }
      if (comparesComponents) recordConvergedFragment(canonical.md);
      if (mapDrivenSplice?.keepsOtherBlockSpelling) {
        refreshYTextWitness();
        refreshCanonicalWitnessOnly(canonical.md);
      } else {
        recordSettledBaselines(canonical.md);
      }

      if (!holdsThePage(appliedYText, normApplied)) {
        textLacksPageEdits ||= mergedText === null;
        if (appliedYText === preMergeBaseline) recordDivergedAttachBaselines(md);
        textDirty = true;
        recordSplitBrainRederive('post-merge');
      }
      return true;
    } catch (err) {
      if (
        err instanceof BridgeMergeContentLossError ||
        err instanceof ProducerGuardViolationError
      ) {
        throw err;
      }
      telemetry.effect(() => incrementServerObserverError('a'));
      telemetry.effect(() => log.error({ err }, '[Server Observer A] Failed to sync tree→text'));
      try {
        const recoveryJson = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
        const recoveryBody = mdManager.serialize(recoveryJson);
        const recoveryMd = composeDerivedBodyMd(readCurrentFm(), recoveryBody).md;
        if (beforePublication) return false;
        if (settlesSplitBrainChecked(ytext.toString(), recoveryMd)) {
          recordSplitBrainRecoveryBaselines(recoveryMd);
          textLacksPageEdits = true;
          textDirty = true;
          recordSplitBrainRederive('error-recovery');
        } else {
          recordSettledBaselines(recoveryMd);
        }
      } catch (innerErr) {
        telemetry.effect(() =>
          log.warn(
            {
              documentPath: opts.documentPath ?? null,
              originalError: err instanceof Error ? err.message : String(err),
              recoveryError: innerErr instanceof Error ? innerErr.message : String(innerErr),
            },
            '[Server Observer A] Baseline recovery also failed',
          ),
        );
        didLastWriteFail = true;
        reportSaveHeld(true);
      }
      return false;
    }
  };

  const runObserverASync = (
    beforePublication: boolean,
    transactions: readonly Y.Transaction[] | undefined,
  ): boolean =>
    telemetry.span(
      'observer.runASync',
      { attributes: { 'doc.name': opts.documentPath ?? '' } },
      () => runObserverASyncImpl(beforePublication, transactions),
    );

  const observerA = (events: Y.YEvent<Y.XmlFragment>[], transaction: Y.Transaction) => {
    if (transaction.origin === OBSERVER_SYNC_ORIGIN) return;

    if (isPairedWriteOrigin(transaction.origin)) {
      try {
        const frontmatter = readCurrentFm();
        refreshYTextWitness();
        refreshCanonicalWitnessOnly('');
        recordConvergedFragment(lastSyncedYTextBytes);
        priorFmForTelemetry = frontmatter;
      } catch (err) {
        telemetry.effect(() => incrementServerObserverError('a'));
        telemetry.effect(() =>
          log.warn(
            { err: toError(err) },
            '[Server Observer A] Paired-write baseline refresh failed — falling through to settlement',
          ),
        );
        xmlDirty = true;
      }
      return;
    }

    if (
      events.length === 1 &&
      events[0] instanceof Y.YTextEvent &&
      lastSyncedYTextBytes.includes('<') &&
      lastSyncedYTextBytes.includes('\r\n') &&
      /(?<!\r)\n/.test(lastSyncedYTextBytes)
    ) {
      const edit = paragraphTextEdit(events[0]);
      if (edit) textEdits.set(transaction, edit);
    }
    if (isConnectionOrigin(transaction.origin)) {
      lastExternalEditorChangeMs = Date.now();
      noteTypingInSourceBlocks(events);
    }

    xmlDirty = true;
    fragmentMutatedSinceConverge = true;
  };

  if (xmlFragment.length > 0 && ytext.length === 0) {
    try {
      const json = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
      const body = mdManager.serialize(json);
      const frontmatter = readCurrentFm();
      const md = composeDerivedBodyMd(frontmatter, body).md;
      doc.transact(() => {
        ytext.insert(0, md);
      }, OBSERVER_SYNC_ORIGIN);
      recordSettledBaselines(md);
    } catch (err) {
      telemetry.effect(() => incrementServerObserverError('a'));
      telemetry.effect(() => log.error({ err }, '[Server Observer A] Failed initial sync'));
      recordSettledBaselines('');
    }
  }

  let priorFmForTelemetry = readCurrentFm();
  const runObserverBSyncImpl = (): void => {
    try {
      const md = readSource(doc);

      const { frontmatter, body } = stripFrontmatter(md);
      const { slot: fmBoundarySlot, body: parseBody } = splitFmBoundarySlot(frontmatter, body);

      if (
        !pendingSplitBrainRederive &&
        normalized(lastSyncedYTextBytes) === normalized(md) &&
        collapseSpacesKeepingBreaks(lastSyncedYTextBytes) === collapseSpacesKeepingBreaks(md) &&
        fencedLinesOf(stripFrontmatter(lastSyncedYTextBytes).body) === fencedLinesOf(body) &&
        !docEdgeRunsDiffer(lastSyncedYTextBytes, md) &&
        (lastSyncedYTextBytes === md || !hasListBreak(xmlFragment)) &&
        (headWitness === undefined ||
          headWitness.count === 0 ||
          (leadingBreakRun(md)?.match(/\r?\n/g) ?? []).length === headWitness.count)
      ) {
        if (headWitness !== undefined && headWitness.run !== leadingBreakRun(md)) {
          refreshRawWitness();
        }
        if (priorFmForTelemetry !== frontmatter) {
          telemetry.effect(() => recordFrontmatterEditSurface('source-mode'));
          priorFmForTelemetry = frontmatter;
        }
        if (fixedPointBackstopEnabled && canonicalWitnessCoherent && lastSyncedCanonicalMd === md) {
          drainReachedRawFixedPoint = true;
        }
        return;
      }

      if (bDirectionFrozen && !drainRefusedMerge) {
        telemetry.attributes({ 'observer.b.path': 'backstop-frozen' });
        return;
      }

      if (pendingDuplicationRecovery || drainRefusedMerge) {
        pendingDuplicationRecovery = false;
      } else if (deferGuardEnabled && fragmentMutatedSinceConverge) {
        const freshFragmentBody = mdManager.serialize(
          yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON(),
        );
        const freshFragmentMd = composeDerivedBodyMd(frontmatter, freshFragmentBody).md;
        if (
          !wasReadAsPage(lastSyncedYTextBytes, freshFragmentMd) &&
          fragmentHoldsPendingContent(freshFragmentMd, md, lastConvergedFragmentMd)
        ) {
          if (consecutiveDeriveTimingDefers >= MAX_DERIVE_TIMING_DEFERS) {
            forceResolveExhaustedDefer(
              pendingContentLines(freshFragmentMd, md, lastConvergedFragmentMd),
            );
            consecutiveDeriveTimingDefers = 0;
            telemetry.attributes({ 'observer.b.path': 'derive-timing-force-resolve' });
          } else {
            consecutiveDeriveTimingDefers += 1;
            xmlDirty = true;
            textDirty = true;
            recordGuardDefer(pendingContentLines(freshFragmentMd, md, lastConvergedFragmentMd));
            opts.onDeriveTimingDefer?.({
              canonicalWitness: lastSyncedCanonicalMd,
              rawWitness: lastSyncedYTextBytes,
            });
            drainDeferred = true;
            telemetry.attributes({ 'observer.b.path': 'derive-timing-defer' });
            return;
          }
        }
      }

      const parsedJson = mdManager.parseWithFallback(parseBody, observerParseOpts);

      const pmNode = schema.nodeFromJSON(parsedJson);

      const shownNode = withSourceBlocksBeingTypedIn(
        xmlFragment,
        schema,
        pmNode,
        md,
        observerParseOpts,
      );
      const derivedNode = withPreservedFragmentOnlyState(
        xmlFragment,
        schema,
        shownNode,
        parseBody,
        parsedBodyOf(lastSyncedYTextBytes),
      );

      doc.transact(() => {
        const meta = { mapping: new Map(), isOMark: new Map() };
        updateYFragment(doc, xmlFragment, derivedNode, meta);
      }, OBSERVER_SYNC_ORIGIN);
      pendingSplitBrainRederive = false;

      if (fixedPointBackstopEnabled) drainDidCorrectiveWork = true;

      if (priorFmForTelemetry !== frontmatter) {
        telemetry.effect(() => recordFrontmatterEditSurface('source-mode'));
        priorFmForTelemetry = frontmatter;
      }

      telemetry.effect(() => incrementServerObserverFire('b'));

      try {
        const shownBody = mdManager.serialize(
          derivedNode === pmNode ? parsedJson : derivedNode.toJSON(),
        );
        const shownYText = prependFrontmatter(frontmatter, fmBoundarySlot + shownBody);
        assertBridgeInvariant(md, shownYText, {
          site: 'observer-b',
          telemetry: telemetry.enabled,
          documentPath: opts.documentPath,
          canonicalizeBody: (b) => (b === body ? fmBoundarySlot + shownBody : canonicalizeBody(b)),
          readRespelledMarkup,
        });
        recordSettledBaselines(shownYText);
        recordConvergedFragment(shownYText);
      } catch (reserializeErr) {
        if (reserializeErr instanceof BridgeInvariantViolationError) {
          throw reserializeErr;
        }
        telemetry.effect(() =>
          log.warn(
            { err: reserializeErr },
            '[Server Observer B] Post-sync re-serialization failed — using input body as baseline',
          ),
        );
        recordSettledBaselines(prependFrontmatter(frontmatter, body));
      }
    } catch (err) {
      if (err instanceof BridgeInvariantViolationError) {
        throw err;
      }
      telemetry.effect(() => incrementServerObserverError('b'));
      telemetry.effect(() => log.error({ err }, '[Server Observer B] Failed to sync text→tree'));
      try {
        const postJson = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
        const postBody = mdManager.serialize(postJson);
        const fm = readCurrentFm();
        refreshCanonicalWitnessOnly(composeDerivedBodyMd(fm, postBody).md);
      } catch (innerErr) {
        if (innerErr instanceof BridgeInvariantViolationError) {
          throw innerErr;
        }
        telemetry.effect(() =>
          log.warn({ err: innerErr }, '[Server Observer B] Baseline recovery also failed'),
        );
      }
    }
  };

  const runObserverBSync = (): void => {
    telemetry.span(
      'observer.runBSync',
      { attributes: { 'doc.name': opts.documentPath ?? '' } },
      runObserverBSyncImpl,
    );
  };

  const observerB = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === OBSERVER_SYNC_ORIGIN) return;

    if (isPairedWriteOrigin(transaction.origin)) {
      try {
        const frontmatter = readCurrentFm();
        refreshYTextWitness();
        textDirty ||= mayAwaitSpelling(doc);
        priorFmForTelemetry = frontmatter;
      } catch (err) {
        telemetry.effect(() => incrementServerObserverError('b'));
        telemetry.effect(() =>
          log.warn(
            { err: toError(err) },
            '[Server Observer B] Paired-write baseline refresh failed — falling through to settlement',
          ),
        );
        textDirty = true;
      }
      return;
    }

    if (isConnectionOrigin(transaction.origin)) {
      lastExternalEditorChangeMs = Date.now();
      noteSourceWriters(transaction);
    }

    lastExternalYtextChangeMs = Date.now();
    textDirty = true;
  };

  let escapedFailure = false;
  let draining = false;
  let transactionsDuringDrain: Y.Transaction[] = [];
  const afterAll = (
    _drained: Y.Doc,
    transactions: Y.Transaction[],
    beforePublication = false,
  ): boolean => {
    if (draining) {
      transactionsDuringDrain.push(...transactions);
      return false;
    }
    draining = true;
    try {
      const settled = dispatchDrain(transactions, beforePublication);
      while (transactionsDuringDrain.some((t) => t.origin !== OBSERVER_SYNC_ORIGIN)) {
        if (beforePublication && !settled) return false;
        const next = transactionsDuringDrain;
        transactionsDuringDrain = [];
        dispatchDrain(next, false);
      }
      return settled;
    } catch (error) {
      escapedFailure = true;
      throw error;
    } finally {
      draining = false;
      transactionsDuringDrain = [];
      forgetAllBut([lastSyncedYTextBytes, lastSyncedCanonicalMd]);
      if (!didLastWriteFail || !fragmentMutatedSinceConverge) reportSaveHeld(false);
    }
  };

  const fragmentPrintsAs = (md: string): boolean => {
    try {
      const page = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
      const body = mdManager.serialize(page);
      return composeDerivedBodyMd(readCurrentFm(), body).md === md;
    } catch {
      return false;
    }
  };

  const writeWaitingSpelling = (): void => {
    const currentText = ytext.toString();
    const wasSettled = currentText === lastSyncedYTextBytes;
    const mended = readSource(doc);
    stopSpellingWait(doc);
    doc.transact(() => {
      applyFastDiff(ytext, currentText, mended);
    }, OBSERVER_SYNC_ORIGIN);
    if (wasSettled) refreshRawWitness();
  };

  const lostItsProperties = (): boolean =>
    stripFrontmatter(lastSyncedYTextBytes).frontmatter !== '' && readCurrentFm() === '';

  const dispatchDrain = (transactions: Y.Transaction[], beforePublication: boolean): boolean =>
    mdManager.keepingRespelledMarkup(() => settleDrain(transactions, beforePublication));

  const settleDrain = (transactions: Y.Transaction[], beforePublication: boolean): boolean => {
    const links = telemetry.enabled ? connectionTraceLinks(transactions) : [];
    return telemetry.span(
      'observer.dispatch',
      { attributes: { 'doc.name': opts.documentPath ?? '' }, ...(links.length > 0 && { links }) },
      (span) => {
        if (!beforePublication && !xmlDirty && !textDirty) {
          span.setAttribute('observer.dispatch', 'none');
          opts.onDispatch?.('none');
          return true;
        }
        if (
          !beforePublication &&
          transactions.length > 0 &&
          transactions.every((t) => t.origin === OBSERVER_SYNC_ORIGIN)
        ) {
          xmlDirty = false;
          textDirty = false;
          span.setAttribute('observer.dispatch', 'none');
          opts.onDispatch?.('none');
          return true;
        }

        drainDidCorrectiveWork = false;
        drainReachedRawFixedPoint = false;
        drainDeferred = false;
        drainRefusedMerge = false;

        if (textDirty && lostItsProperties())
          span.setAttribute(
            'observer.returned_properties',
            doc.transact(
              () => returnStrandedProperties(doc, lastSyncedYTextBytes, transactions, 'arrival'),
              OBSERVER_SYNC_ORIGIN,
            ),
          );

        if (
          awaitsSpelling(doc) &&
          xmlDirty &&
          !textDirty &&
          fragmentPrintsAs(lastConvergedFragmentMd)
        ) {
          xmlDirty = false;
          fragmentMutatedSinceConverge = false;
        }
        const ranA = beforePublication || xmlDirty;
        if (ranA && mayAwaitSpelling(doc)) writeWaitingSpelling();
        if (ranA) {
          xmlDirty = false;
          opts.onDispatch?.('a');
          const peerEdits = beforePublication || textDirty ? undefined : transactions;
          if (!runObserverASync(beforePublication, peerEdits) && beforePublication) {
            xmlDirty = fragmentMutatedSinceConverge;
            span.setAttribute('observer.dispatch', 'a');
            return false;
          }
        }
        const ranB = textDirty;
        if (textDirty) {
          textDirty = false;
          opts.onDispatch?.('b');
          runObserverBSync();
        }

        if (fixedPointBackstopEnabled && !drainDeferred) {
          if (drainReachedRawFixedPoint) {
            oscillationRun = 0;
            recentSettledDigests.length = 0;
            bDirectionFrozen = false;
          } else if (drainDidCorrectiveWork && !drainRefusedMerge) {
            const digest = fnv1aDigest(ytext.toString());
            if (recentSettledDigests.includes(digest)) {
              oscillationRun += 1;
              if (oscillationRun >= MAX_REDERIVE_ROUNDS && !bDirectionFrozen) {
                tripReDeriveBackstop(oscillationRun);
              }
            } else {
              oscillationRun = 0;
            }
            recentSettledDigests.push(digest);
            if (recentSettledDigests.length > REDERIVE_DIGEST_RING) recentSettledDigests.shift();
          }
        }

        span.setAttribute(
          'observer.dispatch',
          ranA && ranB ? 'a-then-b' : ranA ? 'a' : ranB ? 'b' : 'none',
        );
        return true;
      },
    );
  };

  xmlFragment.observeDeep(observerA);
  ytext.observe(observerB);
  doc.on('afterAllTransactions', afterAll);
  const detachQuiescence = telemetry.enabled ? attachQuiescenceTracker(doc) : () => {};

  const deriveUnchangedFragment = (): void => {
    if (
      !(fragmentMutatedSinceConverge || pendingSplitBrainRederive) ||
      textLacksPageEdits ||
      !settlesSplitBrainChecked(ytext.toString(), lastSyncedCanonicalMd) ||
      !fragmentPrintsAs(lastSyncedCanonicalMd)
    )
      return;
    recordConvergedFragment(lastSyncedCanonicalMd);
    xmlDirty = false;
    textDirty = true;
    pendingSplitBrainRederive = true;
    telemetry.effect(() => incrementRederivesBeforeAgentWrite());
    afterAll(doc, []);
  };

  const preDrainController: PreDrainController = {
    preDrain(op: PreDrainOpInput): PreDrainVerdict {
      if (!preDrainEnabled) return { preDrain: false, reason: 'skip-disabled' };
      deriveUnchangedFragment();
      if (!fragmentMutatedSinceConverge) return { preDrain: false, reason: 'skip-no-pending' };

      try {
        const json = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
        const fullMd = ytext.toString();
        const body = parsedBodyOf(fullMd);
        const fmPrefixLen = fullMd.length - body.length;

        const { preDrain, verdict, splice } = planPreDrain({
          pendingDirty: true,
          body,
          fragmentPmJson: json,
          witnessMatched: fullMd === lastSyncedYTextBytes,
          fmPrefixLen,
          lineEnding: documentBodyLineEnding(fullMd),
          op:
            op.kind === 'agent-undo'
              ? { kind: 'agent-undo', ytext, stackItem: op.stackItem }
              : { kind: 'agent-write', writeKind: op.writeKind },
          mdManager,
        });
        if (!preDrain) return verdict;

        const flushComposition = composeDerivedBodyMd(readCurrentFm(), mdManager.serialize(json));
        if (flushComposition.adjusted !== 'none') {
          return { preDrain: false, reason: 'checkpoint-fm-ambiguous' };
        }

        doc.transact(() => {
          applyMapDrivenSplice(
            ytext,
            fullMd,
            {
              spliceStart: fmPrefixLen + splice.spliceStart,
              spliceEnd: fmPrefixLen + splice.spliceEnd,
              newSlice: splice.newSlice,
            },
            mdManager,
          );
        }, OBSERVER_SYNC_ORIGIN);
        const canonicalMd = flushComposition.md;
        recordSettledBaselines(canonicalMd);
        recordConvergedFragment(canonicalMd);
        return verdict;
      } catch (err) {
        telemetry.effect(() => incrementServerObserverError('a'));
        telemetry.effect(() =>
          log.warn(
            { err: toError(err), documentPath: opts.documentPath },
            '[Server pre-drain] Discrimination threw — routing to the checkpoint floor',
          ),
        );
        return { preDrain: false, reason: 'checkpoint-witness-mismatch' };
      }
    },
  };
  preDrainControllers.set(doc, preDrainController);
  const fragmentHoldsUnconvergedContent = (): boolean => {
    try {
      const body = mdManager.serialize(
        yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON(),
      );
      return fragmentHoldsPendingContent(
        composeDerivedBodyMd(readCurrentFm(), body).md,
        ytext.toString(),
        lastConvergedFragmentMd,
      );
    } catch {
      return true;
    }
  };
  const publicationReady = (): boolean => {
    if (escapedFailure || xmlDirty || textDirty || fragmentMutatedSinceConverge) return false;
    if (awaitsSpelling(doc)) return true;
    try {
      return isPageInText();
    } catch (err) {
      telemetry.effect(() =>
        log.warn(
          { err, documentPath: opts.documentPath },
          '[Server Observer A] Publication proof failed',
        ),
      );
      return false;
    }
  };
  bridgeSettlementProbes.set(doc, {
    settlePendingFragment: () => {
      if (escapedFailure) return false;
      if (publicationReady()) return true;
      deriveUnchangedFragment();
      if (
        (xmlDirty ||
          textDirty ||
          fragmentMutatedSinceConverge ||
          ytext.toString() !== lastSyncedYTextBytes) &&
        !afterAll(doc, [], true)
      )
        return false;
      return publicationReady();
    },
    publicationReady,
    state: () => {
      if (escapedFailure) return 'failed';
      if (xmlDirty || textDirty) return drainDeferred ? 'deferred' : 'dirty';
      if (fragmentMutatedSinceConverge && fragmentHoldsUnconvergedContent()) return 'dirty';
      return 'clean';
    },
    clearFailure: (converged) => {
      if (!escapedFailure) return true;
      if (!converged()) return false;
      escapedFailure = false;
      return true;
    },
  });
  registerEditCaches(doc, {
    usedAt: () => (editCaches === undefined ? undefined : editCachesUsedAt),
    release: () => {
      editCaches = undefined;
      forgetAllBut([]);
    },
  });
  convergedFragmentWitnesses.set(doc, () => lastConvergedFragmentMd);
  externalEditorRecencies.set(doc, () =>
    lastExternalEditorChangeMs > 0 ? lastExternalEditorChangeMs : undefined,
  );
  if (opts.attachedFragment?.beforeUnwrittenEdits !== undefined) {
    xmlDirty = true;
    fragmentMutatedSinceConverge = true;
    afterAll(doc, []);
  }
  if (!fragmentMutatedSinceConverge) reportSaveHeld(false);

  return () => {
    detachQuiescence();
    forgetEditCaches(doc);
    preDrainControllers.delete(doc);
    bridgeSettlementProbes.delete(doc);
    convergedFragmentWitnesses.delete(doc);
    externalEditorRecencies.delete(doc);
    doc.off('afterAllTransactions', afterAll);
    xmlFragment.unobserveDeep(observerA);
    ytext.unobserve(observerB);
  };
}
