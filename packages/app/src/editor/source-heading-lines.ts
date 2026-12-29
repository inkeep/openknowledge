import type { Text } from '@codemirror/state';
import { type HeadingsRead, readHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';

export interface SourceHeadingLine extends HeadingEntry {
  from: number;
}

export interface PageHeadingsRead extends HeadingsRead {
  readonly source: string;
}

let cachedDoc: Text | null = null;
let cachedEntries: SourceHeadingLine[] = [];

export function sourceHeadingLines(doc: Text): readonly SourceHeadingLine[] {
  if (doc === cachedDoc) return cachedEntries;
  const { headings, lines } = readHeadings(doc.toString());
  cachedEntries = headings.map((heading, index) => headingAt(doc, heading, lines[index]));
  cachedDoc = doc;
  return cachedEntries;
}

const lastFound = new WeakMap<
  PageHeadingsRead,
  { readonly doc: Text; readonly entries: readonly SourceHeadingLine[] }
>();

export function publishedHeadingLines(
  doc: Text,
  read: PageHeadingsRead,
): readonly SourceHeadingLine[] {
  const last = lastFound.get(read);
  if (last?.doc === doc) return last.entries;
  const entries = findPublishedHeadings(doc, read);
  lastFound.set(read, { doc, entries });
  return entries;
}

function findPublishedHeadings(
  doc: Text,
  { source, headings, lines }: PageHeadingsRead,
): SourceHeadingLine[] {
  const before = source.split(/\r?\n/);
  const now = doc.toString().split('\n');
  const shorter = Math.min(before.length, now.length);
  let start = 0;
  while (start < shorter && before[start] === now[start]) start++;
  let end = 0;
  while (end < shorter - start && before.at(-1 - end) === now.at(-1 - end)) end++;
  const lineNow = (line: number) => {
    if (line < start) return line;
    if (line >= before.length - end) return line + now.length - before.length;
    return Math.min(line, Math.max(start, now.length - end - 1));
  };
  return headings.map((heading, index) =>
    headingAt(doc, heading, Math.min(lineNow(lines[index]), now.length - 1)),
  );
}

function headingAt(doc: Text, heading: HeadingEntry, line: number): SourceHeadingLine {
  return { ...heading, from: doc.line(line + 1).from };
}
