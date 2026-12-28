import type { Element, Root, RootContent } from 'hast';
import type { Plugin } from 'unified';
import { SKIP, visit } from 'unist-util-visit';
import { styleKeyword } from './style-value.ts';
import { BLOCK, holdsOnlyText, textOf } from './text-of.ts';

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
const LINKS_AND_WRAPPERS: ReadonlySet<string> = new Set(['a', ...WRAPPERS]);
const RAISED = forms('⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂ', '⁻');
const LOWERED = forms('₀₁₂₃₄₅₆₇₈₉₊₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ', '₋');

function forms(letters: string, minus: string): ReadonlyMap<string, string> {
  return new Map([
    ...Array.from(letters, (letter) => [letter.normalize('NFKC'), letter] as const),
    ...Array.from(letters, (letter) => [letter, letter] as const),
    ...Array.from('-–−', (dash) => [dash, minus] as const),
    [',', ','],
  ]);
}

export const rehypeRaiseFigures: Plugin<[], Root> = () => {
  return (tree) => {
    const { text, places } = readInOrder(tree);
    visit(tree, 'element', (el) => {
      if (el.tagName === 'code' || el.tagName === 'pre') return SKIP;
      const isRaised = isAt('super', 'sup', el);
      if (!(isRaised || isAt('sub', 'sub', el)) || !holdsOnlyText(el, LINKS_AND_WRAPPERS)) return;
      const figures = textOf(el).trim();
      const place = places.get(el);
      if (place && /^[.,]\d\d$/.test(figures) && isPriceAt(text, place)) return SKIP;
      const alphabet = isRaised ? RAISED : LOWERED;
      const hasBase = place !== undefined && /[^\s\0]/.test(text.charAt(place.start - 1));
      if (needsSign(figures, alphabet, hasBase)) {
        const isFraction = figures.includes('/');
        const sign = isRaised ? '^' : '_';
        el.children.unshift({ type: 'text', value: isFraction ? `${sign}(` : sign });
        if (isFraction) el.children.push({ type: 'text', value: ')' });
      } else if (hasForm(figures, alphabet)) {
        if (holdsOnlyText(el, WRAPPERS)) el.children = [{ type: 'text', value: textOf(el) }];
        visit(el, 'text', (node) => {
          node.value = Array.from(node.value, (character) => formOf(character, alphabet)).join('');
        });
      }
      return SKIP;
    });
  };
};

function isAt(level: 'super' | 'sub', tagName: 'sup' | 'sub', el: Element): boolean {
  if (el.tagName === tagName) return true;
  return LINKS_AND_WRAPPERS.has(el.tagName) && styleKeyword(el, 'vertical-align') === level;
}

function formOf(character: string, alphabet: ReadonlyMap<string, string>): string {
  return alphabet.get(character) ?? character;
}

function hasForm(figures: string, alphabet: ReadonlyMap<string, string>): boolean {
  const isWord = /\p{L}{2}/u.test(figures);
  const [amount] = figures.split(/(?<=^\d+)\s*\p{Sc}$/u);
  return !isWord && Array.from(amount).every((c) => alphabet.has(c) || /\s/.test(c));
}

function needsSign(
  figures: string,
  alphabet: ReadonlyMap<string, string>,
  hasBase: boolean,
): boolean {
  const isLoneLetter = /^\p{L}$/u.test(figures);
  if (isLoneLetter) return !alphabet.has(figures) && !/^[ºª]$/.test(figures);
  return hasBase && /^[+−–-]?(?:\d*\.\d+|\d+\/\d+)$/.test(figures);
}

interface Place {
  readonly start: number;
  readonly end: number;
}

const SHOWN_BREAK = '\0';
const SHOWN_IMAGE = '\ufffc';

function readInOrder(tree: Root): { text: string; places: ReadonlyMap<Element, Place> } {
  let text = '';
  const places = new Map<Element, Place>();
  const read = (node: RootContent): void => {
    if (node.type === 'text') text += node.value;
    if (node.type !== 'element') return;
    if (node.tagName === 'img') text += SHOWN_IMAGE;
    const isApart = node.tagName === 'br' || BLOCK.test(node.tagName);
    if (isApart) text += SHOWN_BREAK;
    const start = text.length;
    for (const child of node.children) read(child);
    places.set(node, { start, end: text.length });
    if (isApart) text += SHOWN_BREAK;
  };
  for (const node of tree.children) read(node);
  return { text, places };
}

const PRICE_REACH = 48;

function isPriceAt(text: string, { start, end }: Place): boolean {
  const before = text.slice(Math.max(0, start - PRICE_REACH), start);
  const after = text.slice(end, end + PRICE_REACH);
  return /\p{Sc}\s*\d+(?:[.,]\d{2,3}|\s\d{3})*$/u.test(before) || /^\s*\p{Sc}(?!\d)/u.test(after);
}
