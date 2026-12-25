import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, test } from 'vitest';
import { DESKTOP_VARIANTS, parseDesktopVariantName } from '../../src/shared/desktop-variant';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '../..');
const packageDirInput = process.env.OK_LINUX_PACKAGE_DIR?.trim() ?? '';
const packageDir = packageDirInput === '' ? null : resolve(desktopRoot, packageDirInput);

const PTY_PROBE_OUTPUT = 'node-pty-spawned';

async function expectNodePtySpawns(
  executable: string,
  nodePty: string,
  signal: AbortSignal,
): Promise<void> {
  const probe = [
    `const pty = require(${JSON.stringify(nodePty)});`,
    `const child = pty.spawn('/bin/sh', ['-c', 'printf ${PTY_PROBE_OUTPUT}'], {});`,
    "let output = '';",
    'child.onData((data) => { output += data; });',
    'child.onExit(({ exitCode }) => process.stdout.write(JSON.stringify({ output, exitCode })));',
  ].join('\n');
  const { stdout, stderr } = await promisify(execFile)(executable, ['-e', probe], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    signal,
  });
  expect(JSON.parse(stdout), stderr).toEqual({
    output: expect.stringContaining(PTY_PROBE_OUTPUT),
    exitCode: 0,
  });
}

const workspaceNodePty = () => dirname(dirname(createRequire(import.meta.url).resolve('node-pty')));

describe('node-pty probe', () => {
  test.skipIf(process.platform === 'win32')(
    'loads node-pty in Node mode and spawns a command',
    ({ signal }) => expectNodePtySpawns(process.execPath, workspaceNodePty(), signal),
  );
});

describe.skipIf(packageDir === null)('packaged Linux terminal', () => {
  test('loads node-pty from the packaged app with its own Electron and spawns a command', async ({
    signal,
  }) => {
    expect(
      process.platform,
      'OK_LINUX_PACKAGE_DIR must only be set in a Linux packaging lane',
    ).toBe('linux');
    const variant = DESKTOP_VARIANTS[parseDesktopVariantName(process.env.OK_DESKTOP_VARIANT)];
    const executable = join(packageDir as string, variant.linuxExecutableName);
    await expectNodePtySpawns(
      executable,
      join(packageDir as string, 'resources', 'app.asar', 'node_modules', 'node-pty'),
      signal,
    );
  });
});
