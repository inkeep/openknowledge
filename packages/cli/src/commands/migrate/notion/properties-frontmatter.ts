import { parseFrontmatterRecord, stripFrontmatter } from '@inkeep/openknowledge-core';
import { fixLinkTargets } from './link-targets.ts';
import { readRelations } from './relations.ts';

const PLAIN = /^[A-Za-z0-9][A-Za-z0-9 ._/-]*$/;
const YAML_TYPED = /^(true|false|null|~)$/i;
const YAML_NUMERIC =
  /^[-+]?(\.\d+|\d+(\.\d*)?([eE][-+]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|\.inf|\.nan)$/i;

function yamlScalar(value: string): string {
  if (YAML_TYPED.test(value) || YAML_NUMERIC.test(value)) return JSON.stringify(value);
  if (PLAIN.test(value)) return value;
  return JSON.stringify(value);
}

function propertyLine(key: string, value: string): string {
  const k = PLAIN.test(key) ? key : JSON.stringify(key);
  const text = value.includes('\n') ? value : value.trimEnd();
  return text === '' ? `${k}:` : `${k}: ${yamlScalar(text)}`;
}

function heading(lines: string[]) {
  const h1 = lines.findIndex((line) => line.trim() !== '');
  if (h1 === -1 || !/^#\s+/.test(lines[h1])) return;
  let start = h1 + 1;
  while (start < lines.length && !lines[start].trim()) start++;
  return { h1, start };
}

type ColumnValues = ReadonlyMap<string, ReadonlySet<string>>;

function readProperty(line: string, names: readonly string[], values: ColumnValues) {
  const text = line.trimStart();
  const fits = names.flatMap((key) => {
    if (!text.startsWith(key)) return [];
    const [, value] = text.slice(key.length).match(/^\s*:\s?(.*)$/) ?? [];
    return value === undefined ? [] : [{ key, value }];
  });
  return fits.find(({ key, value }) => values.get(key)?.has(value.trim())) ?? fits[0];
}

export function propertiesToFrontmatter(
  markdown: string,
  propertyKeys: ReadonlySet<string>,
  header: string[] = [],
  rows: string[][] = [],
  values: ColumnValues = new Map(),
): string {
  const lines = markdown.split(/\r?\n/);
  const title = heading(lines);
  if (!title) return markdown;
  const unused = [...propertyKeys].sort((a, b) => b.length - a.length);
  const props: string[] = [];
  let i = title.start;
  while (i < lines.length) {
    const property = readProperty(lines[i], unused, values);
    if (!property) break;
    const { key, value: first } = property;
    unused.splice(unused.indexOf(key), 1);
    const column = header.findIndex((name) => name.trim() === key);
    let value = [first];
    for (const row of rows) {
      const cell = row[column]?.split(/\r\n?|\n/);
      if (
        cell &&
        cell.length > value.length &&
        cell[0] === first &&
        cell.every((line, j) => j === 0 || lines[i + j] === line)
      )
        value = cell;
    }
    props.push(propertyLine(key, value.join('\n')));
    i += value.length;
  }
  if (props.length === 0) return markdown;

  const bodyAfter = lines.slice(i);
  while (bodyAfter.length > 0 && bodyAfter[0].trim() === '') bodyAfter.shift();

  const parts = ['---', ...props, '---', '', lines[title.h1]];
  if (bodyAfter.length > 0) parts.push('', ...bodyAfter);

  const result = parts.join('\n').replace(/\n+$/, '');
  return markdown.endsWith('\n') ? `${result}\n` : result;
}

export function repairPropertyRelations(
  before: string,
  resolve: (href: string, line: number, kind: 'property') => { href: string; title?: string },
) {
  if (!before.includes(' (') && !before.includes('](')) return before;
  const { frontmatter, body } = stripFrontmatter(before);
  const lines = (frontmatter || body).split('\n');
  function repair(value: string, line: number) {
    return readRelations(value)
      .map(({ title, href }) => `${title} (${resolve(href, line, 'property').href})`)
      .join(', ');
  }
  if (!frontmatter) {
    const title = heading(lines);
    if (!title) return before;
    for (let i = title.start; i < lines.length; i++) {
      const match = lines[i].trimEnd().match(/^([^:]+):\s?(.*)$/);
      if (!match && i !== title.start && lines[i].trim()) continue;
      if (!match) break;
      const updated = repair(match[2], i + 1);
      if (updated) lines[i] = lines[i].replace(match[2], () => updated);
    }
    return lines.join('\n');
  }
  function repairLinks(value: string, line: number) {
    return fixLinkTargets(value, {
      resolve(href) {
        const target = resolve(href, line, 'property');
        return target.href === href ? undefined : { href: target.href, title: target.title };
      },
    });
  }
  for (const [key, value] of Object.entries(parseFrontmatterRecord(before) ?? {})) {
    if (typeof value !== 'string' || !value.includes(')')) continue;
    const plain = `${key}: ${value}`;
    const quoted = propertyLine(key, value);
    const index = lines.findIndex((line) => line.trimEnd() === plain || line.trimEnd() === quoted);
    if (index === -1) continue;
    const updated = repairLinks(repair(value, index + 1) || value, index + 1);
    if (updated === value) continue;
    const line = lines[index];
    lines[index] = line.startsWith(plain)
      ? line.replace(plain, () => `${key}: ${updated}`)
      : line.replace(quoted, () => propertyLine(key, updated));
  }
  return lines.join('\n') + body;
}
