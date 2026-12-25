import type { Element, ElementContent, Root } from 'hast';
import { CALLOUT_ICON, MAX_CALLOUT_DEPTH } from '../notion-callout-syntax.ts';
import { textOf } from './text-of.ts';

const OPEN = '<aside>';
const CLOSE = '</aside>';
const WITHOUT_CALLOUTS: ReadonlySet<string> = new Set(['pre', 'table']);
const LINE_HOLDERS: ReadonlySet<string> = new Set([
  'blockquote',
  'li',
  'ol',
  'p',
  'table',
  'tbody',
  'thead',
  'tr',
  'ul',
]);

export function wrapNotionCallouts(parent: Root | Element, depth = 0): void {
  const open: number[] = [];
  const children: ElementContent[] = [];
  for (const child of parent.children as ElementContent[]) {
    const level = depth + open.length;
    if (child.type === 'element' && !WITHOUT_CALLOUTS.has(child.tagName)) {
      wrapNotionCallouts(child, level);
      if (level < MAX_CALLOUT_DEPTH && beginsWithOpeningSign(child)) open.push(children.length);
    }
    children.push(child);
    const start = open.at(-1);
    if (start !== undefined && takeClosingSign(child)) {
      open.pop();
      children.push(calloutOf(children.splice(start)));
    }
  }
  parent.children = children;
}

function beginsWithOpeningSign({ tagName, children }: Element): boolean {
  return (
    tagName === 'p' && isText(children[0], OPEN) && (children.length === 1 || isBreak(children[1]))
  );
}

function takeClosingSign(node: ElementContent): boolean {
  if (node.type !== 'element' || !LINE_HOLDERS.has(node.tagName)) return false;
  if (node.tagName === 'tr') {
    if (textOf(node).trim() !== CLOSE) return false;
    node.children = [];
    return true;
  }
  const at = node.children.findLastIndex(
    (child) => child.type !== 'text' || child.value.trim() !== '',
  );
  const last = node.children[at];
  if (isText(last, CLOSE)) {
    if (at > 0 && !isBreak(node.children[at - 1])) return false;
    node.children.splice(Math.max(at - 1, 0));
    return true;
  }
  if (!last || !takeClosingSign(last)) return false;
  if (isEmpty(last)) node.children.splice(at);
  return true;
}

function calloutOf(content: ElementContent[]): Element {
  const [opening] = content;
  if (opening?.type === 'element') opening.children.splice(0, 2);
  const blocks = content.filter((block) => !isEmpty(block));
  const [first] = blocks;
  const words = first?.type === 'element' && first.tagName === 'p' ? first.children[0] : undefined;
  if (words?.type === 'text') words.value = words.value.trimStart().replace(CALLOUT_ICON, '');
  return {
    type: 'element',
    tagName: 'blockquote',
    properties: {},
    children: [{ type: 'raw', value: '[!note]' }, ...blocks],
  };
}

function isEmpty(node: ElementContent): boolean {
  return node.type === 'element' && LINE_HOLDERS.has(node.tagName) && node.children.length === 0;
}

function isText(node: ElementContent | undefined, value: string): boolean {
  return node?.type === 'text' && node.value.trim() === value;
}

function isBreak(node: ElementContent | undefined): boolean {
  return node?.type === 'element' && node.tagName === 'br';
}
