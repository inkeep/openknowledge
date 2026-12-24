import {
  type Document,
  isMap,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  type Pair,
  type ParsedNode,
  parseDocument,
  type YAMLParseError,
} from 'yaml';

const EXCERPT_WIDTH = 80;

type ParsedPair = Pair<ParsedNode, ParsedNode | null>;

function repeatsKey(node: ParsedNode | ParsedPair | null): boolean {
  if (isPair(node)) return repeatsKey(node.key) || repeatsKey(node.value);
  if (isSeq(node)) return node.items.some(repeatsKey);
  if (!isMap(node)) return false;
  const seen = new Set<unknown>();
  for (const { key } of node.items) {
    if (!isScalar(key) || Number.isNaN(key.value)) continue;
    if (seen.has(key.value)) return true;
    seen.add(key.value);
  }
  return node.items.some(repeatsKey);
}

interface RepeatedKey {
  readonly error: YAMLParseError;
  readonly errorsBefore: number;
}

function firstRepeatedKey(yaml: string): RepeatedKey | undefined {
  const seenBeside = new WeakMap<ParsedNode, Set<unknown>>();
  const repeats: boolean[] = [];
  const reportEveryKey = (first: ParsedNode, key: ParsedNode): boolean => {
    const seen = seenBeside.get(first) ?? new Set(isScalar(first) ? [first.value] : []);
    seenBeside.set(first, seen);
    const comparable = isScalar(key) && !Number.isNaN(key.value);
    repeats.push(comparable && seen.has(key.value));
    if (comparable) seen.add(key.value);
    return true;
  };
  const { errors } = parseDocument(yaml, { prettyErrors: false, uniqueKeys: reportEveryKey });
  let compared = 0;
  for (const [index, error] of errors.entries()) {
    if (error.code !== 'DUPLICATE_KEY') continue;
    if (repeats[compared]) return { error, errorsBefore: index - compared };
    compared += 1;
  }
  return undefined;
}

function excerptAt(yaml: string, lineStarts: readonly number[], line: number, col: number): string {
  let column = col - 1;
  let shown = yaml.slice(lineStarts[line - 1], lineStarts[line]).replace(/(?<![\n\r])[\n\r]+$/, '');
  if (column >= 60 && shown.length > EXCERPT_WIDTH) {
    const cut = Math.min(column - 39, shown.length - (EXCERPT_WIDTH - 1));
    shown = `…${shown.slice(cut)}`;
    column -= cut - 1;
  }
  if (shown.length > EXCERPT_WIDTH) shown = `${shown.slice(0, EXCERPT_WIDTH - 1)}…`;
  if (line > 1 && /^ *$/.test(shown.slice(0, column))) {
    const above = yaml.slice(lineStarts[line - 2], lineStarts[line - 1]);
    shown = `${above.length > EXCERPT_WIDTH ? `${above.slice(0, EXCERPT_WIDTH - 1)}…\n` : above}${shown}`;
  }
  return `${shown}\n${' '.repeat(column)}^\n`;
}

export function parseYamlWithUniqueKeys(yaml: string): Document.Parsed {
  const lineCounter = new LineCounter();
  const doc = parseDocument(yaml, { keepSourceTokens: true, uniqueKeys: false, lineCounter });
  if (doc.errors.length === 0 && !repeatsKey(doc.contents)) return doc;
  const repeated = firstRepeatedKey(yaml);
  if (repeated === undefined) return doc;
  const { error, errorsBefore } = repeated;
  const { line, col } = lineCounter.linePos(error.pos[0]);
  const excerpt = excerptAt(yaml, lineCounter.lineStarts, line, col);
  error.message += ` at line ${line}, column ${col}:\n\n${excerpt}`;
  doc.errors.splice(errorsBefore, 0, error);
  return doc;
}
