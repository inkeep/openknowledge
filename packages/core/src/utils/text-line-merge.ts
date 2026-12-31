import { diffArrays } from 'diff';
import { type AlignmentBudget, alignmentBudget, type TokenHunk } from '../bridge/align-tokens.ts';
import { type Diff3MergeRegion, mergeAligned } from '../bridge/diff3-merge.ts';
import { wordEdits } from '../bridge/merge-three-way.ts';
import { splitDocumentHeadBom } from '../markdown/doc-edge-blank-runs.ts';

export interface TextLineConflict {
  readonly baseLine: number;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

export type TextLineMerge =
  | { readonly kind: 'merged'; readonly text: string; readonly lineCount: number }
  | {
      readonly kind: 'conflicts';
      readonly text: string;
      readonly losesTheirs: boolean;
      readonly conflicts: readonly TextLineConflict[];
    }
  | { readonly kind: 'over-budget' };

type Side = 'ours' | 'theirs';

interface Hunk {
  readonly side: Side;
  readonly baseStart: number;
  readonly baseLength: number;
  readonly sideStart: number;
  readonly sideLength: number;
}

interface Region {
  readonly start: number;
  end: number;
  readonly hunks: [Hunk, ...Hunk[]];
}

interface Part {
  readonly base: readonly string[];
  readonly theirs: readonly string[];
  readonly lines: readonly string[];
  readonly losesTheirs: boolean;
}

interface LineMergeOptions {
  readonly joinsWords: boolean;
}

interface LineMerge {
  readonly text: string;
  readonly lineCount: number;
  readonly losesTheirs: boolean;
  readonly conflicts: readonly TextLineConflict[];
}

const LINE_WITH_ENDING = /[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g;

function linesWithEndings(text: string): string[] {
  return text.match(LINE_WITH_ENDING) ?? [];
}

function sideHunks(
  side: Side,
  base: readonly string[],
  lines: readonly string[],
  workBudget: number,
): Hunk[] | undefined {
  let prefix = 0;
  while (prefix < base.length && prefix < lines.length && base[prefix] === lines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < lines.length - prefix &&
    base[base.length - 1 - suffix] === lines[lines.length - 1 - suffix]
  )
    suffix++;
  const baseMiddle = base.slice(prefix, base.length - suffix);
  const sideMiddle = lines.slice(prefix, lines.length - suffix);
  if (baseMiddle.length === 0 && sideMiddle.length === 0) return [];
  if (baseMiddle.length === 0 || sideMiddle.length === 0)
    return [
      {
        side,
        baseStart: prefix,
        baseLength: baseMiddle.length,
        sideStart: prefix,
        sideLength: sideMiddle.length,
      },
    ];
  const changes = diffArrays(baseMiddle, sideMiddle, {
    maxEditLength: Math.max(1, Math.floor(workBudget / (baseMiddle.length + sideMiddle.length))),
  });
  if (changes === undefined) return undefined;
  const hunks: Hunk[] = [];
  let baseAt = prefix;
  let sideAt = prefix;
  let open: { baseStart: number; sideStart: number } | null = null;
  const close = (): void => {
    if (open === null) return;
    hunks.push({
      side,
      baseStart: open.baseStart,
      baseLength: baseAt - open.baseStart,
      sideStart: open.sideStart,
      sideLength: sideAt - open.sideStart,
    });
    open = null;
  };
  for (const change of changes) {
    if (!change.added && !change.removed) {
      close();
      baseAt += change.count;
      sideAt += change.count;
      continue;
    }
    open ??= { baseStart: baseAt, sideStart: sideAt };
    if (change.removed) baseAt += change.count;
    else sideAt += change.count;
  }
  close();
  return hunks;
}

function sameLines(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

function touches(region: Region, hunk: Hunk): boolean {
  return hunk.baseStart <= region.end;
}

function sharesLines(region: Region, hunk: Hunk): boolean {
  const addsAtSamePlace = hunk.baseLength === 0 && hunk.baseStart === region.start;
  return hunk.baseStart < region.end || addsAtSamePlace;
}

function regionsOf(
  hunks: readonly Hunk[],
  belongs: (region: Region, hunk: Hunk) => boolean,
): Region[] {
  const regions: Region[] = [];
  for (const hunk of hunks) {
    const last = regions.at(-1);
    if (last !== undefined && belongs(last, hunk)) {
      last.hunks.push(hunk);
      last.end = Math.max(last.end, hunk.baseStart + hunk.baseLength);
    } else {
      regions.push({ start: hunk.baseStart, end: hunk.baseStart + hunk.baseLength, hunks: [hunk] });
    }
  }
  return regions;
}

const BREAKS = String.raw`\s\p{Ps}\p{Pe}\p{Pi}\p{Pf}"'\x60<>|，。、：；！？`;
const WORDS_AND_BREAKS = new RegExp(
  String.raw`\s+|(?:[^${BREAKS},.;:!?]|[,.;:!?](?=[^${BREAKS}]))+|.`,
  'gsu',
);
const UNSPACED_WORDS =
  /^(?=.*[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}])[\p{L}\p{M}]+$/u;
const LETTER = /\p{L}/u;
const wordBreaks = new Intl.Segmenter(undefined, { granularity: 'word' });

function wordsAndBreaks(text: string): string[] {
  return (text.match(WORDS_AND_BREAKS) ?? []).flatMap((run) =>
    UNSPACED_WORDS.test(run) ? Array.from(wordBreaks.segment(run), ({ segment }) => segment) : run,
  );
}

function changeNeighbors(
  base: readonly string[],
  ours: readonly TokenHunk[],
  theirs: readonly TokenHunk[],
): boolean {
  const changes = [ours, theirs]
    .flatMap((edits, side) => edits.map(({ baseStart, baseEnd }) => ({ baseStart, baseEnd, side })))
    .filter(({ baseStart, baseEnd }) => baseEnd > baseStart)
    .sort((left, right) => left.baseStart - right.baseStart || left.baseEnd - right.baseEnd);
  return changes.some(({ baseStart, side }, i) => {
    const before = changes[i - 1];
    if (!before || before.side === side || before.baseEnd > baseStart) return false;
    return !base.slice(before.baseEnd, baseStart).some((word) => LETTER.test(word));
  });
}

function isTypedInto(text: string, older: string): boolean {
  let shared = 0;
  while (shared < older.length && text[shared] === older[shared]) shared++;
  return text.length > older.length && text.endsWith(older.slice(shared));
}

function typesOn({ a, o, b }: NonNullable<Diff3MergeRegion['conflict']>): boolean {
  const there = b.join('');
  return isTypedInto(there, o.join('')) && isTypedInto(a.join(''), there);
}

function joinWords(
  base: string,
  ours: string,
  theirs: string,
  budget: AlignmentBudget,
): Pick<Part, 'lines' | 'losesTheirs'> | undefined {
  const [was, here, there] = [base, ours, theirs].map(wordsAndBreaks);
  const ourEdits = wordEdits(was, here, budget);
  const theirEdits = wordEdits(was, there, budget);
  if (changeNeighbors(was, ourEdits, theirEdits)) return undefined;
  const regions = mergeAligned(here, was, there, ourEdits, theirEdits, 'compose');
  const conflicts = regions.flatMap(({ conflict = [] }) => conflict);
  if (!conflicts.every(typesOn)) return undefined;
  const text = regions.flatMap(({ ok, conflict }) => ok ?? conflict.a).join('');
  return { lines: linesWithEndings(text), losesTheirs: conflicts.length > 0 };
}

function settle(
  base: readonly string[],
  ours: readonly string[],
  theirs: readonly string[],
  budget: AlignmentBudget,
  { joinsWords }: LineMergeOptions,
): Part {
  const joined = (lines: readonly string[]): Part => ({ base, theirs, lines, losesTheirs: false });
  if (sameLines(ours, base)) return joined(theirs);
  if (sameLines(theirs, base) || sameLines(theirs, ours)) return joined(ours);
  if (base.length === 0) return joined([...ours, ...theirs]);
  const [was, here, there] = [base, ours, theirs].map((lines) => lines.join(''));
  const words = joinsWords ? joinWords(was, here, there, budget) : undefined;
  return { base, theirs, ...(words ?? { lines: ours, losesTheirs: true }) };
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function missingFrom(kept: readonly string[], lines: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of kept) counts.set(line.trimEnd(), (counts.get(line.trimEnd()) ?? 0) + 1);
  return lines
    .map((line) => line.trimEnd())
    .filter((content) => {
      const count = counts.get(content) ?? 0;
      counts.set(content, count - 1);
      return count <= 0 && LETTER_OR_DIGIT.test(content);
    });
}

function landsHalfOfAMove(parts: readonly Part[]): boolean {
  const losing = parts.filter((part) => part.losesTheirs);
  if (losing.length === 0) return false;
  const landing = parts.filter((part) => !part.losesTheirs);
  const movesLines = (from: readonly Part[], to: readonly Part[]): boolean => {
    const removed = new Set(from.flatMap(({ base, theirs }) => missingFrom(theirs, base)));
    return to.some(({ base, theirs }) =>
      missingFrom(base, theirs).some((content) => removed.has(content)),
    );
  };
  return movesLines(landing, losing) || movesLines(losing, landing);
}

function mergeLines(
  base: string,
  ours: string,
  theirs: string,
  workBudget: number,
  options: LineMergeOptions,
): LineMerge | undefined {
  const baseLines = linesWithEndings(base);
  const sides: Record<Side, string[]> = {
    ours: linesWithEndings(ours),
    theirs: linesWithEndings(theirs),
  };
  const ourHunks = sideHunks('ours', baseLines, sides.ours, workBudget);
  const theirHunks = sideHunks('theirs', baseLines, sides.theirs, workBudget);
  if (ourHunks === undefined || theirHunks === undefined) return undefined;
  const hunks = [...ourHunks, ...theirHunks].sort(
    (left, right) => left.baseStart - right.baseStart || left.baseLength - right.baseLength,
  );
  const linesOf = (side: Side, region: Region): string[] => {
    const own = region.hunks.filter((hunk) => hunk.side === side);
    const first = own.at(0);
    const last = own.at(-1);
    if (first === undefined || last === undefined) return baseLines.slice(region.start, region.end);
    return sides[side].slice(
      first.sideStart - (first.baseStart - region.start),
      last.sideStart + last.sideLength + (region.end - last.baseStart - last.baseLength),
    );
  };

  const wordBudget = alignmentBudget(2 * base.length + ours.length + theirs.length);
  const parts: Part[] = [];
  const chunks: (readonly string[])[] = [];
  const conflicts: TextLineConflict[] = [];
  let baseAt = 0;
  for (const region of regionsOf(hunks, touches)) {
    const ourContent = linesOf('ours', region);
    const theirContent = linesOf('theirs', region);
    const collides = region.hunks.length > 1 && !sameLines(ourContent, theirContent);
    if (collides)
      conflicts.push({
        baseLine: region.start,
        base: baseLines.slice(region.start, region.end).join(''),
        ours: ourContent.join(''),
        theirs: theirContent.join(''),
      });
    for (const part of collides ? regionsOf(region.hunks, sharesLines) : [region]) {
      const partBase = baseLines.slice(part.start, part.end);
      const partOurs = linesOf('ours', part);
      const partTheirs = linesOf('theirs', part);
      const isLineByLine =
        collides && part.hunks.every((hunk) => hunk.baseLength === hunk.sideLength);
      chunks.push(baseLines.slice(baseAt, part.start));
      baseAt = part.end;
      for (const settled of isLineByLine
        ? partBase.map((line, index) =>
            settle([line], [partOurs[index]], [partTheirs[index]], wordBudget, options),
          )
        : [settle(partBase, partOurs, partTheirs, wordBudget, options)]) {
        parts.push(settled);
        chunks.push(settled.lines);
      }
    }
  }
  chunks.push(baseLines.slice(baseAt));

  const merged = landsHalfOfAMove(parts) ? sides.ours : chunks.flat();
  return {
    text: merged.join(''),
    lineCount: merged.length,
    losesTheirs: parts.some((part) => part.losesTheirs),
    conflicts,
  };
}

const LINE_BREAK = /\r\n|\r|\n/;

function edgesOf(text: string) {
  const { source, hadBom } = splitDocumentHeadBom(text);
  return { source, hadBom, isOpen: /[^\r\n]$/.test(source) };
}

export function mergeTextLines(
  base: string,
  ours: string,
  theirs: string,
  workBudget: number,
  options: LineMergeOptions,
): TextLineMerge {
  const merge = mergeLines(base, ours, theirs, workBudget, options);
  if (merge === undefined) return { kind: 'over-budget' };
  const { conflicts, text, lineCount } = merge;
  if (conflicts.length === 0) return { kind: 'merged', text, lineCount };

  const edges = { base: edgesOf(base), ours: edgesOf(ours), theirs: edgesOf(theirs) };
  const lineBreak = LINE_BREAK.exec([base, ours, theirs].join(' '))?.[0] ?? '\n';
  const closed = (side: 'base' | Side): string =>
    edges[side].isOpen ? edges[side].source + lineBreak : edges[side].source;
  const settled = mergeLines(closed('base'), closed('ours'), closed('theirs'), workBudget, options);
  if (settled === undefined) return { kind: 'over-budget' };
  const edge = (of: 'hadBom' | 'isOpen'): boolean => {
    const isChanged = [edges.ours, edges.theirs].some(
      (side) => side.source !== '' && side[of] !== edges.base[of],
    );
    return isChanged !== edges.base[of];
  };
  const lastLine = linesWithEndings(settled.text).at(-1);
  const endsWithItsLine = (side: Side): boolean =>
    linesWithEndings(closed(side)).at(-1) === lastLine;
  const isOpen =
    endsWithItsLine('ours') === endsWithItsLine('theirs')
      ? edge('isOpen')
      : edges[endsWithItsLine('ours') ? 'ours' : 'theirs'].isOpen;
  const body = isOpen ? settled.text.replace(/(?:\r\n|\r|\n)$/, '') : settled.text;
  return {
    kind: 'conflicts',
    text: edge('hadBom') ? `\uFEFF${body}` : body,
    losesTheirs: settled.losesTheirs,
    conflicts,
  };
}
