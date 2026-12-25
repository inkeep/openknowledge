import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { textOf } from './text-of.ts';

export const rehypeLiftFormulas: Plugin<[], Root> = () => {
  return (tree) => {
    liftFormulas(tree, false);
  };
};

function liftFormulas(parent: Root | Element, inTable: boolean): void {
  parent.children = (parent.children as ElementContent[]).flatMap((child): ElementContent[] => {
    if (child.type !== 'element') return [child];
    if (child.tagName === 'math') {
      child.properties.dataTex = texOf(child).replace(/\r\n?/g, '\n');
      return [child];
    }
    liftFormulas(child, inTable || child.tagName === 'table');
    if (child.tagName === 'span' && holdsOnlyFormula(child)) return child.children.filter(isShown);
    return child.tagName === 'p' && !inTable ? splitAtBlocks(child) : [child];
  });
}

function texOf(formula: Element): string {
  const outermostFirst = [formula];
  for (const el of outermostFirst) {
    if (el.tagName === 'annotation' && el.properties.encoding === 'application/x-tex') {
      return textOf(el);
    }
    for (const child of el.children) if (child.type === 'element') outermostFirst.push(child);
  }
  return '';
}

function holdsOnlyFormula(el: Element): boolean {
  const [formula, ...others] = el.children.filter((child) => isShown(child) && !isBlank(child));
  return others.length === 0 && formula?.type === 'element' && formula.tagName === 'math';
}

function isShown(node: ElementContent): boolean {
  return node.type !== 'element' || node.properties.ariaHidden !== 'true';
}

function isBlank(node: ElementContent): boolean {
  return node.type === 'comment' || (node.type === 'text' && node.value.trim() === '');
}

function splitAtBlocks(paragraph: Element): Element[] {
  if (!paragraph.children.some(isBlockFormula)) return [paragraph];
  const blocks: Element[] = [];
  for (const child of paragraph.children) {
    const last = blocks.at(-1);
    if (isBlockFormula(child)) blocks.push(child);
    else if (last?.tagName === 'p') last.children.push(child);
    else blocks.push({ ...paragraph, properties: {}, children: [child] });
  }
  return blocks;
}

function isBlockFormula(node: ElementContent): node is Element {
  return node.type === 'element' && node.tagName === 'math' && node.properties.display === 'block';
}
