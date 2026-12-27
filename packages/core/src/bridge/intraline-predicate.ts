import { splitDocumentHeadBom } from '../markdown/doc-edge-blank-runs.ts';

const TABLE_ROW_RE = /^[ \t>]*\|(?:.*[^ \t])?$/s;

function withoutEmptyLastCells(line: string): string {
  if (!TABLE_ROW_RE.test(line)) return line;
  let end = line.length;
  while (end > 0 && ' \t|'.includes(line.charAt(end - 1))) end -= 1;
  return line.slice(0, end);
}

export function rawLineCounts(doc: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const spelled of splitDocumentHeadBom(doc).source.split(/\r?\n/)) {
    if (spelled.trim() === '') continue;
    const line = withoutEmptyLastCells(spelled);
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

export function fragmentHoldsPendingContent(md: string, ytext: string, witness: string): boolean {
  const mdCounts = rawLineCounts(md);
  const ytextCounts = rawLineCounts(ytext);
  const witnessCounts = rawLineCounts(witness);
  for (const [line, mdCount] of mdCounts) {
    if (mdCount > (ytextCounts.get(line) ?? 0) && mdCount > (witnessCounts.get(line) ?? 0)) {
      return true;
    }
  }
  return false;
}

export function pendingContentLines(md: string, ytext: string, witness: string): string[] {
  const mdCounts = rawLineCounts(md);
  const ytextCounts = rawLineCounts(ytext);
  const witnessCounts = rawLineCounts(witness);
  const pending: string[] = [];
  for (const [line, mdCount] of mdCounts) {
    if (mdCount > (ytextCounts.get(line) ?? 0) && mdCount > (witnessCounts.get(line) ?? 0)) {
      pending.push(line);
    }
  }
  return pending;
}
