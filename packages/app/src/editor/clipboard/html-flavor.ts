const CLIPBOARD_WRAPPER_RE = /<!--(?:Start|End)Fragment-->|<\/?(?:html|head|body|meta)\b[^>]*>/gi;

function withoutWrapper(flavor: string): string {
  return flavor.replace(CLIPBOARD_WRAPPER_RE, '').replace(/\s+/g, ' ').trim();
}

export function htmlSayingMoreThanPlainText(dt: DataTransfer): string {
  const html = dt.getData('text/html');
  return withoutWrapper(html) === withoutWrapper(dt.getData('text/plain')) ? '' : html;
}
