import { pageBlocks, withoutSlideSettings } from '@inkeep/openknowledge-core/utils/heading-scan';
import {
  bodyWithoutComments,
  pageMarkup,
  stripLineMarkup,
} from '@/editor/link-preview/doc-excerpt';

export type PreviewBlock =
  | { readonly kind: 'h1' | 'h2' | 'p' | 'li'; readonly text: string }
  | { readonly kind: 'task'; readonly text: string; readonly done: boolean };

const TASK = /^\s*(?:[-*+]|\d{1,9}[.)])\s+\[([ xX])\](?: &#x20;[ \t]*$|\s+|$)/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const MAX_SCAN_LINES = 200;

export function previewBlocks(
  markdown: string,
  limit = 14,
  mentionName?: (userId: string) => string,
): PreviewBlock[] {
  const lines = bodyWithoutComments(withoutSlideSettings(markdown))
    .split('\n', MAX_SCAN_LINES)
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const page = pageBlocks(lines.join('\n'));
  const markup = pageMarkup(lines, page);
  const titles = new Map(page.headings.map((heading) => [heading.line, heading]));
  const blocks: PreviewBlock[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length > 0) blocks.push({ kind: 'p', text: paragraph.join(' ') });
    paragraph = [];
  };

  for (let at = 0; at < lines.length && blocks.length < limit; at++) {
    const line = lines[at] ?? '';
    if (page.codeLines.has(at) || markup.tableRows.has(at)) {
      endParagraph();
      continue;
    }
    const level = page.headingLevels.get(at);
    const title = titles.get(at);
    const task = TASK.exec(line);
    const content = title
      ? `# ${title.text}`
      : (task ? line.slice(task[0].length) : line).trimStart();
    const text = stripLineMarkup(content, markup, { mentionName });
    if (title) at = title.lastLine;
    if (!text && (!task || content)) {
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
