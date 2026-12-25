import { isDeepStrictEqual } from 'node:util';
import {
  type Document,
  isCollection,
  isMap,
  isPair,
  isScalar,
  type Pair,
  parseDocument,
  stringify,
  type YAMLMap,
} from 'yaml';
import { isObject } from '../utils/is-object.ts';
import {
  appendListLine,
  CONFIG_LEFT_UNCHANGED,
  dominantEol,
  inlineJson,
  lineStartAt,
  nextLineAt,
  removeListItem,
  splice,
  splitBom,
} from './config-text.ts';

const INDENT = 2;

export function parseYamlConfig(text: string) {
  return parseDocument(text, { merge: true });
}

interface PairSpan {
  readonly start: number;
  readonly keyEnd: number;
  readonly end: number;
}

function rangeOf(node: unknown): readonly [number, number, number] | undefined {
  return isObject(node) && Array.isArray(node.range)
    ? (node.range as [number, number, number])
    : undefined;
}

function pairNamed(map: YAMLMap, name: string): Pair | undefined {
  return map.items.find((item) => isScalar(item.key) && item.key.value === name);
}

function contentEnd(node: unknown): number | undefined {
  if (isCollection(node) && !node.flow) {
    const last = node.items.at(-1);
    const end = isPair(last) ? (contentEnd(last.value) ?? contentEnd(last.key)) : contentEnd(last);
    if (end !== undefined) return end;
  }
  return rangeOf(node)?.[1];
}

function spanOf(text: string, pair: Pair | undefined): PairSpan | undefined {
  const key = rangeOf(pair?.key);
  if (key === undefined) return undefined;
  const [start, keyEnd] = key;
  const valueEnd = contentEnd(pair?.value) ?? keyEnd;
  return { start, keyEnd, end: start + text.slice(start, valueEnd).trimEnd().length };
}

function nodeAt(doc: Document, path: readonly string[]): unknown {
  return path.length === 0 ? doc.contents : doc.getIn(path, true);
}

function pairOf(doc: Document, path: readonly string[]): Pair | undefined {
  const map = nodeAt(doc, path.slice(0, -1));
  const key = path.at(-1);
  return isMap(map) && key !== undefined ? pairNamed(map, key) : undefined;
}

function blockPair(key: string, value: unknown, indent: number, eol: string, comment = ''): string {
  const [first = '', ...rest] = stringify(
    { [key]: value },
    {
      blockQuote: false,
      compat: 'yaml-1.1',
      doubleQuotedMinMultiLineLength: Number.POSITIVE_INFINITY,
      indent: INDENT,
      lineWidth: 0,
      singleQuote: false,
    },
  )
    .trimEnd()
    .split('\n');
  return [comment === '' ? first : `${first} ${comment}`, ...rest]
    .map((line) => `${line === '' ? '' : ' '.repeat(indent)}${line}${eol}`)
    .join('');
}

function spliceFlowValue(text: string, start: number, end: number, value: unknown): string {
  return splice(text, start, end, `${text[start - 1] === ':' ? ' ' : ''}${inlineJson(value)}`);
}

function insertLines(text: string, at: number, lines: string, eol: string): string {
  return at === text.length && text !== '' && !text.endsWith('\n')
    ? `${text}${eol}${lines.slice(0, -eol.length)}`
    : splice(text, at, at, lines);
}

function removeLines(text: string, start: number, end: number): string {
  const from = lineStartAt(text, start);
  const to = nextLineAt(text, end);
  if (to < text.length || text.endsWith('\n')) return splice(text, from, to);
  return text.slice(0, from).replace(/\r?\n$/, '');
}

function containerNote(topLevelKey: string): string {
  return `# ${topLevelKey} added by OpenKnowledge`;
}

function put(text: string, path: readonly string[], value: unknown): string {
  const doc = parseDocument(text);
  const parentPath = path.slice(0, -1);
  const key = path.at(-1);
  const parent = nodeAt(doc, parentPath);
  if (key === undefined) return text;
  const eol = dominantEol(text);

  if (isMap(parent)) {
    const span = spanOf(text, pairNamed(parent, key));
    const first = spanOf(text, parent.items[0]);
    if (parent.flow) {
      const valueStart = rangeOf(pairNamed(parent, key)?.value)?.[0];
      if (span !== undefined) {
        return valueStart === undefined ? text : spliceFlowValue(text, valueStart, span.end, value);
      }
      const member = `${key}: ${inlineJson(value)}`;
      const range = rangeOf(parent);
      const last = spanOf(text, parent.items.at(-1));
      if (range === undefined) return text;
      const [open, end] = range;
      if (last === undefined) return splice(text, open + 1, open + 1, member);
      if (!text.slice(last.end, end - 1).includes('#')) {
        return splice(text, last.end, last.end, `, ${member}`);
      }
      const indent = ' '.repeat(last.start - lineStartAt(text, last.start));
      return appendListLine(text, last.end, lineStartAt(text, end - 1), `${indent}${member}`, eol);
    }
    if (span !== undefined) {
      const lineStart = lineStartAt(text, span.start);
      const lineEnd = nextLineAt(text, span.end);
      const comment = text.slice(span.end, lineEnd).trim();
      const lines = blockPair(key, value, span.start - lineStart, eol, comment);
      const endsFile = lineEnd === text.length && !text.endsWith('\n');
      return splice(text, lineStart, lineEnd, endsFile ? lines.slice(0, -eol.length) : lines);
    }
    if (first === undefined) return text;
    const indent = first.start - lineStartAt(text, first.start);
    const holder = spanOf(text, pairOf(doc, parentPath));
    const at = holder === undefined ? first.start - indent : nextLineAt(text, holder.keyEnd);
    return insertLines(text, at, blockPair(key, value, indent, eol), eol);
  }

  const containerKey = parentPath.at(-1);
  if (containerKey === undefined) return text;
  const outer = nodeAt(doc, parentPath.slice(0, -1));
  if (parent === undefined) {
    if (isMap(outer) && outer.flow) return put(text, parentPath, { [key]: value });
    const first = isMap(outer) ? spanOf(text, outer.items[0]) : undefined;
    const indent = first === undefined ? 0 : first.start - lineStartAt(text, first.start);
    const lines = `${' '.repeat(indent)}${containerKey}:${eol}${blockPair(key, value, indent + INDENT, eol, containerNote(containerKey))}`;
    return insertLines(text, text.length, lines, eol);
  }
  if (!isMap(outer) || !isScalar(parent) || parent.value !== null) return text;
  const container = spanOf(text, pairNamed(outer, containerKey));
  const range = rangeOf(parent);
  if (container === undefined || range === undefined) return text;
  if (outer.flow) return spliceFlowValue(text, range[0], range[1], { [key]: value });
  const emptied = splice(text, range[0], range[1]);
  const indent = container.start - lineStartAt(text, container.start) + INDENT;
  return insertLines(
    emptied,
    nextLineAt(emptied, range[0]),
    blockPair(key, value, indent, eol),
    eol,
  );
}

const BEFORE_COMMENT = /^.*?(?=\s+#|\s*$)/m;

function drop(text: string, path: readonly string[]): string {
  const doc = parseDocument(text);
  const parentPath = path.slice(0, -1);
  const key = path.at(-1);
  const map = nodeAt(doc, parentPath);
  if (key === undefined || !isMap(map)) return text;
  const index = map.items.findIndex((item) => isScalar(item.key) && item.key.value === key);
  const span = spanOf(text, map.items[index]);
  if (span === undefined) return text;
  if (map.flow) {
    const range = rangeOf(map);
    if (range === undefined) return text;
    return removeListItem(
      text,
      { open: range[0], close: range[1] - 1 },
      { ...span, previousEnd: spanOf(text, map.items[index - 1])?.end },
    );
  }
  const containerKey = parentPath.at(-1);
  const container = spanOf(text, pairOf(doc, parentPath));
  if (containerKey === undefined || container === undefined || map.items.length > 1) {
    return removeLines(text, span.start, span.end);
  }
  const added = text
    .slice(span.keyEnd, nextLineAt(text, span.keyEnd))
    .includes(containerNote(containerKey));
  if (added && !text.slice(container.start, span.start).includes('#')) {
    return removeLines(text, container.start, span.end);
  }
  const header = BEFORE_COMMENT.exec(text.slice(container.keyEnd))?.[0].length ?? 0;
  const at = container.keyEnd + header;
  return splice(removeLines(text, span.start, span.end), at, at, ' {}');
}

function reconcile(text: string, path: readonly string[], value: unknown): string {
  const doc = parseYamlConfig(text);
  const node = nodeAt(doc, path);
  if (!isObject(value) || !isMap(node)) return put(text, path, value);
  const current: Record<string, unknown> = node.toJS(doc);
  let edited = text;
  for (const key of new Set([...Object.keys(value), ...Object.keys(current)])) {
    if (isDeepStrictEqual(current[key], value[key])) continue;
    edited =
      value[key] === undefined
        ? drop(edited, [...path, key])
        : reconcile(edited, [...path, key], value[key]);
  }
  return edited;
}

function readServers(text: string, topLevelKey: string) {
  const doc = parseYamlConfig(text);
  if (doc.errors[0] !== undefined) throw doc.errors[0];
  const { [topLevelKey]: servers = {}, ...rest }: Record<string, unknown> = doc.toJS() ?? {};
  return { rest, servers };
}

function editServers(
  raw: string,
  topLevelKey: string,
  edit: (text: string) => string,
  expected: (servers: Record<string, unknown>) => Record<string, unknown>,
): string {
  const { bom, body } = splitBom(raw);
  try {
    const { rest, servers } = readServers(body, topLevelKey);
    const intended = { rest, servers: expected(isObject(servers) ? servers : {}) };
    const text = edit(body);
    if (isDeepStrictEqual(readServers(text, topLevelKey), intended)) return `${bom}${text}`;
  } catch (cause) {
    throw new Error(CONFIG_LEFT_UNCHANGED, { cause });
  }
  throw new Error(CONFIG_LEFT_UNCHANGED);
}

export function setYamlServer(
  raw: string,
  topLevelKey: string,
  serverName: string,
  entry: Record<string, unknown>,
): string {
  return editServers(
    raw,
    topLevelKey,
    (text) => reconcile(text, [topLevelKey, serverName], entry),
    (servers) => ({ ...servers, [serverName]: entry }),
  );
}

export function removeYamlServer(raw: string, topLevelKey: string, serverName: string): string {
  return editServers(
    raw,
    topLevelKey,
    (text) => drop(text, [topLevelKey, serverName]),
    ({ [serverName]: _removed, ...servers }) => servers,
  );
}

export function renameYamlServer(
  raw: string,
  topLevelKey: string,
  from: string,
  to: string,
): string {
  return editServers(
    raw,
    topLevelKey,
    (text) => {
      const servers = nodeAt(parseDocument(text), [topLevelKey]);
      const span = isMap(servers) ? spanOf(text, pairNamed(servers, from)) : undefined;
      return span === undefined ? text : splice(text, span.start, span.keyEnd, to);
    },
    ({ [from]: moved, ...servers }) => ({ ...servers, [to]: moved }),
  );
}
