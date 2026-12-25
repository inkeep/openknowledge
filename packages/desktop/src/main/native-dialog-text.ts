import { escapeNameForPrompt } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { graphemePrefix, graphemeSuffix } from '@inkeep/openknowledge-core/utils/grapheme-clip';

export const LONGEST_SHOWN_LOCATION = 260;

export function shownInDialog(text: string, longest: number): string {
  const escaped = escapeNameForPrompt(text);
  const characters = [...escaped];
  if (characters.length <= longest) return escaped;
  const start = Math.ceil(longest / 2);
  const head = graphemePrefix(escaped, characters.slice(0, start).join('').length);
  const tail = graphemeSuffix(escaped, characters.slice(start - longest).join('').length);
  return `${head}\u2026${tail}`;
}
