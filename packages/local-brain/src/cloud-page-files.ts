import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { BrainDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import type { PageText } from './cloud-database.ts';
import { passesLink } from './cloud-scan.ts';
import type { PageFileObservation, PageFileOnDisk } from './cloud-waiting.ts';
import { READ_WITHOUT_WAITING } from './document-class.ts';

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

async function namesIn(
  listings: Map<string, Promise<ReadonlySet<string>>>,
  dir: string,
): Promise<ReadonlySet<string>> {
  let names = listings.get(dir);
  if (names === undefined) {
    names = readdir(dir).then((entries) => new Set(entries.map((name) => name.normalize('NFC'))));
    listings.set(dir, names);
  }
  return names;
}

async function onDiskAt(
  folder: string,
  relPath: string,
  source: string,
  listings: Map<string, Promise<ReadonlySet<string>>>,
): Promise<
  | Exclude<PageFileOnDisk, { kind: 'file' }>
  | { kind: 'file'; content: 'same' | 'different' | 'not-utf8'; bytes: Uint8Array }
> {
  const path = join(folder, relPath);
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    const slash = relPath.lastIndexOf('/');
    if (slash > 0 && (await passesLink(folder, relPath.slice(0, slash))))
      return { kind: 'symlink' };
    stat = await lstat(path);
  } catch (error) {
    const code = errorCode(error);
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'unavailable' };
  }
  if (stat.isSymbolicLink()) return { kind: 'symlink' };
  if (!stat.isFile()) return { kind: 'other' };
  let bytes: Uint8Array;
  try {
    if (!(await namesIn(listings, dirname(path))).has(basename(path).normalize('NFC')))
      return { kind: 'misspelled' };
    await using file = await open(path, READ_WITHOUT_WAITING);
    if (!(await file.stat()).isFile()) return { kind: 'other' };
    bytes = new Uint8Array(await file.readFile());
  } catch {
    return { kind: 'unreadable' };
  }
  let text: string | null;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = null;
  }
  return {
    kind: 'file',
    content: text === null ? 'not-utf8' : text === source ? 'same' : 'different',
    bytes,
  };
}

export function pageFileReader(folder: string, mapped: ReadonlyMap<string, string>) {
  const listings = new Map<string, Promise<ReadonlySet<string>>>();
  return async ({ document: doc, source }: PageText) => {
    const mappedPath = mapped.get(doc.docId);
    const atMapping =
      mappedPath !== undefined && mappedPath.normalize('NFC') === doc.path.normalize('NFC');
    const path = atMapping ? mappedPath : doc.path;
    const file = await onDiskAt(folder, path, source, listings);
    const observation: PageFileObservation = {
      docId: doc.docId,
      path,
      mapped: atMapping,
      onDisk: file.kind === 'file' ? { kind: 'file', content: file.content } : file,
    };
    return { observation, bytes: file.kind === 'file' ? file.bytes : undefined };
  };
}

export async function syncedBase(
  db: BrainDb,
  workspaceId: string | null,
  file: PageFileObservation,
  bytes: Uint8Array | undefined,
) {
  if (
    !file.mapped ||
    workspaceId === null ||
    file.onDisk.kind !== 'file' ||
    file.onDisk.content === 'same' ||
    !bytes
  )
    return;
  const { rows } = await db.query<{ base_bytes: Uint8Array }>(
    'SELECT base_bytes FROM base_content WHERE workspace_id = ? AND doc_id = ?',
    [workspaceId, file.docId],
  );
  const base = rows[0]?.base_bytes;
  return base !== undefined && Buffer.from(base).equals(bytes) ? bytes : undefined;
}

export async function fileMayBeAt(folder: string, relPath: string): Promise<boolean> {
  try {
    return (await lstat(join(folder, relPath))).isFile();
  } catch (error) {
    const code = errorCode(error);
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}
