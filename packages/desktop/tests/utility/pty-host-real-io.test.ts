import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, test } from 'vitest';
import { isTerminalPlatform } from '../../src/shared/terminal-platform.ts';
import { resolveShellWithDetails } from '../../src/utility/shell-resolution.ts';
import { KNOWN_GIT_BASH_CRASH } from '../support/known-git-bash-crash.test-helper.ts';
import {
  HARNESS_CHILD_KILL_WAIT_MS,
  harnessTimeouts,
  runHarness,
  runHarnessScript,
} from '../support/pty-readiness.test-helper.ts';
import {
  CHOSEN_WINDOWS_SHELL_SCENARIO_TITLES,
  harnessScenarioTitles,
} from '../support/real-io-harness-roster.test-helper.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';
import { windowsPowerShellPath } from '../support/windows-os-state.test-helper.ts';
import { runWindowsOsStateProof } from '../support/windows-os-state-proof.test-helper.ts';

const HARNESS_TIMEOUTS = harnessTimeouts(process.platform);
const REPEAT_KILL_HARNESS = fileURLToPath(
  new URL('./pty-host.repeat-kill-harness.ts', import.meta.url),
);
const CHOSEN_WINDOWS_SHELL_HARNESS = {
  file: fileURLToPath(new URL('./pty-host.chosen-windows-shell-harness.ts', import.meta.url)),
  titles: CHOSEN_WINDOWS_SHELL_SCENARIO_TITLES,
};

const TERMINAL_PLATFORM = isTerminalPlatform(process.platform);
const SCENARIO_COUNT = harnessScenarioTitles(process.platform).length;
const SUCCESS_RESULT = `HARNESS_RESULT ok=${SCENARIO_COUNT} fail=0 refused=0`;
const FIRST_POWERSHELL_START_LIMIT_MS = 120_000;

async function startPowerShellOnce(shell: string): Promise<void> {
  const startedAt = performance.now();
  try {
    await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', 'exit'], {
      timeout: FIRST_POWERSHELL_START_LIMIT_MS,
      windowsHide: true,
    });
  } catch (cause) {
    if ((cause as { killed?: boolean }).killed !== true) throw cause;
    throw new Error(
      `this machine did not start ${shell} in ${FIRST_POWERSHELL_START_LIMIT_MS / 1_000} s, so no terminal scenario ran`,
      { cause },
    );
  }
  console.log(
    `WINDOWS_POWERSHELL firstStartMs=${Math.round(performance.now() - startedAt)} shell=${shell}`,
  );
}

describe('PTY host — real shell I/O (Node runtime)', () => {
  beforeAll(async () => {
    if (process.platform !== 'win32') return;
    const automatic = resolveShellWithDetails(process.env, { platform: 'win32' });
    const shells = [windowsPowerShellPath()];
    if (automatic.rung === 'pwsh-path' || automatic.rung === 'pwsh-known-install')
      shells.push(automatic.shell);
    const starts = await Promise.allSettled(shells.map(startPowerShellOnce));
    for (const started of starts) {
      if (started.status === 'rejected') throw started.reason;
    }
  }, FIRST_POWERSHELL_START_LIMIT_MS + HARNESS_CHILD_KILL_WAIT_MS);

  test.skipIf(!TERMINAL_PLATFORM)(
    'real interactive shell round-trips commands, strips env markers, survives a kill, and reports a bad shell',
    async () => {
      const outputDir = mkdtempSync(join(tmpdir(), 'ok-real-pty-wrapper-'));
      try {
        const output = await runHarness(outputDir);
        for (const line of output
          .split(/\r?\n/u)
          .filter((l) => l.startsWith('INPUT_READY ') || l.startsWith('PTY_HOST '))) {
          console.log(line);
        }
        expect(output).toContain(SUCCESS_RESULT);
      } finally {
        removeTempDirBestEffort(outputDir);
      }
    },
    HARNESS_TIMEOUTS.testTimeoutMs,
  );

  test.skipIf(!TERMINAL_PLATFORM)(
    'a repeated kill of one shell leaves the host process and its other shell running',
    async () => {
      const outputDir = mkdtempSync(join(tmpdir(), 'ok-real-pty-repeat-kill-'));
      const outputPath = join(outputDir, 'repeat-kill-output.log');
      const outputFd = openSync(outputPath, 'w');
      const child = (() => {
        try {
          return spawn(process.execPath, [REPEAT_KILL_HARNESS], {
            env: { ...process.env, TEMP: outputDir, TMP: outputDir, TMPDIR: outputDir },
            stdio: ['ignore', outputFd, outputFd],
            windowsHide: true,
          });
        } finally {
          closeSync(outputFd);
        }
      })();
      try {
        const settled = await once(child, 'exit', {
          signal: AbortSignal.timeout(HARNESS_TIMEOUTS.verdictDeadlineMs),
        }).then(
          ([code, signal]) => ({ code, signal }),
          (error: unknown) => ({ error: (error as Error).message }),
        );
        const output = readFileSync(outputPath, 'utf8');
        expect({ ...settled, ok: output.includes('REPEAT_KILL_RESULT ok') }, output).toEqual({
          code: 0,
          signal: null,
          ok: true,
        });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill();
          await once(child, 'exit', {
            signal: AbortSignal.timeout(HARNESS_CHILD_KILL_WAIT_MS),
          }).catch(() => undefined);
        }
        child.unref();
        removeTempDirBestEffort(outputDir);
      }
    },
    HARNESS_TIMEOUTS.testTimeoutMs,
  );

  test.skipIf(process.platform !== 'win32')(
    'a chosen Git Bash or Command Prompt runs a structured launch, and a chosen shell that is not found opens the automatic shell',
    async () => {
      const outputDir = mkdtempSync(join(tmpdir(), 'ok-real-pty-chosen-shell-'));
      try {
        const output = await runHarnessScript(CHOSEN_WINDOWS_SHELL_HARNESS, outputDir);
        for (const line of output
          .split(/\r?\n/u)
          .filter(
            (l) =>
              l.startsWith('INPUT_READY ') ||
              l.startsWith('PTY_HOST ') ||
              l.startsWith(KNOWN_GIT_BASH_CRASH.logPrefix),
          )) {
          console.log(line);
        }
        expect(output).toContain(
          `HARNESS_RESULT ok=${CHOSEN_WINDOWS_SHELL_SCENARIO_TITLES.length} fail=0 refused=0`,
        );
      } finally {
        removeTempDirBestEffort(outputDir);
      }
    },
    HARNESS_TIMEOUTS.testTimeoutMs,
  );

  test.skipIf(!TERMINAL_PLATFORM)(
    'refuses every scenario a spent budget cannot cover, rather than running into the hard timeout',
    async () => {
      const outputDir = mkdtempSync(join(tmpdir(), 'ok-real-pty-budget-'));
      try {
        const failure = await runHarness(outputDir, { OK_PTY_HARNESS_BUDGET_MS: '1' }).then(
          () => null,
          (error: unknown) => (error as Error).message,
        );
        expect(failure).toContain('the 1ms harness budget was spent before this scenario started');
        expect(failure).toContain(`HARNESS_RESULT ok=0 fail=0 refused=${SCENARIO_COUNT}`);
        expect(failure).not.toContain('hard timeout');
        if (process.platform === 'win32') await runWindowsOsStateProof();
      } finally {
        removeTempDirBestEffort(outputDir);
      }
    },
    HARNESS_TIMEOUTS.testTimeoutMs,
  );
});
