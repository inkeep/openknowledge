import { statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  findNodeAtLocation,
  type Node as JsoncNode,
  type ParseError,
  parse,
  parseTree,
} from 'jsonc-parser';
import { isObject } from '../utils/is-object.ts';
import {
  appendListLine,
  CONFIG_LEFT_UNCHANGED,
  commaAfter,
  inlineJson,
  lineStartAt,
  nextLineAt,
  removeListItem,
  splice,
  splitBom,
} from './config-text.ts';

export function detectJsonIndent(body: string): string {
  for (const line of body.split('\n')) {
    const trimmed = line.trimStart();
    if (trimmed.length === 0 || trimmed.length === line.length) continue;
    return line.startsWith('\t') ? '\t' : ' '.repeat(line.length - trimmed.length);
  }
  return '  ';
}

export function existingFileMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

type JsonPath = readonly (string | number)[];

function lineIndentAt(text: string, offset: number): string {
  return /^[ \t]*/.exec(text.slice(lineStartAt(text, offset), offset))?.[0] ?? '';
}

function startsItsLine(text: string, offset: number): boolean {
  return lineStartAt(text, offset) + lineIndentAt(text, offset).length === offset;
}

function endOf(node: JsoncNode): number {
  return node.offset + node.length;
}

function linedJson(value: unknown, unit: string, indent: string, eol: string): string {
  return JSON.stringify(value, null, unit).replaceAll('\n', `${eol}${indent}`);
}

const LINE_TRIVIA = /^(?:[ \t]|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n]*)*/;

function insertProperty(body: string, object: JsoncNode, key: string, value: unknown): string {
  const unit = detectJsonIndent(body);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const close = endOf(object) - 1;
  const last = object.children?.at(-1);
  const member = (indent: string) =>
    `${JSON.stringify(key)}: ${linedJson(value, unit, indent, eol)}`;
  const inlineMember = `${JSON.stringify(key)}: ${inlineJson(value)}`;
  const outerIndent = lineIndentAt(body, object.offset);

  if (last === undefined) {
    const interior = body.slice(object.offset + 1, close);
    const indent = `${outerIndent}${unit}`;
    if (interior.includes('\n') && startsItsLine(body, close)) {
      const at = lineStartAt(body, close);
      return splice(body, at, at, `${indent}${member(indent)}${eol}`);
    }
    return interior.trim() === ''
      ? splice(
          body,
          object.offset + 1,
          close,
          `${eol}${indent}${member(indent)}${eol}${outerIndent}`,
        )
      : splice(body, close, close, inlineMember);
  }

  const lastEnd = endOf(last);
  const comma = commaAfter(body, lastEnd);
  const separated = comma === undefined ? lastEnd : comma + 1;
  const trivia = LINE_TRIVIA.exec(body.slice(separated))?.[0] ?? '';
  const lineEnd = separated + trivia.length;
  const insertInline = (lead: string) => {
    const at = separated + trivia.trimEnd().length;
    return splice(body, at, at, comma === undefined ? `,${lead}` : `${lead},`);
  };
  if (!/^\r?\n/.test(body.slice(lineEnd, lineEnd + 2))) return insertInline(` ${inlineMember}`);
  const indent = startsItsLine(body, last.offset)
    ? lineIndentAt(body, last.offset)
    : `${outerIndent}${unit}`;
  if (trivia.trim() === '') return insertInline(`${eol}${indent}${member(indent)}`);
  const at = nextLineAt(body, lineEnd);
  return appendListLine(body, lastEnd, at, `${indent}${member(indent)}`, eol);
}

function withValueAt(container: unknown, path: JsonPath, value: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return value;
  if (Array.isArray(container)) return container.toSpliced(Number(key), 1);
  const { [key]: current, ...others } = isObject(container) ? container : {};
  const next = withValueAt(current, rest, value);
  return next === undefined ? others : { ...others, [key]: next };
}

function checkedEdit(before: string, text: string, path: JsonPath, value?: unknown): string {
  const errors: ParseError[] = [];
  const after: unknown = parse(text, errors, { allowTrailingComma: true });
  const intended = withValueAt(parse(before), path, value);
  if (errors.length > 0 || !isDeepStrictEqual(after, intended)) {
    throw new Error(CONFIG_LEFT_UNCHANGED);
  }
  return text;
}

export function surgicalJsonSet(raw: string, path: readonly string[], value: unknown): string {
  const { bom, body } = splitBom(raw);
  const tree = parseTree(body, [], { allowTrailingComma: true });
  if (tree === undefined) return raw;
  const existing = findNodeAtLocation(tree, [...path]);
  if (existing !== undefined) {
    const start = existing.parent?.offset ?? existing.offset;
    const text = startsItsLine(body, start)
      ? linedJson(
          value,
          detectJsonIndent(body),
          lineIndentAt(body, start),
          body.includes('\r\n') ? '\r\n' : '\n',
        )
      : inlineJson(value);
    const edited = splice(body, existing.offset, endOf(existing), text);
    return `${bom}${checkedEdit(body, edited, path, value)}`;
  }
  let depth = path.length - 1;
  while (depth > 0 && findNodeAtLocation(tree, path.slice(0, depth)) === undefined) depth -= 1;
  const object = depth === 0 ? tree : findNodeAtLocation(tree, path.slice(0, depth));
  const key = path[depth];
  if (object?.type !== 'object' || key === undefined) {
    throw new Error(
      `Cannot add ${path.join('.')}: ${path.slice(0, depth).join('.')} is not an object`,
    );
  }
  const nested = path.slice(depth + 1).reduceRight((inner, name) => ({ [name]: inner }), value);
  return `${bom}${checkedEdit(body, insertProperty(body, object, key, nested), path, value)}`;
}

export function surgicalJsonDelete(
  raw: string,
  path: JsonPath,
): { text: string; changed: boolean } {
  const { bom, body } = splitBom(raw);
  const tree = parseTree(body, [], { allowTrailingComma: true });
  if (tree === undefined) return { text: raw, changed: false };
  const value = findNodeAtLocation(tree, [...path]);
  const item = value?.parent?.type === 'property' ? value.parent : value;
  const list = item?.parent;
  if (item === undefined || list === undefined) return { text: raw, changed: false };
  const siblings = list.children ?? [];
  const previous = siblings[siblings.indexOf(item) - 1];
  const text = removeListItem(
    body,
    { open: list.offset, close: endOf(list) - 1 },
    {
      start: item.offset,
      end: endOf(item),
      previousEnd: previous === undefined ? undefined : endOf(previous),
    },
  );
  return { text: `${bom}${checkedEdit(body, text, path)}`, changed: true };
}
