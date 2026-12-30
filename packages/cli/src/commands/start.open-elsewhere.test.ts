import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  brainLocatorFileName,
  findStartErrorMarker,
  OK_CHANNEL_ENV,
} from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { openLocalBrain } from '@inkeep/openknowledge-local-brain';
import { acquireServerLock, releaseServerLock } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';

const CLI_PACKAGE_ROOT = join(import.meta.dirname, '..', '..');

test.each([
  {
    holder: 'interactive',
    remedy:
      "Closing its window doesn't stop it. Run `openknowledge stop <brain>` for a brain the app runs, or press Ctrl+C where `openknowledge start` runs. In the terminal where you run the npm CLI, set OPENKNOWLEDGE_CHANNEL to beta first.",
  },
  {
    holder: 'mcp-spawned',
    remedy: `An MCP-spawned server (pid ${process.pid}) holds this lock; it stops on its own 30 minutes after its last client disconnects. If \`openknowledge ps\` lists this server, run \`openknowledge stop <brain>\` with its name from \`openknowledge brains\`, such as \`this-device/notes\`. Otherwise, confirm that process ${process.pid} is an OpenKnowledge server before ending it in your system's process manager. In the terminal where you run the npm CLI, set OPENKNOWLEDGE_CHANNEL to beta first.`,
  },
] as const)(
  'npm Beta start on a brain that an $holder server holds elsewhere tells the terminal and other readers how to free it',
  async ({ holder, remedy }) => {
    const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-start-open-elsewhere-')));
    onTestFinished(() => rmSync(sandbox, { recursive: true, force: true }));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    writeFileSync(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
    mkdirSync(join(sandbox, 'home'));
    vi.stubEnv('HOME', join(sandbox, 'home'));
    vi.stubEnv('USERPROFILE', join(sandbox, 'home'));
    vi.stubEnv('OK_TEST_STATE_ROOT', join(sandbox, 'state'));
    vi.stubEnv(OK_CHANNEL_ENV, 'beta');
    const original = join(sandbox, 'plans');
    const renamed = join(sandbox, 'plans-2');
    const earlierState = join(original, '.openknowledge', 'local');
    mkdirSync(earlierState, { recursive: true });
    writeFileSync(join(original, '.openknowledge', 'config.yml'), '');
    writeFileSync(join(original, 'note.md'), '# Note\n');
    const brain = await openLocalBrain({ projectDir: original, folder: original });
    onTestFinished(() => brain.close());
    const lockDir = brainLockDir(original);
    acquireServerLock(lockDir, { port: 0, worktreeRoot: original, kind: holder });
    onTestFinished(() => releaseServerLock(lockDir));
    const locator = brainLocatorFileName();
    renameSync(join(lockDir, locator), join(earlierState, locator));
    renameSync(original, renamed);

    const result = spawnSync(
      process.execPath,
      ['dist/cli.mjs', '--cwd', renamed, 'start', '--port', '0', '--only', 'server'],
      {
        cwd: CLI_PACKAGE_ROOT,
        env: { ...process.env, NO_COLOR: '1' },
        encoding: 'utf-8',
        timeout: 50_000,
        killSignal: 'SIGKILL',
      },
    );

    expect(result.status, result.stderr).toBe(1);
    expect(findStartErrorMarker(result.stderr)).toEqual({
      kind: 'project-open-elsewhere',
      holderFolder: original,
      message: `The OpenKnowledge brain in ${renamed} is already open from ${original} (pid ${process.pid}). Stop its server, then open ${renamed} again. ${remedy}`,
    });
    expect(result.stderr).toContain(`${remedy}\nThen run openknowledge start in ${renamed} again.`);
  },
  60_000,
);
