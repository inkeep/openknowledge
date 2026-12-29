import { fileNameTitle } from './constants/doc-extensions.ts';
import { extractFrontmatterScalar, stripFrontmatter } from './extensions/frontmatter.ts';
import { DOCUMENT_TITLE_MAX_LENGTH } from './schemas/api/document-read.ts';
import { createCodeFenceTracker } from './utils/code-fence-tracker.ts';

// STOP: stored heads keep the title this derives, so a change to the rule must bump LINK_INDEX_VERSION to re-derive them.
export function extractDeclaredPageTitle(content: string): string | undefined {
  const { frontmatter, body } = stripFrontmatter(content);
  const title = extractFrontmatterScalar(frontmatter, 'title') || extractFirstHeading(body);
  return title?.slice(0, DOCUMENT_TITLE_MAX_LENGTH);
}

export function extractPageTitle(content: string, filename: string): string {
  return (
    extractDeclaredPageTitle(content) ?? fileNameTitle(filename).slice(0, DOCUMENT_TITLE_MAX_LENGTH)
  );
}

const INDENTED_FOUR_COLUMNS_RE = /^(?: {4}| {0,3}\t)/;

export function extractFirstHeading(body: string): string | undefined {
  if (!body.includes('# ')) return undefined;
  const inFence = createCodeFenceTracker();
  for (const line of body.split(/\r\n?|\n/)) {
    if (INDENTED_FOUR_COLUMNS_RE.test(line)) continue;
    if (!inFence(line) && line.startsWith('# ') && line.length > 2) return line.slice(2).trim();
  }
  return undefined;
}
