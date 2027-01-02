import { findCode, isInsideFence } from './fence-regions.ts';
import { maskNonRenderingContexts } from './non-rendering-contexts.ts';
import { scanTagEvents, type TagEvent } from './parse-with-fallback.ts';
import { mdxCommentsIn } from './raw-html.ts';

export function componentTagsOf(markdown: string): TagEvent[] {
  const shown = maskNonRenderingContexts(markdown);
  const code = findCode(shown);
  return scanTagEvents(shown, mdxCommentsIn(shown).comments).filter(
    ({ start }) =>
      shown[start - 1] !== '\\' && !code.some((regions) => isInsideFence(start, regions)),
  );
}
