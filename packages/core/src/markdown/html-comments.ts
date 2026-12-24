const COMMENT_OPEN = '<!--';
const COMMENT_CLOSE = '-->';

export interface HtmlCommentRange {
  readonly start: number;
  readonly end: number;
}

export function* closedHtmlComments(source: string): Generator<HtmlCommentRange> {
  let start = source.indexOf(COMMENT_OPEN);
  while (start !== -1) {
    const close = source.indexOf(COMMENT_CLOSE, start + COMMENT_OPEN.length);
    if (close === -1) return;
    const end = close + COMMENT_CLOSE.length;
    yield { start, end };
    start = source.indexOf(COMMENT_OPEN, end);
  }
}
