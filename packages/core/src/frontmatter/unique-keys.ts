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
  type Scalar,
  type ScalarTag,
  type Tags,
  visit,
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
  const lineCounter = new LineCounter();
  const { errors } = parseDocument(yaml, {
    prettyErrors: false,
    uniqueKeys: reportEveryKey,
    customTags: numbersAsWritten,
    lineCounter,
  });
  let compared = 0;
  for (const [index, error] of errors.entries()) {
    if (error.code !== 'DUPLICATE_KEY') continue;
    if (repeats[compared]) {
      namePlace(error, yaml, lineCounter);
      return { error, errorsBefore: index - compared };
    }
    compared += 1;
  }
  return undefined;
}

function namePlace(error: YAMLParseError, yaml: string, lineCounter: LineCounter): void {
  const { lineStarts } = lineCounter;
  const { line, col } = lineCounter.linePos(error.pos[0]);
  const end = lineCounter.linePos(error.pos[1]);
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
  error.message += ` at line ${line}, column ${col}`;
  if (!/[^ ]/.test(shown)) return;
  const marked = end.line === line ? Math.min(end.col - col, EXCERPT_WIDTH - column) : 1;
  error.message += `:\n\n${shown}\n${' '.repeat(column)}${'^'.repeat(Math.max(1, marked))}\n`;
}

const INTEGER = 'tag:yaml.org,2002:int';
const FLOAT = 'tag:yaml.org,2002:float';
const TEXT = 'tag:yaml.org,2002:str';

export interface PropertyReading {
  fromPanel?: boolean;
}

const WHOLE_NUMBER = /^[-+]?\d+$/;
const ZERO_IN_FRONT = /^[-+]?0\d+$/;

function losesDigits(source: string): boolean {
  return WHOLE_NUMBER.test(source) && !Number.isSafeInteger(+source);
}

function untouchedNumber({ type, source, value }: Scalar): string | undefined {
  if (type !== 'PLAIN' || !source) return undefined;
  const asText = WHOLE_NUMBER.test(source) && value === source;
  return asText || Object.is(Number(source), value) ? source : undefined;
}

function spelledAsWritten(tag: ScalarTag): ScalarTag {
  const { resolve, stringify } = tag;
  return {
    ...tag,
    resolve: (source, onError, options) =>
      tag.tag === INTEGER && losesDigits(source) ? source : resolve(source, onError, options),
    stringify(item, ...rest) {
      const untouched = untouchedNumber(item);
      if (untouched !== undefined) return untouched;
      const { value } = item;
      const written = stringify?.(item, ...rest) ?? String(value);
      return typeof value === 'number' && losesDigits(written) ? value.toExponential() : written;
    },
  };
}

function numbersAsWritten(tags: Tags): Tags {
  return tags.map((tag) =>
    typeof tag !== 'string' && !tag.collection && [INTEGER, FLOAT, TEXT].includes(tag.tag)
      ? spelledAsWritten(tag)
      : tag,
  );
}

function readZerosInFront(doc: Document): void {
  visit(doc, {
    Scalar(at, node) {
      const { source, tag } = node;
      if (at !== 'key' && !tag && source && ZERO_IN_FRONT.test(source)) node.value = source;
    },
  });
}

export function parseYaml(yaml: string, { fromPanel }: PropertyReading = {}): Document.Parsed {
  const lineCounter = new LineCounter();
  const doc = parseDocument(yaml, {
    keepSourceTokens: true,
    uniqueKeys: false,
    prettyErrors: false,
    customTags: numbersAsWritten,
    lineCounter,
  });
  const [shownError] = doc.errors;
  if (shownError) namePlace(shownError, yaml, lineCounter);
  if (fromPanel) readZerosInFront(doc);
  return doc;
}

export function parseYamlWithUniqueKeys(yaml: string): Document.Parsed {
  const doc = parseYaml(yaml);
  if (doc.errors.length === 0 && !repeatsKey(doc.contents)) return doc;
  const repeated = firstRepeatedKey(yaml);
  if (repeated !== undefined) doc.errors.splice(repeated.errorsBefore, 0, repeated.error);
  return doc;
}
