import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { type Numbering, numberingsOf, numberOf } from './list-label.ts';
import { styleValue } from './style-value.ts';

interface ListStyle {
  id: string;
  level: number;
}

interface OpenItem extends ListStyle {
  indent: number;
  list: Element;
  nextNumber: number | undefined;
  element: Element;
}

export const rehypeNestMsoLists: Plugin<[], Root> = () => {
  return (tree) => {
    nestLists(tree);
  };
};

function nestLists(parent: Root | Element): void {
  const children: ElementContent[] = [];
  const open: OpenItem[] = [];
  const numberings = new Map<string, Numbering>();
  const append = (node: ElementContent) => (open.at(-1)?.element.children ?? children).push(node);
  for (const child of parent.children as ElementContent[]) {
    if (child.type !== 'element') {
      if (child.type === 'text' && child.value.trim() !== '') open.length = 0;
      append(child);
      continue;
    }
    const indent = indentOf(child);
    const style = listStyle(child);
    const label = style && takeLabel(child);
    if (style === undefined || label === undefined) {
      nestLists(child);
      closeItems(open, (item) => !isListParagraph(child) || item.indent > indent);
      append(child);
      continue;
    }
    const { id, level } = style;
    closeItems(open, (item) => item.level > level);
    const previous = open.at(-1)?.level === level ? open.pop() : undefined;
    const [numbering, another] = numberingsOf(label);
    if (numbering && !another) numberings.set(`${id} ${level}`, numbering);
    const number = numberOf(label, numberings.get(`${id} ${level}`));
    const isNext = previous?.id === id && previous.nextNumber === number;
    const list = isNext ? previous.list : newList(number);
    if (!isNext) append(list);
    const element = newElement('li', [child]);
    list.children.push(element);
    const nextNumber = number === undefined ? undefined : number + 1;
    open.push({ id, level, indent, list, nextNumber, element });
  }
  parent.children = children;
}

function closeItems(open: OpenItem[], isClosed: (item: OpenItem) => boolean): void {
  for (let last = open.at(-1); last && isClosed(last); last = open.at(-1)) open.pop();
}

function newList(start: number | undefined): Element {
  if (start === undefined) return newElement('ul', []);
  return { ...newElement('ol', []), properties: { start: String(start) } };
}

function newElement(tagName: string, children: ElementContent[]): Element {
  return { type: 'element', tagName, properties: {}, children };
}

function listStyle(el: Element): ListStyle | undefined {
  if (el.tagName !== 'p') return undefined;
  const match = /\b(l\d+)\s+level([1-9])\b/.exec(styleValue(el, 'mso-list') ?? '');
  return match?.[1] === undefined ? undefined : { id: match[1], level: Number(match[2]) };
}

const BULLET = '';
const LONGEST_LABEL = 100;

function takeLabel(el: Element): string | undefined {
  const element = markerElement(el);
  if (!element) return undefined;
  const text = textOf(element).trim();
  if (text.length > LONGEST_LABEL) return undefined;
  const marker = text.normalize('NFKC').toLowerCase();
  const labels = marker.match(/[\p{L}\p{N}]+/gu) ?? [];
  const isBullet = labels.length === 0 || /^\p{Script=Latin}$/u.test(marker);
  if (!isBullet && labels.some((label) => numberOf(label) === undefined)) return undefined;
  element.children = [];
  return isBullet ? BULLET : labels.at(-1);
}

function markerElement(el: Element): Element | undefined {
  for (const child of el.children) {
    if (child.type !== 'element' || listStyle(child)) continue;
    const found = styleValue(child, 'mso-list') === 'ignore' ? child : markerElement(child);
    if (found) return found;
  }
  return undefined;
}

function isListParagraph(el: Element): boolean {
  const { className } = el.properties;
  return (
    Array.isArray(className) &&
    className.some((name) => String(name).startsWith('MsoListParagraph'))
  );
}

const POINTS_PER_UNIT = new Map([
  ['in', 72],
  ['cm', 72 / 2.54],
  ['mm', 72 / 25.4],
]);

function indentOf(el: Element): number {
  const indent = styleValue(el, 'margin-left') ?? '';
  const points = Number.parseFloat(indent) * (POINTS_PER_UNIT.get(indent.slice(-2)) ?? 1);
  return Math.round(points) || 0;
}

function textOf(node: ElementContent): string {
  if (node.type === 'element') return node.children.map(textOf).join('');
  return node.type === 'text' ? node.value : '';
}
