import {
  Document,
  isCollection,
  isMap,
  isNode,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  parseDocument,
  Scalar,
  type ToStringOptions,
  visit,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';
import { type FrontmatterMap, FrontmatterMapSchema, FrontmatterPatchSchema } from './schema.ts';
import { parseYamlWithUniqueKeys } from './unique-keys.ts';

const STRINGIFY_OPTIONS: ToStringOptions = {
  defaultKeyType: 'PLAIN',
  defaultStringType: 'PLAIN',
  doubleQuotedMinMultiLineLength: Number.POSITIVE_INFINITY,
  lineWidth: 0,
};

function writtenPadding(doc: Document, opener: '[' | '{'): boolean | undefined {
  let padding: boolean | undefined;
  visit(doc, {
    Collection(_, node) {
      const token = node.srcToken;
      if (token?.type !== 'flow-collection' || token.start.source !== opener) return;
      const first = token.items[0];
      if (first === undefined) return;
      const lead = first.start[0]?.type;
      if (lead !== undefined && lead !== 'space') return;
      padding = lead === 'space';
      return visit.BREAK;
    },
  });
  return padding;
}

export function stringifyFrontmatterDocument(doc: Document): string {
  return doc.toString({
    ...STRINGIFY_OPTIONS,
    flowCollectionPadding: writtenPadding(doc, '[') ?? writtenPadding(doc, '{') ?? false,
  });
}

export type ParsedFrontmatter =
  | { doc: Document; map: FrontmatterMap; parseError?: never }
  | { doc: Document; map: null; parseError: string };

export function parseFrontmatterYaml(yaml: string): ParsedFrontmatter {
  if (yaml.trim() === '') {
    return { doc: new Document({}), map: {} };
  }
  let doc: Document;
  try {
    doc = parseYamlWithUniqueKeys(yaml);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { doc: new Document({}), map: null, parseError: `parse threw: ${msg}` };
  }
  if (doc.errors.length > 0) {
    return { doc, map: null, parseError: doc.errors[0]?.message ?? 'yaml parse errors' };
  }
  let json: unknown;
  try {
    json = doc.toJS();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { doc, map: null, parseError: `toJS threw: ${msg}` };
  }
  if (json == null || typeof json !== 'object' || Array.isArray(json)) {
    return { doc, map: null, parseError: 'top-level value is not a mapping' };
  }
  const result = FrontmatterMapSchema.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue && Array.isArray(issue.path) ? issue.path.join('.') : '';
    const reason = issue?.message ?? 'unknown';
    return {
      doc,
      map: null,
      parseError: path
        ? `value at "${path}" failed schema: ${reason}`
        : `schema validation failed: ${reason}`,
    };
  }
  return { doc, map: result.data };
}

export function serializeFrontmatterMap(map: FrontmatterMap): string {
  if (Object.keys(map).length === 0) return '';
  const doc = new Document(map);
  return stringifyFrontmatterDocument(doc);
}

export function applyPatchToDocument(doc: Document, patch: Record<string, unknown>): string {
  const result = FrontmatterPatchSchema.safeParse(patch);
  if (!result.success) {
    throw new Error(`Invalid frontmatter patch: ${result.error.message}`);
  }
  for (const [key, value] of Object.entries(result.data)) {
    if (value === null) {
      doc.delete(key);
      continue;
    }
    doc.set(key, buildValueNode(doc, doc.get(key, true), value));
  }
  return stringifyFrontmatterDocument(doc);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keepStyle(node: YAMLSeq | YAMLMap, existing: YAMLSeq | YAMLMap): void {
  if (existing.flow !== undefined) node.flow = existing.flow;
  if (existing.srcToken !== undefined) node.srcToken = existing.srcToken;
}

function holdsAlias(node: YAMLSeq): boolean {
  let found = false;
  visit(node, {
    Alias() {
      found = true;
      return visit.BREAK;
    },
  });
  return found;
}

function keepUnchangedItems(doc: Document, node: YAMLSeq, existing: YAMLSeq): void {
  node.comment = existing.comment;
  if (holdsAlias(existing)) return;
  const read = (item: unknown) => {
    const items = [isNode(item) ? item.toJS(doc) : item];
    return JSON.stringify(FrontmatterMapSchema.safeParse({ items }).data);
  };
  const written = Map.groupBy(existing.items, read);
  const wanted = Map.groupBy(node.items, read);
  for (const [value, items] of written)
    if (items.length > (wanted.get(value)?.length ?? 0)) written.delete(value);
  node.items = node.items.map((item) => written.get(read(item))?.shift() ?? item);
  if (node.items[0] === existing.items[0]) node.commentBefore = existing.commentBefore;
}

function readsBackUnderTag(existing: Scalar, data: unknown): boolean {
  const written = existing.clone() as Scalar;
  written.value = data;
  const read = parseDocument(new Document(written).toString());
  return read.errors.length === 0 && read.toJS() === data;
}

const NO_TEXT_IN_YAML_1_1 = /^(?:y|yes|n|no|on|off|[-+]?\d[\d_]*(?::[0-5]?\d)+)$/i;

function quoteForOlderReaders(written: Node): void {
  visit(written, {
    Scalar(key, node) {
      if (key === 'key' || typeof node.value !== 'string') return;
      const isPlain = node.type === undefined || node.type === Scalar.PLAIN;
      if (isPlain && NO_TEXT_IN_YAML_1_1.test(node.value)) node.type = Scalar.QUOTE_DOUBLE;
    },
  });
}

export function createValueNode(doc: Document, data: unknown): Node {
  const node = doc.createNode(data);
  quoteForOlderReaders(node);
  return node;
}

function notesBeside(existing: unknown): string | undefined {
  const noted = isSeq(existing) ? [...existing.items, existing] : [existing];
  const notes = noted.flatMap((node) => {
    const isBeside = isScalar(node) || (isCollection(node) && node.flow === true);
    return isBeside && node.comment ? [node.comment] : [];
  });
  return notes.length > 0 ? notes.join(',') : undefined;
}

export function buildValueNode(doc: Document, existing: unknown, data: unknown): unknown {
  if (Array.isArray(data)) {
    const node = createValueNode(doc, data) as YAMLSeq;
    if (isSeq(existing)) {
      keepStyle(node, existing);
      keepUnchangedItems(doc, node, existing);
    } else if (isScalar(node.items[0])) node.items[0].comment = notesBeside(existing);
    return node;
  }
  if (isPlainObject(data)) {
    const node = createValueNode(doc, data) as YAMLMap;
    if (isMap(existing)) keepStyle(node, existing);
    return node;
  }
  if (isScalar(existing) && existing.value !== data) delete existing.source;
  if (isScalar(existing) && existing.tag !== undefined && !readsBackUnderTag(existing, data)) {
    delete existing.tag;
  }
  if (isScalar(existing) && typeof data === 'string' && data.includes(':\n')) {
    // UPSTREAM(yaml@2.9.1): a plain text is written without quotes although one of its lines ends in a colon
    if (existing.type === Scalar.PLAIN) existing.type = Scalar.QUOTE_DOUBLE;
  }
  if (isScalar(existing) && existing.value === data) return data;
  const written = isScalar(existing) ? (existing.clone() as Scalar) : new Scalar(data);
  written.value = data;
  written.comment = notesBeside(existing);
  quoteForOlderReaders(written);
  return written;
}

export function withFences(yamlBody: string): string {
  if (yamlBody === '') return '';
  const trimmed = yamlBody.endsWith('\n') ? yamlBody.slice(0, -1) : yamlBody;
  return `---\n${trimmed}\n---\n`;
}

export function getDocumentKeys(doc: Document): string[] {
  const contents = doc.contents;
  if (contents == null || typeof contents !== 'object' || !('items' in contents)) {
    return [];
  }
  const items = (contents as { items: Pair[] }).items;
  return items
    .map((pair) => {
      const key = pair.key as { value?: unknown } | string | undefined;
      if (typeof key === 'string') return key;
      if (key && typeof key === 'object' && 'value' in key && typeof key.value === 'string') {
        return key.value;
      }
      return null;
    })
    .filter((k): k is string => k !== null);
}
