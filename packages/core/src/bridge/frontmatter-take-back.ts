import type * as Y from 'yjs';
import { FRONTMATTER_RE } from '../extensions/frontmatter.ts';
import { frontmatterValuesEqual } from '../frontmatter/schema.ts';
import { parseFrontmatterYaml } from '../frontmatter/yaml-codec.ts';
import { splitDocumentHeadBom } from '../markdown/doc-edge-blank-runs.ts';
import { alignTokens } from './align-tokens.ts';
import { applyFrontmatterDiff, textAtOffset } from './apply-diff.ts';
import { composeWithDerivedFrontmatter } from './compose.ts';
import { type Diff3MergeRegion, diff3Merge } from './diff3-merge.ts';
import { detectFmRegion, fmRegionSizeError, withOriginalFences } from './frontmatter-region.ts';
import { dominantLineEnding, type LineEnding, spellLineEndings } from './line-endings.ts';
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
  const yaml = fenced.match(FRONTMATTER_RE)?.[1] ?? '';
  return yaml === '' ? [] : yaml.split(/(?<=\n)/);
}

function withLineEndingsOf(current: string[], lines: string[], added: LineEnding): string[] {
  const places = new Map<string, number[]>();
  for (let at = current.length - 1; at >= 0; at--) {
    const line = spellLineEndings(current[at], '\n');
    const found = places.get(line);
    if (found) found.push(at);
    else places.set(line, [at]);
  }
  let next = 0;
  return lines.map((line) => {
    const ahead = places.get(line);
    let at = ahead?.pop();
    while (at !== undefined && at < next) at = ahead?.pop();
    if (at === undefined) return spellLineEndings(line, added);
    next = at + 1;
    return current[at];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  const counts = new Map<string, number[]>();
  for (const [index, list] of [before, after, current, merged].entries()) {
    for (const value of list) {
      const key = stableStringify(value);
      const row = counts.get(key) ?? [0, 0, 0, 0];
      row[index]++;
      counts.set(key, row);
    }
  }
  for (const [was, became, now, next] of counts.values()) {
    if (next !== was + now - became || next > Math.max(was, now)) return false;
  }
  return true;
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

function undoSingleLine(was: string[], became: string[], now: string[]): string[] | null {
  const changes = alignTokens(was, became);
  if (changes.length !== 1) return null;
  const { baseStart, baseEnd, sideStart, sideEnd } = changes[0];
  if (baseEnd - baseStart > 1 || sideEnd - sideStart > 1) return null;
  if (sideStart === sideEnd) return now.toSpliced(baseStart, 0, was[baseStart]);
  const line = became[sideStart];
  const at = now.indexOf(line);
  if (at < 0 || at !== now.lastIndexOf(line)) return null;
  return now.toSpliced(at, 1, ...was.slice(baseStart, baseEnd));
}

export function withoutFrontmatterEdit(
  current: string,
  { before, after }: FrontmatterEdit,
): string | null {
  if (current === after) return before;
  const read = (lines: string[]) => parseFrontmatterYaml(lines.join('')).map;
  const [was, became, now] = [before, after, current].map((block) =>
    propertyLines(spellLineEndings(block, '\n')),
  );
  const [wasMap, becameMap, nowMap] = [was, became, now].map(read);
  if (wasMap === null || becameMap === null || nowMap === null) return null;
  const regions = diff3Merge(was, became, now);
  for (const lines of [
    joinRegions(regions, 'a', 'b'),
    joinRegions(regions, 'b', 'a'),
    undoSingleLine(was, became, now),
  ]) {
    const merged = lines && read(lines);
    if (merged && takesBackOnlyTheEdit(wasMap, becameMap, nowMap, merged))
      return lines.length === 0
        ? ''
        : withOriginalFences(
            current || before,
            withLineEndingsOf(
              propertyLines(current),
              lines,
              dominantLineEnding(current || before),
            ).join(''),
          );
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
    applyFrontmatterDiff(textAtOffset(ytext, live.length - source.length), fenced, next);
  }, origin);
  return fits;
}
