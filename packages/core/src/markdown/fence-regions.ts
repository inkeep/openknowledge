const FENCE_RE = /^(`{3,}|~{3,})/gm;

export type SortedRegions = Array<[number, number]> & { readonly __brand: 'SortedRegions' };

export function findFencedRegions(src: string): SortedRegions {
  const regions: Array<[number, number]> = [];
  let openFence: { marker: string; offset: number } | null = null;

  for (const match of src.matchAll(FENCE_RE)) {
    const marker = match[1];
    const offset = match.index;
    if (!openFence) {
      openFence = { marker, offset };
    } else if (marker[0] === openFence.marker[0] && marker.length >= openFence.marker.length) {
      regions.push([openFence.offset, offset + match[0].length]);
      openFence = null;
    }
  }
  if (openFence) {
    regions.push([openFence.offset, src.length]);
  }

  return regions as SortedRegions;
}

export function isInsideFence(offset: number, fences: SortedRegions): boolean {
  let lo = 0;
  let hi = fences.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (fences[mid][1] <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo < fences.length && fences[lo][0] <= offset;
}

export const PARAGRAPH_INTERRUPTER_RE =
  /^(?:[-+*][ \t]+\S|1[.)][ \t]+\S|#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|(?:-[ \t]*){3,}$|-+[ \t]*$|=+[ \t]*$)/;

export const CONTAINER_PREFIX_RE = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t]))*[ \t]*/;

const LIST_ITEM_START_RE = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;

const TABLE_DELIMITER_ROW_RE =
  /^[ \t]*(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$/;

export function isTableDelimiterRow(line: string): boolean {
  return TABLE_DELIMITER_ROW_RE.test(line) && /[|:]/.test(line);
}

const RUN_OR_CELL_BORDER_RE = {
  '`': /(\\?)(`+)|\\[\\|]|\|/g,
  $: /(\\?)(\$+)|\\[\\|]|\|/g,
};

const MIN_FENCE_LENGTH = 3;

const BLOCK_START = { end: 0, opens: 0, closes: 0 };

function findRunsByBlock(
  src: string,
  marker: keyof typeof RUN_OR_CELL_BORDER_RE,
): Array<typeof BLOCK_START> {
  const runs = [];
  const lines = src.split('\n');
  const unquoted = lines.map((line) => line.replace(/^[ \t\r>]*/, '').trimEnd());
  let lineStart = 0;
  let quoteDepth = 0;
  let isInList = false;
  let isInTable = false;
  let isBlockOver = true;
  for (const [index, line] of lines.entries()) {
    const content = unquoted[index];
    const container = CONTAINER_PREFIX_RE.exec(line)?.[0] ?? '';
    const depth = container.split('>').length - 1;
    if (isBlockOver && content !== '' && container === '') isInList = false;
    if (
      isBlockOver ||
      content === '' ||
      depth > quoteDepth ||
      ((isInList || depth < quoteDepth) && LIST_ITEM_START_RE.test(content)) ||
      PARAGRAPH_INTERRUPTER_RE.test(content)
    ) {
      runs.push(BLOCK_START);
      quoteDepth = depth;
      isInList ||= LIST_ITEM_START_RE.test(content);
      isInTable = false;
    }
    isInTable ||= content.includes('|') && isTableDelimiterRow(unquoted[index + 1] ?? '');
    if (isInTable) runs.push(BLOCK_START);
    for (const match of line.matchAll(RUN_OR_CELL_BORDER_RE[marker])) {
      const closes = match[2]?.length ?? 0;
      const opens = closes - (match[1]?.length ?? 0);
      if (closes > 0) runs.push({ end: lineStart + match.index + match[0].length, opens, closes });
      else if (match[0] === '|' && isInTable) runs.push(BLOCK_START);
    }
    isBlockOver = content === '' || /^#{1,6}[ \t]/.test(content);
    lineStart += line.length + 1;
  }
  return runs;
}

export function findInlineCodeRegions(src: string): SortedRegions {
  return pairEqualRuns(src.includes('`') ? findRunsByBlock(src, '`') : []);
}

export function findDoubleDollarRegions(src: string, code: SortedRegions): SortedRegions {
  const runs = src.includes('$$') ? findRunsByBlock(src, '$') : [];
  return pairEqualRuns(
    runs.filter(({ end, closes }) => closes === 0 || (closes > 1 && !isInsideFence(end - 1, code))),
  );
}

function pairEqualRuns(runs: ReadonlyArray<typeof BLOCK_START>): SortedRegions {
  const closerOf: number[] = new Array(runs.length);
  const laterRunByLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const { opens, closes } = runs[i];
    if (closes === 0) {
      for (let length = 1; length < MIN_FENCE_LENGTH; length++) laterRunByLength.delete(length);
      continue;
    }
    closerOf[i] = laterRunByLength.get(opens) ?? -1;
    laterRunByLength.set(closes, i);
  }

  const regions: Array<[number, number]> = [];
  for (let i = 0; i < runs.length; i++) {
    const j = closerOf[i] ?? -1;
    if (j === -1) continue;
    regions.push([runs[i].end - runs[i].opens, runs[j].end]);
    i = j;
  }
  return regions as SortedRegions;
}
