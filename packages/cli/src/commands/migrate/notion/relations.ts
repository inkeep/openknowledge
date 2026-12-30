export const NOTION_URL =
  /^https?:\/\/(?:www\.)?(?:notion\.so|app\.notion\.com|(?:[\w-]+\.)?notion\.site)\//i;
export const PAGE_ID = /(?:^|[-/])([\da-f]{32})\/?$/i;

const FILE_ID = /(?:^|\/|%20| )([a-f0-9]{32})\.mdx?$/i;

export function bareFilename(base: string) {
  return !base.includes('/') && !FILE_ID.test(base);
}

export function isPagePath(base: string) {
  return !/^(?:[a-z][\w+.-]*:|\/\/)|\\/i.test(base) && /(?:^|\/)[^/]+\.mdx?$/i.test(base);
}

function isAddress(href: string) {
  const base = href.split(/[?#]/, 1)[0];
  return NOTION_URL.test(base) ? PAGE_ID.test(base) : isPagePath(base);
}

export function readRelations(value: string) {
  const relations: { title: string; href: string }[] = [];
  if (!value.endsWith(')') || /[\r\n]/.test(value)) return relations;
  let start = 0;
  const opens: number[] = [];
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') opens.push(i);
    if (value[i] !== ')') continue;
    const open = opens.pop();
    if (open === undefined || value[open - 1] !== ' ') continue;
    if (i + 1 !== value.length && !value.startsWith(', ', i + 1)) continue;
    const href = value.slice(open + 1, i);
    if (!isAddress(href)) continue;
    const title = value.slice(start, open - 1);
    if (!title.trim()) return [];
    relations.push({ title, href });
    if (i + 1 === value.length) return relations;
    start = i + 3;
    opens.length = 0;
  }
  return [];
}

export function relationId(href: string) {
  const pattern = NOTION_URL.test(href) ? PAGE_ID : FILE_ID;
  return href.split(/[?#]/, 1)[0].match(pattern)?.[1].toLowerCase();
}

export function compareRelations(property: string, cell: string) {
  const left = readRelations(property);
  const right = readRelations(cell);
  if (!left.length || left.length !== right.length) return 'different';
  let identified = true;
  for (const [i, { title, href }] of left.entries()) {
    const a = relationId(href);
    const b = relationId(right[i].href);
    if (title !== right[i].title || (a && b && a !== b)) return 'different';
    if (!a || !b) identified = false;
  }
  return identified ? 'match' : 'titles-only';
}
