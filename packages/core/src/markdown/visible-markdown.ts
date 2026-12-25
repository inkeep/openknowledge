import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { markdownSourcePositions } from './block-positions.ts';
import { maskNonRenderingContexts } from './non-rendering-contexts.ts';

export function maskCodeAndHtml(body: string, codeRanges: { start: number; end: number }[]) {
  let cursor = 0;
  let visible = '';
  for (const { start, end } of codeRanges) {
    visible += body.slice(cursor, start) + body.slice(start, end).replace(/[^\r\n]/g, ' ');
    cursor = end;
  }
  return maskNonRenderingContexts(visible + body.slice(cursor));
}

export function visibleMarkdown(source: string): string {
  const { frontmatter, body } = stripFrontmatter(source);
  const { codeRanges } = markdownSourcePositions(body);
  return frontmatter.replace(/[^\r\n]/g, ' ') + maskCodeAndHtml(body, codeRanges);
}
