import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { SKIP, visit } from 'unist-util-visit';
import { texFromMathMl } from './mathml-to-tex.ts';
import { textOf } from './text-of.ts';

const MOST_SIGNS_IN_FORMULAS = 500_000;

export const rehypeLiftFormulas: Plugin<[], Root> = () => {
  return (tree) => {
    let signs = 0;
    visit(tree, { type: 'element', tagName: 'math' }, (formula) => {
      signs += textOf(formula).length;
      return SKIP;
    });
    liftFormulas(tree, signs <= MOST_SIGNS_IN_FORMULAS, false);
  };
};

function liftFormulas(parent: Root | Element, readsMathMl: boolean, inTable: boolean): void {
  const children = parent.children as ElementContent[];
  parent.children = children.flatMap((child, index): ElementContent[] => {
    if (child.type !== 'element') return [child];
    if (isDrawnCopy(child) && isLoneFormula(children[index - 1])) return [];
    if (child.tagName === 'math') {
      const tex = texOf(child) || (readsMathMl ? texFromMathMl(child) : '');
      child.properties.dataTex = tex.replace(/\r\n?/g, '\n');
      return [child];
    }
    liftFormulas(child, readsMathMl, inTable || child.tagName === 'table');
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

function isLoneFormula(node: ElementContent | undefined): boolean {
  if (node?.type !== 'element') return false;
  return node.tagName === 'math' || (node.tagName === 'span' && holdsOnlyFormula(node));
}

function isDrawnCopy({ properties }: Element): boolean {
  return Array.isArray(properties.className) && properties.className.includes('katex-html');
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
