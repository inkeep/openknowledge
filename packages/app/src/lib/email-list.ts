const ENTRY_TOKEN = /"[^"]*"|<([^<>]*)>|[^\s"<>]+/g;
const BRACKETED_ADDRESS = /<[^<>]*>/;
const DRAFT_SEPARATOR = /[\s,;]/;
const LIST_SEPARATOR = new Set([',', ';', '\n']);
const ENTRY_SEPARATOR = /[,;\n]/;
const SETTLED_ENTRIES = /^[\s\S]*@\S*\s+/;

export function hasEmailListSeparator(text: string): boolean {
  return DRAFT_SEPARATOR.test(text) || BRACKETED_ADDRESS.test(text);
}

function listParts(text: string): { readonly parts: string[]; readonly open: boolean } {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angled = false;
  for (const char of text) {
    if (char === '"' && !angled) quoted = !quoted;
    else if (char === '<' && !quoted) angled = true;
    else if (char === '>' && !quoted) angled = false;
    if (!quoted && LIST_SEPARATOR.has(char)) {
      parts.push(current);
      current = '';
      angled = false;
    } else {
      current += char;
    }
  }
  parts.push(current);
  return { parts, open: quoted || angled };
}

interface TypedEntry {
  readonly entry: string;
  readonly source: string;
}

function typedEntriesOf(part: string): TypedEntry[] {
  const tokens = [...part.matchAll(ENTRY_TOKEN)];
  const named = tokens.some(([, address]) => address !== undefined);
  let nameStart = 0;
  return tokens
    .flatMap((token): TypedEntry[] => {
      const [text, address] = token;
      if (address === undefined && named && (text.startsWith('"') || !text.includes('@')))
        return [];
      const end = token.index + text.length;
      const source = address === undefined ? text : part.slice(nameStart, end).trim();
      nameStart = end;
      return [{ entry: address ?? text, source }];
    })
    .flatMap(({ entry, source }) => {
      const pieces = entry.split(ENTRY_SEPARATOR).map((piece) => piece.trim());
      return pieces.map((piece) => ({ entry: piece, source: pieces.length > 1 ? piece : source }));
    })
    .filter(({ entry }) => entry !== '');
}

function entriesOf(part: string): string[] {
  return typedEntriesOf(part).map(({ entry }) => entry);
}

export function splitEmailList(text: string): string[] {
  return listParts(text).parts.flatMap(entriesOf);
}

export function sortTypedEntries<Row extends { readonly key: string }>(
  text: string,
  listed: readonly Row[],
  read: (entry: string) => Row,
  sendable: (row: Row) => boolean,
): { readonly added: readonly Row[]; readonly refused: readonly Row[]; readonly left: string } {
  const known = new Set(listed.map((row) => row.key));
  const added: Row[] = [];
  const refused: Row[] = [];
  const left = listParts(text).parts.map((part) =>
    typedEntriesOf(part)
      .filter(({ entry }) => {
        const row = read(entry);
        if (known.has(row.key)) return false;
        known.add(row.key);
        const sends = sendable(row);
        (sends ? added : refused).push(row);
        return !sends;
      })
      .map(({ source }) => source)
      .join(' '),
  );
  return { added, refused, left: left.filter((part) => part !== '').join(', ') };
}

export function separateEmailDraft(text: string): {
  readonly complete: readonly string[];
  readonly draft: string;
} {
  const { parts } = listParts(text);
  const segment = parts.pop() ?? '';
  const settled = SETTLED_ENTRIES.exec(segment)?.[0] ?? '';
  const head = listParts(settled).open ? '' : settled;
  return {
    complete: [...parts, head].flatMap(entriesOf),
    draft: segment.slice(head.length).trimStart(),
  };
}
