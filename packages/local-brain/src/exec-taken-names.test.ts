import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { expect, onTestFinished, test } from 'vitest';
import { runExecCall } from '../../server/src/bash/exec-call.ts';
import { brainRuntimeExecDeps } from '../../server/src/mcp/brain/handler.ts';
import { openLocalBrainRuntime } from './runtime.ts';

interface Look {
  readonly before?: () => Promise<void>;
  readonly after?: () => Promise<void>;
}

async function folderBrain(files: Record<string, string>) {
  const folder = await mkdtemp(join(tmpdir(), 'ok-exec-taken-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'ok-exec-taken-state-'));
  for (const [name, text] of Object.entries(files)) await writeFile(join(folder, name), text);
  const local = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error: unknown) => {
      throw error;
    },
  });
  const runtime = await createBrainRuntime({
    websiteTransport: { fetch: globalThis.fetch },
    projectId: local.project.projectId,
    acceptLocalAlias: true,
    storage: local.storage,
    serverInstanceId: 'exec-taken-names',
    maxResidentDocuments: 8,
    principalResolver: {
      name: 'test',
      async resolve() {
        return { outcome: 'resolved', principal: { id: 'principal-test', source: 'test' } };
      },
    },
  });
  onTestFinished(async () => {
    await runtime.destroy();
    await local.close();
    await rm(folder, { recursive: true, force: true });
    await rm(stateRoot, { recursive: true, force: true });
  });
  const refused = () => Promise.reject(new Error('no asset store in this rig'));
  const base = brainRuntimeExecDeps(runtime, {
    storage: local.storage,
    assetStore: { put: refused, head: refused, delete: refused, get: refused },
    maxDocBytes: 512 * 1024,
  });
  let nextLook: Look = {};
  const corpus: typeof base.store.corpus = {
    ...base.store.corpus,
    statStoredHeads: async (...asked) => {
      const { before, after } = nextLook;
      nextLook = {};
      await before?.();
      const stats = await base.store.corpus.statStoredHeads(...asked);
      await after?.();
      return stats;
    },
  };
  const removeOnDisk = async (name: string) => {
    await rm(join(folder, name));
    await local.files.reconcile();
  };
  const writeOnDisk = async (name: string, text: string) => {
    await writeFile(join(folder, name), text);
    await local.files.reconcile();
  };
  return {
    exec: (command: string) =>
      runExecCall(
        { ...base, store: { ...base.store, corpus } },
        { command, session: 'session-exec', attribution: { actor: 'agent', summary: undefined } },
      ),
    duringNextLook: (look: Look) => {
      nextLook = look;
    },
    removeOnDisk,
    writeOnDisk,
    async replaceOnDisk(name: string, text: string) {
      await removeOnDisk(name);
      await writeOnDisk(name, text);
    },
    async onDisk(name: string) {
      await local.files.reconcile();
      return readFile(join(folder, name), 'utf8').catch(() => undefined);
    },
  };
}

test.each([
  ['mv -n src.md dest.md', { exitCode: 0 }],
  ['cp -n src.md dest.md', { exitCode: 0 }],
  ['set -C; echo mine > dest.md', { exitCode: 1 }],
  ['ln -s src.md dest.md', { exitCode: 1 }],
  ['mkdir dest.md', { exitCode: 1 }],
])(
  '%s finds the name taken by a file that another program deleted and wrote anew meanwhile',
  async (command, run) => {
    const brain = await folderBrain({ 'src.md': 'source\n', 'dest.md': 'first\n' });
    brain.duringNextLook({ before: () => brain.replaceOnDisk('dest.md', 'by a person\n') });

    expect(await brain.exec(`stat src.md && ${command}`)).toMatchObject({ kind: 'ran', run });

    expect(await brain.onDisk('dest.md')).toBe('by a person\n');
    expect(await brain.onDisk('src.md')).toBe('source\n');
  },
);

test.each([
  ['mv src.md dest.md', 'before'],
  ['mv src.md dest.md', 'after'],
  ['rm dest.md', 'after'],
] as const)(
  '%s is refused when another program wrote the file anew %s the command looked at it',
  async (command, when) => {
    const brain = await folderBrain({ 'src.md': 'source\n', 'dest.md': 'first\n' });
    brain.duringNextLook({ [when]: () => brain.replaceOnDisk('dest.md', 'by a person\n') });

    expect(await brain.exec(`stat dest.md && ${command}`)).toMatchObject({
      kind: 'refused',
      run: { refusal: { code: 'brain-changed', path: 'dest.md', retryable: true } },
    });

    expect(await brain.onDisk('dest.md')).toBe('by a person\n');
    expect(await brain.onDisk('src.md')).toBe('source\n');
  },
);

test('mv -n is refused when the name it found free is taken again before it saves', async () => {
  const brain = await folderBrain({ 'src.md': 'source\n', 'dest.md': 'first\n' });
  brain.duringNextLook({
    before: () => brain.removeOnDisk('dest.md'),
    after: () => brain.writeOnDisk('dest.md', 'by a person\n'),
  });

  expect(await brain.exec('mv -n src.md dest.md')).toMatchObject({
    kind: 'refused',
    run: { refusal: { code: 'brain-changed', path: 'dest.md' } },
  });

  expect(await brain.onDisk('dest.md')).toBe('by a person\n');
  expect(await brain.onDisk('src.md')).toBe('source\n');
});
