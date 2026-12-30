import { getPageListCache } from '../page-list-cache';

interface ParsedQuery {
  mode: 'page' | 'anchor';
  pageTarget: string;
  anchorQuery: string;
}

const keyOf = (words: string) => `/${words.normalize().toLowerCase()}`;

function beginsNameWithBar(words: string): boolean {
  const listing = getPageListCache();
  return Array.from(listing?.pages ?? []).some((page) =>
    [...page.split('/'), listing?.pageTitles?.get(page) ?? ''].some((name) => {
      const bar = name.indexOf('|');
      return bar !== -1 && keyOf(words).endsWith(keyOf(name.slice(0, bar)));
    }),
  );
}

export function splitAlias(typed: string): { address: string; alias: string | null } {
  const bar = typed.indexOf('|');
  if (bar === -1) return { address: typed, alias: null };
  const words = typed.slice(0, bar).trimStart();
  const isName = !words.startsWith('#') && beginsNameWithBar(words);
  if (isName) return { address: typed, alias: null };
  const label = typed
    .slice(bar + 1)
    .trim()
    .replaceAll('\\|', '|');
  return { address: typed.slice(0, bar).replace(/\\$/, ''), alias: label || null };
}

export function wikiLinkAtCaret(typed: string, after: string) {
  const rest = after.match(/^[^[\]\n\ufffc]*\]\]/)?.[0] ?? '';
  const body = typed + rest.slice(0, -2);
  const { address, alias } = splitAlias(body);
  return { body, alias, rest, anchor: parseQuery(address).anchorQuery || null };
}

export function parseQuery(query: string): ParsedQuery {
  const hashIdx = query.indexOf('#');
  if (hashIdx >= 0) {
    return {
      mode: 'anchor',
      pageTarget: query.slice(0, hashIdx),
      anchorQuery: query.slice(hashIdx + 1),
    };
  }
  return { mode: 'page', pageTarget: '', anchorQuery: '' };
}
