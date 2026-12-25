import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, relative, sep } from 'node:path';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { UpdateAppender } from '@inkeep/openknowledge-sqlite-storage/persistence/append';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { LocalProjector } from './projector.ts';

const drive = vi.hoisted((): { top: string | undefined } => ({ top: undefined }));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedMkdir: async (...args: Parameters<typeof server.tracedMkdir>) => {
      if (args[0] === drive.top)
        throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${args[0]}'`), {
          code: 'EPERM',
        });
      return server.tracedMkdir(...args);
    },
  };
});

afterEach(() => {
  drive.top = undefined;
});

function temporaryFolder(): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-projector-drive-top-')));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

async function saveNote(served: string, inFolders: readonly string[]) {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  const [brain, binding, epoch] = [randomUUID(), randomUUID(), randomUUID()];
  const doc = parseDocId(randomUUID());
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Drive']);
    tx.query(
      `INSERT INTO local_projection_bindings
      (binding_id, brain_id, generation, binding_epoch, state, root_path)
      VALUES (?, ?, ?, 1, 'active', ?)`,
      [binding, brain, randomUUID(), served],
    );
    let parent: string | null = null;
    for (const name of inFolders) {
      const folderId = randomUUID();
      tx.query(
        'INSERT INTO folders (folder_id, brain_id, parent_folder_id, name) VALUES (?, ?, ?, ?)',
        [folderId, brain, parent, name],
      );
      parent = folderId;
    }
    tx.query(
      'INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch) VALUES (?, ?, ?, ?, ?)',
      [doc, brain, parent, 'note.md', epoch],
    );
  });
  const appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  onTestFinished(() => appender.destroy());
  const source = new Y.Doc();
  onTestFinished(() => source.destroy());
  source.getText('source').insert(0, '# Saved\n');
  await appender.append(
    {
      epoch,
      bytes: Y.encodeStateAsUpdate(source),
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brain,
        doc,
        timestamp: Date.now(),
        summary: 'Edit',
      },
    },
    'fail-fast',
  );
  const waiting = await LocalProjectionJournal.pending(db, binding);
  expect(new Set(waiting.map(({ relPath }) => relPath))).toEqual(
    new Set([[...inFolders, 'note.md'].join('/')]),
  );
  return new LocalProjector({ db, bindingId: binding, folder: served }).drain();
}

test('a page is saved when the folder it is served from is the top of a drive', async () => {
  const folder = temporaryFolder();
  const top = parse(folder).root;

  const pass = await saveNote(top, relative(top, folder).split(sep));

  expect(pass).not.toHaveProperty('failedPublications');
  expect(readdirSync(folder)).toEqual(['note.md']);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('# Saved\n');
});

test('a page directly in the served folder is saved when that folder refuses to be created, as the top of a Windows drive does', async () => {
  const folder = temporaryFolder();
  drive.top = folder;

  const pass = await saveNote(folder, []);

  expect(pass).not.toHaveProperty('failedPublications');
  expect(readdirSync(folder)).toEqual(['note.md']);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('# Saved\n');
});
