import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  documentIdOf,
  type FolderHostSandbox,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

afterEach(() => vi.unstubAllEnvs());

async function sandboxWithGitSettings(settings: string): Promise<FolderHostSandbox> {
  const sandbox = await makeFolderHostSandbox({ 'notes.md': 'The quick brown fox.\n' });
  onTestFinished(() => sandbox.close());
  const gitSettings = join(sandbox.root, 'gitconfig');
  await writeFile(gitSettings, settings);
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitSettings);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG', undefined);
  vi.stubEnv('GIT_CONFIG_COUNT', undefined);
  vi.stubEnv('GIT_CONFIG_PARAMETERS', undefined);
  return sandbox;
}

const apiOf = (host: LocalFolderHost) =>
  createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  }).brains;

async function commentOnNotes(host: LocalFolderHost): Promise<void> {
  await apiOf(host).comments.create({
    brainId: 'local',
    idempotencyKey: crypto.randomUUID(),
    documentId: await documentIdOf(host, 'notes.md'),
    target: { kind: 'text', quote: 'quick brown fox' },
    visibility: 'shared',
    body: 'Is this still accurate?',
  });
}

async function shownBy(host: LocalFolderHost) {
  const { localIdentity } = await apiOf(host).bootstrap.get({ brainId: 'local' });
  const { items } = await apiOf(host).comments.list({ brainId: 'local' });
  return {
    identity: localIdentity,
    authors: items.flatMap(({ messages }) => messages.map(({ createdBy }) => createdBy?.name)),
  };
}

test('a brain calls its person by the name it is started with, and by its own again at a start without one', async () => {
  const sandbox = await sandboxWithGitSettings('');
  const named = await sandbox.start({ personName: 'Ana Ruiz' });
  await commentOnNotes(named);

  const first = await shownBy(named);
  expect(first).toMatchObject({
    identity: { displayName: 'Ana Ruiz', source: 'chosen' },
    authors: ['Ana Ruiz'],
  });
  await named.close();
  expect(JSON.parse(await readFile(join(named.lockDir, 'principal.json'), 'utf8'))).toMatchObject({
    id: first.identity?.id,
    displayName: 'Local User',
    display_name: 'Local User',
    source: 'synthesized',
  });

  expect(await shownBy(await sandbox.start())).toEqual({
    identity: { ...first.identity, displayName: 'Local User', source: 'synthesized' },
    authors: ['Local User'],
  });
});

test('the name a brain is started with wins over the one in Git', async () => {
  const sandbox = await sandboxWithGitSettings('[user]\n\tname = Ada Lovelace\n');

  expect((await shownBy(await sandbox.start({ personName: 'Ana Ruiz' }))).identity).toMatchObject({
    displayName: 'Ana Ruiz',
    source: 'chosen',
  });
});
