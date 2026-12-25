import { stripVTControlCharacters } from 'node:util';
import type { PtyHostProbe, PtyStream } from './pty-readiness.test-helper.ts';

/* UPSTREAM(git-for-windows/git#6595): Git Bash can kill itself while a child process ends; delete this file and
   its uses once a Git for Windows release that repairs it is on the CI image. */
export const KNOWN_GIT_BASH_CRASH = {
  report: 'https://github.com/git-for-windows/git/issues/6595',
  exitCode: 0x80000004 | 0,
  logPrefix: 'KNOWN_GIT_BASH_CRASH ',
} as const;

type ShellHost = Pick<PtyHostProbe, 'exitOf' | 'shellFamilyOf' | 'streamOf'>;

export type ShellScenario = (
  deadlineAt: number,
  streamOf: (host: ShellHost, ptyId: string) => PtyStream,
) => Promise<void>;

function isKnownGitBashCrash(host: ShellHost, ptyId: string): boolean {
  return (
    host.shellFamilyOf(ptyId) === 'bash' &&
    host.exitOf(ptyId)?.exitCode === KNOWN_GIT_BASH_CRASH.exitCode &&
    stripVTControlCharacters(host.streamOf(ptyId).read()).trim() === ''
  );
}

export function createKnownGitBashCrashRestart(options: {
  grantMs(before: string): number;
  print(line: string): void;
}) {
  let crashes = 0;

  async function run(
    title: string,
    scenario: ShellScenario,
    deadlineAt: number,
    restartsLeft: number,
  ): Promise<void> {
    let crashEndedTheWait = false;
    try {
      await scenario(deadlineAt, (host, ptyId) => {
        const stream = host.streamOf(ptyId);
        return {
          read: stream.read,
          failure: () => {
            const failure = stream.failure();
            crashEndedTheWait ||= failure !== null && isKnownGitBashCrash(host, ptyId);
            return failure;
          },
        };
      });
    } catch (error) {
      if (!crashEndedTheWait) throw error;
      crashes += 1;
      const report = (consequence: string): void =>
        options.print(
          `${KNOWN_GIT_BASH_CRASH.logPrefix}${crashes} in this run, in "${title}": Git Bash ended itself with exit code 0x80000004 and printed nothing, a known crash of Git for Windows (${KNOWN_GIT_BASH_CRASH.report}). ${consequence} This attempt: ${(error as Error).message}`,
        );
      if (restartsLeft === 0) {
        report('The scenario had already started once more, so it fails.');
        throw error;
      }
      let grantMs: number;
      try {
        grantMs = options.grantMs('Git Bash could start once more after its known crash');
      } catch (refusal) {
        report('No time is left to start the scenario once more.');
        throw refusal;
      }
      report('The scenario starts once more in a fresh shell.');
      await run(title, scenario, performance.now() + grantMs, restartsLeft - 1);
    }
  }

  return (title: string, scenario: ShellScenario) =>
    (deadlineAt: number): Promise<void> =>
      run(title, scenario, deadlineAt, 1);
}
