import type { Nodes, PhrasingContent, Root, Text } from 'mdast';
import type { InlineMath } from 'mdast-util-math';
import type { MdxTextExpression } from 'mdast-util-mdx-expression';
import type { VFile } from 'vfile';
import { SKIP, visitMdast, visitMdastNodes } from './mdast-visit.ts';
import {
  deriveFragmentPosition,
  escapedValueOffsets,
  firstIndexNotBefore,
  isEscapeDerivedRun,
  makePosition,
  sliceTextWithProvenance,
  valueOffsetAtSourceOffset,
} from './promoter-position.ts';
import { stripMarkdownBackslashEscapes } from './source-literal.ts';

const SINGLE_DOLLAR_MATH_RE = /(?<!\\)\$(?=\S)([^$\r\n]*?[^\s$])\$(?!\d)/g;

const TEX_PIECE = /\\[A-Za-z]+\*?|\\.|[{}[\]]|\s+|[^\\{}[\]\s]+/gs;
const WORDS_IN_A_ROW = /(?<![\\\p{L}\p{M}])[\p{L}\p{M}]{2,}(?:[,;:!]|\\*[.?])?\s+[\p{L}\p{M}]{2,}/u;

type RunNode = Text | MdxTextExpression;

interface SourceSpan {
  start: number;
  end: number;
}

interface Run {
  nodes: RunNode[];
  spans: SourceSpan[];
}

interface SingleDollarFormula extends SourceSpan {
  readonly tex: string;
}

function withoutCommandArguments(formula: string): string {
  let depth = 0;
  let mayTakeArgument = false;
  return formula.replace(TEX_PIECE, (piece) => {
    const opens = piece === '{' || piece === '[';
    if (depth > 0 || (opens && mayTakeArgument)) {
      if (opens) depth += 1;
      else if (piece === '}' || piece === ']') depth -= 1;
      return '';
    }
    if (/\S/.test(piece)) mayTakeArgument = /^\\[A-Za-z]/.test(piece);
    return piece;
  });
}

export function isProseAfterAmount(formulaInFile: string): boolean {
  return /^\d/.test(formulaInFile) && WORDS_IN_A_ROW.test(withoutCommandArguments(formulaInFile));
}

export function singleDollarFormulas(
  text: string,
  isEscaped: (offset: number) => boolean = () => false,
  inFile: (start: number, end: number) => string = (start, end) => text.slice(start, end),
): SingleDollarFormula[] {
  const formulas: SingleDollarFormula[] = [];
  SINGLE_DOLLAR_MATH_RE.lastIndex = 0;
  for (
    let match = SINGLE_DOLLAR_MATH_RE.exec(text);
    match !== null;
    match = SINGLE_DOLLAR_MATH_RE.exec(text)
  ) {
    const start = match.index;
    const end = start + match[0].length;
    const tex = inFile(start, end).slice(1, -1);
    if (isEscaped(start) || isEscaped(end - 1) || isProseAfterAmount(tex)) {
      SINGLE_DOLLAR_MATH_RE.lastIndex = end - 1;
    } else {
      formulas.push({ start, end, tex });
    }
  }
  return formulas;
}

function sourceSpan(node: PhrasingContent): SourceSpan | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  return typeof start === 'number' && typeof end === 'number' ? { start, end } : null;
}

function isRunNode(node: PhrasingContent): node is RunNode {
  return node.type === 'text' || node.type === 'mdxTextExpression';
}

export function fitsSingleDollars(formula: string): boolean {
  const [match] = singleDollarFormulas(`$${formula}$`);
  return match?.tex === formula && !/(?<!\\)(?:\\\\)*\\$/.test(formula);
}

function collectRun(children: readonly PhrasingContent[], start: number): Run {
  const run: Run = { nodes: [], spans: [] };
  for (let index = start; index < children.length; index++) {
    const node = children[index];
    const span = sourceSpan(node);
    const previous = run.spans.at(-1);
    if (!isRunNode(node) || span === null) break;
    if (previous !== undefined && span.start !== previous.end) break;
    run.nodes.push(node);
    run.spans.push(span);
  }
  return run;
}

function sliceInFile(source: string, node: Text, start: number, end: number): string {
  const value = node.value.slice(start, end);
  const position = deriveFragmentPosition(source, node, start, end);
  if (position === undefined) return value;
  const written = source.slice(position.start.offset, position.end.offset);
  return written === value || stripMarkdownBackslashEscapes(written) === value ? written : value;
}

function withCellBarsRead(tex: string, inTableCell: boolean): string {
  return inTableCell ? tex.replace(/(?<!\\)((?:\\\\)*)\\\|/g, '$1|') : tex;
}

function promoteRun(
  { nodes, spans }: Run,
  source: string,
  inTableCell: boolean,
): PhrasingContent[] {
  const runStart = spans[0].start;
  const runSource = source.slice(runStart, spans[spans.length - 1].end);
  const nodeAt = (offset: number) =>
    firstIndexNotBefore(spans.length, (index) => spans[index].end <= offset);
  const out: PhrasingContent[] = [];
  const emitFrom = (index: number, from: number) => {
    const node = nodes[index];
    if (from === 0) out.push(node);
    else if (node.type === 'text' && from < node.value.length) {
      out.push(sliceTextWithProvenance(source, node, from, node.value.length));
    }
  };
  let current = 0;
  let consumed = 0;
  for (const match of singleDollarFormulas(runSource)) {
    const open = runStart + match.start;
    const close = runStart + match.end - 1;
    const openIndex = nodeAt(open);
    const closeIndex = nodeAt(close);
    if (openIndex === closeIndex || openIndex < current) continue;
    const openNode = nodes[openIndex];
    const closeNode = nodes[closeIndex];
    if (openNode.type !== 'text' || closeNode.type !== 'text') continue;
    const openValue = valueOffsetAtSourceOffset(source, openNode, open);
    const closeValue = valueOffsetAtSourceOffset(source, closeNode, close);
    if (openValue === null || closeValue === null) continue;
    if (isEscapeDerivedRun(escapedValueOffsets(closeNode), closeValue, 1)) continue;
    if (openIndex === current && openValue < consumed) continue;
    for (let index = current; index < openIndex; index++) {
      emitFrom(index, index === current ? consumed : 0);
    }
    const before = openIndex === current ? consumed : 0;
    if (openValue > before) out.push(sliceTextWithProvenance(source, openNode, before, openValue));
    const math: InlineMath = {
      type: 'inlineMath',
      value: withCellBarsRead(match.tex, inTableCell),
      position: makePosition(source, open, close + 1),
    };
    out.push(math);
    current = closeIndex;
    consumed = closeValue + 1;
  }
  for (let index = current; index < nodes.length; index++) {
    emitFrom(index, index === current ? consumed : 0);
  }
  return out;
}

function promoteAcrossExpressions(
  children: PhrasingContent[],
  source: string,
  inTableCell: boolean,
): void {
  const next: PhrasingContent[] = [];
  let index = 0;
  while (index < children.length) {
    const run = collectRun(children, index);
    const crossesExpression =
      run.nodes.length > 2 && run.nodes.some((node) => node.type === 'mdxTextExpression');
    if (crossesExpression) next.push(...promoteRun(run, source, inTableCell));
    else next.push(...children.slice(index, index + Math.max(run.nodes.length, 1)));
    index += Math.max(run.nodes.length, 1);
  }
  children.splice(0, children.length, ...next);
}

export function singleDollarMathPromoterPlugin() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : '';
    const tableCellNodes = new Set<Nodes>();
    visitMdast(tree, 'tableCell', (cell) => {
      visitMdastNodes(cell, (node) => {
        tableCellNodes.add(node);
      });
    });
    visitMdast(tree, (node) => {
      if (!('children' in node)) return;
      const children = node.children as PhrasingContent[];
      if (children.some((child) => child.type === 'mdxTextExpression')) {
        promoteAcrossExpressions(children, source, tableCellNodes.has(node));
      }
    });
    visitMdast(tree, 'text', (node: Text, index, parent) => {
      if (parent === undefined || index === undefined || index === null) return;

      const value = node.value;
      if (value.indexOf('$') === -1) return;

      const escaped = escapedValueOffsets(node);
      const matches = singleDollarFormulas(
        value,
        (offset) => escaped?.has(offset) ?? false,
        (start, end) => sliceInFile(source, node, start, end),
      );
      if (matches.length === 0) return;

      const replacements: PhrasingContent[] = [];
      let cursor = 0;
      for (const { start, end, tex } of matches) {
        if (start > cursor) {
          replacements.push(sliceTextWithProvenance(source, node, cursor, start));
        }
        const mathNode: InlineMath = {
          type: 'inlineMath',
          value: withCellBarsRead(tex, tableCellNodes.has(parent)),
          position: deriveFragmentPosition(source, node, start, end),
        };
        replacements.push(mathNode as unknown as PhrasingContent);
        cursor = end;
      }
      if (cursor < value.length) {
        replacements.push(sliceTextWithProvenance(source, node, cursor, value.length));
      }

      const arr = (parent as { children: PhrasingContent[] }).children;
      arr.splice(index, 1, ...replacements);
      return [SKIP, index + replacements.length];
    });
  };
}
