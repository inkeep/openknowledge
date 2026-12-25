import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAIN_DIAGNOSTIC_FILES, brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { okBrainLogsDir, openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test } from 'vitest';
import { z } from 'zod';
import { TOOL_HOME_ENV_VARIABLES } from '../../tests/support/tool-home-env.test-helper.ts';

const FULL_DISK = '/dev/full';
const LONGER_THAN_ALL_SHUTDOWN_STEPS_MAY_TAKE_MS = 90_000;

const servedUrl = z.object({ url: z.string().optional() });

function brainFolder() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-full-disk-logs-')));
  const brain = join(root, 'notes');
  const home = join(root, 'home');
  mkdirSync(join(brain, '.openknowledge'), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(brain, '.openknowledge', 'config.yml'), '');
  writeFileSync(join(brain, 'note.md'), '# Notes\n');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return { brain, home };
}

function startServer(
  { brain, home }: ReturnType<typeof brainFolder>,
  stderr: number,
): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    OPENKNOWLEDGE_CHANNEL: 'stable',
    OPENKNOWLEDGE_LOG_LEVEL: 'info',
    LOG_LEVEL: 'info',
  };
  for (const key of ['OK_BRAIN', 'OK_BRAIN_ID', 'OK_PROJECT', 'OK_PROJECT_ID', 'NODE_ENV'])
    delete env[key];
  for (const key of TOOL_HOME_ENV_VARIABLES) delete env[key];
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url)),
      'start',
      '--mode',
      'browser',
      '--no-open-browser',
    ],
    { cwd: brain, env, stdio: ['ignore', 'ignore', stderr] },
  );
  const closed = once(child, 'close');
  onTestFinished(async () => {
    child.kill('SIGKILL');
    await closed;
  });
  return child;
}

test.skipIf(!existsSync(FULL_DISK))(
  'a server started in the background keeps answering, and stops when asked, while its logs are on a full disk',
  async () => {
    const folder = brainFolder();
    const brainLogs = okBrainLogsDir(folder.brain, folder.home);
    mkdirSync(brainLogs, { recursive: true });
    symlinkSync(FULL_DISK, join(brainLogs, BRAIN_DIAGNOSTIC_FILES.logsCurrent));
    for (const day of [Date.now(), Date.now() + 24 * 60 * 60 * 1000]) {
      const cliLog = `cli.${new Date(day).toISOString().slice(0, 10)}.log`;
      symlinkSync(FULL_DISK, join(openKnowledgeUserHomeDir(folder.home), 'logs', cliLog));
    }

    const stderr = openSync(FULL_DISK, 'w');
    const child = startServer(folder, stderr);
    closeSync(stderr);
    const lock = join(brainLockDir(folder.brain, 'folder', folder.home), 'server.lock');
    let url: string | undefined;
    await expect
      .poll(
        () => {
          if (child.exitCode !== null) return 'ended';
          if (existsSync(lock)) url = servedUrl.parse(JSON.parse(readFileSync(lock, 'utf8'))).url;
          return url === undefined ? 'starting' : 'serving';
        },
        { timeout: 60_000 },
      )
      .not.toBe('starting');
    if (url === undefined) throw new Error(`the server ended with code ${child.exitCode}`);
    const answer = await fetch(url);
    expect(answer.status).toBe(200);

    child.kill('SIGTERM');
    await expect
      .poll(() => child.exitCode, { timeout: LONGER_THAN_ALL_SHUTDOWN_STEPS_MAY_TAKE_MS })
      .not.toBeNull();
    expect(child.exitCode).toBe(0);
  },
  60_000 + LONGER_THAN_ALL_SHUTDOWN_STEPS_MAY_TAKE_MS + 10_000,
);
