import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findStartErrorMarker } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test } from 'vitest';

const CLI_PACKAGE_ROOT = join(import.meta.dirname, '..', '..');

let sandbox: string;

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'ok-start-refusal-marker-')));
  writeFileSync(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
  mkdirSync(join(sandbox, 'home'));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function startIn(folder: string) {
  mkdirSync(folder);
  writeFileSync(join(folder, 'note.md'), '# Field notes\n', 'utf-8');
  const { OPENKNOWLEDGE_CHANNEL: _channel, ...env } = process.env;
  return spawnSync(
    process.execPath,
    ['dist/cli.mjs', '--cwd', folder, 'start', '--port', '0', '--only', 'server'],
    {
      cwd: CLI_PACKAGE_ROOT,
      env: {
        ...env,
        NO_COLOR: '1',
        HOME: join(sandbox, 'home'),
        USERPROFILE: join(sandbox, 'home'),
        OK_TEST_STATE_ROOT: join(sandbox, 'state'),
      },
      encoding: 'utf-8',
      timeout: 50_000,
      killSignal: 'SIGKILL',
    },
  );
}

test('a start refused before it opens the folder names its reason as a structured refusal for a non-terminal reader that is not the background host', () => {
  mkdirSync(join(sandbox, '.ok'));
  const result = startIn(join(sandbox, 'field-notes'));

  expect(result.status).toBe(1);
  const guide = 'https://openknowledge.com/docs/migrate/v0-to-v1';
  const [advice, refusal] = result.stderr.split('OK_START_ERROR ');
  expect(advice).toContain(guide);
  expect(refusal).not.toContain(guide);
  expect(findStartErrorMarker(result.stderr)).toEqual({
    kind: 'project-open-refused',
    message: expect.stringContaining("This directory isn't set up yet."),
  });
}, 60_000);

test('the v0 settings in a home folder make none of the folders below it a v0 project', () => {
  mkdirSync(join(sandbox, 'home', '.ok'));
  const { status, stderr } = startIn(join(sandbox, 'home', 'field-notes'));

  expect(status).toBe(1);
  expect(stderr).toContain("This directory isn't set up yet.");
  expect(stderr).not.toContain('v0');
}, 60_000);
