import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import {
  accountSettingsCopyPath,
  type BackgroundHostPaths,
  backgroundHostPaths,
  thisComputersSettingsFile,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { folderSettingsAtStart } from './settings-at-start.ts';

describe('the name a brain’s server takes for its person when it starts', () => {
  let home: string;
  let paths: BackgroundHostPaths;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-settings-at-start-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    paths = backgroundHostPaths(currentDesktopProduct(), home);
  });

  function write(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }

  const typed = (settings: string) => write(thisComputersSettingsFile(paths).path, settings);

  const accountCopy = (copy: Readonly<Record<string, unknown>>) =>
    write(
      accountSettingsCopyPath(paths),
      JSON.stringify({
        accountId: 'usr_personname',
        readAt: '2026-12-31T20:00:00.000Z',
        answer: { settings: {} },
        ...copy,
      }),
    );

  const appSignedIn = () =>
    writeFederatedMcpPointer(home, {
      resource: 'https://cloud.example.test/mcp',
      issuer: 'https://cloud.example.test',
      keyringService: 'openknowledge-test',
    });

  test('is the typed one, and the account’s while the app is signed in, even if a sign-out left its copy behind', () => {
    typed('person:\n  name: Ana\n');
    expect(folderSettingsAtStart(home).personName).toBe('Ana');

    accountCopy({ accountName: 'Ana Maria Ruiz' });
    appSignedIn();
    expect(folderSettingsAtStart(home).personName).toBe('Ana Maria Ruiz');

    writeFederatedMcpPointer(home, null);
    expect(folderSettingsAtStart(home).personName).toBe('Ana');
  });

  test.each([
    ['has no name yet', {}],
    ['holds something else where the name belongs', { accountName: 7 }],
    ['holds an empty name', { accountName: '' }],
  ])('stays the typed one while the account’s copy %s', (_state, copy) => {
    typed('person:\n  name: Ana\n');
    appSignedIn();
    accountCopy(copy);

    expect(folderSettingsAtStart(home).personName).toBe('Ana');
  });

  test('is the typed one in a build whose own Cloud address cannot be used', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    vi.stubEnv('OK_CLOUD_ORIGIN', 'not a web address');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    paths = backgroundHostPaths(currentDesktopProduct(), home);
    typed('person:\n  name: Ana\n');

    expect(folderSettingsAtStart(home).personName).toBe('Ana');
  });

  test('is nobody’s with nothing typed, a cleared name or one that cannot be used', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    onTestFinished(() => stderr.mockRestore());
    expect(folderSettingsAtStart(home).personName).toBeUndefined();

    typed('person:\n  name: null\n');
    expect(folderSettingsAtStart(home).personName).toBeUndefined();
    expect(stderr).not.toHaveBeenCalled();

    typed(`person:\n  name: ${'a'.repeat(121)}\n`);
    expect(folderSettingsAtStart(home).personName).toBeUndefined();
    expect(stderr.mock.calls.join('')).toContain('person.name has an invalid value');
  });
});
