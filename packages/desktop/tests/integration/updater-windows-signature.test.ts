import childProcess from 'node:child_process';
import os from 'node:os';
import { verifySignature } from 'electron-updater/out/windowsExecutableCodeSignatureVerifier';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';

beforeEach(() => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  vi.spyOn(os, 'release').mockReturnValue('10.0.22631');
});

function checkInstaller() {
  const command = vi
    .spyOn(childProcess, 'execFile')
    .mockReturnValue(new childProcess.ChildProcess());
  const result = verifySignature(['Example'], 'Setup.exe', { info() {}, warn() {}, error() {} });
  const [, , options, finish] = command.mock.calls[0];
  if (!options?.timeout || !finish) throw new Error('Expected a bounded signature check');
  return { result, timeout: options.timeout, finish };
}

test.each([
  { publisher: 'Example', expected: null },
  { publisher: 'Other', expected: expect.stringContaining('CN=Other') },
])(
  'Windows checks the publisher $publisher even after two minutes',
  async ({ publisher, expected }) => {
    vi.spyOn(childProcess, 'execFileSync').mockReturnValue(Buffer.from('"test"'));
    const { result, timeout, finish } = checkInstaller();
    if (timeout <= 120_000) {
      finish(Object.assign(new Error('Command failed'), { killed: true }), '', '');
    } else {
      finish(
        null,
        JSON.stringify({
          Status: 0,
          Path: 'Setup.exe',
          SignerCertificate: { Subject: `CN=${publisher}` },
        }),
        '',
      );
    }
    await expect(result).resolves.toEqual(expected);
  },
);

function runPowerShellProbe(script: string, timeout?: number) {
  const run = childProcess.execFileSync;
  vi.spyOn(childProcess, 'execFileSync').mockImplementation(() =>
    run(process.execPath, ['-e', script], { timeout }),
  );
}

test('a signature check that runs out of time is a failed download', async () => {
  runPowerShellProbe('process.exit(1)');
  const { result, finish } = checkInstaller();
  const timeout = Object.assign(new Error('Command failed'), { killed: true });
  finish(timeout, '', '');
  await expect(result).rejects.toBe(timeout);
});

test('a compatibility check that runs out of time is a failed download', async () => {
  runPowerShellProbe('setInterval(() => {}, 1000)', 10);
  const { result, finish } = checkInstaller();
  finish(new Error('Command failed'), '', '');
  await expect(result).rejects.toMatchObject({ code: 'ETIMEDOUT' });
});
