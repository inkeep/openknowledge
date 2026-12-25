import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { OBSERVER_SYNC_ORIGIN } from '@inkeep/openknowledge-server';
import { assert, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

const name = storedDocumentPath('note.md');

async function temporaryFolder(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function openSingleFile(source: string) {
  const folder = await temporaryFolder('ok-page-edit-');
  const stateRoot = await temporaryFolder('ok-page-edit-state-');
  await writeFile(join(folder, name), source);
  const stored = new Y.Doc();
  onTestFinished(() => stored.destroy());
  const starting = openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    singleDocRelPath: name,
    resident: async (path) => (path === name ? stored : undefined),
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  onTestFinished(() =>
    starting.then(
      (running) => running.close(),
      () => undefined,
    ),
  );
  const runtime = await starting;
  const persistence = runtime.storage.collaborationPersistence;
  type LoadPayload = Parameters<
    NonNullable<
      LocalBrainRuntime['storage']['collaborationPersistence']['extension']['onLoadDocument']
    >
  >[0];
  await persistence.extension.onLoadDocument?.({
    document: stored,
    documentName: name,
  } as unknown as LoadPayload);
  const lineage = runtime.storage.docRegistry.lookupForLoad(name);
  assert.isDefined(lineage);
  assert.isDefined(persistence.settleDocument);
  const { settleDocument } = persistence;
  const page = new Y.Doc();
  onTestFinished(() => page.destroy());
  Y.applyUpdate(page, Y.encodeStateAsUpdate(stored));
  runtime.watchPageEdits(name, page);
  return {
    page,
    disk: () => readFile(join(folder, name), 'utf8'),
    async store(update: Uint8Array) {
      Y.applyUpdate(stored, update);
      expect(await settleDocument(lineage, 10_000)).toBe(true);
      await runtime.files.reconcile();
      const { rows } = await runtime.project.db.query(
        'SELECT settled_at FROM local_projection_obligations ORDER BY operation_id DESC LIMIT 1',
      );
      expect(rows).toEqual([{ settled_at: expect.any(Number) }]);
    },
  };
}

test('A save that holds only the page half of a blank line removal leaves the source half to be saved', async () => {
  const session = await openSingleFile('- Red\n\n\n- Blue\n');
  const updates: Uint8Array[] = [];
  session.page.on('update', (update: Uint8Array) => updates.push(update));
  const list = session.page.getXmlFragment('default').get(0);
  assert.instanceOf(list, Y.XmlElement);
  list.setAttribute('bulletMarker', '-');
  session.page.transact(
    () => session.page.getText('source').delete('- Red\n'.length, 1),
    OBSERVER_SYNC_ORIGIN,
  );
  expect(updates).toHaveLength(2);

  await session.store(updates[0]);
  expect(await session.disk()).toBe('- Red\n\n\n- Blue\n');
  await session.store(updates[1]);
  expect(await session.disk()).toBe('- Red\n\n- Blue\n');
});
