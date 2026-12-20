const DOCS_ROUTE = '/docs';

export const PAGE_MARKDOWN_ROUTE = '/llms.mdx';

export const MARKDOWN_TWIN_SUFFIXES = ['.html.md', '.md', '.mdx'];

export function pageSlugsFromMarkdownRoute(slug: string[]): string[] {
  return slug.length === 1 && slug[0] === 'index' ? ['get-started', 'overview'] : slug;
}

interface RewriteRule {
  source: string;
  destination: string;
}

export function markdownRewrites(): RewriteRule[] {
  return MARKDOWN_TWIN_SUFFIXES.map((suffix) => ({
    source: `${DOCS_ROUTE}/:path*${suffix}`,
    destination: `${PAGE_MARKDOWN_ROUTE}/:path*`,
  }));
}

function trimTrailingSlashes(pathname: string): string {
  let end = pathname.length;
  while (end > 1 && pathname.charCodeAt(end - 1) === 47) end -= 1;
  return pathname.slice(0, end);
}

export function markdownHandlerForPage(pathname: string): string | null {
  const path = trimTrailingSlashes(pathname);

  if (MARKDOWN_TWIN_SUFFIXES.some((suffix) => path.endsWith(suffix))) return null;
  if (path === `${DOCS_ROUTE}/changelog/rss.xml`) return null;
  if (!path.startsWith(`${DOCS_ROUTE}/`)) return null;

  return `${PAGE_MARKDOWN_ROUTE}${path.slice(DOCS_ROUTE.length)}`;
}
