import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { backgroundHostPaths, thisComputersSettingsFile } from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test } from 'vitest';
import { TOOL_HOME_ENV_VARIABLES } from '../../tests/support/tool-home-env.test-helper.ts';

async function startServedFolder(brainSettings: string, deviceSettings = '') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-served-folder-')));
  const brain = join(root, 'notes');
  const outside = join(root, 'elsewhere');
  const home = join(root, 'home');
  mkdirSync(join(brain, '.openknowledge'), { recursive: true });
  mkdirSync(outside);
  mkdirSync(home);
  writeFileSync(join(brain, '.openknowledge/config.yml'), brainSettings);
  writeFileSync(join(brain, 'note.md'), '# Notes\n');
  const settingsFile = thisComputersSettingsFile(
    backgroundHostPaths(DESKTOP_PRODUCTS.stable, home),
  ).path;
  mkdirSync(dirname(settingsFile), { recursive: true });
  writeFileSync(settingsFile, deviceSettings);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    OK_CONSOLE_LEVEL: 'silent',
    OPENKNOWLEDGE_CHANNEL: 'stable',
  };
  for (const key of ['OK_BRAIN', 'OK_BRAIN_ID', 'OK_PROJECT', 'OK_PROJECT_ID']) delete env[key];
  for (const key of TOOL_HOME_ENV_VARIABLES) delete env[key];
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url)),
      'start',
      `--served-folder=${brain}`,
      '--mode',
      'browser',
      '--no-open-browser',
    ],
    { cwd: outside, env, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (text: string) => {
    stderr += text;
  });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const stopped = await Promise.race([closed.then(() => true), wait(15_000, false)]);
      if (!stopped) {
        child.kill('SIGKILL');
        await closed;
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  const brainLock = join(brainLockDir(brain, 'folder', home), 'server.lock');
  const lockRecord = (): { readonly url?: string } | undefined => {
    if (!existsSync(brainLock)) return undefined;
    try {
      return JSON.parse(readFileSync(brainLock, 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  };
  return { brain, outside, home, child, stderr: () => stderr, lockRecord };
}

test('a server started outside its folder with the folder it serves named serves that folder and reports its settings', async () => {
  const { brain, outside, home, child, stderr, lockRecord } = await startServedFolder(
    'validation:\n  links: 42\n',
  );
  const outsideState = brainStateRoot(outside, home);

  await expect
    .poll(() => lockRecord() !== undefined || existsSync(outsideState) || child.exitCode !== null, {
      timeout: 60_000,
    })
    .toBe(true);

  expect(child.exitCode, stderr()).toBeNull();
  expect(existsSync(outsideState)).toBe(false);
  expect(existsSync(join(outside, '.openknowledge'))).toBe(false);
  expect(lockRecord()).toMatchObject({ worktreeRoot: brain });
  await expect
    .poll(stderr, { timeout: 15_000 })
    .toContain(
      `${join(brain, '.openknowledge/config.yml')}: the value of validation.links can't be used`,
    );
}, 90_000);

test('a server started in a terminal calls its person by the name saved on this computer', async () => {
  const { child, stderr, lockRecord } = await startServedFolder('', 'person:\n  name: Ana Ruiz\n');
  const personHere = async () => {
    const url = lockRecord()?.url;
    if (url === undefined) return undefined;
    const answer = await fetch(`${url}/v1/brains/local/bootstrap`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    }).catch(() => undefined);
    return answer?.ok ? (await answer.json()).localIdentity : undefined;
  };

  await expect
    .poll(async () => (await personHere()) ?? child.exitCode, { timeout: 60_000 })
    .not.toBeNull();

  expect(child.exitCode, stderr()).toBeNull();
  expect(await personHere()).toMatchObject({ displayName: 'Ana Ruiz', source: 'chosen' });
}, 90_000);
