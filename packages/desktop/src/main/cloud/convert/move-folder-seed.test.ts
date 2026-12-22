import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CustodyStore, readImportStamp } from '@inkeep/openknowledge-daemon';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import {
  ANCHOR,
  exportMove,
  scratchDir,
  waitingPagesBrain,
} from './move-waiting-pages.test-helper.ts';

test('a move interrupted between pages retries the same snapshot without losing a local edit', async () => {
  const brain = await waitingPagesBrain('changed-file', 0);
  onTestFinished(() => brain.close());
  const out = await scratchDir('ok-seed-retry-');
  onTestFinished(() => out.remove());
  const pages = [ANCHOR, 'first.md', 'se\u2028co\u2029nd.md', 'third.md'];
  const text = (name: string) => `# ${name}\n\n${'abc'.repeat(16_384)}\n`;
  for (const name of pages) await brain.sandbox.write(name, text(name));
  const cloud = { projectUrl: 'https://cloud.example/brains/moved', cloudProjectId: 'moved' };
  const { host, inventory, attemptId, exported } = await exportMove(brain, out.path, cloud);
  const staged = await Promise.all(
    (await readdir(out.path)).map(async (file) => (await stat(join(out.path, file))).size),
  );
  expect(staged.reduce((sum, size) => sum + size, 0)).toBeLessThan(
    pages.reduce((sum, name) => sum + Buffer.byteLength(text(name)), 0),
  );
  const owner = { attemptId, localBrainId: inventory.localBrainId, ...cloud };
  await host({ kind: 'mark', project: brain.brain, state: 'converted', ...owner });
  const stateDir = join(out.path, 'state');
  const { seedFile } = exported;
  if (!seedFile) throw new Error('Missing folder seed');
  const seed = () =>
    host({
      kind: 'seed',
      ...owner,
      folder: brain.folder,
      stateDir,
      workspaceId: cloud.cloudProjectId,
      seedFile,
      localOnly: [],
      keptAttachments: [],
      assets: [],
    });

  expect((await stat(seedFile)).size).toBeLessThan(text('first.md').length);
  const index = join(out.path, 'seed-pages.jsonl');
  const complete = await readFile(index, 'utf8');
  await writeFile(index, complete.slice(0, complete.indexOf('\n') + 1));
  await expect(seed()).rejects.toThrow('The folder snapshot is incomplete');
  expect(readImportStamp(stateDir)).toBeNull();
  const partial = CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    expect(partial.allMappings(cloud.cloudProjectId)).toHaveLength(1);
  } finally {
    partial.close();
  }
  const edit = '# Edited after export\n';
  await writeFile(join(brain.folder, 'first.md'), edit);
  await writeFile(index, complete);
  expect(await seed()).toMatchObject({ seededDocuments: pages.length, changedDocuments: 1 });
  expect(readImportStamp(stateDir)).toMatchObject({ attemptId, documents: pages.length });
  expect(await readFile(join(brain.folder, 'first.md'), 'utf8')).toBe(edit);
  const custody = CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    for (const name of pages) {
      const key = { workspaceId: cloud.cloudProjectId, docId: name };
      expect(new TextDecoder().decode(custody.readBase(key)?.baseBytes)).toBe(text(name));
      const replica = custody.readReplica(key);
      if (!replica) throw new Error(`Missing replica for ${name}`);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, replica.updateBytes);
      expect(doc.getText('source').toString()).toBe(text(name));
      doc.destroy();
    }
  } finally {
    custody.close();
  }
});
