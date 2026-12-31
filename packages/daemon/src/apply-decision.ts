import { uptime } from 'node:os';
import { EMPTIED_CONFLICT_DETAIL } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ReconcileInput, ReconcileOutcome } from './guarded-merge.ts';

const SUBSTANTIAL_BASE_BYTES = 64;

const SUSPECT_SHRINK_RATIO = 0.25;

const EDIT_KEEPS_RATIO = 0.75;

const words = new Intl.Segmenter('en', { granularity: 'word' });

function substantiveLineCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

export function droppedOursLines(base: string, ours: string, result: string): string[] {
  const baseCounts = substantiveLineCounts(base);
  const resultCounts = substantiveLineCounts(result);
  const dropped: string[] = [];
  for (const [line, ourCount] of substantiveLineCounts(ours)) {
    const inserted = ourCount - (baseCounts.get(line) ?? 0);
    if (inserted <= 0) continue;
    if ((resultCounts.get(line) ?? 0) < inserted) dropped.push(line);
  }
  return dropped;
}

function trimmedLength(text: string): number {
  return text.trim().length;
}

function emptiedOrShrunk(from: string, to: string): boolean {
  if (trimmedLength(to) === 0) return trimmedLength(from) > 0;
  return to.length < from.length * SUSPECT_SHRINK_RATIO;
}

const bytesOf = (text: string | Uint8Array): Uint8Array =>
  typeof text === 'string' ? Buffer.from(text) : text;

export function isZeroed(
  file: string | Uint8Array,
  knownTexts: readonly (string | Uint8Array)[],
  modifiedMs: number | null | undefined,
): boolean {
  const bytes = bytesOf(file);
  if (!bytes.includes(0)) return false;
  const isDamaged = (known: Uint8Array): boolean =>
    bytes.every((byte, at) => byte === 0 || byte === known[at]) &&
    bytes.some((byte, at) => byte === 0 && known[at] !== 0);
  const computerStartedMs = Date.now() - uptime() * 1_000;
  return (
    knownTexts.map(bytesOf).some(isDamaged) && modifiedMs != null && modifiedMs < computerStartedMs
  );
}

export function isSuspectEmptying(base: string, ours: string, result: string): boolean {
  if (trimmedLength(base) < SUBSTANTIAL_BASE_BYTES) return false;
  return emptiedOrShrunk(base, result) && !emptiedOrShrunk(base, ours);
}

export function isSuspectLocalEmptying(base: string, localRead: string): boolean {
  if (trimmedLength(base) < SUBSTANTIAL_BASE_BYTES) return false;
  return emptiedOrShrunk(base, localRead);
}

function wordCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { segment, isWordLike } of words.segment(text))
    if (isWordLike) counts.set(segment, (counts.get(segment) ?? 0) + 1);
  return counts;
}

export function startsAfresh(base: string, localRead: string): boolean {
  const localCounts = wordCounts(localRead);
  let total = 0;
  let kept = 0;
  for (const [word, count] of wordCounts(base)) {
    total += count;
    kept += Math.min(count, localCounts.get(word) ?? 0);
  }
  return kept < total * EDIT_KEEPS_RATIO;
}

export type ConflictReason =
  | 'block-conflict'
  | 'dropped-local-line'
  | typeof EMPTIED_CONFLICT_DETAIL;

export interface ConflictRecord {
  readonly reason: ConflictReason;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

export interface QuarantineStatus {
  readonly reason: string;
}

export type ApplyDecision =
  | { readonly kind: 'apply'; readonly newContent: string }
  | { readonly kind: 'conflict'; readonly record: ConflictRecord }
  | { readonly kind: 'quarantine'; readonly status: QuarantineStatus }
  | { readonly kind: 'noop' };

function conflictRecord(reason: ConflictReason, input: ReconcileInput): ConflictRecord {
  return { reason, base: input.base, ours: input.ours, theirs: input.theirs };
}

export function decideApply(input: ReconcileInput, outcome: ReconcileOutcome): ApplyDecision {
  switch (outcome.kind) {
    case 'noop':
      return { kind: 'noop' };
    case 'refused':
      return { kind: 'quarantine', status: { reason: outcome.reason } };
    case 'conflicts':
      return { kind: 'conflict', record: conflictRecord('block-conflict', input) };
    case 'clean':
    case 'merged': {
      if (droppedOursLines(input.base, input.ours, outcome.newContent).length > 0) {
        return { kind: 'conflict', record: conflictRecord('dropped-local-line', input) };
      }
      if (isSuspectEmptying(input.base, input.ours, outcome.newContent)) {
        return { kind: 'conflict', record: conflictRecord(EMPTIED_CONFLICT_DETAIL, input) };
      }
      return { kind: 'apply', newContent: outcome.newContent };
    }
    default:
      return assertNever(outcome);
  }
}

function assertNever(outcome: never): never {
  throw new TypeError(`unhandled merge outcome: ${JSON.stringify(outcome)}`);
}

export type LocalPushDecision =
  | { readonly kind: 'push'; readonly content: string }
  | { readonly kind: 'conflict'; readonly record: ConflictRecord };

export function decideLocalPush(
  base: string,
  localRead: string,
  zeroed = false,
): LocalPushDecision {
  if (zeroed || isSuspectLocalEmptying(base, localRead)) {
    return {
      kind: 'conflict',
      record: { reason: EMPTIED_CONFLICT_DETAIL, base, ours: localRead, theirs: base },
    };
  }
  return { kind: 'push', content: localRead };
}
