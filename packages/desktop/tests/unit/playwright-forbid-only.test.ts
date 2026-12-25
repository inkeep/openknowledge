import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { spawnSyncBounded } from '../support/bounded-sync-spawn.test-helper.ts';

const PLAYWRIGHT = createRequire(import.meta.url).resolve('@playwright/test');
const PLAYWRIGHT_CLI = createRequire(import.meta.url).resolve('@playwright/test/cli');

test('a focused case fails a CI listing of the desktop suite', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ok-desktop-forbid-only-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const desktopConfig = new URL('../../playwright.config.ts', import.meta.url).href;
  writeFileSync(
    path.join(root, 'playwright.config.mts'),
    `import desktop from ${JSON.stringify(desktopConfig)};
export default { ...desktop, testDir: '.', globalSetup: undefined };`,
  );
  const list = (cases: string[]) => {
    writeFileSync(
      path.join(root, 'fixture.e2e.ts'),
      [`import { test } from ${JSON.stringify(PLAYWRIGHT)};`, ...cases].join('\n'),
    );
    return spawnSyncBounded(
      process.execPath,
      [PLAYWRIGHT_CLI, 'test', '--config=playwright.config.mts', '--list'],
      {
        cwd: root,
        env: { PATH: path.dirname(process.execPath), CI: '1' },
        timeoutMs: 15_000,
      },
    );
  };
  const plain = list(["test('plain', () => {});"]);
  expect(plain.status, plain.stderr).toBe(0);
  const focused = list(["test('plain', () => {});", "test.only('focused', () => {});"]);
  expect(focused.status).not.toBe(0);
  expect(`${focused.stdout}${focused.stderr}`).toContain('forbidOnly');
});
