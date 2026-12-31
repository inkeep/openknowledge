import { basename, dirname, extname, resolve } from 'node:path';
import { decodeHrefPath, encodeHrefPath, readMarkdownLinkAt } from '@inkeep/openknowledge-core';
import { markdownSourcePositions } from '@inkeep/openknowledge-core/markdown';
import { type ParsedCsv, parseCsv } from './csv.ts';
import type { DatabaseInfo } from './databases.ts';
import { settingsLength } from './link-targets.ts';
import { isPagePath, readRelations } from './relations.ts';

export interface RenderTableOptions {
  existing?: string;
  fillCell?: (index: number, column: number) => string | undefined;
  wideThreshold?: number;
  resolve?: (href: string, index: number, kind: 'table') => { resolved: boolean; href: string };
  matchesSavedLink?: (saved: string, source: string | null) => boolean;
  titleColumn?: number;
  linkForTitle?: (title: string, index: number) => string | null;
}

export type RenderedTable = ReturnType<typeof renderCsvTable>;

function escapeCell(value: string): string {
  return value.replace(/\r\n|\r|\n/g, '<br>').replace(/(?<!\\)(\\*)\|/g, '$1$1\\|');
}

function linkLabel(title: string) {
  return escapeCell(title).replace(/[[\]]/g, '\\$&');
}

function cellLink(title: string, href: string) {
  return `[${linkLabel(title)}](${href})`;
}

function savedLink(cell: string | undefined, title: string, start = 0) {
  const link = cell && readMarkdownLinkAt(cell, start);
  if (!link || link.image || link.titleSuffix || link.label !== linkLabel(title)) return;
  if (isPagePath(link.href.split(/[?#]/, 1)[0]))
    return { href: link.href, text: cell.slice(start, link.end) };
}

export function renderCsvTable(csvText: string | ParsedCsv, opts: RenderTableOptions = {}) {
  const { header, rows } = typeof csvText === 'string' ? parseCsv(csvText) : csvText;
  const columns = header.length;
  const savedTitleRows = new Set<number>();
  let rowsLinked = 0;
  let cellsFilled = 0;
  const titleCol = opts.titleColumn ?? 0;
  const lines = columns
    ? [`| ${header.map(escapeCell).join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`]
    : [];
  const original = [...lines];
  const previous = opts.existing?.trimEnd().split('\n\n').at(-1)?.split('\n');
  const saved = previous?.[0] === lines[0] && previous?.[1] === lines[1] ? previous : undefined;
  for (const [index, row] of rows.entries()) {
    const prior = saved?.[index + 2]?.slice(2, -2).split(' | ');
    const expected = header.map((_, i) => escapeCell(row[i] ?? ''));
    const cells = header.map((_, ci) => {
      const old = prior?.[ci];
      const source = row[ci] ?? '';
      const empty = !source.trim();
      const fill = empty && opts.fillCell?.(index, ci);
      const raw = fill || source;
      const savedFill = empty ? old : undefined;
      if (savedFill !== undefined) expected[ci] = savedFill;
      if (savedFill?.includes('](')) return savedFill;
      if (fill && !old) cellsFilled++;
      if (ci === titleCol && !empty) {
        const link = opts.linkForTitle?.(raw, index);
        const href = link ? encodeHrefPath(link) : null;
        const savedTitle = savedLink(old, raw);
        if (
          savedTitle &&
          (savedTitle.href === href || opts.matchesSavedLink?.(savedTitle.href, href))
        ) {
          savedTitleRows.add(index);
          expected[ci] = savedTitle.text;
          return savedTitle.text;
        }
        if (href) {
          rowsLinked++;
          return cellLink(raw, href);
        }
      }
      const unescaped = savedFill?.replace(/(?<!\\)\\+\|/g, (pipe) => pipe.slice(pipe.length / 2));
      const relations = readRelations(unescaped || raw);
      if (!relations.length) return savedFill || escapeCell(raw);
      let previousCell = '';
      const updated = relations.map(({ title, href }, i) => {
        if (i) previousCell += ', ';
        const link = savedLink(old, title, previousCell.length);
        if (link && opts.matchesSavedLink?.(link.href, href)) {
          previousCell += link.text;
          return link.text;
        }
        const plain = escapeCell(`${title} (${href})`);
        previousCell += plain;
        const target = opts.resolve?.(href, index, 'table');
        return target?.resolved ? cellLink(title, target.href) : plain;
      });
      if (!empty) expected[ci] = previousCell;
      return updated.join(', ');
    });
    original.push(`| ${expected.join(' | ')} |`);
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return {
    table: lines.join('\n'),
    original: original.join('\n'),
    columns,
    savedTitleRows,
    rowsLinked,
    cellsFilled,
    wide: columns > (opts.wideThreshold ?? 15),
  };
}

export function extractStubTitle(stubMarkdown: string, fallback: string): string {
  const match = stubMarkdown.match(/^#\s+(.+)$/m);
  return match ? (match[1] as string).trim() : fallback;
}

export function buildStubPage(title: string, table: string): string {
  return `# ${title}\n\n${table}\n`;
}

export function isTableStub(markdown: string, db: DatabaseInfo) {
  const body = markdown.replace(/^# [^\n]*\n?/, '').trim();
  if (!body) return true;
  const lines = body.split('\n');
  const link = readMarkdownLinkAt(lines[0], 0);
  return (
    !!link &&
    !link.image &&
    !link.titleSuffix &&
    link.end === lines[0].trimEnd().length &&
    decodeHrefPath(link.href) === basename(db.csvPath) &&
    1 + settingsLength(lines, 1, db.propertyKeys) === lines.length
  );
}

export function renderDatabasePage(
  db: DatabaseInfo,
  existing: string | undefined,
  { table, original }: RenderedTable,
) {
  const title = extractStubTitle(existing ?? '', db.fallbackTitle);
  if (existing === undefined || isTableStub(existing, db)) return buildStubPage(title, table);
  const end = existing.trimEnd();
  if (end.endsWith(`\n\n${original}`))
    return end.slice(0, -original.length) + table + existing.slice(end.length);
  if (!/ [a-f0-9]{32}_all\.csv$/i.test(db.csvPath)) return null;
  const { hasTable, destinations } = markdownSourcePositions(existing);
  if (hasTable) return null;
  const path = db.stubPath ?? db.stubTargetPath;
  const ext = extname(path);
  const continuation = `${basename(path, ext)} - part 2${ext}`;
  if (
    destinations.some(
      ({ node }) => node.type === 'link' && decodeHrefPath(node.url) === continuation,
    )
  )
    return null;
  const rows = new Set(db.rowFiles);
  const lines = existing.split('\n');
  for (const { node } of destinations) {
    const pos = node.position;
    if (
      pos?.start.offset === undefined ||
      pos.end.offset === undefined ||
      lines[pos.start.line - 1].trim() !== existing.slice(pos.start.offset, pos.end.offset)
    )
      continue;
    if (node.type === 'link' && rows.has(resolve(dirname(db.csvPath), decodeHrefPath(node.url)))) {
      return `${existing.trimEnd()}\n\n${table}\n`;
    }
  }
  return null;
}
