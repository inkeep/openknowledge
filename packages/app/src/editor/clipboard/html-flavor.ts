const CLIPBOARD_WRAPPER_RE = /<!--(?:Start|End)Fragment-->|<\/?(?:html|head|body|meta)\b[^>]*>/gi;

function withoutWrapper(flavor: string): string {
  return flavor.replace(CLIPBOARD_WRAPPER_RE, '').replace(/\s+/g, ' ').trim();
}

export function htmlSayingMoreThanPlainText(dt: DataTransfer): string {
  const html = dt.getData('text/html');
  return withoutWrapper(html) === withoutWrapper(dt.getData('text/plain')) ? '' : html;
}

const MARKDOWN_VIEW_COPY_RE =
  /^<pre\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bmdx-component\b[^"']*["'])[^>]*>\s*<code\b[^<]*<\/code>\s*<\/pre>$/i;

export function isCopyOfMarkdownView(html: string): boolean {
  return MARKDOWN_VIEW_COPY_RE.test(withoutWrapper(html));
}
