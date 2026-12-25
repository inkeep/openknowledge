import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLogger } from '@inkeep/openknowledge-server';
import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/runtime-logger';
import type { PageReads } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { refreshHeadPageMeta, writeHeadMirrorRow } from './head-mirror.ts';
import { createStoredHeadStatReader, createUnmirroredPageReader } from './head-mirror-read.ts';
import { REBUILD_WATCH_BYTES } from './rebuild-guard.ts';

const attribution = { actor: 'cloud-user', session: 'seed-session', summary: undefined };

let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;

beforeAll(() => {
  setRuntimeLoggerFactory(getLogger);
});

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({
    db,
    brainId,
    observer: { docKindChanged: refreshHeadPageMeta },
  });
});

afterEach(() => {
  db.close();
});

function seedUpdate(text: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, text);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

async function unmirrored(name: DocumentPath, mdText: string): Promise<void> {
  const created = await registry.createSeeded(name, attribution, seedUpdate(mdText));
  if (!created.ok) throw new Error(`${name} was not created: ${created.reason}`);
}

async function stored(name: DocumentPath, mdText: string): Promise<void> {
  await unmirrored(name, mdText);
  await mirrored(name, 1, mdText);
}

async function mirrored(name: DocumentPath, seq: number, mdText: string): Promise<void> {
  const lineage = registry.lookupForLoad(name);
  if (lineage === undefined) throw new Error(`${name} has no lineage`);
  expect(
    await writeHeadMirrorRow(db, { docId: lineage.id, epoch: lineage.epoch, seq, mdText }),
  ).toBe(true);
}

async function identities(
  names: readonly DocumentPath[],
): Promise<Record<string, { readonly title?: string; readonly icon?: string }>> {
  const stats = await createStoredHeadStatReader({ db, registry })(names);
  return Object.fromEntries(
    [...stats].map(([name, stat]) => [
      name,
      {
        ...(stat.title === undefined ? {} : { title: stat.title }),
        ...(stat.icon === undefined ? {} : { icon: stat.icon }),
      },
    ]),
  );
}

test('a stored page reports the title and icon it declares, and a page or text document that declares none reports none', async () => {
  await stored(
    storedDocumentPath('frontmatter.md'),
    '---\ntitle: "From Frontmatter"\nicon: 🚀\n---\n\n# Heading\n',
  );
  await stored(storedDocumentPath('heading.mdx'), '# From Heading\n\nBody.\n');
  await stored(storedDocumentPath('plain.md'), 'No title here.\n');
  await stored(storedDocumentPath('run.sh'), '# not a heading in a script\n');

  expect(
    await identities([
      storedDocumentPath('frontmatter.md'),
      storedDocumentPath('heading.mdx'),
      storedDocumentPath('plain.md'),
      storedDocumentPath('run.sh'),
    ]),
  ).toEqual({
    'frontmatter.md': { title: 'From Frontmatter', icon: '🚀' },
    'heading.mdx': { title: 'From Heading' },
    'plain.md': {},
    'run.sh': {},
  });
});

test('an edit that changes the heading or drops the icon updates what the page reports', async () => {
  await stored(storedDocumentPath('notes/page.md'), '---\nicon: lucide:book\n---\n\n# First\n');

  await mirrored(storedDocumentPath('notes/page.md'), 2, '# Second\n');

  expect(await identities([storedDocumentPath('notes/page.md')])).toEqual({
    'notes/page.md': { title: 'Second' },
  });
});

test('a page renamed to a text document stops reporting a title, and gains it back when renamed to a page', async () => {
  await stored(storedDocumentPath('guide.md'), '# Guide\n');

  const toText = await registry.rename({
    scope: 'doc',
    from: storedDocumentPath('guide.md'),
    to: storedDocumentPath('guide.txt'),
    attribution,
  });
  if (!toText.ok) throw new Error(`rename failed: ${toText.reason}`);
  expect(await identities([storedDocumentPath('guide.txt')])).toEqual({ 'guide.txt': {} });

  const toPage = await registry.rename({
    scope: 'doc',
    from: storedDocumentPath('guide.txt'),
    to: storedDocumentPath('guide.md'),
    attribution,
  });
  if (!toPage.ok) throw new Error(`rename failed: ${toPage.reason}`);
  expect(await identities([storedDocumentPath('guide.md')])).toEqual({
    'guide.md': { title: 'Guide' },
  });
});

test('a page is read from its stored text copy when one exists by then, and otherwise from its history until the request reaches its limit', async () => {
  const half = 'x'.repeat(REBUILD_WATCH_BYTES / 2);
  const pages = {
    'mirrored.md': '# Mirrored\n',
    'plan.md': '# Café plan\n',
    'run.sh': '# not a heading in a script\n',
    'huge.md': half + half,
    'half.md': half,
    'other-half.md': half,
    'last.md': 'Last.\n',
  };
  for (const [name, mdText] of Object.entries(pages))
    await (name === 'mirrored.md' ? stored : unmirrored)(storedDocumentPath(name), mdText);

  const read = createUnmirroredPageReader({ db, registry });
  const request: PageReads = { historyBytes: 0, pages: new Map() };
  const names = Object.keys(pages).map(storedDocumentPath);
  await read(names.slice(0, 5), request);

  expect(Object.fromEntries(await read(names, request))).toEqual({
    'mirrored.md': { title: 'Mirrored', size: Buffer.byteLength(pages['mirrored.md']) },
    'plan.md': { title: 'Café plan', size: Buffer.byteLength(pages['plan.md']) },
    'run.sh': { title: 'run.sh', size: Buffer.byteLength(pages['run.sh']) },
    'half.md': { title: 'half', size: half.length },
    'last.md': { title: 'last', size: Buffer.byteLength(pages['last.md']) },
  });
});
