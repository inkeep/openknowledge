import type { ClipboardEvent } from 'react';

const RAISED_DIGITS = '⁰¹²³⁴⁵⁶⁷⁸⁹';
export const CURRENCY_NAMES = 'usd|eur|gbp|Rs|[Dd]ollars?|[Ee]uros?|Fr|kr|zł|Kč|lei|руб|грн';
const FIGURES = new RegExp(String.raw`^\d+\s*(?:\p{Sc}|(?:[A-Z]{3}|${CURRENCY_NAMES})\.?)?$`, 'u');
const CENTS_BEHIND_A_SIGN = /(?<=\d[.,])[⁰¹²³⁴-⁹]+/g;

const raised = (text: string) =>
  text.replace(/\d/g, (digit) => RAISED_DIGITS.charAt(Number(digit)));
const signsOf = (text: string) => Array.from(text.replace(/\s/g, ''));

function isPartOfAPrice(element: HTMLElement): boolean {
  const isRaised = element.localName === 'sup' || element.style.verticalAlign === 'super';
  const figures = element.textContent.trim();
  const link = element.closest('a[href]') ?? element.querySelector('a[href]');
  const isNoteMark = link?.textContent.trim() === figures;
  return isRaised && !isNoteMark && FIGURES.test(figures);
}

function lineWithRaisedFigures(clipboard: DataTransfer): string | undefined {
  const plain = clipboard.getData('text/plain').replace(/^[\r\n]+|[\r\n]+$/g, '');
  const html = clipboard.getData('text/html');
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  const figures = [...body.querySelectorAll<HTMLElement>('sup, [style]')].filter(isPartOfAPrice);
  if (figures.length === 0 || /[\r\n]/.test(plain)) return undefined;
  for (const element of figures) element.textContent = raised(element.textContent);
  const shown = signsOf(body.textContent);
  const signs = signsOf(plain);
  const saysTheSame =
    shown.length === signs.length &&
    shown.every((sign, i) => sign === signs[i] || sign === raised(signs[i] ?? ''));
  if (!saysTheSame) return undefined;
  let next = 0;
  return Array.from(plain, (sign) => (/\s/.test(sign) ? sign : shown[next++]))
    .join('')
    .replace(CENTS_BEHIND_A_SIGN, (cents) => cents.normalize('NFKC'));
}

export function pasteRaisedFigures(event: ClipboardEvent): void {
  const line = lineWithRaisedFigures(event.clipboardData);
  if (line === undefined) return;
  event.preventDefault();
  // oxlint-disable-next-line typescript/no-deprecated -- nothing else inserts text that the field's own Undo takes back
  document.execCommand('insertText', false, line);
}
