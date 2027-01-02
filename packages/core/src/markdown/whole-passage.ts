import type { Nodes, Root } from 'mdast';
import { VFileMessage } from 'vfile-message';
import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { splitDocumentHeadBom, TRAILING_LINE_BREAKS_RE } from './doc-edge-blank-runs.ts';
import {
  CONTAINER_PREFIX_RE,
  findCode,
  findFencedRegions,
  isInsideFence,
  regionAt,
} from './fence-regions.ts';
import { scanTagEvents } from './parse-with-fallback.ts';

type Range = readonly [from: number, to: number];

interface Part {
  readonly block: Nodes;
  readonly name: string;
  readonly from: number;
  readonly to: number;
  readonly bodyFrom: number;
  readonly bodyTo: number;
  readonly begin: string;
  readonly end: string;
}

const TAG_RE = /^<([A-Za-z][\w.:-]*)(?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}|[^"'{}>])*>/;
const RAW_RE = /^(?:(`{3,}|~{3,})[^\n]*\n|(\$\$|%%)[^\S\n]*\n|(%%|`+)|(<!--))/;
const RAW_SIGN_RE = /^[ \t>]*(?:\$\$[ \t]*$|<\/?details\b)|%%|<!--|-->/gm;
const SIGNS_RE = /<\/?[A-Za-z][^<>]*(?:>|$)|<!--|-->|%%|[`\s]+/g;
const BLANK_LINES_RE = /^(?:[ \t]*\n)+/;

function rangeOf({ position }: Nodes): Range {
  return [position?.start.offset ?? -1, position?.end.offset ?? -1];
}

const startOfLine = (page: string, at: number) => page.lastIndexOf('\n', at - 1) + 1;
const endOfLine = (page: string, at: number) => (page.indexOf('\n', at) + 1 || page.length + 1) - 1;

function marginOf(block: Nodes, page: string): RegExp {
  const [first] = rangeOf(block);
  const [prefix = ''] = CONTAINER_PREFIX_RE.exec(page.slice(startOfLine(page, first), first)) ?? [];
  return new RegExp(`^(?:[ \\t]*>){0,${prefix.split('>').length - 1}}[ \\t]*`, 'gm');
}

function childrenIn(block: Nodes, [from, to]: Range): Nodes[] {
  const children: readonly Nodes[] = 'children' in block ? block.children : [];
  return children.filter((child) => {
    const [first, last] = rangeOf(child);
    return last > from && first < to;
  });
}

function partOf(block: Nodes, page: string): Part | undefined {
  const isElement = block.type.startsWith('mdxJsx');
  if (!isElement && !/^(?:code|inlineCode|comment|commentBlock)$/.test(block.type)) return;
  const [from, to] = rangeOf(block);
  const source = page.slice(from, to);
  const [tag, name = ''] = (isElement && TAG_RE.exec(source)) || [];
  if (tag) {
    const end = `</${name}>`;
    const bodyTo = source.endsWith(end) ? to - end.length : to;
    return { block, name, from, to, bodyFrom: from + tag.length, bodyTo, begin: '', end };
  }
  const [begin, fence, line, span, html] = RAW_RE.exec(source) ?? [];
  const sign = fence ?? line ?? span ?? html;
  if (!begin || !sign) return;
  const isBlock = begin.endsWith('\n');
  const end = `${isBlock ? '\n' : ''}${html ? '-->' : sign}`;
  const last = source.lastIndexOf(isBlock ? '\n' : end);
  const isClosed = last >= begin.length - 1 && source.slice(last).trim().startsWith(end.trim());
  return {
    block,
    name: '',
    from,
    to,
    bodyFrom: from + begin.length,
    bodyTo: isClosed ? from + last : to,
    begin: isBlock ? `${sign}\n` : sign,
    end,
  };
}

function partsIn(block: Nodes, page: string, range: Range): Part[] {
  return childrenIn(block, range).flatMap((child) =>
    [partOf(child, page) ?? [], partsIn(child, page, range)].flat(),
  );
}

function completed(root: Root, page: string, [start, stop]: Range): string | undefined {
  let [from, to] = [start, stop];
  const parts = partsIn(root, page, [start, stop]);
  for (const part of parts) {
    const isInItsBeginning = (at: number) => at > part.from && at < part.bodyFrom;
    if (isInItsBeginning(from) || isInItsBeginning(to)) return;
    if (from > part.bodyTo && from < part.to) from = part.to;
    if (to > part.bodyTo && to < part.to) to = part.bodyTo;
  }

  const lineStart = (at: number) => startOfLine(page, at);
  const lineEnd = (at: number) => endOfLine(page, at);
  const endsItsLine = (at: number) => !page.slice(at, lineEnd(at)).trim();
  const indents = new Map<number, number>();
  const groups = new Set<number>();
  const cuts: { from: number; to: number; isBlock: boolean }[] = [];
  let head = '';
  let tail = '';

  function outdent(block: Nodes) {
    const [first, last] = rangeOf(block);
    const column = first - lineStart(first);
    const margin = marginOf(block, page);
    for (let at = lineStart(first); at < Math.min(last, to); at = lineEnd(at) + 1) {
      const [indent = ''] = page.slice(at, at + column).match(margin) ?? [];
      indents.set(at, Math.max(indents.get(at) ?? 0, indent.length));
    }
  }

  for (const part of parts) {
    const { block, name, begin, end, bodyFrom, bodyTo } = part;
    const isBegunAbove = part.from < from;
    const goesOnBelow = part.to > to;
    if (part.to <= from || part.from >= to || !(isBegunAbove || goesOnBelow)) continue;
    let isOpen = !isBegunAbove;
    if (begin && isBegunAbove) {
      if (goesOnBelow) return;
      head += begin;
      outdent(block);
    } else if (isBegunAbove) {
      const inside = childrenIn(block, [from, to]);
      for (const child of inside) outdent(child);
      const tab = inside.find((child) => name === 'Tabs' && rangeOf(child)[0] >= from);
      if (tab) {
        groups.add(lineStart(rangeOf(tab)[0]));
        isOpen = true;
      } else if (!goesOnBelow) {
        const isBlock = !page.slice(lineStart(bodyTo), bodyTo).trim() && endsItsLine(part.to);
        const line = { from: lineStart(bodyTo), to: lineEnd(part.to), isBlock };
        cuts.push(isBlock ? line : { from: bodyTo, to: part.to, isBlock });
      }
    }
    if (!goesOnBelow || !isOpen) continue;
    const isBlock = begin ? end.startsWith('\n') : endsItsLine(bodyFrom);
    const line = lineStart(part.from);
    const column = part.from - line - (indents.get(line) ?? 0);
    tail = `${isBlock ? `\n${' '.repeat(column)}` : ''}${end.trimStart()}${tail}`;
  }

  function written(first: number, last: number): string {
    let text = '';
    for (let at = first; at < last; at = lineEnd(at) + 1) {
      const line = lineStart(at);
      const indent = line + (indents.get(line) ?? 0);
      const group = groups.has(line) ? '<Tabs>\n' : '';
      text += group + page.slice(Math.max(at, indent), Math.min(lineEnd(at) + 1, last));
    }
    return text;
  }

  let passage = '';
  let at = from;
  for (const cut of cuts.sort((a, b) => a.from - b.from)) {
    passage = (passage + written(at, cut.from)).replace(BLANK_LINES_RE, '');
    if (cut.isBlock && passage.trim()) passage = `${passage.trimEnd()}\n\n`;
    at = cut.to;
  }
  const rest = written(at, to);
  passage += /(?:^|\n\n)$/.test(passage) ? rest.replace(BLANK_LINES_RE, '') : rest;
  const isCut = Boolean(head || tail || cuts.length || groups.size || from > start || to < stop);
  const isMoved = [...indents].some(([line, indent]) => indent > 0 && line + indent > from);
  const endsInside = parts.some(
    ({ begin, bodyFrom, bodyTo }) => begin && bodyFrom < to && to < bodyTo,
  );
  const body = endsInside ? passage.replace(/\n$/, '') : passage.trimEnd();
  return passage.trim() && (isCut || isMoved) ? `${head}${body}${tail}` : undefined;
}

interface Reading {
  readonly words: string;
  readonly code: string;
}

function codeIn(value: string, page: string, start: number, [from, to]: Range): string {
  const lines: string[] = [];
  let at = start;
  for (const line of value.split('\n')) {
    const end = endOfLine(page, at);
    const begin = end - line.length;
    if (begin < at || page.slice(begin, end) !== line) return value;
    if (end >= from && at <= to) lines.push(page.slice(Math.max(begin, from), Math.min(end, to)));
    at = end + 1;
  }
  return lines.join('\n').replace(BLANK_LINES_RE, '').replace(TRAILING_LINE_BREAKS_RE, '');
}

function readingsOf(root: Root, page: string, [from, to]: Range): Reading[] {
  const readings: Reading[] = [];
  const marked = (first: number, last: number) =>
    page.slice(Math.max(first, from), Math.min(last, to));
  function read(block: Nodes, path: string, isInText: boolean) {
    const inside: readonly Nodes[] = block.type === 'paragraph' ? block.children : [];
    if (inside.length === 1 && inside[0].type === 'comment') return read(inside[0], path, isInText);
    const [first, last] = rangeOf(block);
    const isBegunInside = first >= from;
    const part = partOf(block, page);
    if (part?.begin && from > part.bodyTo) return;
    const margin = marginOf(block, page);
    if (block.type === 'code') {
      const code = codeIn(block.value, page, part?.bodyFrom ?? startOfLine(page, first), [
        from,
        to,
      ]);
      readings.push({ words: `${path}${part?.begin.trim() ?? 'code'}`, code });
      return;
    }
    if (part?.begin) {
      const body = marked(part.bodyFrom, part.bodyTo).replace(margin, '').replace(/\s+/g, '');
      readings.push({ words: `${path}${part.begin.trim()} ${body}`, code: '' });
      return;
    }
    let inner = path;
    if (part && isBegunInside && part.name !== 'Tabs') {
      inner = `${path}${marked(part.from, part.bodyFrom)}/`;
      if (part.bodyFrom === part.to) readings.push({ words: inner, code: '' });
    } else if (isBegunInside && /^(?:listItem|blockquote)$/.test(block.type)) {
      inner = `${path}${block.type}/`;
    }
    const isText = /^(?:paragraph|heading|tableCell)$/.test(block.type);
    const isAlone = !('children' in block) || block.children.length === 0;
    if (isText || (isAlone && !isInText && !part)) {
      const kind = isBegunInside ? block.type : 'paragraph';
      const words = marked(first, last).replace(margin, '').replace(SIGNS_RE, '');
      if (words) readings.push({ words: `${path}${kind} ${words}`, code: '' });
    }
    for (const child of childrenIn(block, [from, to])) read(child, inner, isInText || isText);
  }
  for (const block of childrenIn(root, [from, to])) read(block, '', false);
  return readings;
}

function mayCutThrough(page: string, range: Range): boolean {
  const code = findCode(page);
  const tags = scanTagEvents(page, code[0] ?? findFencedRegions(page)).filter(
    ({ start }) =>
      page[start - 1] !== '\\' && !code.some((regions) => isInsideFence(start, regions)),
  );
  const cutsCode = (at: number) =>
    code.some((regions) => {
      const [start, end] = regionAt(at, regions) ?? [at, at];
      return start < at && page.slice(at, end).trim() !== '';
    });
  return range.some((at) => {
    let depth = 0;
    for (const { kind, end } of tags)
      if (end <= at && kind !== 'self-close')
        depth = Math.max(0, depth + (kind === 'open' ? 1 : -1));
    const signs = page.slice(0, at).match(RAW_SIGN_RE)?.length ?? 0;
    return depth > 0 || signs % 2 > 0 || cutsCode(at);
  });
}

export function wholePassage(
  page: string,
  from: number,
  to: number,
  readPage: (markdown: string) => Root,
): string | undefined {
  const { source } = splitDocumentHeadBom(stripFrontmatter(page).body);
  const top = page.length - source.length;
  const range: Range = [from - top, to - top];
  const isInOneLine = !/\n|<\/?[A-Z]/.test(page.slice(from, to).trim());
  if (isInOneLine || from < top || !mayCutThrough(source, range)) return;
  try {
    const root = readPage(source);
    const passage = completed(root, source, range);
    if (passage === undefined) return;
    const arrives = readingsOf(readPage(passage), passage, [0, passage.length]);
    const stands = readingsOf(root, source, range);
    const isSame =
      stands.length > 0 &&
      arrives.length === stands.length &&
      arrives.every(({ words, code }, i) => words === stands[i].words && code === stands[i].code);
    return isSame ? passage : undefined;
  } catch (error) {
    if (error instanceof VFileMessage) return undefined;
    throw error;
  }
}
