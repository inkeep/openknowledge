import type { WindowsTerminalShell } from '@inkeep/openknowledge-core/settings';
import { expect, test } from 'vitest';
import type { PtyProcessLike } from '../../src/utility/pty-host.ts';
import {
  createKnownGitBashCrashRestart,
  KNOWN_GIT_BASH_CRASH,
} from '../support/known-git-bash-crash.test-helper.ts';
import {
  createHarnessBudget,
  createHarnessReadinessObserver,
  createPtyHostProbe,
  HARNESS_REPORT_RESERVE_MS,
  HarnessBudgetRefusal,
  harnessTimeouts,
} from '../support/pty-readiness.test-helper.ts';
import { createHarnessScenarioRunner } from '../support/pty-startup-trace.test-helper.ts';

const TITLE = 'a chosen shell answers';
const PTY_ID = 'chosen-shell';
const ANSWER = 'the answer';
const WRONG_ANSWER = 'a wrong answer';
const CRASH = -2_147_483_644;
const CONSOLE_CLOSED = -1_073_741_510;
const CRASHED = `exited (code ${CRASH}`;
const TERMINAL_SETUP = '\u001b[1t\u001b[c\u001b[?1004h\u001b[?9001h\u001b[?1004l\u001b[?9001l';

type ShellRun =
  | { prints: string; thenExits?: number }
  | { exits: number; justAfterPrinting?: string };

async function runScenario(
  shells: readonly ShellRun[],
  options: { windowsShell?: WindowsTerminalShell; budgetSpentByFirstShell?: boolean } = {},
) {
  const windowsShell = options.windowsShell ?? 'git_bash';
  const lines: string[] = [];
  let started = 0;
  let spentMs = 0;
  const { budgetMs } = harnessTimeouts('win32');
  const budget = createHarnessBudget(
    budgetMs,
    HARNESS_REPORT_RESERVE_MS,
    () => performance.now() + spentMs,
  );
  const runner = createHarnessScenarioRunner({
    titles: [TITLE],
    grantMs: budget.grantMs,
    isRefusal: (error) => error instanceof HarnessBudgetRefusal,
    print: (line) => lines.push(line),
  });
  const withRestart = createKnownGitBashCrashRestart({
    grantMs: budget.grantMs,
    print: (line) => lines.push(line),
  });
  await runner.run(
    TITLE,
    withRestart(TITLE, async (deadlineAt, streamOf) => {
      const shell = shells[started];
      if (shell === undefined) throw new Error(`no shell planned for start ${started + 1}`);
      started += 1;
      let print = (_data: string) => {};
      let exit = (_event: { exitCode: number }) => {};
      const pty: PtyProcessLike = {
        pid: 4_000 + started,
        onData: (listener) => {
          print = listener;
        },
        onExit: (listener) => {
          exit = listener;
        },
        write() {},
        resize() {},
        kill() {},
        pause() {},
        resume() {},
      };
      const host = createPtyHostProbe({
        spawn: () => pty,
        env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
        platform: 'win32',
        shellExists: () => true,
        pathProbe: () => null,
      });
      runner.own({ snapshot() {}, release: () => host.killActive() });
      const stream = streamOf(host, PTY_ID);
      const readiness = createHarnessReadinessObserver(stream, deadlineAt, budget.reportDeadlineAt);
      host.send({ type: 'create', ptyId: PTY_ID, cwd: 'C:\\', cols: 80, rows: 24, windowsShell });
      if ('exits' in shell) {
        if (options.budgetSpentByFirstShell) spentMs = budgetMs;
        print(TERMINAL_SETUP + (shell.justAfterPrinting ?? ''));
        exit({ exitCode: shell.exits });
      } else {
        print(shell.prints);
      }
      await readiness.waitForCondition(() => stream.read().length > 0, 'any answer');
      if ('prints' in shell && shell.thenExits !== undefined) exit({ exitCode: shell.thenExits });
      if (stream.read() !== ANSWER) throw new Error(`the shell printed ${stream.read()}`);
    }),
  );
  return {
    started,
    verdict: lines.at(-1),
    crashLines: lines.filter((line) => line.startsWith(KNOWN_GIT_BASH_CRASH.logPrefix)),
  };
}

test('a Git Bash that crashes once is started once more, and the log says so', async () => {
  const { started, verdict, crashLines } = await runScenario([
    { exits: CRASH },
    { prints: ANSWER },
  ]);
  expect(started).toBe(2);
  expect(verdict).toBe(`PASS ${TITLE}`);
  expect(crashLines).toEqual([expect.stringContaining(KNOWN_GIT_BASH_CRASH.report)]);
  expect(crashLines[0]).toContain('starts once more');
  expect(crashLines[0]).toContain(CRASHED);
});

test('a second crash in the same scenario fails it', async () => {
  const { started, verdict, crashLines } = await runScenario([{ exits: CRASH }, { exits: CRASH }]);
  expect(started).toBe(2);
  expect(verdict).toContain(`FAIL ${TITLE}`);
  expect(verdict).toContain(CRASHED);
  expect(crashLines).toHaveLength(2);
});

test('a crash that leaves no budget for a second start is refused', async () => {
  const { started, verdict, crashLines } = await runScenario([{ exits: CRASH }], {
    budgetSpentByFirstShell: true,
  });
  expect(started).toBe(1);
  expect(crashLines).toEqual([expect.not.stringContaining('starts once more')]);
  expect(verdict).toMatch(
    /^REFUSED .* harness budget was spent before Git Bash could start once more after its known crash$/u,
  );
});

test.each<{
  name: string;
  windowsShell: WindowsTerminalShell;
  shell: ShellRun;
  detail: string;
}>([
  {
    name: 'Command Prompt with the same exit code',
    windowsShell: 'cmd',
    shell: { exits: CRASH },
    detail: CRASHED,
  },
  {
    name: 'Windows PowerShell with the same exit code',
    windowsShell: 'windows_powershell',
    shell: { exits: CRASH },
    detail: CRASHED,
  },
  {
    name: 'Git Bash with another exit code',
    windowsShell: 'git_bash',
    shell: { exits: CONSOLE_CLOSED },
    detail: `exited (code ${CONSOLE_CLOSED}`,
  },
  {
    name: 'Git Bash that crashed in the same moment as its wrong answer',
    windowsShell: 'git_bash',
    shell: { exits: CRASH, justAfterPrinting: WRONG_ANSWER },
    detail: CRASHED,
  },
  {
    name: 'Git Bash that gave a wrong answer before it crashed',
    windowsShell: 'git_bash',
    shell: { prints: WRONG_ANSWER, thenExits: CRASH },
    detail: `the shell printed ${WRONG_ANSWER}`,
  },
])('$name fails at once', async ({ windowsShell, shell, detail }) => {
  const { started, verdict, crashLines } = await runScenario([shell, { prints: ANSWER }], {
    windowsShell,
  });
  expect(started).toBe(1);
  expect(verdict).toContain(`FAIL ${TITLE}`);
  expect(verdict).toContain(detail);
  expect(crashLines).toEqual([]);
});
