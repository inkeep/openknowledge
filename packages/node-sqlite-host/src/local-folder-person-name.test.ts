import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { sendServerPerson } from '@inkeep/openknowledge-server';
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

test('a running brain takes a new name, and goes back to its own when there is none', async () => {
  const sandbox = await sandboxWithGitSettings('');
  const host = await sandbox.start({ onRetireRequested: () => undefined });
  await commentOnNotes(host);
  const before = await shownBy(host);
  const name = (to: string | null) =>
    sendServerPerson(host.lockDir, to, AbortSignal.timeout(10_000));

  expect(await name('Ana Ruiz')).toBe('applied');
  expect(await shownBy(host)).toEqual({
    identity: { ...before.identity, displayName: 'Ana Ruiz', source: 'chosen' },
    authors: ['Ana Ruiz'],
  });

  expect(await name(null)).toBe('applied');
  expect(await shownBy(host)).toEqual(before);
});

test('a brain that was started with a name goes back to its own while it runs', async () => {
  const sandbox = await sandboxWithGitSettings('[user]\n\tname = Ada Lovelace\n');
  const host = await sandbox.start({
    personName: 'Ana Ruiz',
    onRetireRequested: () => undefined,
  });
  await commentOnNotes(host);
  const named = await shownBy(host);
  expect(named).toMatchObject({
    identity: { displayName: 'Ana Ruiz', source: 'chosen' },
    authors: ['Ana Ruiz'],
  });

  expect(await sendServerPerson(host.lockDir, null, AbortSignal.timeout(10_000))).toBe('applied');
  expect(await shownBy(host)).toEqual({
    identity: { ...named.identity, displayName: 'Ada Lovelace', source: 'git_config' },
    authors: ['Ada Lovelace'],
  });
});

test.for([
  { file: 'gone', change: (path: string) => rm(path) },
  {
    file: 'somebody else’s by now',
    change: (path: string) =>
      writeFile(
        path,
        JSON.stringify({
          id: 'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301',
          display_name: 'Somebody Else',
          display_email: 'somebody@example.com',
        }),
      ),
  },
])(
  'a running brain whose identity file is $file keeps its person through a new name and back, and leaves the file alone',
  async ({ change }) => {
    const sandbox = await sandboxWithGitSettings('');
    const host = await sandbox.start({ onRetireRequested: () => undefined });
    await commentOnNotes(host);
    const before = await shownBy(host);
    const identityFile = join(host.lockDir, 'principal.json');
    const stored = () => readFile(identityFile, 'utf8').catch(() => null);
    await change(identityFile);
    const changed = await stored();
    const name = (to: string | null) =>
      sendServerPerson(host.lockDir, to, AbortSignal.timeout(10_000));

    expect(await name('Ana Ruiz')).toBe('applied');
    expect(await shownBy(host)).toEqual({
      identity: { ...before.identity, displayName: 'Ana Ruiz', source: 'chosen' },
      authors: ['Ana Ruiz'],
    });
    expect(await name(null)).toBe('applied');
    expect(await shownBy(host)).toEqual(before);
    expect(await stored()).toBe(changed);
  },
);

test('the name a brain is started with wins over the one in Git', async () => {
  const sandbox = await sandboxWithGitSettings('[user]\n\tname = Ada Lovelace\n');

  expect((await shownBy(await sandbox.start({ personName: 'Ana Ruiz' }))).identity).toMatchObject({
    displayName: 'Ana Ruiz',
    source: 'chosen',
  });
});
