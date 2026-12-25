import { ENTITY_REF_RE } from './entity-ref-guard.ts';
import {
  decodeInlineWhitespaceNumericCharRef,
  decodeInlineWhitespaceNumericCharRefRun,
} from './whitespace-char-ref.ts';

export function isValidSourceLiteralRaw(sourceRaw: unknown, visibleText: unknown): boolean {
  if (typeof sourceRaw !== 'string' || typeof visibleText !== 'string') return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: this is exactly the set we are rejecting.
  if (/[\x00-\x1F\x7F]/.test(sourceRaw)) return false;
  const normalizedRaw = sourceRaw.replaceAll(' ', ' ');
  const normalizedVisible = visibleText.replaceAll(' ', ' ');
  if (normalizedRaw === normalizedVisible) return true;
  if (stripMarkdownBackslashEscapes(normalizedRaw) === normalizedVisible) return true;
  return decodeInlineWhitespaceNumericCharRefRun(sourceRaw) === visibleText;
}

export function splitSourceLiteral(
  visibleText: string,
  sourceRaw: unknown,
): Array<{ value: string; sourceRaw?: string }> {
  if (typeof sourceRaw !== 'string') return [{ value: visibleText }];
  if (isValidSourceLiteralRaw(sourceRaw, visibleText)) return [{ value: visibleText, sourceRaw }];
  const [ref] = sourceRaw.match(ENTITY_REF_RE) ?? [];
  if (ref === undefined || sourceRaw.replaceAll(ref, '')) return [{ value: visibleText }];
  const entity = { value: decodeInlineWhitespaceNumericCharRef(ref) ?? ref, sourceRaw: ref };
  const between = visibleText.split(entity.value);
  if (/[ \t]/.test(entity.value) && between.some(Boolean)) return [{ value: visibleText }];
  return between.flatMap((value, at) => [
    ...(at > 0 ? [entity] : []),
    ...(value ? [{ value }] : []),
  ]);
}

export function stripMarkdownBackslashEscapes(s: string): string {
  return s.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}
