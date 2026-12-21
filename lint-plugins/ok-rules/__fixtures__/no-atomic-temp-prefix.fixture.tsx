import { basename } from 'node:path';
import { ATOMIC_TEMP_INFIX as mark, ATOMIC_TEMP_PATH_RE } from '@inkeep/openknowledge-core/server';
import { ATOMIC_TEMP_INFIX as unrelated } from 'node:os';

declare const entry: string;
declare const title: string;
declare const id: string;
const prefix = `${basename(title)}${mark}`;
const alias = prefix;
const literalAlias = '.tmp.';
const literalAsName = 'z.tmp.';
const markerAlias = mark;

entry.startsWith(prefix);
entry.startsWith(`${basename(title)}.tmp.`);
entry['startsWith'](title + mark);
entry?.startsWith(alias as string);
entry.startsWith('state.yml.tmp.');
entry.startsWith(title + literalAlias);
entry.startsWith(literalAsName);
entry.startsWith?.((`${title}${markerAlias}` satisfies string)!);
entry?.['startsWith']?.(title + '.tmp.');

entry.startsWith(title) && entry.search(ATOMIC_TEMP_PATH_RE) === title.length;
entry.startsWith(`${title}${mark}${id}`);
entry.startsWith(title + mark + id);
entry.endsWith(prefix);
entry.startsWith('state.yml.tmp.backup');
entry.startsWith('.tmp.');
entry.startsWith(mark);
entry.startsWith(`${mark}`);
entry.startsWith(title + unrelated);
entry.startsWith('.tmp.keep');
entry.startsWith('entry.startsWith(prefix)');
entry[startsWith](prefix);

function shadowedMarker(mark: string) {
  entry.startsWith(title + mark);
  entry.startsWith(prefix);
}

function shadowedPrefix() {
  const prefix = 'archive.';
  entry.startsWith(prefix);
}

let mutable = prefix;
entry.startsWith(mutable);
const cycle = other;
const other = cycle;
entry.startsWith(cycle);
interface Reader {
  startsWith(prefix: string): boolean;
}

entry.startsWith('cache/.tmp.');
entry.startsWith(`${title}/.tmp.`);
entry.startsWith('' + mark);
entry.startsWith(`${''}.tmp.`);
entry.startsWith(`${title}/` + mark);
entry.startsWith(`${title}/${mark}`);
const tmpExtension = '.tmp';
entry.startsWith('SKILL.md.' + 'tmp.');
entry.startsWith('SKILL.md.tmp' + '.');
entry.startsWith(`${title}${tmpExtension}.`);
entry.startsWith('cache/.t' + 'mp.');
