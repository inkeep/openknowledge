import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OkUninstallBridge } from '@inkeep/openknowledge-core';
import { type Browser, chromium, expect, type TestInfo, test } from '@playwright/test';
import { buildDesktopUninstallHandoffScript } from '../../src/main/desktop-uninstall-handoff';
import { desktopUninstallResultCommand } from '../../src/main/desktop-uninstall-result';
import { closeAppBounded } from './_helpers/electron-cleanup';
import { resolveDesktopTarget, UNPACKAGED_APP_FOLDER } from './_helpers/launch-desktop';
import { redactedText } from './_helpers/main-log';
import { SMOKE_ENABLED } from './_helpers/platform-gate';

const TARGET = resolveDesktopTarget();

function productFootprints(home: string): string[] {
  const appSupport = join(home, 'Library', 'Application Support');
  return [
    ...readdirSync(home).filter((name) => name.startsWith('.openknowledge')),
    ...(existsSync(appSupport)
      ? readdirSync(appSupport)
          .filter((name) => name.startsWith('OpenKnowledge'))
          .map((name) => join('Library', 'Application Support', name))
      : []),
  ];
}
const DARWIN = process.platform === 'darwin';
const owned: string[] = [];
const cleanupFailures: string[] = [];
const HANDOFF_LOG_LINES = 200;

async function attachHandoffLog(testInfo: TestInfo, logPath: string): Promise<void> {
  try {
    const lines = existsSync(logPath)
      ? readFileSync(logPath, 'utf8')
          .split('\n')
          .map((line) => redactedText(line, 400))
          .filter((line) => line !== '')
          .slice(-HANDOFF_LOG_LINES)
      : ['the hand-off wrote no log'];
    await testInfo.attach('uninstall-handoff-log', {
      body: lines.join('\n'),
      contentType: 'text/plain',
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[uninstall-result] could not attach the hand-off log: ${reason}`);
  }
}

test.afterEach(() => {
  expect(cleanupFailures.splice(0)).toEqual([]);
});
test.afterEach(() => {
  for (const dir of owned.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
  }
});

async function closeOrRecord(proc: Parameters<typeof closeAppBounded>[0]): Promise<void> {
  try {
    await closeAppBounded(proc);
  } catch (error) {
    cleanupFailures.push(error instanceof Error ? error.message : String(error));
  }
}

test.describe('continuous uninstall handoff', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!DARWIN, 'macOS uninstall handoff');
  test.skip(!TARGET.exists, TARGET.missingReason);
  for (const { success, locale, copy } of [
    {
      success: true,
      locale: 'es',
      copy: {
        removing: 'Eliminando los archivos de OpenKnowledge…',
        done: 'Se eliminaron los archivos de OpenKnowledge',
        action: 'Mostrar en el Finder',
      },
    },
    {
      success: false,
      locale: undefined,
      copy: {
        removing: 'Removing OpenKnowledge files…',
        done: 'Cleanup didn’t finish',
        action: 'Cleanup log',
      },
    },
  ] as const) {
    // biome-ignore lint/correctness/noEmptyPattern: Playwright fixture contract
    test(`keeps the same window through shutdown, cleanup and ${success ? 'success, in the language the app handed over' : 'failure'}`, async ({}, testInfo) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-uninstall-progress-test-'));
      owned.push(home);
      const logPath = join(home, 'cleanup.log');
      const state = join(home, 'settings');
      const note = join(home, 'notes.md');
      const appBundlePath = join(home, 'OpenKnowledge.app');
      mkdirSync(appBundlePath);
      writeFileSync(note, '# Keep my notes');
      const parent = spawn(
        '/bin/sh',
        [
          '-c',
          `while [ ! -f '${home}/quit' ]; do /bin/sleep 0.05; done
printf 'final shutdown write' > '${state}'`,
        ],
        { detached: true, stdio: 'ignore' },
      );
      let helper: ReturnType<typeof spawn> | null = null;
      let browser: Browser | undefined;
      try {
        const parentPid = parent.pid;
        if (parentPid === undefined) throw new Error('No parent process');
        const parentStartedAt = execFileSync(
          '/bin/ps',
          ['-p', String(parentPid), '-o', 'lstart='],
          { encoding: 'utf8' },
        ).trim();
        const cliPath = join(home, 'cleanup');
        writeFileSync(
          cliPath,
          `#!/bin/sh
[ -f '${state}' ] || exit 2
touch '${home}/cleaning'
while [ ! -f '${home}/finish-cleanup' ]; do /bin/sleep 0.05; done
${success ? `rm '${state}'` : 'exit 31'}
`,
          { mode: 0o700 },
        );
        const open = join(home, 'open');
        writeFileSync(open, `#!/bin/sh\nprintf '%s' "$2" > '${home}/revealed'\n`, { mode: 0o700 });
        const require = createRequire(import.meta.url);
        const packaged = TARGET.mode === 'packaged';
        const result = [
          ...desktopUninstallResultCommand(
            packaged ? TARGET.targetPath : String(require('electron')),
            packaged,
            UNPACKAGED_APP_FOLDER,
            locale,
          ),
          '--remote-debugging-port=0',
        ];
        const script = buildDesktopUninstallHandoffScript(
          {
            cliPath,
            projectPaths: [],
            logPath,
            appBundlePath,
            parentPid,
            parentStartedAt,
          },
          { result, open },
        );
        helper = spawn('/bin/sh', ['-c', script], {
          detached: true,
          env: { ...process.env, HOME: home, TMPDIR: home, OPENKNOWLEDGE_LANG: 'en' },
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        let output = '';
        helper.stdout?.on('data', (chunk) => {
          output += String(chunk);
        });
        await expect.poll(() => output, { timeout: 35_000 }).toContain('OK_UNINSTALL_READY');
        const endpoint = /DevTools listening on (ws:\S+)/.exec(readFileSync(logPath, 'utf8'))?.[1];
        if (endpoint === undefined) throw new Error('No debug address in the hand-off log');
        browser = await chromium.connectOverCDP(endpoint);
        const page = browser.contexts()[0]?.pages()[0];
        if (page === undefined) throw new Error('No progress window');
        await expect(page.getByRole('heading', { name: copy.removing })).toBeVisible();
        expect(parent.exitCode).toBeNull();
        expect(existsSync(join(home, 'cleaning'))).toBe(false);
        await page.evaluate(() => {
          window.name = 'continuous-progress';
        });
        await page.keyboard.press('Escape');
        await expect(page.getByRole('status')).toBeVisible();
        expect(
          await page.evaluate(() => {
            const host = window as typeof window & { okUninstall?: OkUninstallBridge };
            return host.okUninstall?.send({ kind: 'notice-confirm' });
          }),
        ).toEqual({ kind: 'refused', reason: 'invalid-intent' });
        writeFileSync(join(home, 'quit'), 'quit');
        await expect.poll(() => existsSync(join(home, 'cleaning'))).toBe(true);
        await expect(page.getByRole('status')).toBeVisible();
        await expect(page.getByRole('alertdialog')).toHaveCount(0);
        writeFileSync(join(home, 'finish-cleanup'), 'finish');
        await expect(page.getByRole('heading', { name: copy.done })).toBeVisible();
        expect(await page.evaluate(() => window.name)).toBe('continuous-progress');
        expect(browser.contexts()[0]?.pages()).toHaveLength(1);
        await expect(page.getByRole('listitem')).toHaveCount(success ? 3 : 0);
        if (!success)
          await expect(
            page.getByText(
              'Some files may not have been removed. Open the cleanup log for details. You can reopen OpenKnowledge to try again.',
            ),
          ).toBeVisible();
        const closed = once(helper, 'close');
        await page.getByRole('button', { name: copy.action }).click();
        expect(await closed).toEqual([success ? 0 : 1, null]);
        expect(readFileSync(join(home, 'revealed'), 'utf8')).toBe(
          success ? appBundlePath : logPath,
        );
        expect(readFileSync(logPath, 'utf8')).toContain(
          `Cleanup result: ${success ? 'succeeded' : 'failed'}`,
        );
        expect(existsSync(state)).toBe(!success);
        expect(readFileSync(note, 'utf8')).toBe('# Keep my notes');
        expect(readdirSync(home).filter((name) => name.startsWith('ok-uninstall-result.'))).toEqual(
          [],
        );
        expect(productFootprints(home)).toEqual([]);
      } catch (error) {
        await attachHandoffLog(testInfo, logPath);
        throw error;
      } finally {
        if (parent.exitCode === null && parent.signalCode === null) {
          const closed = once(parent, 'close');
          parent.kill('SIGKILL');
          await closed;
        }
        if (helper !== null && helper.exitCode === null && helper.signalCode === null) {
          const closed = once(helper, 'close');
          helper.kill('SIGTERM');
          await closed;
        }
        await closeOrRecord(parent);
        if (helper !== null) await closeOrRecord(helper);
        await browser?.close().catch(() => {});
      }
    });
  }
});
