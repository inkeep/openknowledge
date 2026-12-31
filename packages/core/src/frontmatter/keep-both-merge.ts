import { isMap, isScalar } from 'yaml';
import { FRONTMATTER_RE } from '../extensions/frontmatter.ts';
import { parseYamlWithUniqueKeys } from './unique-keys.ts';

export interface FrontmatterKeepBothResult {
  readonly fenced: string;
  readonly keptAside: string;
}

interface Entries {
  readonly preamble: string;
  readonly keys: readonly string[];
  readonly segments: ReadonlyMap<string, string>;
}

export function mergeFrontmatterKeepingBoth(
  base: string,
  ours: string,
  theirs: string,
): FrontmatterKeepBothResult {
  if (theirs === base || ours === theirs) return { fenced: ours, keptAside: '' };
  if (ours === base) return { fenced: theirs, keptAside: '' };
  const baseEntries = readEntries(base);
  const ourEntries = readEntries(ours);
  const theirEntries = readEntries(theirs);
  if (baseEntries === null || ourEntries === null || theirEntries === null) {
    return { fenced: ours, keptAside: yamlOf(theirs) };
  }

  const aside: string[] = [];
  const pick = (b: string | undefined, o: string | undefined, t: string | undefined) => {
    for (const spelling of [withLf, withoutTrailingSpace]) {
      if (spelling(t) === spelling(b) || spelling(o) === spelling(t)) return o;
      if (spelling(o) === spelling(b)) return t;
    }
    if (t !== undefined) aside.push(t);
    return o;
  };

  const preamble =
    pick(baseEntries.preamble, ourEntries.preamble, theirEntries.preamble) ?? ourEntries.preamble;
  const merged: string[] = [];
  for (const key of ourEntries.keys) {
    const kept = pick(
      baseEntries.segments.get(key),
      ourEntries.segments.get(key),
      theirEntries.segments.get(key),
    );
    if (kept !== undefined) merged.push(kept);
  }
  for (const key of theirEntries.keys) {
    if (ourEntries.segments.has(key)) continue;
    const kept = theirEntries.segments.get(key);
    const before = baseEntries.segments.get(key);
    if (kept !== undefined && withoutTrailingSpace(kept) !== withoutTrailingSpace(before)) {
      merged.push(kept);
    }
  }

  const yaml = preamble + merged.join('');
  const template = ours === '' ? theirs : ours;
  if (readEntries(withFencesOf(template, yaml)) === null) {
    return { fenced: ours, keptAside: yamlOf(theirs) };
  }
  return {
    fenced: yaml.trim() === '' && ours === '' ? '' : withFencesOf(template, yaml),
    keptAside: aside.join(''),
  };
}

function withLf(text: string | undefined): string | undefined {
  return text?.replaceAll('\r\n', '\n');
}

function withoutTrailingSpace(text: string | undefined): string | undefined {
  return withLf(text)?.trimEnd();
}

function yamlOf(fenced: string): string {
  const match = fenced.match(FRONTMATTER_RE);
  const yaml = match ? (match[1] ?? '') : fenced;
  return yaml === '' || yaml.endsWith('\n') ? yaml : `${yaml}\n`;
}

function readEntries(fenced: string): Entries | null {
  const yaml = yamlOf(fenced);
  if (yaml.trim() === '') return { preamble: yaml, keys: [], segments: new Map() };
  const doc = parseYamlWithUniqueKeys(yaml);
  if (doc.errors.length > 0 || !isMap(doc.contents) || doc.contents.flow) return null;
  try {
    doc.toJS();
  } catch {
    return null;
  }
  const keys: string[] = [];
  const starts: number[] = [];
  for (const pair of doc.contents.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || !pair.key.range) return null;
    const start = pair.key.range[0];
    if (start !== 0 && yaml[start - 1] !== '\n') return null;
    keys.push(pair.key.value);
    starts.push(start);
  }
  const segments = new Map<string, string>();
  keys.forEach((key, index) => {
    segments.set(key, yaml.slice(starts[index], starts[index + 1] ?? yaml.length));
  });
  return { preamble: yaml.slice(0, starts[0] ?? yaml.length), keys, segments };
}

function withFencesOf(template: string, yaml: string): string {
  const match = template.match(FRONTMATTER_RE);
  const open = match ? template.slice(0, template.search(/\n/) + 1) : '---\n';
  const newline = match?.[2] || '\n';
  return `${open}${yaml}---${newline}`;
}
