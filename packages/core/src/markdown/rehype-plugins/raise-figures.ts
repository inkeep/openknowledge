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
const CURRENCY_SIGN = /(?<=^\d+)\s*\p{Sc}$/u;
const CURRENCY_NAME =
  /(?<=^\d+)\s*(?:[A-Z]{3}|usd|eur|gbp|Rs|[Dd]ollars?|[Ee]uros?|Fr|kr|zł|Kč|lei|руб|грн)\.?$/u;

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
    const bases = readBases(tree);
    visit(tree, 'element', (el) => {
      if (el.tagName === 'code' || el.tagName === 'pre') return SKIP;
      if (!isAnyLevel(el) || !holdsOnlyText(el, LINKS_AND_WRAPPERS)) return;
      const isRaised = isAt('super', 'sup', el);
      const figures = textOf(el).trim();
      const base = bases.get(el) ?? '';
      const isCents = isRaised && /^[.,]\d\d$/.test(figures) && /\d[ \0]*$/.test(base);
      if (isCents) return SKIP;
      const alphabet = isRaised ? RAISED : LOWERED;
      const withoutSign = figures.replace(CURRENCY_SIGN, '');
      const amount = isRaised ? withoutSign.replace(CURRENCY_NAME, '') : withoutSign;
      if (needsSign(figures, alphabet, /[^ \0]$/.test(base))) {
        const isFraction = figures.includes('/');
        const sign = isRaised ? '^' : '_';
        el.children.unshift({ type: 'text', value: isFraction ? `${sign}(` : sign });
        if (isFraction) el.children.push({ type: 'text', value: ')' });
      } else if (hasForm(amount, alphabet)) {
        if (holdsOnlyText(el, WRAPPERS)) el.children = [{ type: 'text', value: textOf(el) }];
        const raised = amount === figures ? /./gsu : /\d/g;
        visit(el, 'text', (node) => {
          node.value = node.value.replace(raised, (character) => formOf(character, alphabet));
        });
      }
      return SKIP;
    });
  };
};

function isAnyLevel(el: Element): boolean {
  return isAt('super', 'sup', el) || isAt('sub', 'sub', el);
}

function isAt(level: 'super' | 'sub', tagName: 'sup' | 'sub', el: Element): boolean {
  if (el.tagName === tagName) return true;
  return LINKS_AND_WRAPPERS.has(el.tagName) && styleKeyword(el, 'vertical-align') === level;
}

function formOf(character: string, alphabet: ReadonlyMap<string, string>): string {
  return alphabet.get(character) ?? character;
}

function hasForm(figures: string, alphabet: ReadonlyMap<string, string>): boolean {
  const isWord = /\p{L}{2}/u.test(figures);
  return !isWord && Array.from(figures).every((c) => alphabet.has(c) || /\s/.test(c));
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

const SHOWN_BREAK = '\0';
const SHOWN_OBJECT = '\ufffc';

function readBases(tree: Root): ReadonlyMap<Element, string> {
  let last = '';
  const bases = new Map<Element, string>();
  const breakLine = () => {
    last = last.replace(/[ \0]+$/, '').slice(-1) + SHOWN_BREAK;
  };
  const read = (node: RootContent): void => {
    if (node.type === 'text') {
      const text = last + node.value;
      const shown = text.trimEnd();
      last = shown.slice(-2) + (shown === text ? '' : ' ');
    }
    if (node.type !== 'element') return;
    if (node.tagName === 'img') last = SHOWN_OBJECT;
    const isApart = node.tagName === 'br' || BLOCK.test(node.tagName);
    if (isApart) breakLine();
    bases.set(node, last);
    for (const child of node.children) read(child);
    if (isApart) breakLine();
    else if (isAnyLevel(node) && textOf(node).trim() !== '') last = SHOWN_OBJECT;
  };
  for (const node of tree.children) read(node);
  return bases;
}
