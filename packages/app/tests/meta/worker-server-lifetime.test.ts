import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished, test } from 'vitest';
import { createNestedPlaywrightEnv } from '../stress/_helpers/nested-playwright/nested-playwright-env.test-helper.ts';
import { withTempDir } from '../temp-dir.test-helper.ts';

const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PLAYWRIGHT_CLI = createRequire(import.meta.url).resolve('@playwright/test/cli');
const RUN_LIMIT_MS = 240_000;
const RELEASE_LIMIT_MS = 30_000;

function startTimeOf(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => resolve(true)).once('error', () => resolve(false));
    socket.once('connect', () => socket.destroy());
  });
}

test('a Playwright worker that dies leaves no dev server process, port or folder behind', {
  timeout: RUN_LIMIT_MS + RELEASE_LIMIT_MS + 10_000,
}, async () => {
  await withTempDir('ok-worker-exit-', async (runDir) => {
    const output = await new Promise<string>((resolve) => {
      execFile(
        process.execPath,
        [
          PLAYWRIGHT_CLI,
          'test',
          '--config',
          'tests/stress/_helpers/worker-exit/worker-exit-run.config.ts',
        ],
        {
          cwd: APP_ROOT,
          env: createNestedPlaywrightEnv({ OK_WORKER_EXIT_RUN_DIR: runDir }),
          timeout: RUN_LIMIT_MS,
        },
        (_error, stdout, stderr) => resolve(`${stdout}\n${stderr}`),
      );
    });
    expect(output).toContain('worker process exited unexpectedly (code=83, signal=null)');
    const { pid, port, contentDir } = JSON.parse(readFileSync(join(runDir, 'server.json'), 'utf8'));
    const startedAt = startTimeOf(pid);
    onTestFinished(() => {
      if (startedAt !== '' && startTimeOf(pid) === startedAt) process.kill(pid, 'SIGKILL');
    });
    await expect
      .poll(
        async () => ({
          process: startedAt !== '' && startTimeOf(pid) === startedAt,
          port: await answers(port),
          folder: existsSync(contentDir),
        }),
        { timeout: RELEASE_LIMIT_MS },
      )
      .toEqual({ process: false, port: false, folder: false });
  });
});
