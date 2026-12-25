import { CALLOUT_ICON, MAX_CALLOUT_DEPTH, NOTION_ICON } from './notion-callout-syntax.ts';
import { visibleMarkdown } from './visible-markdown.ts';

const OPEN = '<aside>';
const CLOSE = '</aside>';
const SIGN_LINE =
  /^((?:[ \t>]|[-*+][ \t]|\d+[.)][ \t])*)<(?:\/aside>|aside>(?:.+<\/aside>)?)(?=[ \t]*$)/gm;
const ICON_LINE = new RegExp(
  `^(([ \\t]*)> \\[!note\\]\\r?\\n)\\2> ${NOTION_ICON}[ \\t]*\\r?\\n(?:\\2>[ \\t]*\\r?\\n)?`,
  'gm',
);

interface OpenAside {
  before: string;
  indent: string;
}

function calloutOf(content: string, indent: string): string {
  const withoutIndent = (line: string): string => {
    if (line.startsWith(indent)) return line.slice(indent.length);
    return line.trim() === indent.trim() ? '' : line;
  };
  const inner = content.replace(/\r\n/g, '\n').split('\n').map(withoutIndent).join('\n');
  const text = inner.trim().replace(CALLOUT_ICON, '');
  if (text === '') return '> [!note]';
  const quoted = text.split('\n').map((line) => indent + (line.trim() === '' ? '>' : `> ${line}`));
  return ['> [!note]', ...quoted].join('\n');
}

export function asideToCallout(markdown: string): string {
  if (!markdown.includes(OPEN) && !markdown.includes('[!note]')) return markdown;
  const open: OpenAside[] = [];
  let text = '';
  let cursor = 0;
  for (const { 0: line, 1: prefix, index } of visibleMarkdown(markdown).matchAll(SIGN_LINE)) {
    const start = index + prefix.length;
    text += markdown.slice(cursor, start);
    cursor = index + line.length;
    const sign = markdown.slice(start, cursor);
    const indent = prefix.replace(/[^>\s]/g, ' ');
    if (sign === OPEN && open.length < MAX_CALLOUT_DEPTH) {
      open.push({ before: text, indent });
      text = '';
      continue;
    }
    const aside = sign === CLOSE ? open.pop() : undefined;
    if (aside) text = aside.before + calloutOf(text, aside.indent);
    else if (sign === OPEN || sign === CLOSE) text += sign;
    else text += calloutOf(sign.slice(OPEN.length, -CLOSE.length), indent);
  }
  const unclosed = open.map(({ before }) => before + OPEN).join('');
  return withoutIconLines(unclosed + text + markdown.slice(cursor));
}

function withoutIconLines(markdown: string): string {
  const mask = visibleMarkdown(markdown);
  return markdown.replace(ICON_LINE, (match, note: string, indent: string, offset: number) =>
    mask.startsWith('> [!note]', offset + indent.length) ? note : match,
  );
}
