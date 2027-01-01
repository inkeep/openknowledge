import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStartErrorMarker } from '@inkeep/openknowledge-core';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import { getMachineId } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createHolderStop } from '../../background-host/children/brain-server-operation.ts';
import { createBrainSupervisor } from '../../background-host/children/supervisor.ts';
import { gitOperationInProgress } from '../../brain-checks/git-operation.ts';
import { createLocalBrains } from './local-brains.ts';

async function callWithStart(fixture: 'linked-lock' | { serverScript: string }) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'gateway-start-refusal-')));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const id = 'c1345678-1234-4234-8234-123456789012';
  const descriptor: ImportedLocalBrain = {
    kind: 'imported',
    scope: 'this-device',
    alias: 'notes',
    projectId: id,
    directory,
    databasePath: join(directory, `${id}.sqlite`),
    contentRoot: directory,
    projectRoot: directory,
    lockDir: directory,
  };
  const lockPath = join(directory, 'server.lock');
  if (fixture === 'linked-lock') {
    await writeFile(
      join(directory, 'other.lock'),
      JSON.stringify({ pid: process.pid, machineId: getMachineId(), channel: 'stable', port: 0 }),
    );
    await symlink('other.lock', lockPath);
  }
  const starts: Promise<string>[] = [];
  let serverStarts = 0;
  const supervisor = createBrainSupervisor({
    cliEntry: process.execPath,
    channel: 'stable',
    runtimeVersion: 'test',
    protocolVersion: 1,
    readyTimeoutMs: 5_000,
    home: directory,
    authorityRegistryPath: join(directory, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    gitOperationInProgress: async (folder) => gitOperationInProgress(folder),
    spawn: (file, _args, options) => {
      if (fixture === 'linked-lock') throw new Error('Unexpected spawn for a live lock');
      serverStarts++;
      return spawn(file, ['-e', fixture.serverScript], options);
    },
  });
  onTestFinished(() => supervisor.close());
  const local = createLocalBrains({
    keepalive: false,
    log: () => undefined,
    discover: () => [descriptor],
    startFolder: (brain) => {
      const start = supervisor.startFolder(brain);
      starts.push(start);
      return start;
    },
  });
  onTestFinished(async () => {
    await local.close();
    await Promise.allSettled(starts);
  });
  const [target] = await local.list();
  const result = await local.call(target, {
    tool: 'exec',
    readOnly: true,
    arguments: { command: 'pwd' },
    client: undefined,
    signal: new AbortController().signal,
  });
  const [content] = result.content;
  const { error } = JSON.parse(content?.type === 'text' ? content.text : '{}');
  expect(result.structuredContent).toEqual({ error });
  return {
    folderStarts: starts.length,
    serverStarts,
    lockPath,
    error,
  };
}

test.runIf(process.getuid !== undefined)(
  'a linked starting lock refuses the agent call once without inviting a retry',
  async () => {
    const { folderStarts, error, lockPath } = await callWithStart('linked-lock');
    expect({ folderStarts, error }).toEqual({
      folderStarts: 1,
      error: {
        code: 'brain-unavailable',
        message: expect.stringContaining(
          `Once no OpenKnowledge server is using this folder, remove the lock file at ${lockPath}`,
        ),
        retryable: false,
        data: { appliedNothing: true },
      },
    });
  },
);

test('an agent call to a brain whose server refuses it for a named reason starts it once and is told an unchanged retry will not help', async () => {
  const marker = formatStartErrorMarker({
    kind: 'project-open-refused',
    message: 'Make sure your account can read the brain file, then open the folder again.',
  });
  const { serverStarts, error } = await callWithStart({
    serverScript: `process.stderr.write(${JSON.stringify(marker)}); process.exit(1);`,
  });
  expect(serverStarts).toBe(1);
  expect(error).toEqual({
    code: 'brain-unavailable',
    message: expect.stringContaining('Make sure your account can read the brain file'),
    retryable: false,
    data: { appliedNothing: true },
  });
}, 30_000);

test.each([
  { code: 'EBUSY', reason: 'busy', retryable: true },
  { code: 'EPERM', reason: 'read-error', retryable: true },
  { code: 'EACCES', reason: 'remove-error', retryable: true },
  { code: 'EPERM', reason: 'remove-error', retryable: true },
  { code: 'EROFS', reason: 'read-error', retryable: false },
] as const)(
  'a supervised Windows $code $reason lock refusal reports retryable=$retryable',
  async ({ code, reason, retryable }) => {
    const platform = process.platform;
    if (platform !== 'win32') vi.stubEnv('SystemRoot', tmpdir());
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    onTestFinished(() => {
      vi.unstubAllEnvs();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    });
    const message =
      reason === 'remove-error' ? 'Cannot remove the server lock.' : 'Cannot read the server lock.';
    const marker = formatStartErrorMarker({
      kind: 'project-open-refused',
      message,
      lockRefusal: { reason, lockPath: 'notes/server.lock', code },
    });
    const { serverStarts, error } = await callWithStart({
      serverScript: `process.stderr.write(${JSON.stringify(marker)}); process.exitCode = 1;`,
    });
    expect(error.message).toContain(message);
    expect(serverStarts).toBe(retryable ? 2 : 1);
    expect(error).toMatchObject({ code: 'brain-unavailable', retryable });
  },
);

test('an agent call to a brain whose server exits without naming a reason still retries the start once and stays retryable', async () => {
  const { serverStarts, error } = await callWithStart({ serverScript: 'process.exit(1);' });
  expect(serverStarts).toBe(2);
  expect(error).toMatchObject({ code: 'brain-unavailable', retryable: true });
}, 30_000);
