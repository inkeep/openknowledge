import { accessSync, constants, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseCsv } from './csv.ts';

const TRAILING_ID = /\s+[0-9a-f]{32}$/i;
const MD = /\.mdx?$/i;

export function namedSource(stem: string) {
  const match = stem.match(/^(.+) [0-9a-f]{32}_(.+) [0-9a-f]{32}$/i);
  if (!match || match.slice(1).some((part) => part === '.' || part === '..')) return;
  return { database: match[1], source: match[2] };
}

export interface DatabaseInfo {
  csvPath: string;
  stubPath: string | null;
  stubTargetPath: string;
  folderPath: string;
  propertyKeys: Set<string>;
  csv: ReturnType<typeof parseCsv>;
  csvText: string;
  sharedFolder: boolean;
  folderMatch: 'exact' | 'short-id' | 'inferred';
  rowFiles: string[];
  fallbackTitle: string;
}

function rowFolder(
  base: string,
  folders: ReadonlyMap<string, string[]>,
  byParent: ReadonlyMap<string, string[]>,
): Pick<DatabaseInfo, 'folderPath' | 'folderMatch'> {
  if (folders.has(base)) return { folderPath: base, folderMatch: 'exact' };
  const exact = base.replace(TRAILING_ID, '');
  const id = base.match(TRAILING_ID)?.[0].trim();
  const siblings = byParent.get(dirname(base)) ?? [];
  if (id) {
    const suffix = ` ${id.slice(0, 4)}-${id.slice(-4)}`;
    const qualified = siblings.filter(
      (dir) => dir.endsWith(suffix) && `${exact} `.startsWith(`${dir.slice(0, -suffix.length)} `),
    );
    if (qualified.length === 1) return { folderPath: qualified[0], folderMatch: 'short-id' };
  }
  if (folders.has(exact)) return { folderPath: exact, folderMatch: 'exact' };
  const shorter = siblings.filter((dir) => exact.startsWith(`${dir} `));
  return shorter.length === 1
    ? { folderPath: shorter[0], folderMatch: 'inferred' }
    : { folderPath: exact, folderMatch: 'exact' };
}

export function detectDatabases(
  files: readonly string[],
  { readCsv, onUnreadable }: { readCsv: boolean; onUnreadable: (path: string) => void },
) {
  const keepIds = new Set<string>();
  const fileSet = new Set(files);
  const databases: DatabaseInfo[] = [];
  const byDirectory = Map.groupBy(
    files.filter((path) => MD.test(path)),
    (path) => dirname(path),
  );

  const byParent = Map.groupBy(byDirectory.keys(), (folder) => dirname(folder));
  const sources = Map.groupBy(
    byDirectory.keys(),
    (folder) => `${dirname(folder)}_${basename(folder)}`,
  );

  for (const csvPath of files) {
    if (!csvPath.endsWith('_all.csv')) continue;
    const base = csvPath.slice(0, -'_all.csv'.length);
    const stubPath = fileSet.has(`${base}.md`)
      ? `${base}.md`
      : fileSet.has(`${base}.mdx`)
        ? `${base}.mdx`
        : null;

    const candidates = sources.get(base);
    const nestedFolder =
      !byDirectory.has(base) && candidates?.length === 1 ? candidates[0] : undefined;
    const named =
      namedSource(basename(base)) ??
      (nestedFolder && {
        database: basename(dirname(nestedFolder)),
        source: basename(nestedFolder),
      });
    const nested = named && join(dirname(base), named.database, named.source);
    const { folderPath, folderMatch } =
      nested && byDirectory.has(nested)
        ? { folderPath: nested, folderMatch: 'exact' as const }
        : rowFolder(base, byDirectory, byParent);
    if (folderMatch === 'short-id') {
      keepIds.add(csvPath);
      keepIds.add(stubPath ?? `${base}.md`);
    }

    let csvText: string;
    try {
      if (!readCsv) {
        accessSync(csvPath, constants.R_OK);
        continue;
      }
      csvText = readFileSync(csvPath, 'utf8');
    } catch {
      onUnreadable(csvPath);
      continue;
    }
    const csv = parseCsv(csvText);
    const propertyKeys = new Set(csv.header.map((h) => h.trim()).filter((h) => h.length > 0));

    databases.push({
      csvPath,
      stubPath,
      stubTargetPath: `${base}.md`,
      folderPath,
      propertyKeys,
      csvText,
      sharedFolder: false,
      folderMatch,
      csv,
      rowFiles: byDirectory.get(folderPath) ?? [],
      fallbackTitle: named
        ? `${named.database}: ${named.source}`
        : basename(base).replace(TRAILING_ID, ''),
    });
  }

  for (const group of Map.groupBy(databases, (db) => db.folderPath).values()) {
    if (group.length > 1) for (const db of group) db.sharedFolder = true;
  }
  return { databases, keepIds };
}
