import { decodeEntityRefs, stripFrontmatter } from '@inkeep/openknowledge-core';
import { markdownSourcePositions, maskCodeAndHtml } from '@inkeep/openknowledge-core/markdown';
import {
  formatAngleDestination,
  formatRawDestination,
} from '@inkeep/openknowledge-core/rename-links';

const IMAGE_TAG = /(?<!\\)<img\s(?:[^<>"']|"[^"<]*"|'[^'<]*')*>/gi;
const IMAGE_SRC = /^(?:[^"']|"[^"]*"|'[^']*')*?\ssrc\s*=\s*("[^"]*"|'[^']*')/i;

export interface LinkTargetOptions {
  redirectCsv?: boolean;
  movedImage?: (path: string) => string | undefined;
  resolve?: (
    href: string,
    line: number,
  ) => { href: string; title?: string; database?: ReadonlySet<string> } | undefined;
}

export function settingsLength(lines: string[], start: number, fields: ReadonlySet<string>) {
  if (lines[start]?.trim() === '' && /^(?:filters|sort):[ \t]+\r?$/.test(lines[start + 1])) {
    let at = start + 1;
    if (lines[at].trimEnd() === 'filters:') {
      at++;
      const first = at;
      while (at < lines.length && fields.has(lines[at].trim())) at++;
      if (at === first) return 0;
    }
    if (lines[at]?.trimEnd() === 'sort:') {
      at++;
      const first = at;
      while (at < lines.length && /^[^\r\n]+: (?:ascending|descending)\r?$/.test(lines[at])) at++;
      if (at === first) return 0;
    }
    return lines[at]?.trim() ? 0 : at - start;
  }
  let end = start;
  while (/^(?:filters|sort):\s*$/.test(lines[end]) && /^ +-[ \t]+property:/.test(lines[end + 1])) {
    end++;
    while (/^ +(?:- +)?(?:property|direction|value|operator|condition|type):/.test(lines[end]))
      end++;
    if (/^\s+\S/.test(lines[end])) return 0;
  }
  return end - start;
}

export function fixLinkTargets(markdown: string, opts: LinkTargetOptions = {}): string {
  const { movedImage } = opts;
  const images = movedImage && /<img\s/i.test(markdown);
  if (!images && !markdown.includes('](') && !markdown.includes(']:')) return markdown;
  const { frontmatter, body } = stripFrontmatter(markdown);
  const { destinations, textRanges, codeRanges } = markdownSourcePositions(body);
  const hasCodeTag = /<(?:code|pre)\b/i.test(body);
  const masked = images || hasCodeTag ? maskCodeAndHtml(body, codeRanges) : body;
  const visible = hasCodeTag ? masked : body;
  const lines = body.split('\n');
  const lineOffset = frontmatter.split('\n').length - 1;
  const edits: { start: number; end: number; value: string }[] = [];

  function resolve(href: string, line: number) {
    if (opts.resolve) return opts.resolve(href, line + lineOffset);
    return {
      href:
        opts.redirectCsv && !/^[a-z][\w+.-]*:|^#|^\/\//i.test(href)
          ? href.replace(/_all\.csv(?=$|[#?])/i, '.md')
          : href,
    };
  }

  for (const { node, start, end } of destinations) {
    if (visible[start] !== body[start]) continue;
    const pos = node.position;
    if (pos?.start.offset === undefined || pos.end.offset === undefined) continue;
    const target = resolve(node.url, pos.start.line);
    if (!target) continue;
    const { href, title, database } = target;
    if (href !== node.url) {
      const value =
        body[start] === '<' || /\s/.test(href)
          ? formatAngleDestination(href)
          : formatRawDestination(href);
      edits.push({ start, end, value });
    }
    if (node.type !== 'link') continue;
    const label = pos.start.offset + 1;
    if (title && body.startsWith('[Untitled](', pos.start.offset)) {
      edits.push({
        start: label,
        end: label + 'Untitled'.length,
        value: title.replace(/[\\[\]|]/g, '\\$&'),
      });
    }
    if (
      database &&
      lines[pos.start.line - 1].trim() === body.slice(pos.start.offset, pos.end.offset)
    ) {
      const count = settingsLength(lines, pos.end.line, database);
      if (count) {
        const after = body.indexOf('\n', pos.end.offset) + 1;
        const length = lines.slice(pos.end.line, pos.end.line + count).join('\n').length + 1;
        edits.push({ start: after, end: after + length, value: '' });
      }
    }
  }

  let line = 0;
  let lineEnd = lines[0].length;
  for (const { start, end } of textRanges) {
    const text = visible.slice(start, end);
    for (const match of text.matchAll(
      /(?<!\\)\[[^[\]\n]*\]\(((?:[^()<>[\]\r\n]|\([^()\r\n]*\))+)\)/g,
    )) {
      const raw = match[1];
      if (!/\s/.test(raw) || /^[a-z][\w+.-]*:|^#|^\/\//i.test(raw)) continue;
      const stop = start + match.index + match[0].length - 1;
      while (lineEnd < stop) lineEnd += 1 + lines[++line].length;
      const target = resolve(raw, line + 1);
      if (!target) continue;
      edits.push({
        start: stop - raw.length,
        end: stop,
        value: formatAngleDestination(target.href),
      });
    }
  }
  if (images) {
    for (const tag of masked.matchAll(IMAGE_TAG)) {
      const src = IMAGE_SRC.exec(tag[0]);
      if (!src) continue;
      const path = src[1].slice(1, -1).match(/^(?:&#(?:\d+|x[\da-f]+);|[^?#])+/i)?.[0];
      if (!path) continue;
      const value = movedImage(decodeEntityRefs(path));
      const start = tag.index + src[0].length - src[1].length + 1;
      if (value !== undefined) edits.push({ start, end: start + path.length, value });
    }
  }
  if (!edits.length) return markdown;
  let result = frontmatter;
  let cursor = 0;
  for (const { start, end, value } of edits.sort((a, b) => a.start - b.start)) {
    if (start < cursor) continue;
    result += body.slice(cursor, start) + value;
    cursor = end;
  }
  return result + body.slice(cursor);
}
