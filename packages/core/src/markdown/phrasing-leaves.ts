import type { Nodes, PhrasingContent, Text } from 'mdast';
import { sliceTextWithProvenance } from './promoter-position.ts';

export interface Phrasing {
  children: PhrasingContent[];
}

export type Format = PhrasingContent & Phrasing;

export interface Leaf {
  readonly node: PhrasingContent;
  readonly formats: readonly Format[];
}

export interface Place {
  readonly index: number;
  readonly offset: number;
}

export function leavesOf(
  children: readonly PhrasingContent[],
  cut: ReadonlySet<Nodes>,
  formats: readonly Format[] = [],
): Leaf[] {
  return children.flatMap((node) =>
    cut.has(node)
      ? leavesOf((node as Format).children, cut, [...formats, node as Format])
      : [{ node, formats }],
  );
}

export function treeOf(leaves: readonly Leaf[], depth = 0): PhrasingContent[] {
  const nodes: PhrasingContent[] = [];
  for (let at = 0, end = 0; at < leaves.length; at = end) {
    const { node, formats } = leaves[at];
    const format = formats[depth];
    end = at + 1;
    while (format !== undefined && leaves[end]?.formats[depth] === format) end += 1;
    if (format === undefined) nodes.push(node);
    else nodes.push({ ...format, children: treeOf(leaves.slice(at, end), depth + 1) } as Format);
  }
  return nodes;
}

export function sharedDepth([first, ...rest]: readonly Leaf[]): number {
  const isShared = (format: Format, depth: number) =>
    rest.every(({ formats }) => formats[depth] === format);
  const depth = first.formats.findIndex((format, at) => !isShared(format, at));
  return depth === -1 ? first.formats.length : depth;
}

export function leavesBetween(
  leaves: readonly Leaf[],
  from: Place,
  to: Place,
  source: string,
): Leaf[] {
  const textIn = (index: number, start: number, end?: number): Leaf[] => {
    const { node, formats } = leaves[index];
    const stop = end ?? (node as Text).value.length;
    return start < stop
      ? [{ node: sliceTextWithProvenance(source, node as Text, start, stop), formats }]
      : [];
  };
  if (from.index === to.index)
    return to.offset > 0 ? textIn(from.index, from.offset, to.offset) : [];
  return [
    ...(from.offset > 0
      ? textIn(from.index, from.offset)
      : leaves.slice(from.index, from.index + 1)),
    ...leaves.slice(from.index + 1, to.index),
    ...(to.offset > 0 ? textIn(to.index, 0, to.offset) : []),
  ];
}

export function spaceOutside(
  leaves: readonly Leaf[],
  edge: 0 | -1,
  depth: number,
  source: string,
): readonly Leaf[] {
  const leaf = leaves.at(edge);
  if (leaf === undefined || leaf.formats.length <= depth) return leaves;
  const { node, formats } = leaf;
  const outside = formats.slice(0, depth);
  if (node.type === 'break') return leaves.with(edge, { node, formats: outside });
  if (node.type !== 'text') return leaves;
  const { value } = node;
  const at = edge === 0 ? value.length - value.trimStart().length : value.trimEnd().length;
  const pieceOf = (from: number, to: number, formats: readonly Format[]): Leaf[] =>
    from < to ? [{ node: sliceTextWithProvenance(source, node, from, to), formats }] : [];
  return edge === 0
    ? [...pieceOf(0, at, outside), ...pieceOf(at, value.length, formats), ...leaves.slice(1)]
    : [...leaves.slice(0, -1), ...pieceOf(0, at, formats), ...pieceOf(at, value.length, outside)];
}
