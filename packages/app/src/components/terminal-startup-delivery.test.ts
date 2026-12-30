import { startupInjectionFor } from '@inkeep/openknowledge-core/handoff';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  CLAUDE_CODE_STARTUP_IN_TRUSTED_FOLDER,
  CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER,
} from './claude-code-startup-output.test-helper';
import {
  COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH,
  COPILOT_STARTUP_IN_FRESH_FOLDER_IN_A_236_COLUMN_TERMINAL,
  COPILOT_STARTUP_IN_FRESH_FOLDER_IN_AN_8_ROW_TERMINAL,
  COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH,
  COPILOT_STARTUP_IN_TRUSTED_FOLDER,
  COPILOT_TRUST_DECLINED_IN_AN_8_ROW_TERMINAL,
  COPILOT_TRUST_DECLINED_IN_FRESH_FOLDER,
} from './copilot-cli-startup-output.test-helper';
import {
  armStartupDelivery,
  RUNNING_SIGNATURE_WAIT_MS,
  STAGE_PASTE_CAP_MS,
  STAGE_PASTE_SETTLE_MS,
} from './terminal-startup-delivery';

type Pending = Parameters<typeof armStartupDelivery>[0]['pending'];
type Platform = Parameters<typeof armStartupDelivery>[0]['platform'];

const BRACKETED_PASTE_ON = '\x1b[?2004h';
const BRACKETED_PASTE_OFF = '\x1b[?2004l';
const PERSON_READS_THE_TRUST_PROMPT_MS = 30_000;
const HERMES_PUBLISHED_COLD_START_MS = 4_400;
const ZSH_PROMPT = `\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m \r \r\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jada@mac brain % \x1b[K${BRACKETED_PASTE_ON}`;
const BASH_3_2_PROMPT = 'bash-3.2$ ';
const BASH_PROMPT_WITH_A_STYLE_RESET_BEFORE_ITS_ARROW = `${BRACKETED_PASTE_ON}ada@mac ~ \x1b(B\x1b[m❯ `;
const COPILOT_INPUT_DRAWN_AT = COPILOT_STARTUP_IN_TRUSTED_FOLDER.findIndex((chunk) =>
  chunk.includes('\x1b[m❯'),
);

function windowsTiming(cli: Pending['cli']) {
  const timing = startupInjectionFor(cli, 'win32');
  if (timing === undefined) throw new Error(`${cli} takes no startup paste on Windows`);
  return timing;
}

function startingCli(pending: Pending, platform: Platform = 'darwin', outputSeen = false) {
  const settled: string[] = [];
  const delivery = armStartupDelivery({
    pending,
    platform,
    ptyId: 'pty-1',
    outputSeen,
    onSettled: (outcome) => settled.push(outcome),
  });
  return {
    settled,
    close: delivery.cancel,
    print: (chunks: readonly string[]) => {
      for (const chunk of chunks) delivery.read(chunk);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a CLI that asks to trust the folder first', () => {
  test('Claude Code gets nothing from the first draw of its prompt until it runs, and then the text once', () => {
    const { trustPrompt, afterTrustAnswered } = CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER;
    const firstDraw = trustPrompt.findIndex((chunk) =>
      chunk.includes('\u001b[11Gtrust\u001b[17Gthis\u001b[22Gfolder'),
    );
    const { settled, print } = startingCli({ kind: 'stage', cli: 'claude' });

    print(trustPrompt.slice(0, firstDraw + 1));
    vi.advanceTimersByTime(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(settled).toEqual([]);

    print(trustPrompt.slice(firstDraw + 1));
    const [answered, ...claudeCodeStarts] = afterTrustAnswered;
    expect(answered.endsWith(BRACKETED_PASTE_OFF)).toBe(true);
    print([answered]);
    vi.advanceTimersByTime(STAGE_PASTE_SETTLE_MS);
    expect(settled).toEqual([]);

    print(claudeCodeStarts);
    vi.advanceTimersByTime(STAGE_PASTE_CAP_MS);
    expect(settled).toEqual(['deliver']);
    vi.advanceTimersByTime(STAGE_PASTE_CAP_MS);
    expect(settled).toEqual(['deliver']);
  });

  test('the recorded Copilot starts that draw their prompt late do so after the settle delay', () => {
    for (const { trustPromptDrawnAfterMs } of [
      COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH,
      COPILOT_STARTUP_IN_FRESH_FOLDER_IN_A_236_COLUMN_TERMINAL,
    ])
      expect(trustPromptDrawnAfterMs).toBeGreaterThan(STAGE_PASTE_SETTLE_MS);
  });

  const CLAUDE_ON_WINDOWS = {
    beforeTrustPrompt: [],
    trustPromptDrawnAfterMs: 0,
    ...CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER,
  };
  test.for([
    {
      name: 'Claude Code on Windows',
      pending: { kind: 'inject', cli: 'claude' },
      platform: 'win32',
      startup: CLAUDE_ON_WINDOWS,
    },
    {
      name: 'Copilot',
      pending: { kind: 'stage', cli: 'copilot' },
      platform: 'darwin',
      startup: COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH,
    },
    {
      name: 'Copilot on its first launch, which draws the prompt after the settle delay',
      pending: { kind: 'stage', cli: 'copilot' },
      platform: 'darwin',
      startup: COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH,
    },
    {
      name: 'Copilot in 236 columns, which draws the prompt late and wide',
      pending: { kind: 'stage', cli: 'copilot' },
      platform: 'darwin',
      startup: COPILOT_STARTUP_IN_FRESH_FOLDER_IN_A_236_COLUMN_TERMINAL,
    },
    {
      name: 'Copilot in 8 rows, where it shortens the prompt',
      pending: { kind: 'stage', cli: 'copilot' },
      platform: 'darwin',
      startup: COPILOT_STARTUP_IN_FRESH_FOLDER_IN_AN_8_ROW_TERMINAL,
    },
    {
      name: 'Copilot on its first launch on Windows',
      pending: { kind: 'inject', cli: 'copilot' },
      platform: 'win32',
      startup: COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH,
    },
  ] as const)(
    '$name gets nothing before the answer, then the text once',
    ({ pending, platform, startup }) => {
      const { settled, print } = startingCli(pending, platform);

      print(startup.beforeTrustPrompt);
      vi.advanceTimersByTime(startup.trustPromptDrawnAfterMs);
      expect(settled).toEqual([]);
      print(startup.trustPrompt);
      vi.advanceTimersByTime(PERSON_READS_THE_TRUST_PROMPT_MS);
      expect(settled).toEqual([]);

      print(startup.afterTrustAnswered);
      vi.advanceTimersByTime(STAGE_PASTE_CAP_MS);
      expect(settled).toEqual(['deliver']);
      vi.advanceTimersByTime(STAGE_PASTE_CAP_MS);
      expect(settled).toEqual(['deliver']);
    },
  );

  test.for([
    { shell: 'zsh', prompt: ZSH_PROMPT },
    { shell: 'a shell without bracketed paste', prompt: BASH_3_2_PROMPT },
  ])(
    'text for a Claude Code the person did not trust never reaches $shell, nor a Claude Code they start later',
    ({ prompt }) => {
      const { trustPrompt, afterTrustAnswered } = CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER;
      const { settled, print } = startingCli({ kind: 'stage', cli: 'claude' });
      print(trustPrompt);
      vi.advanceTimersByTime(PERSON_READS_THE_TRUST_PROMPT_MS);

      print([afterTrustAnswered[0], prompt]);
      vi.advanceTimersByTime(STAGE_PASTE_CAP_MS);
      print([`claude${BRACKETED_PASTE_OFF}\r\r\n`, ...trustPrompt, ...afterTrustAnswered]);
      vi.advanceTimersByTime(STAGE_PASTE_CAP_MS);

      expect(settled).toEqual(['drop']);
    },
  );

  test.for([
    { name: 'zsh', declined: COPILOT_TRUST_DECLINED_IN_FRESH_FOLDER, prompt: ZSH_PROMPT },
    {
      name: 'a shell whose prompt draws the arrow Copilot draws',
      declined: COPILOT_TRUST_DECLINED_IN_FRESH_FOLDER,
      prompt: BASH_PROMPT_WITH_A_STYLE_RESET_BEFORE_ITS_ARROW,
    },
    {
      name: 'zsh in 8 rows',
      declined: COPILOT_TRUST_DECLINED_IN_AN_8_ROW_TERMINAL,
      prompt: ZSH_PROMPT,
    },
  ])(
    'text for a Copilot the person did not trust never reaches $name, nor a Copilot they start right away',
    ({ declined, prompt }) => {
      const { settled, print } = startingCli({ kind: 'stage', cli: 'copilot' });
      print(declined.beforeTrustPrompt);
      vi.advanceTimersByTime(declined.trustPromptDrawnAfterMs);
      print(declined.trustPrompt);
      vi.advanceTimersByTime(PERSON_READS_THE_TRUST_PROMPT_MS);

      print([...declined.afterTrustDeclined, prompt]);
      vi.advanceTimersByTime(1_000);
      const relaunch = COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH;
      print([
        ...relaunch.beforeTrustPrompt,
        ...relaunch.trustPrompt,
        ...relaunch.afterTrustAnswered,
      ]);
      vi.advanceTimersByTime(PERSON_READS_THE_TRUST_PROMPT_MS);

      expect(settled).toEqual(['drop']);
    },
  );

  test('text never reaches the shell when Copilot exits right after the person trusts the folder', () => {
    const startup = COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH;
    const { settled, print } = startingCli({ kind: 'stage', cli: 'copilot' });
    print([...startup.beforeTrustPrompt, ...startup.trustPrompt]);
    vi.advanceTimersByTime(PERSON_READS_THE_TRUST_PROMPT_MS);

    print([
      ...startup.afterTrustAnswered,
      ...COPILOT_TRUST_DECLINED_IN_FRESH_FOLDER.afterTrustDeclined,
      ZSH_PROMPT,
    ]);
    vi.advanceTimersByTime(STAGE_PASTE_CAP_MS);

    expect(settled).toEqual(['drop']);
  });
});

describe('a prompt that is part of the command', () => {
  const SHELL_GREETING = ['Welcome\r\n', '\x1b]2;ada@mac:~\x07\x1b]1;~\x07'];
  const { beforeTrustPrompt, trustPrompt, afterTrustAnswered } =
    COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH;
  const asking = [
    { cli: 'claude', ...CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER, beforeTrustPrompt: [] },
    { cli: 'copilot', beforeTrustPrompt, trustPrompt, afterTrustAnswered },
  ] as const;

  test.for(asking)(
    '$cli has it once the person trusts the folder, however late the question comes',
    ({ cli, beforeTrustPrompt, trustPrompt, afterTrustAnswered }) => {
      const { settled, print } = startingCli({ kind: 'command', cli });
      print(SHELL_GREETING);
      vi.advanceTimersByTime(RUNNING_SIGNATURE_WAIT_MS - 1);
      print([...beforeTrustPrompt, ...trustPrompt]);
      vi.advanceTimersByTime(PERSON_READS_THE_TRUST_PROMPT_MS);
      expect(settled).toEqual([]);

      print(afterTrustAnswered);
      vi.advanceTimersByTime(STAGE_PASTE_CAP_MS);
      expect(settled).toEqual(['deliver']);
    },
  );

  test('Claude Code does not have it when the person does not trust the folder', () => {
    const { settled, print } = startingCli({ kind: 'command', cli: 'claude' });
    print([...SHELL_GREETING, ...CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER.trustPrompt]);
    print([BRACKETED_PASTE_OFF, BASH_3_2_PROMPT]);
    vi.advanceTimersByTime(RUNNING_SIGNATURE_WAIT_MS - 1);
    expect(settled).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(settled).toEqual(['drop']);
  });

  test.for([
    { cli: 'claude', output: CLAUDE_CODE_STARTUP_IN_TRUSTED_FOLDER },
    { cli: 'copilot', output: COPILOT_STARTUP_IN_TRUSTED_FOLDER },
  ] as const)('$cli has it as soon as it runs in a folder it trusts', ({ cli, output }) => {
    const { settled, print } = startingCli({ kind: 'command', cli });
    print(SHELL_GREETING);
    expect(settled).toEqual([]);
    print(output);
    expect(settled).toEqual(['deliver']);
  });

  test('a new screen that shows neither a question nor a known sign counts as having it', () => {
    const { settled, print } = startingCli({ kind: 'command', cli: 'claude' });
    print(SHELL_GREETING);
    vi.advanceTimersByTime(RUNNING_SIGNATURE_WAIT_MS - 1);
    expect(settled).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(settled).toEqual(['deliver']);
  });
});

describe('a CLI in a folder it already trusts', () => {
  test('Claude Code gets the text once, within the cap', () => {
    const { settled, print } = startingCli({ kind: 'stage', cli: 'claude' });
    print(CLAUDE_CODE_STARTUP_IN_TRUSTED_FOLDER);
    vi.advanceTimersByTime(2 * STAGE_PASTE_CAP_MS);
    expect(settled).toEqual(['deliver']);
  });

  const staged = {
    pending: { kind: 'stage', cli: 'copilot' },
    platform: 'darwin',
    settleMs: STAGE_PASTE_SETTLE_MS,
  } as const;
  const onWindows = windowsTiming('copilot');
  test('a new Copilot screen without a recognizable input still gets the text once', () => {
    const { settled, print } = startingCli(staged.pending);
    print(['Starting Copilot']);
    vi.advanceTimersByTime(11_999);
    expect(settled).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(settled).toEqual(['deliver']);
    print(COPILOT_STARTUP_IN_TRUSTED_FOLDER);
    vi.runAllTimers();
    expect(settled).toEqual(['deliver']);
  });

  test.for([
    { drawn: 'early', drawnAfterMs: STAGE_PASTE_SETTLE_MS, ...staged },
    { drawn: 'after a slow start', drawnAfterMs: 8_000, ...staged },
    {
      drawn: 'after a slow start on Windows',
      drawnAfterMs: 8_000,
      pending: { kind: 'inject', cli: 'copilot' },
      platform: 'win32',
      settleMs: onWindows.settleMs,
    },
    {
      drawn: 'just before the cap',
      drawnAfterMs: STAGE_PASTE_CAP_MS - STAGE_PASTE_SETTLE_MS / 2,
      ...staged,
    },
    {
      drawn: 'just before the cap on Windows',
      drawnAfterMs: onWindows.capMs - onWindows.settleMs / 2,
      pending: { kind: 'inject', cli: 'copilot' },
      platform: 'win32',
      settleMs: onWindows.settleMs,
    },
  ] as const)(
    'Copilot that draws its input $drawn gets the text a full settle delay after that draw',
    ({ drawnAfterMs, pending, platform, settleMs }) => {
      const beforeItsInput = COPILOT_STARTUP_IN_TRUSTED_FOLDER.slice(0, COPILOT_INPUT_DRAWN_AT);
      expect(beforeItsInput.join('')).toContain(BRACKETED_PASTE_ON);
      const { settled, print } = startingCli(pending, platform);
      print(beforeItsInput);
      vi.advanceTimersByTime(drawnAfterMs);
      expect(settled).toEqual([]);

      print(COPILOT_STARTUP_IN_TRUSTED_FOLDER.slice(COPILOT_INPUT_DRAWN_AT));
      vi.advanceTimersByTime(settleMs - 1);
      expect(settled).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(settled).toEqual(['deliver']);
    },
  );
});

describe.for([
  {
    name: 'text staged for review',
    pending: { kind: 'stage', cli: 'claude' },
    platform: 'darwin',
    settleMs: STAGE_PASTE_SETTLE_MS,
    capMs: STAGE_PASTE_CAP_MS,
  },
  {
    name: 'a prompt for a CLI on Windows',
    pending: { kind: 'inject', cli: 'codex' },
    platform: 'win32',
    settleMs: windowsTiming('codex').settleMs,
    capMs: windowsTiming('codex').capMs,
  },
] as const)('$name', ({ pending, platform, settleMs, capMs }) => {
  test('waits for the first output however slowly the shell starts, then for the cap', () => {
    const { settled, print } = startingCli(pending, platform);
    vi.advanceTimersByTime(2 * capMs);
    expect(settled).toEqual([]);

    print(['starting\r\n']);
    vi.advanceTimersByTime(capMs - 1);
    expect(settled).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(settled).toEqual(['deliver']);
  });

  test('goes a settle delay after the CLI turns bracketed paste on, once', () => {
    const { settled, print } = startingCli(pending, platform);
    print(['starting\r\n']);
    vi.advanceTimersByTime(settleMs);
    print([BRACKETED_PASTE_ON]);
    vi.advanceTimersByTime(settleMs - 1);
    expect(settled).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(settled).toEqual(['deliver']);
    vi.advanceTimersByTime(2 * capMs);
    expect(settled).toEqual(['deliver']);
  });
});

test.for([
  { kind: 'inject', cli: 'hermes' },
  { kind: 'stage', cli: 'codex' },
] as const)('drops $kind immediately when $cli exits during the settle delay', (pending) => {
  const { settled, print, close } = startingCli(pending);
  print([BRACKETED_PASTE_ON]);
  expect(settled).toEqual([]);
  close('cli-exited');
  expect(settled).toEqual(['drop']);
  print([ZSH_PROMPT]);
  vi.runAllTimers();
  expect(settled).toEqual(['drop']);
});

test('a Hermes that takes as long to start as its slowest published cold start still gets the prompt', () => {
  const { settled, print } = startingCli({ kind: 'inject', cli: 'hermes' });
  print(['Welcome\r\n']);
  vi.advanceTimersByTime(HERMES_PUBLISHED_COLD_START_MS);
  expect(settled).toEqual([]);
  print([BRACKETED_PASTE_ON]);
  vi.runAllTimers();
  expect(settled).toEqual(['deliver']);
});

test('drops the Hermes prompt at the cap if the CLI never signals readiness', () => {
  const { settled, print } = startingCli({ kind: 'inject', cli: 'hermes' });
  const { capMs } = startupInjectionFor('hermes', 'darwin') ?? {};
  if (capMs === undefined) throw new Error('Hermes takes no startup paste on macOS');
  print(['Starting Hermes\r\n']);
  vi.advanceTimersByTime(capMs - 1);
  expect(settled).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(settled).toEqual(['drop']);
  print([ZSH_PROMPT]);
  vi.runAllTimers();
  expect(settled).toEqual(['drop']);
});

test('output from before the text was due counts as the first output, and a closed terminal gets nothing', () => {
  const shown = startingCli({ kind: 'stage', cli: 'claude' }, 'darwin', true);
  const closed = startingCli({ kind: 'stage', cli: 'claude' }, 'darwin', true);
  vi.advanceTimersByTime(STAGE_PASTE_CAP_MS - 1);
  expect(shown.settled).toEqual([]);
  closed.close();
  vi.advanceTimersByTime(1);
  expect(shown.settled).toEqual(['deliver']);
  expect(closed.settled).toEqual([]);
});
