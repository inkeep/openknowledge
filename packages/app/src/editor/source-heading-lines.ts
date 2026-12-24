import type { Text } from '@codemirror/state';
import { codeLines, scanHeadingLine } from '@inkeep/openknowledge-core/utils/heading-scan';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { frontmatterFenceLines } from './frontmatter-fence-lines';

export interface SourceHeadingLine extends HeadingEntry {
  from: number;
}

let cachedDoc: Text | null = null;
let cachedEntries: SourceHeadingLine[] = [];

export function sourceHeadingLines(doc: Text): readonly SourceHeadingLine[] {
  if (doc === cachedDoc) return cachedEntries;
  const entries = scanDoc(doc);
  cachedDoc = doc;
  cachedEntries = entries;
  return entries;
}

function scanDoc(doc: Text): SourceHeadingLine[] {
  const entries: SourceHeadingLine[] = [];
  const slugCounts = new Map<string, number>();
  const bodyStart = frontmatterBodyStart(doc);
  if (bodyStart > doc.lines) return entries;
  const inCode = codeLines(doc.sliceString(doc.line(bodyStart).from));

  for (let i = bodyStart; i <= doc.lines; i++) {
    if (inCode.has(i - bodyStart)) continue;
    const line = doc.line(i);
    const heading = scanHeadingLine(line.text, slugCounts);
    if (heading) entries.push({ ...heading, from: line.from });
  }

  return entries;
}

function frontmatterBodyStart(doc: Text): number {
  const fence = frontmatterFenceLines(doc);
  return fence === null ? 1 : fence.close.number + 1;
}
