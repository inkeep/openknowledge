import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { markdownToPlainText } from '@inkeep/openknowledge-core/markdown/plain-text';
import { pageBlocks, resolveHeadingMentions } from '@inkeep/openknowledge-core/utils/heading-scan';
import { stripLineMarkup } from '@/editor/link-preview/doc-excerpt';

export type PreviewBlock =
  | { readonly kind: 'h1' | 'h2' | 'p' | 'li'; readonly text: string }
  | { readonly kind: 'task'; readonly text: string; readonly done: boolean };

const TASK = /^\s*[-*+]\s+\[([ xX])\]\s+/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const TABLE_ROW = /^\s*\|/;
const MAX_SCAN_LINES = 200;

export function previewBlocks(
  markdown: string,
  limit = 14,
  resolveMentionName?: (userId: string) => string,
): PreviewBlock[] {
  const lines = stripFrontmatter(markdown)
    .body.split('\n', MAX_SCAN_LINES)
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const page = pageBlocks(lines.join('\n'));
  const titles = new Map(page.headings.map((heading) => [heading.line, heading]));
  const blocks: PreviewBlock[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length > 0) blocks.push({ kind: 'p', text: paragraph.join(' ') });
    paragraph = [];
  };

  for (let at = 0; at < lines.length && blocks.length < limit; at++) {
    const line = lines[at] ?? '';
    if (page.codeLines.has(at) || TABLE_ROW.test(line)) {
      endParagraph();
      continue;
    }
    const level = page.headingLevels.get(at);
    const title = titles.get(at);
    const task = TASK.exec(line);
    const content = title
      ? `# ${title.text.replaceAll('<br>', ' ')}`
      : (task ? line.slice(task[0].length) : line).trimStart();
    const text =
      resolveMentionName !== undefined && resolveHeadingMentions(content, () => '') !== content
        ? markdownToPlainText(content, resolveMentionName)
        : stripLineMarkup(content);
    if (title) at = title.lastLine;
    if (!text) {
      endParagraph();
      continue;
    }
    if (level !== undefined) {
      endParagraph();
      blocks.push({ kind: level === 1 ? 'h1' : 'h2', text });
    } else if (task) {
      endParagraph();
      blocks.push({ kind: 'task', text, done: task[1] !== ' ' });
    } else if (LIST_ITEM.test(line)) {
      endParagraph();
      blocks.push({ kind: 'li', text });
    } else {
      paragraph.push(text);
    }
  }
  endParagraph();
  return blocks.slice(0, limit);
}
