import type { Element, Root } from 'hast';
import type { Plugin } from 'unified';
import { SKIP, visit } from 'unist-util-visit';
import { holdsOnlyText, isBlank, isLink, textOf } from './text-of.ts';

const WRAPPERS: ReadonlySet<string> = new Set([
  'abbr',
  'b',
  'bdi',
  'big',
  'em',
  'font',
  'i',
  'mark',
  'small',
  'span',
  'strong',
  'time',
  'u',
  'var',
]);
const CHARACTERS = '0123456789+-−=()n';
const RAISED = '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁼⁽⁾ⁿ';
const LOWERED = '₀₁₂₃₄₅₆₇₈₉₊₋₋₌₍₎ₙ';

export const rehypeRaiseFigures: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, 'element', (el) => {
      if (el.tagName === 'code' || el.tagName === 'pre' || isNoteLink(el)) return SKIP;
      if (!isScript(el) || !holdsOnlyText(el, WRAPPERS)) return;
      const text = textOf(el);
      const figures = text.trim();
      const value = text.replace(figures, () => written(figures, el.tagName === 'sup'));
      if (value !== text) el.children = [{ type: 'text', value }];
    });
  };
};

function isScript({ tagName }: Element): boolean {
  return tagName === 'sup' || tagName === 'sub';
}

function isNoteLink(el: Element): boolean {
  if (!isLink(el)) return false;
  const [shown, ...rest] = el.children.filter((child) => !isBlank(child));
  return rest.length === 0 && shown?.type === 'element' && isScript(shown);
}

function written(figures: string, isRaised: boolean): string {
  if (/^[0-9+−=()n-]+$/.test(figures)) {
    const alphabet = isRaised ? RAISED : LOWERED;
    return figures.replace(/./g, (character) => alphabet[CHARACTERS.indexOf(character)]);
  }
  const sign = isRaised ? '^' : '_';
  if (/^[+−-]?\d*\.\d+$/.test(figures)) return sign + figures;
  if (/^[+−-]?\d+\/\d+$/.test(figures)) return `${sign}(${figures})`;
  return figures;
}
