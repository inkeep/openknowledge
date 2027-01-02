import type { Nodes } from 'mdast';
import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { splitDocumentHeadBom } from './doc-edge-blank-runs.ts';
import { visitMdastNodes } from './mdast-visit.ts';
import type { TextRange } from './non-rendering-contexts.ts';
import { splitPage } from './parse-with-fallback.ts';
import { parseMarkdownToMdast } from './pipeline.ts';

export interface PlaceReading {
  readonly showsBackslashes: boolean;
  readonly around: number;
  readonly within: string;
}

const WORDS: ReadonlySet<string> = new Set(['root', 'paragraph', 'tag', 'text']);
const BACKSLASH_ESCAPE = /\\[!-/:-@[-`{-~]/;

function isOnlyWords(node: Nodes): boolean {
  if (node.type === 'mdxTextExpression') return !BACKSLASH_ESCAPE.test(node.value);
  return WORDS.has(node.type);
}

function isBraceOrDollars(node: Nodes, page: string, start: number): boolean {
  if (node.type === 'inlineMath') return page.startsWith('$$', start);
  if (node.type === 'mdxJsxFlowElement') return node.name === 'DollarMath';
  return node.type === 'mdxTextExpression' || node.type === 'mdxFlowExpression';
}

interface PageVisitor {
  readonly node: (node: Nodes, start: number, end: number) => void;
  readonly source: (start: number, end: number) => void;
}

export function visitPage(page: string, visitor: PageVisitor): void {
  const { source: text } = splitDocumentHeadBom(stripFrontmatter(page).body);
  const textStart = page.length - text.length;
  const pieces = splitPage(text, (source, definitions) => ({
    root: parseMarkdownToMdast(definitions + source),
    definitions: definitions.length,
  }));
  for (const piece of pieces) {
    if (piece.type === 'blank-lines') continue;
    const pieceStart = textStart + piece.start;
    if (piece.type === 'source') {
      visitor.source(pieceStart, pieceStart + piece.text.length);
      continue;
    }
    const { root, definitions } = piece.result;
    const offset = pieceStart - definitions;
    visitMdastNodes(root, (node) => {
      const first = node.position?.start.offset;
      const last = node.position?.end.offset;
      if (first === undefined || last === undefined || first < definitions) return;
      visitor.node(node, offset + first, offset + last);
    });
  }
}

export function readingsAt(page: string, places: readonly TextRange[]): PlaceReading[] {
  const readings = places.map(() => ({ showsBackslashes: false, around: 0, within: '' }));
  visitPage(page, {
    source: (start, end) => {
      for (const [nth, place] of places.entries())
        if (place.start < end && start < place.end) readings[nth].showsBackslashes = true;
    },
    node: (node, start, end) => {
      const isAddress = node.type === 'link' && node.url.includes('\\');
      let isOfPage = true;
      for (const [nth, place] of places.entries()) {
        const begins = place.start <= start && start < place.end;
        const ends = place.start < end && end <= place.end;
        const isPasted = begins && ends;
        if (isAddress && !isPasted && start < place.end && place.start < end)
          readings[nth].showsBackslashes = true;
        if (!begins && !ends) continue;
        isOfPage = false;
        const counts = isPasted ? !isOnlyWords(node) : isBraceOrDollars(node, page, start);
        if (counts) readings[nth].within += `${node.type} `;
      }
      if (!isOfPage || WORDS.has(node.type)) return;
      for (const [nth, place] of places.entries())
        if (start < place.start && place.end < end) readings[nth].around++;
    },
  });
  return readings;
}
