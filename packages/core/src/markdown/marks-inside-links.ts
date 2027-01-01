import type { Nodes, Text } from 'mdast';
import { classifyFlank } from './to-markdown-handlers.ts';

export type DelimitedMark = Extract<Nodes, { type: 'emphasis' | 'strong' | 'delete' }>;
type BracketedLink = Extract<Nodes, { type: 'link' | 'linkReference' }>;
export type Edge = 0 | -1;

export function isDelimitedMark(node: Nodes | undefined): node is DelimitedMark {
  return node?.type === 'emphasis' || node?.type === 'strong' || node?.type === 'delete';
}

export function isBracketedLink(node: Nodes | undefined): node is BracketedLink {
  if (node?.type === 'link') {
    return node.data?.sourceStyle !== 'autolink' && node.data?.sourceStyle !== 'gfm-autolink';
  }
  return node?.type === 'linkReference' && node.referenceType === 'full';
}

export function flankAt(edge: Edge, { value, data }: Text) {
  const reference = edge === 0 ? /^&#?\w+;/ : /&#?\w+;$/;
  return reference.test(data?.sourceRaw ?? '')
    ? 'other'
    : classifyFlank(value.slice(edge).charCodeAt(0));
}

function hasLetterAt(edge: Edge, node: Nodes): boolean {
  return node.type === 'text' && flankAt(edge, node) === 'other';
}

export function hasGapAt(edge: Edge, node: Nodes | undefined): boolean {
  if (isDelimitedMark(node)) return hasGapAt(edge, node.children.at(edge));
  if (node?.type === 'text') return flankAt(edge, node) === 'ws';
  return node?.type === 'break';
}

export function holdsMarks(node: Nodes | undefined): node is BracketedLink {
  return (
    isBracketedLink(node) && !hasGapAt(0, node.children[0]) && !hasGapAt(-1, node.children.at(-1))
  );
}

export function claimsBracketAfter(node: Nodes | undefined): boolean {
  if (node?.type === 'text') {
    const last = node.value.length - 1;
    return /[!\]]$/.test(node.value) && node.data?.escapedChars?.at(-1)?.offset !== last;
  }
  return node !== undefined && 'referenceType' in node && node.referenceType === 'shortcut';
}

function moveInsideEdgeLinks(
  mark: DelimitedMark,
  afterLetter: boolean,
  beforeLetter: boolean,
): Nodes[] {
  const children: Nodes[] = [...mark.children];
  const markAround = (inner: readonly Nodes[]) => ({ ...mark, children: inner }) as DelimitedMark;
  const markInside = (link: BracketedLink) =>
    ({ ...link, children: [markAround(link.children)] }) as BracketedLink;
  const leading: Nodes[] = [];
  const trailing: Nodes[] = [];
  const first = children[0];
  if (afterLetter && holdsMarks(first) && !hasGapAt(0, children[1])) {
    children.shift();
    leading.push(markInside(first));
  }
  const last = children.at(-1);
  if (beforeLetter && holdsMarks(last) && !hasGapAt(-1, children.at(-2))) {
    children.pop();
    trailing.push(markInside(last));
  }
  return [...leading, ...(children.length > 0 ? [markAround(children)] : []), ...trailing];
}

export function moveMarksInsideLinks(node: Nodes, afterLetter = false, beforeLetter = false): void {
  if (!('children' in node)) return;
  const children: Nodes[] = node.children;
  for (let index = children.length - 1; index >= 0; index--) {
    const child = children[index];
    if (!isDelimitedMark(child)) {
      moveMarksInsideLinks(child);
      continue;
    }
    const childAfterLetter = index > 0 ? hasLetterAt(-1, children[index - 1]) : afterLetter;
    const staysOutside = child.children.length === 1 && claimsBracketAfter(children[index - 1]);
    const childBeforeLetter =
      !staysOutside &&
      (index + 1 < children.length ? hasLetterAt(0, children[index + 1]) : beforeLetter);
    moveMarksInsideLinks(child, childAfterLetter, childBeforeLetter);
    children.splice(index, 1, ...moveInsideEdgeLinks(child, childAfterLetter, childBeforeLetter));
  }
}
