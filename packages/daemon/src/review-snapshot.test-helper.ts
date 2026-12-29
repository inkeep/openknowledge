import { isDeepStrictEqual } from 'node:util';
import {
  type ReviewPage,
  type ReviewPageEntry,
  type ReviewSnapshot,
  restoreReviewSnapshot,
} from './review-snapshot.ts';

type ReviewAssemblyProblem =
  | 'malformed'
  | 'mixed-revision'
  | 'overlap'
  | 'misplaced-completion'
  | 'count-mismatch'
  | 'revision-mismatch';

type ReviewAssembly =
  | { readonly kind: 'complete'; readonly snapshot: ReviewSnapshot }
  | { readonly kind: 'incomplete'; readonly next: string | null }
  | { readonly kind: 'inconsistent'; readonly problem: ReviewAssemblyProblem };

function inconsistent(problem: ReviewAssemblyProblem): ReviewAssembly {
  return Object.freeze({ kind: 'inconsistent', problem });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pageShapeValid(page: unknown): page is ReviewPage {
  if (!isRecord(page) || !isRecord(page.header) || !isRecord(page.header.totals)) return false;
  const { totals } = page.header;
  return (
    typeof page.revision === 'string' &&
    typeof page.start === 'number' &&
    Number.isSafeInteger(page.start) &&
    page.start >= 0 &&
    Array.isArray(page.entries) &&
    page.entries.every(isRecord) &&
    typeof page.complete === 'boolean' &&
    (page.next === null || typeof page.next === 'string') &&
    [totals.operations, totals.stagedChoices, totals.localEffects].every(
      (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    )
  );
}

export function assembleReviewPages(pages: readonly unknown[]): ReviewAssembly {
  if (!pages.every(pageShapeValid)) return inconsistent('malformed');
  const [first] = pages;
  if (first === undefined) return Object.freeze({ kind: 'incomplete', next: null });
  const revision = first.revision;
  for (const page of pages) {
    if (page.format !== 'ok-folder-review-page/1' || page.revision !== revision) {
      return inconsistent('mixed-revision');
    }
    if (page.header.revision !== revision || !isDeepStrictEqual(page.header, first.header)) {
      return inconsistent('mixed-revision');
    }
  }
  const { totals } = first.header;
  const total = totals.operations + totals.stagedChoices + totals.localEffects;
  const ordered = [...pages].sort((a, b) => a.start - b.start);
  const entries: ReviewPageEntry[] = [];
  for (const [position, page] of ordered.entries()) {
    if (page.start < entries.length) return inconsistent('overlap');
    if (page.start > entries.length) {
      return Object.freeze({ kind: 'incomplete', next: `${revision}:${entries.length}` });
    }
    entries.push(...page.entries);
    const last = position === ordered.length - 1;
    if (page.complete) {
      if (!last) return inconsistent('misplaced-completion');
      if (page.next !== null || entries.length !== total) return inconsistent('count-mismatch');
    } else if (page.next !== `${revision}:${entries.length}` || entries.length >= total) {
      return inconsistent('count-mismatch');
    } else if (last) {
      return Object.freeze({ kind: 'incomplete', next: page.next });
    }
  }
  const operations: unknown[] = [];
  const stagedChoices: unknown[] = [];
  const localEffects: unknown[] = [];
  for (const entry of entries) {
    if (entry.kind === 'operation') operations.push(entry.value);
    else if (entry.kind === 'staged-choice') stagedChoices.push(entry.value);
    else localEffects.push(entry.value);
  }
  if (
    operations.length !== totals.operations ||
    stagedChoices.length !== totals.stagedChoices ||
    localEffects.length !== totals.localEffects
  ) {
    return inconsistent('count-mismatch');
  }
  const snapshot = restoreReviewSnapshot({
    ...first.header,
    operations,
    stagedChoices,
    localEffects,
  });
  if (snapshot === null) return inconsistent('revision-mismatch');
  return Object.freeze({ kind: 'complete', snapshot });
}
