import type * as Y from 'yjs';
import { unwrapFrontmatterFences } from '../extensions/frontmatter.ts';
import { frontmatterValuesEqual } from '../frontmatter/schema.ts';
import { parseFrontmatterYaml, withFences } from '../frontmatter/yaml-codec.ts';
import { splitDocumentHeadBom } from '../markdown/doc-edge-blank-runs.ts';
import { applyFastDiff } from './apply-diff.ts';
import { composeWithDerivedFrontmatter } from './compose.ts';
import { type Diff3MergeRegion, diff3Merge } from './diff3-merge.ts';
import { detectFmRegion, fmRegionSizeError } from './frontmatter-region.ts';
import { stableStringify } from './pm-structural-equivalence.ts';

export interface FrontmatterEdit {
  readonly before: string;
  readonly after: string;
}

const FRONTMATTER_EDIT = 'frontmatter-edit';

export function markFrontmatterEdit(transaction: Y.Transaction, edit: FrontmatterEdit): void {
  transaction.meta.set(FRONTMATTER_EDIT, edit);
}

export function frontmatterEditOf(transaction: Y.Transaction): FrontmatterEdit | undefined {
  return transaction.meta.get(FRONTMATTER_EDIT);
}

function propertyLines(fenced: string): string[] {
  const yaml = unwrapFrontmatterFences(fenced);
  return yaml === '' ? [] : yaml.split(/\r?\n/);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function countListEntries(list: readonly unknown[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of list) {
    const key = stableStringify(entry);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function takesBackOnlyTheEdit(
  before: unknown,
  after: unknown,
  current: unknown,
  merged: unknown,
): boolean {
  if (frontmatterValuesEqual(before, after)) return frontmatterValuesEqual(merged, current);
  if (frontmatterValuesEqual(after, current)) return frontmatterValuesEqual(merged, before);
  if (isRecord(before) && isRecord(after) && isRecord(current) && isRecord(merged)) {
    const keys = new Set([before, after, current, merged].flatMap(Object.keys));
    return [...keys].every((key) =>
      takesBackOnlyTheEdit(before[key], after[key], current[key], merged[key]),
    );
  }
  if (
    !Array.isArray(before) ||
    !Array.isArray(after) ||
    !Array.isArray(current) ||
    !Array.isArray(merged)
  )
    return false;
  const [was, had, now, next] = [before, after, current, merged].map(countListEntries);
  const entries = new Set([was, had, now, next].flatMap((counts) => [...counts.keys()]));
  return [...entries].every((entry) => {
    const [wasCount, hadCount, nowCount, nextCount] = [was, had, now, next].map(
      (counts) => counts.get(entry) ?? 0,
    );
    return (
      nextCount === wasCount + nowCount - hadCount && nextCount <= Math.max(wasCount, nowCount)
    );
  });
}

function joinRegions(
  regions: readonly Diff3MergeRegion[],
  first: 'a' | 'b',
  second: 'a' | 'b',
): string[] | null {
  const lines: string[] = [];
  for (const { ok, conflict } of regions) {
    if (conflict === undefined) lines.push(...ok);
    else if (conflict.o.length === 0) lines.push(...conflict[first], ...conflict[second]);
    else return null;
  }
  return lines;
}

export function withoutFrontmatterEdit(
  current: string,
  { before, after }: FrontmatterEdit,
): string | null {
  if (current === after) return before;
  const read = (lines: string[]) => parseFrontmatterYaml(lines.join('\n')).map;
  const [was, became, now] = [before, after, current].map(propertyLines);
  const [wasMap, becameMap, nowMap] = [was, became, now].map(read);
  if (wasMap === null || becameMap === null || nowMap === null) return null;
  const regions = diff3Merge(was, became, now);
  for (const lines of [joinRegions(regions, 'a', 'b'), joinRegions(regions, 'b', 'a')]) {
    const merged = lines && read(lines);
    if (merged && takesBackOnlyTheEdit(wasMap, becameMap, nowMap, merged))
      return withFences(lines.map((line) => `${line}\n`).join(''));
  }
  return null;
}

export function takeBackFrontmatterEdit(
  ytext: Y.Text,
  edit: FrontmatterEdit,
  origin: unknown,
): boolean {
  let fits = true;
  ytext.doc?.transact((transaction) => {
    const live = ytext.toString();
    const { source } = splitDocumentHeadBom(live);
    const { fenced, body } = detectFmRegion(source);
    const restored = withoutFrontmatterEdit(fenced, edit);
    if (restored === null || restored === fenced) return;
    const next = composeWithDerivedFrontmatter(restored, body).frontmatter;
    fits = fmRegionSizeError(next) === null;
    if (!fits) return;
    markFrontmatterEdit(transaction, { before: fenced, after: next });
    applyFastDiff(ytext, live, live.slice(0, live.length - source.length) + next + body);
  }, origin);
  return fits;
}
