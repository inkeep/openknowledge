import { fnv1aDigest, readFmRegionWithError } from '@inkeep/openknowledge-core/bridge';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import {
  HTML_MAX_BYTES,
  type htmlToMdast,
} from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import type { ResolvedPos } from '@tiptap/pm/model';

const CLIPBOARD_WRAPPER_RE = /<!--(?:Start|End)Fragment-->|<\/?(?:html|head|body|meta)\b[^>]*>/gi;

function withoutWrapper(flavor: string): string {
  return flavor.replace(CLIPBOARD_WRAPPER_RE, '').replace(/\s+/g, ' ').trim();
}

export function htmlSayingMoreThanPlainText(dt: DataTransfer): string {
  const html = dt.getData('text/html');
  return withoutWrapper(html) === withoutWrapper(dt.getData('text/plain')) ? '' : html;
}

export function onlyCodeIn({ children }: ReturnType<typeof htmlToMdast>): string {
  const [block, end] = children;
  if (block?.type !== 'code' || children.length > 2) return '';
  if (end && (end.type !== 'paragraph' || end.children.length > 0)) return '';
  return singleCodeLine(block.value);
}

export function singleCodeLine(text: string): string {
  const line = text.replace(/\n$/, '');
  return line.trim() && !line.includes('\n') ? line : '';
}

const MARKDOWN_VIEW_COPY_RE =
  /^<pre\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bmdx-component\b[^"']*["'])[^>]*>\s*<code\b[^<]*<\/code>\s*<\/pre>$/i;

export function isCopyOfMarkdownView(html: string): boolean {
  return MARKDOWN_VIEW_COPY_RE.test(withoutWrapper(html));
}

export const WHOLE_PAGE_ATTR = 'data-ok-whole-page';
const WHOLE_PAGE_RE = new RegExp(`^<pre\\b[^>]*\\s${WHOLE_PAGE_ATTR}(?=[\\s=>])`, 'i');

export const WHOLE_PASSAGE_ATTR = 'data-ok-whole-passage';
const WHOLE_PASSAGE_RE = new RegExp(`^<pre\\b[^>]*\\s${WHOLE_PASSAGE_ATTR}="(\\w+) ([^"]*)"`, 'i');

export function wholePassageFor(plain: string, html: string): string | undefined {
  const [, digest, passage] = WHOLE_PASSAGE_RE.exec(withoutWrapper(html)) ?? [];
  const isOfThisText = digest === fnv1aDigest(plain.replaceAll('\r\n', '\n'));
  if (passage === undefined || !isOfThisText) return undefined;
  try {
    return decodeURIComponent(passage);
  } catch {
    return undefined;
  }
}

export function markdownViewCopyForPage(plain: string, html: string): string {
  if (!WHOLE_PAGE_RE.test(withoutWrapper(html))) return plain;
  const { body } = stripFrontmatter(plain);
  const holdsOtherWords = readFmRegionWithError(plain).parseError !== undefined;
  return holdsOtherWords || body.trim() === '' ? plain : body;
}

const LINE_END_RE = /(?:<br\b[^<>]*\bApple-interchange-newline\b[^<>]*>)+$/i;
const NO_LINE_OF_TEXT_RE =
  /<(?:(?:h[1-6]|ul|ol|li|pre|table|blockquote|br|hr)\b|math\b[^<>]*\bdisplay\s*=\s*["']?block\b)/i;

export function hasBrowserLineEnd(html: string): boolean {
  return LINE_END_RE.test(html.replace(CLIPBOARD_WRAPPER_RE, '').trim());
}

export function copiedWebLine(html: string, plain: string): string | null {
  if (html.length > HTML_MAX_BYTES || /[\r\n]/.test(plain.trimEnd())) return null;
  const fragment = html.replace(CLIPBOARD_WRAPPER_RE, '').trim();
  const words = fragment.replace(LINE_END_RE, '');
  if (words === fragment) return null;
  const line = words.replace(/<(?:ul|ol)\b[^<>]*>\s*<\/(?:ul|ol|li)>$/i, '');
  if (NO_LINE_OF_TEXT_RE.test(line)) return null;
  if ((line.match(/<(?:p|div)\b/gi)?.length ?? 0) > 1) return null;
  return line;
}

const TAG_IN_LINE_RE =
  /<\/?(?:a|abbr|b|bdi|bdo|big|cite|code|del|dfn|em|font|i|ins|kbd|mark|q|s|samp|small|span|strike|strong|sub|sup|time|tt|u|var|wbr)(?=[\s/>])[^<>]*>/gi;

export function copiedPartOfLine(html: string, plain: string): string | null {
  if (/[\r\n]/.test(plain)) return null;
  const part = html.replace(CLIPBOARD_WRAPPER_RE, '').trim();
  return /<[a-z!]/i.test(part.replace(TAG_IN_LINE_RE, '')) ? null : part;
}

export function withoutLineEnd(plain: string): string {
  return plain.replace(/[\r\n]+$/, '');
}

export function hasTextOnLine(
  { parent, parentOffset }: ResolvedPos,
  side: 'before' | 'after',
): boolean {
  const before = side === 'before';
  const text = parent.textBetween(
    before ? 0 : parentOffset,
    before ? parentOffset : parent.content.size,
    '\n',
    (leaf) => (leaf.type.name === 'hardBreak' ? '\n' : '\ufffc'),
  );
  return before ? /\S/.test(text.slice(text.lastIndexOf('\n') + 1)) : /^[^\S\n]*\S/.test(text);
}

export function isBeforeFirstWord(pos: ResolvedPos): boolean {
  return !hasTextOnLine(pos, 'before') && hasTextOnLine(pos, 'after');
}

export function imageCountOfImageOnlyTree(mdast: ReturnType<typeof htmlToMdast>): number | null {
  let images = 0;
  const pending: ReturnType<typeof htmlToMdast>['children'][number][] = [...mdast.children];
  for (let node = pending.pop(); node; node = pending.pop()) {
    switch (node.type) {
      case 'image':
        images++;
        break;
      case 'break':
        break;
      case 'text':
        if (node.value.trim() !== '') return null;
        break;
      case 'paragraph':
      case 'link':
        pending.push(...node.children);
        break;
      default:
        return null;
    }
  }
  return images;
}
