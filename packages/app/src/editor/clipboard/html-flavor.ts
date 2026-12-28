import { HTML_MAX_BYTES } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import type { ResolvedPos } from '@tiptap/pm/model';

const CLIPBOARD_WRAPPER_RE = /<!--(?:Start|End)Fragment-->|<\/?(?:html|head|body|meta)\b[^>]*>/gi;

function withoutWrapper(flavor: string): string {
  return flavor.replace(CLIPBOARD_WRAPPER_RE, '').replace(/\s+/g, ' ').trim();
}

export function htmlSayingMoreThanPlainText(dt: DataTransfer): string {
  const html = dt.getData('text/html');
  return withoutWrapper(html) === withoutWrapper(dt.getData('text/plain')) ? '' : html;
}

const MARKDOWN_VIEW_COPY_RE =
  /^<pre\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bmdx-component\b[^"']*["'])[^>]*>\s*<code\b[^<]*<\/code>\s*<\/pre>$/i;

export function isCopyOfMarkdownView(html: string): boolean {
  return MARKDOWN_VIEW_COPY_RE.test(withoutWrapper(html));
}

const LINE_END_RE = /<br\b[^<>]*\bApple-interchange-newline\b[^<>]*>$/i;
const NO_LINE_OF_TEXT_RE =
  /<(?:(?:h[1-6]|ul|ol|li|pre|table|blockquote|br|hr)\b|math\b[^<>]*\bdisplay\s*=\s*["']?block\b)/i;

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

export function withoutLineEnd(plain: string): string {
  return plain.replace(/[\r\n]+$/, '');
}

export function isBeforeFirstWord({ parent, parentOffset }: ResolvedPos): boolean {
  const textOf = (from: number, to: number) =>
    parent.textBetween(from, to, '\n', (leaf) =>
      leaf.type.name === 'hardBreak' ? '\n' : '\ufffc',
    );
  const before = textOf(0, parentOffset);
  const isBehindWords = /\S/.test(before.slice(before.lastIndexOf('\n') + 1));
  return !isBehindWords && /^[^\S\n]*\S/.test(textOf(parentOffset, parent.content.size));
}
