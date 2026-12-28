import type { Text } from '@codemirror/state';
import { pageBlocks, withoutSlideSettings } from '@inkeep/openknowledge-core/utils/heading-scan';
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
  const bodyStart = frontmatterBodyStart(doc);
  if (bodyStart > doc.lines) return [];
  const body = withoutSlideSettings(doc.toString()).slice(doc.line(bodyStart).from);
  return pageBlocks(body).headings.map(({ level, text, slug, line }) => ({
    level,
    text,
    slug,
    from: doc.line(bodyStart + line).from,
  }));
}

function frontmatterBodyStart(doc: Text): number {
  const fence = frontmatterFenceLines(doc);
  return fence === null ? 1 : fence.close.number + 1;
}
