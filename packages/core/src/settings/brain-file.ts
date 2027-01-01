import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  type Document,
  isAlias,
  isMap,
  isPair,
  isScalar,
  LineCounter,
  type Pair,
  parseDocument,
  type Scalar,
  visit,
} from 'yaml';
import { boundedErrnoCode } from '../util/cause-code.ts';
import { brainSettingsFilePath, inspectBrainSettingsPath } from './brain-settings-path.ts';
import type { SettingsSource, StoredSettings, UnreadableStoredSettings } from './service.ts';
import type { UnreadableSettings } from './wire.ts';

export interface SettingsFileDescription {
  readonly path: string;
  readonly describedAs: string;
}

const BRAIN_SETTINGS_FILE = 'brain settings file';

type Place = { readonly line: number; readonly column: number } | undefined;

function unreadable(
  file: SettingsFileDescription,
  problem: string,
  place: Place,
  code?: string,
): UnreadableStoredSettings {
  const at = place === undefined ? '' : ` at line ${place.line}, column ${place.column}`;
  const found: UnreadableSettings = {
    message: `The ${file.describedAs} ${file.path} ${problem}${at}`,
    file: file.path,
    ...(place ?? { line: null, column: null }),
  };
  return { kind: 'unreadable', unreadable: found, ...(code === undefined ? {} : { code }) };
}

function isGroup(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface GroupPlace {
  readonly path: string;
  readonly offset: number | undefined;
}

interface BlockingAlias {
  readonly problem: string;
  readonly offset: number | undefined;
}

type Found = (
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'missing' | 'misplaced' }
  | ({ readonly kind: 'malformed-group' } & GroupPlace)
) & { readonly blockingAlias?: BlockingAlias | undefined };

interface SharedNode {
  readonly target: unknown;
  readonly targetAncestors: readonly unknown[];
  readonly alias: unknown;
  readonly aliasAncestors: readonly unknown[];
  readonly offset: number | undefined;
}

function sharedNodes(document: Document.Parsed): readonly SharedNode[] {
  const anchored = new Map<string, { node: unknown; ancestors: readonly unknown[] }>();
  const shared: SharedNode[] = [];
  const anchor = (
    _key: unknown,
    node: { readonly anchor?: string | undefined },
    ancestors: readonly unknown[],
  ) => {
    if (node.anchor !== undefined) anchored.set(node.anchor, { node, ancestors });
  };
  visit(document, {
    Map: anchor,
    Seq: anchor,
    Scalar: anchor,
    Alias(role, alias, ancestors) {
      const target = anchored.get(alias.source);
      if (target === undefined) return;
      const holder = ancestors.at(-1);
      shared.push({
        target: target.node,
        targetAncestors: target.ancestors,
        alias,
        aliasAncestors: ancestors,
        offset:
          role === 'value' && isPair(holder) && isScalar(holder.key)
            ? holder.key.range?.[0]
            : alias.range?.[0],
      });
    },
  });
  return shared;
}

interface PathStep {
  readonly written: unknown;
  readonly aliasedGroup?: GroupPlace | undefined;
}

function blockingAlias(
  shared: readonly SharedNode[],
  path: readonly PathStep[],
  replaced: readonly unknown[],
): BlockingAlias | undefined {
  const toChangedValue = ({ offset }: SharedNode): BlockingAlias => ({
    problem:
      'has an alias to a value that a settings change would alter; write that value out in full in place of the alias',
    offset,
  });
  const within = (node: unknown, ancestors: readonly unknown[]) =>
    replaced.some((each) => each === node || ancestors.includes(each));
  const outside = shared.filter((each) => !within(each.alias, each.aliasAncestors));
  for (const step of path) {
    const naming = outside.find((each) => each.target === step.written);
    if (naming !== undefined) return toChangedValue(naming);
    if (step.aliasedGroup !== undefined)
      return {
        problem: `has an alias that a settings change cannot write through; write the settings out in full where the "${step.aliasedGroup.path}" settings group belongs`,
        offset: step.aliasedGroup.offset,
      };
  }
  const inside = outside.find((each) => within(each.target, each.targetAncestors));
  return inside && toChangedValue(inside);
}

function pairNamed(node: unknown, key: string): Pair<Scalar> | undefined {
  return isMap(node)
    ? node.items.find((item): item is Pair<Scalar> => isScalar(item.key) && item.key.value === key)
    : undefined;
}

function storedAt(
  document: Document.Parsed,
  root: Readonly<Record<string, unknown>>,
  sectionPath: readonly string[],
  name: string,
  shared: readonly SharedNode[],
): Found {
  const segments = [...sectionPath, ...name.split('.')];
  let absent: 'missing' | 'misplaced' = 'missing';
  let node: unknown = document.contents;
  let value: unknown = root;
  const path: PathStep[] = [{ written: document.contents }];
  const replaced: unknown[] = [];
  const settled = (found: Found): Found => ({
    ...found,
    blockingAlias: blockingAlias(shared, path, replaced),
  });
  for (const [index, segment] of segments.entries()) {
    if (!isGroup(value)) return settled({ kind: absent });
    if (index === sectionPath.length) {
      if (Object.hasOwn(value, name)) absent = 'misplaced';
      const literal = name.includes('.') ? pairNamed(node, name) : undefined;
      if (literal !== undefined) replaced.push(literal);
    }
    if (!Object.hasOwn(value, segment)) return settled({ kind: absent });
    value = value[segment];
    const pair = pairNamed(node, segment);
    const written = pair?.value;
    if (index === segments.length - 1) {
      path.push({ written });
      if (pair !== undefined) replaced.push(pair);
      return settled({ kind: 'value', value });
    }
    const held = isAlias(written) ? written.resolve(document) : written;
    if (pair !== undefined && written != null) {
      const place = { path: segments.slice(0, index + 1).join('.'), offset: pair.key.range?.[0] };
      if (!isMap(held)) {
        path.push({ written });
        if (isScalar(written) && written.value === null && written.source === '')
          return settled({ kind: absent });
        return settled({ kind: 'malformed-group', ...place });
      }
      path.push({ written, aliasedGroup: isAlias(written) ? place : undefined });
    }
    node = held ?? null;
  }
  return { kind: absent };
}

function storedSettingsInFileText(
  text: string | undefined,
  names: readonly string[],
  file: SettingsFileDescription,
  sectionPath: readonly string[] = [],
): Omit<SettingsFileRead, 'text'> {
  if (text === undefined) return { stored: { kind: 'stored', values: {} } };
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { lineCounter });
  const [error] = document.errors;
  if (error !== undefined) {
    const at = error.linePos?.[0];
    return {
      stored: unreadable(
        file,
        'is not valid YAML',
        at === undefined ? undefined : { line: at.line, column: at.col },
      ),
    };
  }
  let root: unknown;
  try {
    root = document.toJSON();
  } catch {
    return {
      stored: unreadable(file, 'has YAML that cannot be turned into plain values', undefined),
    };
  }
  if (root === null || root === undefined) return { stored: { kind: 'stored', values: {} } };
  if (!isGroup(root)) {
    const start = document.contents?.range[0];
    const at = start === undefined ? undefined : lineCounter.linePos(start);
    return {
      stored: unreadable(
        file,
        'does not hold a mapping of settings',
        at === undefined ? undefined : { line: at.line, column: at.col },
      ),
    };
  }
  const values: Record<string, unknown> = {};
  const misplaced: string[] = [];
  const unusable: string[] = [];
  const blocked: Record<string, UnreadableSettings> = {};
  let changeRefusal: UnreadableStoredSettings | undefined;
  const placeOf = (offset: number | undefined): Place => {
    if (offset === undefined) return undefined;
    const at = lineCounter.linePos(offset);
    return { line: at.line, column: at.col };
  };
  const shared = sharedNodes(document);
  for (const name of names) {
    const found = storedAt(document, root, sectionPath, name, shared);
    const blocker =
      found.blockingAlias ??
      (found.kind === 'malformed-group'
        ? {
            problem: `has a value where the "${found.path}" settings group belongs`,
            offset: found.offset,
          }
        : undefined);
    if (blocker !== undefined) {
      const refusal = unreadable(file, blocker.problem, placeOf(blocker.offset));
      blocked[name] = refusal.unreadable;
      changeRefusal ??= refusal;
    }
    if (found.kind === 'value') values[name] = found.value;
    else if (found.kind === 'malformed-group') unusable.push(name);
    else if (found.kind === 'misplaced') misplaced.push(name);
  }
  return {
    stored: {
      kind: 'stored',
      values,
      ...(misplaced.length === 0 ? {} : { misplaced }),
      ...(changeRefusal === undefined ? {} : { changeBlocked: blocked }),
      ...(unusable.length === 0 ? {} : { unusable }),
    },
    changeRefusal,
  };
}

export function storedSettingsFromText(
  text: string | undefined,
  names: readonly string[],
  file: string,
): StoredSettings {
  return storedSettingsInFileText(text, names, { path: file, describedAs: BRAIN_SETTINGS_FILE })
    .stored;
}

export interface SettingsFileRead {
  readonly stored: StoredSettings;
  readonly text: string | undefined;
  readonly changeRefusal?: UnreadableStoredSettings;
}

export interface SettingsFile extends SettingsSource {
  readonly path: string;
  parse(
    text: string | undefined,
    names: readonly string[],
    sectionPath?: readonly string[],
  ): StoredSettings;
  read(names: readonly string[], sectionPath?: readonly string[]): Promise<SettingsFileRead>;
  load(names: readonly string[], sectionPath?: readonly string[]): Promise<StoredSettings>;
  sectionRemovalRefusal(
    text: string,
    parentPath: readonly string[],
    select: (key: string) => boolean,
  ): UnreadableStoredSettings | undefined;
}

function refuseSharedSectionRemoval(
  text: string,
  file: SettingsFileDescription,
  parentPath: readonly string[],
  select: (key: string) => boolean,
): UnreadableStoredSettings | undefined {
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { lineCounter });
  let node: unknown = document.contents;
  let parentPair: Pair<Scalar> | undefined;
  const path: PathStep[] = [{ written: document.contents }];
  for (const [index, segment] of parentPath.entries()) {
    const pair = pairNamed(node, segment);
    if (pair === undefined) return undefined;
    parentPair = pair;
    const written = pair.value;
    const held = isAlias(written) ? written.resolve(document) : written;
    if (!isMap(held)) return undefined;
    const place = { path: parentPath.slice(0, index + 1).join('.'), offset: pair.key.range?.[0] };
    path.push({ written, aliasedGroup: isAlias(written) ? place : undefined });
    node = held;
  }
  if (!isMap(node)) return undefined;
  const replaced: unknown[] = [];
  for (const pair of node.items) {
    if (isScalar(pair.key) && typeof pair.key.value === 'string' && select(pair.key.value))
      replaced.push(pair);
  }
  if (replaced.length === 0) return undefined;
  const emptiesParent = replaced.length === node.items.length;
  if (emptiesParent && parentPair !== undefined) replaced.push(parentPair);
  const blocker = blockingAlias(sharedNodes(document), path, replaced);
  if (blocker === undefined) return undefined;
  const place = blocker.offset === undefined ? undefined : lineCounter.linePos(blocker.offset);
  return unreadable(
    file,
    blocker.problem,
    place === undefined ? undefined : { line: place.line, column: place.col },
  );
}

export type BrainSettingsFile = SettingsFile;

function fileThatCannotBeRead(file: SettingsFileDescription, error: unknown): SettingsFileRead {
  const code = boundedErrnoCode(error);
  if (code === 'ENOENT') return { stored: { kind: 'stored', values: {} }, text: undefined };
  return {
    stored: unreadable(
      file,
      `cannot be read${code === undefined ? '' : ` (${code})`}`,
      undefined,
      code,
    ),
    text: undefined,
  };
}

async function readSettingsFile(
  file: SettingsFileDescription,
  names: readonly string[],
  sectionPath?: readonly string[],
): Promise<SettingsFileRead> {
  let text: string;
  try {
    text = await readFile(file.path, 'utf8');
  } catch (error) {
    return fileThatCannotBeRead(file, error);
  }
  return { ...storedSettingsInFileText(text, names, file, sectionPath), text };
}

export function readSettingsFileSync(
  file: SettingsFileDescription,
  names: readonly string[],
): StoredSettings {
  let text: string;
  try {
    text = readFileSync(file.path, 'utf8');
  } catch (error) {
    return fileThatCannotBeRead(file, error).stored;
  }
  return storedSettingsInFileText(text, names, file).stored;
}

export function settingsFile(file: SettingsFileDescription): SettingsFile {
  return {
    path: file.path,
    parse: (text, names, sectionPath) =>
      storedSettingsInFileText(text, names, file, sectionPath).stored,
    read: (names, sectionPath) => readSettingsFile(file, names, sectionPath),
    load: async (names, sectionPath) => (await readSettingsFile(file, names, sectionPath)).stored,
    sectionRemovalRefusal: (text, parentPath, select) =>
      refuseSharedSectionRemoval(text, file, parentPath, select),
  };
}

export function brainSettingsFile(folder: string): BrainSettingsFile {
  const path = brainSettingsFilePath(folder);
  const file = { path, describedAs: BRAIN_SETTINGS_FILE };
  const read = async (
    names: readonly string[],
    sectionPath?: readonly string[],
  ): Promise<SettingsFileRead> => {
    const state = inspectBrainSettingsPath(path);
    if (typeof state !== 'string') return { stored: state, text: undefined };
    if (state === 'missing') return { stored: { kind: 'stored', values: {} }, text: undefined };
    return readSettingsFile(file, names, sectionPath);
  };
  return {
    ...settingsFile(file),
    read,
    load: async (names, sectionPath) => (await read(names, sectionPath)).stored,
  };
}
