import type { ClipboardEvent, SyntheticEvent } from 'react';

const RAISED_DIGITS = '⁰¹²³⁴⁵⁶⁷⁸⁹';
export const CURRENCY_NAMES = [
  'usd|gbp|[Dd]ollars?|[Ee]ur(?:os?)?|EUROS?|Fr|[Kk]r|zł|Kč|lei|лв|руб|грн|Rs|Rp|RM',
  String.raw`S/|U\$S|C[AD]N\$|[BG]s|Ph[Pp]|[KTU][Ss]hs?|Tk|TL|LE|[BJK]D|[QS]R|D[Hh]s?|Birr|F ?CFA|BTC`,
  String.raw`[KLNPQR](?=[\s.,-]+\d|\d\d)`,
  'रु|रू|টাকা|درهم|ریال|ريال|美元|(?:人民|港|新?[台臺])[币幣]',
].join('|');
const FIGURES = new RegExp(String.raw`^\d+\s*(?:\p{Sc}|(?:[A-Z]{3}|${CURRENCY_NAMES})\.?)?$`, 'u');
const NOTE = /^[\p{P}\s]*\p{N}/u;
const CENTS_BEHIND_A_SIGN = /(?<=\d[.,])[⁰¹²³⁴-⁹]+/g;

const raised = (text: string) =>
  text.replace(/\d/g, (digit) => RAISED_DIGITS.charAt(Number(digit)));
const signsOf = (text: string) => Array.from(text.replace(/\s/g, ''));

function isPartOfAPrice(raisedPart: HTMLElement): boolean {
  const figures = raisedPart.textContent.trim();
  const link = raisedPart.closest('a[href]') ?? raisedPart.querySelector('a[href]');
  const isNoteMark = link?.textContent.trim() === figures;
  return !isNoteMark && FIGURES.test(figures);
}

function isNoteNumber(link: HTMLElement, raisedParts: HTMLElement[]): boolean {
  const texts = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const text = texts.currentNode;
    const isRaised = raisedParts.some((part) => part.contains(text));
    if (!isRaised && /\p{Nd}/u.test(text.textContent ?? '')) return false;
  }
  return NOTE.test(link.textContent);
}

function startsOfNotes(body: HTMLElement, raisedParts: HTMLElement[]): Set<number> {
  const starts = new Set<number>();
  const before = new Range();
  before.setStart(body, 0);
  for (const link of body.querySelectorAll<HTMLElement>('a[href]')) {
    if (!isNoteNumber(link, raisedParts)) continue;
    before.setEndBefore(link);
    starts.add(signsOf(before.toString()).length);
  }
  return starts;
}

function lineWithRaisedFigures(
  clipboard: DataTransfer,
  setsNotesApart: boolean,
): string | undefined {
  const plain = clipboard.getData('text/plain').replace(/^[\r\n]+|[\r\n]+$/g, '');
  const html = clipboard.getData('text/html');
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  const raisedParts = [...body.querySelectorAll<HTMLElement>('sup, [style]')].filter(
    ({ localName, style }) => localName === 'sup' || style.verticalAlign === 'super',
  );
  const figures = raisedParts.filter(isPartOfAPrice);
  const notes = setsNotesApart ? startsOfNotes(body, raisedParts) : new Set();
  if (figures.length + notes.size === 0) return undefined;
  if (!setsNotesApart && /[\r\n]/.test(plain)) return undefined;
  for (const element of figures) element.textContent = raised(element.textContent);
  const shown = signsOf(body.textContent);
  const signs = signsOf(plain);
  const saysTheSame =
    shown.length === signs.length &&
    shown.every((sign, i) => sign === signs[i] || sign === raised(signs[i] ?? ''));
  if (!saysTheSame) return undefined;
  let next = 0;
  return Array.from(plain, (sign) => {
    if (/\s/.test(sign)) return sign;
    const raisedBy = notes.has(next) ? '^' : '';
    return raisedBy + shown[next++];
  })
    .join('')
    .replace(CENTS_BEHIND_A_SIGN, (cents) => cents.normalize('NFKC'));
}

export function insertAsTyped(event: SyntheticEvent, text: string): void {
  event.preventDefault();
  // oxlint-disable-next-line typescript/no-deprecated -- nothing else inserts text that the field's own Undo takes back
  document.execCommand('insertText', false, text);
}

export function pasteRaisedFigures(event: ClipboardEvent, { setsNotesApart = false } = {}): void {
  const text = lineWithRaisedFigures(event.clipboardData, setsNotesApart);
  if (text !== undefined) insertAsTyped(event, text.replace(/[\r\n]+/g, '\t'));
}
