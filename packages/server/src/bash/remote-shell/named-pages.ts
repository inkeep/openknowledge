import { posix } from 'node:path';
import { documentSourceBytes } from '@inkeep/openknowledge-core/cloud-constants';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isSystemDoc } from '../../cc1-broadcast.ts';
import type { StoredHeadVersion } from '../../storage/providers.ts';
import { BRAIN_ROOT, type BrainCommandInput } from '../brain-shell.ts';
import { sameVersion } from '../given-pages.ts';
import { MAX_CLASSIFIED_COMMAND_CHARS, namedPaths } from '../named-operands.ts';
import type { RemoteShellPage } from './contract.ts';

const MAX_SENT_PAGES = 8;
const MAX_SENT_BYTES = 128 * 1024;
const GLOB = /[*?[]/;

function namesIn({ command, cwd }: BrainCommandInput): DocumentPath[] {
  return namedPaths(
    command.slice(0, MAX_CLASSIFIED_COMMAND_CHARS),
    posix.resolve(BRAIN_ROOT, cwd ?? '.'),
  )
    .filter((path) => path.startsWith(`${BRAIN_ROOT}/`) && !GLOB.test(path))
    .map((path) => storedDocumentPath(path.slice(BRAIN_ROOT.length + 1)))
    .filter((name) => !isSystemDoc(name));
}

type NamedPageStore = Pick<BrainCommandInput['store'], 'corpus' | 'ledger'>;

async function textOf(
  { corpus, ledger }: NamedPageStore,
  path: DocumentPath,
  current: StoredHeadVersion | undefined,
  ownWrite: boolean,
): Promise<RemoteShellPage['text']> {
  const mirrored = await corpus.readMirroredHead(path);
  if (mirrored.ok && (!ownWrite || sameVersion(mirrored.version, current)))
    return { content: mirrored.content, version: mirrored.version };
  if (!ownWrite) return undefined;
  const head = await ledger.readStoredHead(path);
  return head.ok && head.version !== undefined
    ? { content: head.content, version: head.version }
    : undefined;
}

export async function pagesNamedBy(
  input: BrainCommandInput,
  writtenRecently: ReadonlySet<DocumentPath>,
  leftToRunner: (error: unknown) => void,
): Promise<RemoteShellPage[]> {
  const { corpus, registry } = input.store;
  const named = namesIn(input).flatMap((path) => {
    const id = registry.idForPath?.(path);
    return id === undefined ? [] : [{ id, path }];
  });
  if (named.length === 0) return [];
  const stats = await corpus
    .statStoredHeads(
      named.map(({ path }) => path),
      named.map(({ id }) => id),
    )
    .catch(leftToRunner);
  const pages: RemoteShellPage[] = [];
  let bytesLeft = MAX_SENT_BYTES;
  for (const { id, path } of named) {
    const found = stats?.get(path);
    if (found === undefined) continue;
    const { size, modifiedAt, version } = found;
    const read =
      size <= bytesLeft
        ? await textOf(input.store, path, version, writtenRecently.has(path)).catch(leftToRunner)
        : undefined;
    const own = read !== undefined && read.version.epoch === version?.epoch ? read : undefined;
    const bytes = own === undefined ? 0 : documentSourceBytes(own.content);
    const text = bytes <= bytesLeft ? own : undefined;
    if (text !== undefined) bytesLeft -= bytes;
    pages.push({
      id,
      path,
      stat: { size, modifiedAt, ...(version === undefined ? {} : { version }) },
      ...(text === undefined ? {} : { text }),
    });
    if (pages.length === MAX_SENT_PAGES) break;
  }
  return pages;
}
