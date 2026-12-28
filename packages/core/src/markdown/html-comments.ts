export interface HtmlCommentRange {
  readonly start: number;
  readonly end: number;
}

export function* closedHtmlComments(
  source: string,
  isInCode: (at: number) => boolean = () => false,
): Generator<HtmlCommentRange> {
  let start: number | undefined;
  for (const { 0: mark, index } of source.matchAll(/<!--|-->/g)) {
    if (isInCode(index)) continue;
    if (mark === '<!--') start ??= index;
    else if (start !== undefined) {
      yield { start, end: index + mark.length };
      start = undefined;
    }
  }
}
