import type { Element, ElementContent, Root } from 'hast';
import { visit } from 'unist-util-visit';
import { styleValue } from './style-value.ts';
import { textOf } from './text-of.ts';

function isLayoutRow(node: ElementContent | undefined): node is Element {
  if (node?.type !== 'element' || node.tagName !== 'tr') return false;
  return styleValue(node, 'display') === 'none' && textOf(node).trim() === '';
}

export function dropLayoutRows(tree: Root): void {
  visit(tree, 'element', (el: Element) => {
    const last = el.children.findLast((child) => child.type === 'element');
    if (isLayoutRow(last)) el.children.splice(el.children.indexOf(last), 1);
  });
}
