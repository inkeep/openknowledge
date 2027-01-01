import { type MdastNode, parseMarkdownToMdast } from '@inkeep/openknowledge-core/markdown';

const SIGN_BEHIND_AMOUNT = /^\$(?:[,;:.!?)\]/、。，；：！？）」』】]|[–-]\d)/;

export const VALUES_COMPARED = /[\p{L}\d_)\]}"'`]==(?:[^\s,;:.!?)\]”’»]|\.\d)/u;

const SHELL_NAME = /^\{?[A-Za-z_](?:[A-Za-z\d]|.*[^\w)}\]]$)|[-+*/=.,:;|&<>([{@]$/;
const NEXT_SHELL_NAME = /^(?!(?:s|st|nd|rd|th)\b)[A-Za-z_{(]/;
const ONLY_IN_CODE = /"|^(?:'|\.[a-z]|\|[^|]*$)/i;

export function isShellVariable(formula: string, next = ''): boolean {
  if (/\\(?![nrt](?![a-z]))[A-Za-z]|^_\d+(?!\w)/.test(formula)) return false;
  if (ONLY_IN_CODE.test(formula)) return true;
  if (!NEXT_SHELL_NAME.test(next)) return false;
  if (/^(?:\d+|\{\w+\})$/.test(formula)) return true;
  return SHELL_NAME.test(formula) || (/^\w$/.test(formula) && !next.startsWith('('));
}

export function followsAmount(before: string, formula: string): boolean {
  return /[a-z\d]$/i.test(before) && SIGN_BEHIND_AMOUNT.test(formula);
}

const SCRIPTS_WITH_TIGHT_SIGNS =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;

const AMOUNT_END = /(?:\p{Nd}|[A-Z]{2})$/u;

function isPricePair(markdown: string, start: number, end: number): boolean {
  const before = markdown.slice(Math.max(0, start - 2), start);
  if (!AMOUNT_END.test(before) || !AMOUNT_END.test(markdown.slice(end - 3, end - 1))) return false;
  const sign = markdown
    .slice(start, start + 3)
    .replace('،', ',')
    .replace(/\p{Nd}/u, '0');
  const isRange = /^\$[–-]/.test(sign);
  if (isRange && !/^[–-][\p{Nd}.,]+$/u.test(markdown.slice(start + 1, end - 1))) return false;
  return followsAmount(before.replace(/\p{Nd}$/u, '0'), sign);
}

const JOINED_IN_CODE = /&&|(?:\\?\|){2}/;
const JOINED_IN_WORDS = /\b(?:and|or)\b|[,;]/;

const BLOCKS_OF_TEXT: ReadonlySet<string> = new Set(['paragraph', 'heading', 'tableCell']);

export function keepPastedSigns(markdown: string, copied: MdastNode): string {
  const formulas = new Set<string>();
  let words = '';
  function collect(node: MdastNode): void {
    if (node.type === 'inlineMath') formulas.add(node.value);
    if (node.type === 'text') words += node.value;
    if ('children' in node) node.children.forEach(collect);
  }
  collect(copied);
  if (!words.includes('==') && words.indexOf('$') === words.lastIndexOf('$')) return markdown;

  const escapes = new Set<number>();
  const compares = (at: number) =>
    !/["'`]/.test(markdown.charAt(at - 1)) && VALUES_COMPARED.test(markdown.slice(at - 1, at + 4));
  const isTight = (at: number) => SCRIPTS_WITH_TIGHT_SIGNS.test(markdown.charAt(at));
  function joinsComparisons(start: number, end: number): boolean {
    if (!compares(start) || !compares(end - 2)) return false;
    const between = markdown.slice(start + 2, end - 2);
    if (isTight(start + 2) || isTight(end)) return false;
    if (JOINED_IN_CODE.test(between)) return true;
    return JOINED_IN_WORDS.test(between) && !isTight(start - 1) && !isTight(end - 3);
  }
  const names = markdown.matchAll(/%%|(?:\\?\[){2}[^[\]\n]*\]\]/g);
  let name = names.next().value;
  function touchesName(start: number, end: number): boolean {
    while (name && name.index + name[0].length <= start) name = names.next().value;
    return name !== undefined && name.index < end;
  }
  let unpaired: number[] = [];
  function noteUnpairedSigns(start: number, end: number): void {
    for (const { index } of markdown.slice(start, end).matchAll(/(?<!\\)={2,}/g))
      if (!touchesName(start + index, start + index + 2)) unpaired.push(start + index);
  }
  function visit(node: MdastNode): void {
    if (node.type === 'comment' || node.type === 'commentBlock') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === 'text') {
        noteUnpairedSigns(start, end);
      } else if (node.type === 'mark' && !touchesName(start, end)) {
        if (joinsComparisons(start, end)) escapes.add(start).add(end - 2);
      } else if (node.type === 'inlineMath' && !touchesName(start, end)) {
        const after = markdown.slice(end, end + 3);
        const isCommand =
          NEXT_SHELL_NAME.test(after) &&
          /(?:"|[\s(=,]'|\w\w[./:@])$/.test(node.value) &&
          isShellVariable(node.value, after);
        const isMath =
          node.data?.sourceDelimiter !== '$' || formulas.has(node.value) || /[{^]/.test(node.value);
        if (!isMath && (isCommand || isPricePair(markdown, start, end))) {
          escapes.add(start).add(end - 1);
          noteUnpairedSigns(start, end);
        }
      }
    }
    if (!('children' in node)) return;
    const isBlockOfText = BLOCKS_OF_TEXT.has(node.type);
    const before = escapes.size;
    if (isBlockOfText) unpaired = [];
    node.children.forEach(visit);
    if (isBlockOfText && escapes.size > before) for (const at of unpaired) escapes.add(at);
  }
  visit(parseMarkdownToMdast(markdown));
  return markdown.replace(/[$=]/g, (sign, at: number) => (escapes.has(at) ? `\\${sign}` : sign));
}
