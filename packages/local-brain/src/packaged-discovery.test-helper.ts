import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { currentNativeBindingTarget } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { recordImportedBrain } from './brain-metadata.ts';
import { listLocalBrainRecords, lookupLocalBrain } from './discovery.ts';
import { isBrainId } from './locator.ts';
import { openLocalBrain } from './open.ts';

export function bindingDirectory(root: string): string {
  const target = currentNativeBindingTarget();
  return join(root, `${target.platform}-${target.arch}-${target.runtime}-${target.abi}`);
}

export async function bindingRoot(base: string, addon: Buffer, sha256?: string): Promise<string> {
  const root = join(base, 'sqlite-native');
  const directory = bindingDirectory(root);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'better_sqlite3.node'), addon);
  await writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({
      ...currentNativeBindingTarget(),
      target: '24.0.0',
      sha256: sha256 ?? createHash('sha256').update(addon).digest('hex'),
    }),
  );
  return root;
}

if (import.meta.main) {
  const [first, stateRoot, installedAddon] = process.argv.slice(2);
  assert(first === 'lookup' || first === 'list');
  assert(stateRoot && installedAddon);
  const base = process.cwd();
  const nativeBindingRoot = join(base, 'sqlite-native');
  const manifest = join(bindingDirectory(nativeBindingRoot), 'manifest.json');
  const reported: string[] = [];
  const discovery = { stateRoot, nativeBindingRoot };
  const list = () =>
    listLocalBrainRecords({
      ...discovery,
      whenDatabaseBusy: 'answer-at-once',
      onNativeBindingError: (message) => reported.push(message),
    });
  const absentId = randomUUID();
  const lookup = () => lookupLocalBrain(absentId, discovery);

  assert(isBrainId(absentId));
  await assert.rejects(readFile(manifest), { code: 'ENOENT' });
  if (first === 'lookup') assert.deepEqual(lookup(), { kind: 'absent' });
  assert.deepEqual(list(), []);
  assert.equal(reported.length, 1);
  const [missing] = reported;
  assert(missing.includes(manifest));
  await assert.rejects(readFile(manifest), { code: 'ENOENT', message: missing });
  assert.deepEqual(lookup(), { kind: 'absent' });
  assert.deepEqual(list(), []);
  assert.equal(reported.length, 1);

  const contentRoot = join(base, 'wiki');
  await mkdir(join(contentRoot, '.openknowledge'), { recursive: true });
  await writeFile(join(contentRoot, '.openknowledge', 'config.yml'), '');
  await writeFile(join(contentRoot, 'note.txt'), 'wiki\n');
  const brain = await openLocalBrain({ projectDir: contentRoot, folder: contentRoot, stateRoot });
  const projectId = brain.projectId;
  brain.close();
  await recordImportedBrain({ projectsRoot: join(stateRoot, 'brains'), projectId, contentRoot });
  await bindingRoot(base, Buffer.from('incomplete addon'), 'a'.repeat(64));
  if (first === 'lookup') assert.deepEqual(lookup(), { kind: 'absent' });
  const refused = list();
  assert.equal(refused.length, 1);
  assert.partialDeepStrictEqual(refused[0], {
    kind: 'unavailable',
    reason: 'binding-refused',
    projectId,
  });
  assert.deepEqual(reported, [missing, 'SQLite native binding failed integrity verification']);
  const repeated = list();
  assert.equal(repeated.length, 1);
  assert.partialDeepStrictEqual(repeated[0], { kind: 'unavailable', projectId });
  assert.equal(reported.length, 2);

  await bindingRoot(base, await readFile(installedAddon));
  const recovered = list();
  assert.equal(recovered.length, 1);
  assert.partialDeepStrictEqual(recovered[0], { kind: 'recorded', projectId, alias: 'wiki' });
  assert.equal(reported.length, 2);
  await writeFile(join(base, 'recovered'), first, { flag: 'wx' });
}
