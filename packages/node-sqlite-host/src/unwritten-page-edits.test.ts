import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { assert, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { xmlTextContaining } from '../../server/src/fragment-text.test-helper.ts';
import { type LocalFolderBrain, startLocalFolderBrain } from './local-folder.ts';

async function openFolderWith(note: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-unwritten-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'note.md'), note);
  const brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    configHomeDir: join(root, 'home'),
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
  });
  onTestFinished(() => brain.close());
  await brain.opening;
  return { brain, file: join(folder, 'note.md') };
}

async function logOnly(brain: LocalFolderBrain, change: (page: Y.Doc) => void): Promise<void> {
  const { project, storage } = brain.localBrain;
  const lineage = storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'));
  assert(lineage);
  await project.db.transaction((tx) => {
    const page = new Y.Doc();
    replayDocStateInTransaction(tx, page, lineage.id, lineage.epoch);
    const before = Y.encodeStateVector(page);
    page.transact(() => change(page));
    appendLogUpdate(tx, {
      docId: lineage.id,
      epoch: lineage.epoch,
      bytes: Y.encodeStateAsUpdate(page, before),
      principal: 'someone',
      session: 'tab-1',
      brainId: project.projectId,
      actorTimestamp: Date.now(),
    });
    page.destroy();
  });
}

const changedProperty = (page: Y.Doc) => {
  const text = page.getText('source');
  const at = text.toString().indexOf('draft');
  text.delete(at, 'draft'.length);
  text.insert(at, 'final');
};

test.each([
  ['', [], 'draft'],
  [' and before a changed property', [changedProperty], 'final'],
])(
  'words that only reached the log before a stop%s are in the file once the page opens',
  async (_when, later, status) => {
    const note = '---\nstatus: draft\n---\n\n# Note\n\nAbove.\n';
    const { brain, file } = await openFolderWith(note);
    await logOnly(brain, (page) => {
      xmlTextContaining(page.getXmlFragment('default'), 'Above.').insert(6, ' Typed last.');
    });
    for (const change of later) await logOnly(brain, change);
    expect(await readFile(file, 'utf8')).not.toContain('Typed last.');

    const connection = await brain.runtime.hocuspocus.openDirectConnection('note.md');
    onTestFinished(() => connection.disconnect());

    await expect
      .poll(() => readFile(file, 'utf8'), { timeout: 15_000, interval: 50 })
      .toBe(`---\nstatus: ${status}\n---\n\n# Note\n\nAbove. Typed last.\n`);
  },
);
