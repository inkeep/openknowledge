import {
  AGENT_REGISTRY,
  startupInjectionFor,
  TERMINAL_CLIS,
  type TerminalCli,
} from '@inkeep/openknowledge-core';
import { configure } from '@testing-library/react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ApplyAgentConnectionsResult } from '@/lib/agent-connections';
import { TerminalHostLeavingContext } from '@/lib/terminal-host-leaving';
import {
  CLAUDE_CODE_STARTUP_IN_TRUSTED_FOLDER,
  CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER,
} from './claude-code-startup-output.test-helper';
import { COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH } from './copilot-cli-startup-output.test-helper';
import {
  requestTerminalLaunch,
  subscribeToTerminalLaunchRequests,
  type TerminalLaunchIntent,
  terminalLaunchIntent,
} from './handoff/terminal-launch-events';
import { terminalAgentSnapshot } from './terminal-agent-connections.test-helper';
import {
  dropFiles,
  openTerminal,
  survivingShell,
  terminalHost,
} from './terminal-panel.test-helper';
import { RUNNING_SIGNATURE_WAIT_MS, STAGE_PASTE_CAP_MS } from './terminal-startup-delivery';

const { applyConnections } = vi.hoisted(() => ({
  applyConnections: vi.fn<() => Promise<ApplyAgentConnectionsResult>>(),
}));
vi.mock('@/lib/agent-connections', { spy: true });
const agentConnections = await import('@/lib/agent-connections');

const SHELL = 'live-terminal-1';
const STAGED = 'work on @notes.md\u0003\n\n';
const LABELED =
  'work on @notes.md<control-0003>\n\nControl characters in the text above are shown as <control-NNNN> labels; the source document holds the raw characters.\n\n';
const PROMPT = 'Read the plan';
const CLAUDE_CODE_TITLE = '\x1b]0;Claude Code\x07';
const NOTE = { note: 'The brain is "Wine". Read it with a command.' };
const promisesSettled = () => new Promise((resolve) => setTimeout(resolve));
const readiness = page.getByTestId('terminal-readiness-banner');
const missing = page.getByTestId('terminal-cli-missing-banner');
const unverified = page.getByTestId('terminal-cli-unverified-banner');
const unsent = page.getByRole('alert').filter({ hasText: "Couldn't send your prompt" });
const pathDrop = page.getByTestId('terminal-path-drop-notice-banner');
const HERMES_CAP_MS = startupInjectionFor('hermes', 'darwin')?.capMs ?? 0;

function answerConnections(connected: Parameters<typeof terminalAgentSnapshot>[0]) {
  applyConnections.mockResolvedValue({
    ok: true,
    report: { actions: [], conflicts: [], withheld: [] },
    snapshot: terminalAgentSnapshot(connected),
  });
}

function useFakeStartupClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

beforeEach(() => {
  vi.mocked(agentConnections.applyAgentConnectionIntents).mockImplementation(applyConnections);
  answerConnections(['claude', 'codex', 'hermes']);
});

describe('an agent CLI asked for in a new terminal', () => {
  test('starts with its prompt in the command and the checked approval, and nothing is typed', async () => {
    const host = terminalHost({
      claudePreflight: async () => ({
        claude: 'present',
        mcpPreApprovable: true,
        mcpServerName: 'open-knowledge',
        scratchNote: NOTE,
      }),
    });
    const terminal = openTerminal({
      host,
      launch: { prompt: 'Read the plan', cli: 'claude', nonce: 1 },
    });
    await terminal.running();
    expect(host.requests.create).toEqual([
      expect.objectContaining({
        launchCli: 'claude',
        launchCommand: {
          executable: 'claude',
          args: [
            '--settings',
            '{"enabledMcpjsonServers":["open-knowledge"]}',
            `${NOTE.note}\n\nRead the plan`,
          ],
        },
      }),
    ]);
    expect(terminal.typed()).toEqual([]);
    await expect.element(readiness).not.toBeInTheDocument();
  });

  test.for([
    { cli: 'claude', kind: 'missing', meant: { prompt: null, stagePaste: 'echo pwned\n' } },
    { cli: 'codex', kind: 'missing', meant: { prompt: null, stagePaste: 'echo pwned\n' } },
    { cli: 'hermes', kind: 'missing', meant: { prompt: 'echo pwned' } },
    { cli: 'cursor', kind: 'unverified', meant: { prompt: null, stagePaste: 'echo pwned\n' } },
  ] as const)(
    'that is $kind ($cli) opens a plain shell that says so even while it is starting, and what was meant for it ($meant) is never typed there',
    async ({ cli, kind, meant }) => {
      useFakeStartupClock();
      const host = terminalHost(
        kind === 'missing'
          ? {
              claudePreflight: async () => ({ claude: 'not-found' }),
              cliPreflight: async () => ({ onPath: 'not-found' }),
            }
          : { cliPreflight: async () => ({ onPath: 'unknown' }) },
      );
      const terminal = openTerminal({
        host,
        launch: { ...meant, cli, nonce: 1 },
      });
      await terminal.running();
      expect(host.requests.create).toEqual([
        expect.objectContaining({ launchCli: cli, launchCommand: undefined }),
      ]);
      const banner = kind === 'missing' ? missing : unverified;
      await expect.element(banner).toMatchTextContent(TERMINAL_CLIS[cli].bin);
      await expect.element(kind === 'missing' ? unverified : missing).not.toBeInTheDocument();
      const startingNotice = page.getByTestId('terminal-starting-notice').element();
      expect(startingNotice.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        banner.element().getBoundingClientRect().bottom,
      );
      terminal.print(SHELL, '$ \x1b[?2004h');
      await vi.advanceTimersByTimeAsync(2 * STAGE_PASTE_CAP_MS);
      expect(terminal.typed()).toEqual([]);

      if (cli !== 'claude') await banner.getByRole('button', { name: 'Dismiss' }).click();
      else terminal.exit({ ptyId: SHELL, exitCode: 0, signal: null });
      await expect.element(banner).not.toBeInTheDocument();
    },
  );

  test.for([
    {
      pasteMode: 'takes pastes whole',
      turnsOn: '\x1b[?2004h',
      sent: `\x1b[200~${LABELED}\x1b[201~`,
    },
    { pasteMode: 'does not', turnsOn: '', sent: LABELED },
  ])(
    'gets text staged for review once, never submitted, when it $pasteMode',
    async ({ turnsOn, sent }) => {
      useFakeStartupClock();
      const host = terminalHost();
      const start = host.terminal.start;
      host.terminal.start = async (ptyId) => {
        await start(ptyId);
        return { ok: true, replay: 'Codex', cols: 80, rows: 24 };
      };
      const terminal = openTerminal({
        host,
        launch: { prompt: null, cli: 'codex', nonce: 1, stagePaste: STAGED },
      });
      await terminal.running();
      if (turnsOn !== '') terminal.print(SHELL, turnsOn);
      await vi.advanceTimersByTimeAsync(2 * STAGE_PASTE_CAP_MS);
      expect(terminal.typed()).toEqual([sent]);
      await expect.element(terminal.input).toHaveFocus();
    },
  );

  test('does not paste into a late Copilot folder question', async () => {
    useFakeStartupClock();
    const terminal = openTerminal({
      launch: { prompt: null, cli: 'copilot', nonce: 1, stagePaste: PROMPT },
    });
    await terminal.running();
    const { beforeTrustPrompt, trustPrompt, afterTrustAnswered } =
      COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH;
    const sent = () => terminal.typed().filter((bytes) => bytes.includes(PROMPT));
    for (const chunk of beforeTrustPrompt) terminal.print(SHELL, chunk);
    await vi.advanceTimersByTimeAsync(6_000);
    for (const chunk of trustPrompt) terminal.print(SHELL, chunk);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent()).toEqual([]);
    for (const chunk of afterTrustAnswered) terminal.print(SHELL, chunk);
    await vi.advanceTimersByTimeAsync(STAGE_PASTE_CAP_MS);
    expect(sent()).toHaveLength(1);
  });

  test.for([
    { answer: 'trusts', outcome: 'gives it the text once', output: [] },
    { answer: 'does not trust', outcome: 'types nothing at the shell', output: ['bash-3.2$ '] },
  ])(
    'that asks to trust the folder gets nothing until the person answers; one who $answer it $outcome',
    async ({ answer, output }) => {
      useFakeStartupClock();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const terminal = openTerminal({
        launch: { prompt: null, cli: 'claude', nonce: 1, stagePaste: 'Draft a summary' },
      });
      await terminal.running();
      const drafts = () => terminal.typed().filter((data) => data.includes('Draft'));
      const { trustPrompt, afterTrustAnswered } = CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER;
      for (const chunk of trustPrompt) terminal.print(SHELL, chunk);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(drafts()).toEqual([]);
      const [left] = afterTrustAnswered;
      for (const chunk of answer === 'trusts' ? afterTrustAnswered : [left, ...output])
        terminal.print(SHELL, chunk);
      await vi.advanceTimersByTimeAsync(2 * STAGE_PASTE_CAP_MS);
      expect(drafts()).toEqual(answer === 'trusts' ? ['\x1b[200~Draft a summary\x1b[201~'] : []);
    },
  );

  test('that takes its prompt typed gets it submitted, except on Windows, where it is left for the person to send', async () => {
    useFakeStartupClock();
    const prompt = 'review {"quoted":"JSON"}; & calc';
    const inSessionFolder = () =>
      terminalHost({
        claudePreflight: async () => ({ claude: 'present', scratchNote: NOTE }),
        cliPreflight: async () => ({ onPath: 'present', scratchNote: NOTE }),
      });
    const pasted = `\x1b[200~${NOTE.note}\n\n${prompt}\x1b[201~`;
    const hermes = openTerminal({
      host: inSessionFolder(),
      launch: { prompt, cli: 'hermes', nonce: 1 },
    });
    await hermes.running();
    expect(hermes.requests.create).toEqual([
      expect.objectContaining({ launchCommand: { executable: 'hermes', args: ['chat'] } }),
    ]);
    hermes.print(SHELL, '\x1b[?2004h');
    await vi.advanceTimersByTimeAsync(startupInjectionFor('hermes', 'darwin')?.capMs ?? 0);
    expect(hermes.typed()).toEqual([`${pasted}\r`]);
    hermes.unmount();

    const windows = openTerminal({
      host: inSessionFolder(),
      platform: 'win32',
      launch: { prompt, cli: 'claude', nonce: 1 },
    });
    await windows.running();
    expect(JSON.stringify(windows.requests.create)).not.toContain('calc');
    for (const chunk of CLAUDE_CODE_STARTUP_IN_TRUSTED_FOLDER) windows.print(SHELL, chunk);
    await vi.advanceTimersByTimeAsync(startupInjectionFor('claude', 'win32')?.capMs ?? 0);
    expect(windows.typed().filter((data) => /calc|\r/.test(data))).toEqual([pasted]);
    await expect
      .element(page.getByTestId('terminal-manual-submit-notice-banner'))
      .toMatchTextContent('not submitted automatically');
  });
});

describe('a terminal opened for no agent CLI', () => {
  const login = {
    executable: '/rt/bin/npx',
    args: ['-y', '@augmentcode/auggie@1.2.3', '--acp', 'login'],
    env: { AUGGIE_LOGIN_FLOW: 'terminal' },
    pathPrepend: ['/rt/bin'],
    cwd: '/private/npx',
  };
  test.for([
    {
      name: 'a sign-in command',
      props: {
        launch: { prompt: null, cli: null, command: login, label: 'Log in with Auggie', nonce: 1 },
      },
      command: login,
    },
    { name: 'git status', props: { commandId: 'git-status' }, command: 'git status' },
    { name: 'a plain shell', props: {}, command: undefined },
  ] as const)(
    'runs $name, and the same on Try again, asks about no agent CLI and shows no notice about one',
    async ({ props, command }) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      const asked = vi.fn(async () => Promise.reject(new Error('no CLI was asked for')));
      const host = terminalHost({ claudePreflight: asked, cliPreflight: asked });
      const { create } = host.terminal;
      const creates = vi.fn(create).mockRejectedValueOnce(new Error('no terminal host'));
      host.terminal.create = creates;
      const terminal = openTerminal({ host, ...props });
      await page.getByRole('button', { name: 'Try again' }).click();
      await terminal.running();
      const asWanted = expect.objectContaining({ launchCommand: command, launchCli: undefined });
      expect(creates.mock.calls).toEqual([[asWanted], [asWanted]]);
      expect(asked).not.toHaveBeenCalled();
      expect(terminal.typed()).toEqual([]);
      for (const notice of [readiness, missing, unverified])
        await expect.element(notice).not.toBeInTheDocument();
    },
  );
});

describe('a shell kept from before a reload, still carrying the launch it was opened with', () => {
  const launch = { prompt: 'hi', cli: 'claude', nonce: 1 } as const;

  test('is not launched into again, and is asked nothing about its CLI', async () => {
    const host = terminalHost({ claudePreflight: async () => ({ claude: 'not-found' }) });
    const survivor = await survivingShell(host, '$ ');
    const terminal = openTerminal({ host, adoptPtyId: survivor, launch });
    await terminal.running();
    expect(host.requests.create).toHaveLength(1);
    expect(terminal.typed()).toEqual([]);
    await expect.element(missing).not.toBeInTheDocument();
  });

  test('gives way to a plain shell when it is gone', async () => {
    const adopt = async () => ({ ok: false, reason: 'unknown-session' }) as const;
    const terminal = openTerminal({
      host: terminalHost({ adopt }),
      adoptPtyId: 'pty-gone',
      launch,
    });
    await terminal.running();
    expect(terminal.requests.create).toEqual([
      expect.objectContaining({ launchCommand: undefined, launchCli: undefined }),
    ]);
    expect(terminal.typed()).toEqual([]);
  });
});

test.for([
  { cli: 'claude', what: 'its prompt', given: { prompt: PROMPT }, typed: [] },
  {
    cli: 'codex',
    what: 'the passage staged for it',
    given: { prompt: null, stagePaste: STAGED },
    typed: [LABELED],
  },
] as const)(
  'connecting the tools of a running $cli and restarting it ends its shell first, then launches the same agent with $what',
  async ({ cli, given, typed }) => {
    useFakeStartupClock();
    const mcp = AGENT_REGISTRY[cli].satisfiers.find((satisfier) => satisfier.piece === 'mcp');
    if (mcp === undefined) throw new Error(`${cli} has no MCP entry to install`);
    answerConnections([]);
    const order: string[] = [];
    const host = terminalHost();
    const { create, kill } = host.terminal;
    host.terminal.create = async (request) => {
      order.push(`create ${request.launchCli}`);
      return create(request);
    };
    host.terminal.kill = async (ptyId) => {
      order.push(`kill ${ptyId}`);
      await kill(ptyId);
    };
    const terminal = openTerminal({ host, launch: { ...given, cli, nonce: 1 } });
    await terminal.running();
    terminal.print(SHELL, 'ready');
    await vi.advanceTimersByTimeAsync(STAGE_PASTE_CAP_MS);
    expect(terminal.typed()).toEqual(typed);
    await readiness.getByRole('button', { name: 'Connect tools' }).click();
    applyConnections.mockResolvedValue({
      ok: true,
      snapshot: terminalAgentSnapshot([cli]),
      report: {
        actions: [
          {
            satisfierId: mcp.id,
            agentId: cli,
            piece: 'mcp',
            scope: mcp.scope,
            kind: mcp.kind,
            desired: 'present',
            action: 'written',
          },
        ],
        conflicts: [],
        withheld: [],
      },
    });
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    expect(order).toEqual([`create ${cli}`]);

    await userEvent.click(page.getByRole('button', { name: 'Restart terminal' }));
    await expect.poll(() => host.requests.start).toEqual([SHELL, 'live-terminal-2']);
    expect(order).toEqual([`create ${cli}`, `kill ${SHELL}`, `create ${cli}`]);
    expect(host.requests.create[1]?.launchCommand).toMatchObject({ executable: cli });
    await expect.element(page.getByTestId('terminal-restart-banner')).not.toBeInTheDocument();
    await terminal.running();
    terminal.print('live-terminal-2', 'ready');
    await vi.advanceTimersByTimeAsync(STAGE_PASTE_CAP_MS);
    const carries = given.prompt !== null;
    expect(carried(host)).toEqual([carries, carries]);
    expect(terminal.typed()).toEqual([...typed, ...typed]);
  },
);

const carried = (host: ReturnType<typeof terminalHost>) =>
  host.requests.create.map((request) => JSON.stringify(request.launchCommand).includes(PROMPT));

describe('Restart terminal after the shell of an agent CLI has ended', () => {
  test.for([
    { how: 'given a prompt', launch: { prompt: PROMPT, cli: 'claude', nonce: 1 }, first: PROMPT },
    {
      how: 'given a passage to send later',
      launch: { prompt: null, stagePaste: STAGED, cli: 'claude', nonce: 1 },
      first: null,
    },
  ] as const)('starts the same agent again without what it was $how', async ({ launch, first }) => {
    useFakeStartupClock();
    const terminal = openTerminal({ launch });
    const restart = page.getByRole('button', { name: 'Restart terminal' });
    for (const shell of [SHELL, 'live-terminal-2']) {
      await terminal.running();
      terminal.print(shell, 'Claude Code');
      await vi.advanceTimersByTimeAsync(STAGE_PASTE_CAP_MS);
      terminal.exit({ ptyId: shell, exitCode: 0, signal: null });
      await restart.click();
    }
    await expect.poll(() => terminal.requests.create).toHaveLength(3);
    expect(terminal.requests.create.map((request) => request.launchCli)).toEqual(
      Array(3).fill('claude'),
    );
    expect(carried(terminal.host)).toEqual([first !== null, false, false]);
    expect(terminal.typed()).toEqual(first === null ? [LABELED] : []);
  });

  test.for([
    {
      what: 'a passage that waited at the folder question',
      launch: { prompt: null, stagePaste: STAGED, cli: 'claude', nonce: 1 },
      firstPrints: CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER.trustPrompt,
      thenPrints: CLAUDE_CODE_STARTUP_IN_TRUSTED_FOLDER,
      sent: `\x1b[200~${LABELED}\x1b[201~`,
    },
    {
      what: 'a prompt that was still to be typed',
      launch: { prompt: PROMPT, cli: 'hermes', nonce: 1 },
      firstPrints: ['Hermes is starting'],
      thenPrints: ['\x1b[?2004h'],
      sent: `\x1b[200~${PROMPT}\x1b[201~\r`,
    },
  ] as const)(
    'gives the agent $what when its shell ended',
    async ({ launch, firstPrints, thenPrints, sent }) => {
      useFakeStartupClock();
      const terminal = openTerminal({ launch });
      const given = () => terminal.typed().filter((data) => /notes\.md|Read/.test(data));
      await terminal.running();
      for (const chunk of firstPrints) terminal.print(SHELL, chunk);
      terminal.exit({ ptyId: SHELL, exitCode: 0, signal: null });
      await page.getByRole('button', { name: 'Restart terminal' }).click();
      await expect.poll(() => terminal.requests.start).toEqual([SHELL, 'live-terminal-2']);
      await terminal.running();
      expect(given()).toEqual([]);
      for (const chunk of thenPrints) terminal.print('live-terminal-2', chunk);
      await vi.advanceTimersByTimeAsync(
        startupInjectionFor(launch.cli, 'darwin')?.capMs ?? STAGE_PASTE_CAP_MS,
      );
      expect(given()).toEqual([sent]);
    },
  );

  test('still gives the prompt to an agent that was not installed the first time', async () => {
    const claudePreflight = vi
      .fn(async () => ({ claude: 'present' }) as const)
      .mockResolvedValueOnce({ claude: 'not-found' } as never);
    const terminal = openTerminal({
      host: terminalHost({ claudePreflight }),
      launch: { prompt: PROMPT, cli: 'claude', nonce: 1 },
    });
    await terminal.running();
    await expect.element(missing).toBeVisible();
    terminal.exit({ ptyId: SHELL, exitCode: 0, signal: null });
    await page.getByRole('button', { name: 'Restart terminal' }).click();
    await expect.poll(() => terminal.requests.create).toHaveLength(2);
    expect(terminal.requests.create[0]?.launchCommand).toBeUndefined();
    expect(JSON.stringify(terminal.requests.create[1]?.launchCommand)).toContain(PROMPT);
  });
});

describe('a prompt sent from a box that waits to hear whether an agent CLI got it', () => {
  function sentFromBox(cli: TerminalCli = 'claude', resume?: () => boolean, stage = false) {
    const answers: boolean[] = [];
    const sent: TerminalLaunchIntent[] = [];
    const target = new EventTarget();
    subscribeToTerminalLaunchRequests((request) => {
      sent.push(terminalLaunchIntent(request, 1));
    }, target);
    requestTerminalLaunch(
      PROMPT,
      cli,
      { stage, resume, onSettled: (got) => answers.push(got) },
      target,
    );
    const [launch] = sent;
    if (launch === undefined) throw new Error('nothing was asked of the terminal');
    return { launch, answers };
  }

  test.for([
    { when: 'before attachment', cli: 'hermes' },
    { when: 'during start', cli: 'codex' },
    { when: 'after start', cli: 'hermes' },
    { when: 'after start', cli: 'claude' },
    { when: 'while settling', cli: 'hermes' },
    { when: 'while settling', cli: 'codex' },
  ] as const)(
    'returns the text when $cli exits $when and writes nothing to the shell',
    async ({ when, cli }) => {
      useFakeStartupClock();
      const { launch, answers } = sentFromBox(cli, undefined, cli === 'codex');
      const host = terminalHost();
      const { create, start } = host.terminal;
      const exited = () => host.notify({ ptyId: SHELL, notice: 'launch-exited' });
      host.terminal.create = async (request) => {
        const result = await create(request);
        if (when === 'before attachment') exited();
        return result;
      };
      host.terminal.start = async (ptyId) => {
        const result = await start(ptyId);
        if (when === 'during start') exited();
        return result;
      };
      const terminal = openTerminal({ host, launch });
      await terminal.running();
      expect(host.requests.start).toEqual([SHELL]);
      if (when === 'while settling') terminal.print(SHELL, '\x1b[?2004h');
      if (when === 'after start' || when === 'while settling') exited();
      const receiptAtExit = [...answers];
      terminal.print(SHELL, '$ \x1b[?2004h');
      await vi.advanceTimersByTimeAsync(2 * STAGE_PASTE_CAP_MS);
      expect(terminal.typed()).toEqual([]);
      expect(receiptAtExit).toEqual([false]);
      expect(answers).toEqual([false]);
      expect(terminal.status()).toBe('running');
    },
  );

  test('returns the prompt without typing when Hermes never signals readiness', async () => {
    useFakeStartupClock();
    const { launch, answers } = sentFromBox('hermes');
    const terminal = openTerminal({ launch });
    await terminal.running();
    expect(terminal.requests.create[0]?.launchCommand).toEqual({
      executable: 'hermes',
      args: ['chat'],
    });
    terminal.print(SHELL, 'Starting Hermes\r\n');
    await vi.advanceTimersByTimeAsync(HERMES_CAP_MS);
    expect(terminal.typed()).toEqual([]);
    expect(answers).toEqual([false]);
    await expect.element(unsent).not.toBeInTheDocument();
  });

  const pressing = (keys: string) => () => userEvent.keyboard(keys);
  const pasting = (text: string) => async (input: Element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    input.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  test.for([
    { cli: 'hermes', what: 'Ctrl+C', enter: pressing('{Control>}c{/Control}'), sends: '\x03' },
    { cli: 'codex', what: 'Ctrl+C', enter: pressing('{Control>}c{/Control}'), sends: '\x03' },
    { cli: 'hermes', what: 'Ctrl+\\', enter: pressing('{Control>}\\{/Control}'), sends: '\x1c' },
    { cli: 'hermes', what: 'a paste holding Ctrl+C', enter: pasting('a\x03b'), sends: 'a\x03b' },
  ] as const)(
    'returns the text when $what interrupts $cli while it starts, and only that input reaches the shell',
    async ({ cli, enter, sends }) => {
      useFakeStartupClock();
      const { launch, answers } = sentFromBox(cli, undefined, cli === 'codex');
      const terminal = openTerminal({ launch });
      await terminal.running();
      await expect.element(terminal.input).toHaveFocus();
      await enter(terminal.input.element());
      await expect.poll(terminal.typed).toEqual([sends]);
      terminal.print(SHELL, '$ \x1b[?2004h');
      await vi.advanceTimersByTimeAsync(2 * HERMES_CAP_MS);
      expect(terminal.typed()).toEqual([sends]);
      expect(answers).toEqual([false]);
      expect(terminal.status()).toBe('running');
    },
  );

  function refusingOnce(host: ReturnType<typeof terminalHost>) {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const { create } = host.terminal;
    host.terminal.create = async (request) => {
      const created = await create(request);
      if (host.requests.create.length === 1) throw new Error('no terminal host');
      return created;
    };
    return host;
  }

  test('is told once that it did, also where React mounts twice and after the agent has ended', async () => {
    configure({ reactStrictMode: true });
    onTestFinished(() => configure({ reactStrictMode: false }));
    const { launch, answers } = sentFromBox();
    const checks = vi.fn(async () => ({ claude: 'present' }) as const);
    const terminal = openTerminal({ launch, host: terminalHost({ claudePreflight: checks }) });
    expect(checks).toHaveBeenCalledTimes(2);
    await terminal.running();
    expect(answers).toEqual([]);
    terminal.print(SHELL, CLAUDE_CODE_TITLE);
    expect(answers).toEqual([true]);
    terminal.exit({ ptyId: SHELL, exitCode: 0, signal: null });
    await expect.poll(terminal.status).toBe('exited');
    terminal.unmount();
    await Promise.resolve();
    expect(answers).toEqual([true]);
  });

  test('is told that it did after a while when the agent greets with words the app does not know', async () => {
    useFakeStartupClock();
    const { launch, answers } = sentFromBox();
    const terminal = openTerminal({ launch });
    await terminal.running();
    await vi.advanceTimersByTimeAsync(RUNNING_SIGNATURE_WAIT_MS);
    terminal.print(SHELL, 'Welcome\r\n');
    expect(answers).toEqual([]);
    await vi.advanceTimersByTimeAsync(RUNNING_SIGNATURE_WAIT_MS);
    expect(answers).toEqual([true]);
  });

  test('keeps it when the terminal refuses, and Try again then starts the agent without it', async () => {
    const { launch, answers } = sentFromBox();
    const host = refusingOnce(terminalHost());
    const terminal = openTerminal({ host, launch });
    await page.getByRole('button', { name: 'Try again' }).click();
    await terminal.running();
    expect(host.requests.create.map((request) => request.launchCli)).toEqual(['claude', 'claude']);
    expect(carried(host)).toEqual([true, false]);
    expect(answers).toEqual([false]);
  });

  test.for([
    {
      how: 'never started',
      prints: [],
      exit: { neverStarted: true, error: 'posix_spawnp failed' },
    },
    { how: 'ended without a word', prints: [], exit: { exitCode: 1, signal: null } },
    {
      how: 'greeted and ended before the agent ran',
      prints: ['Welcome\r\n'],
      exit: { exitCode: 1, signal: null },
    },
    {
      how: 'went down with its host before a word',
      prints: [],
      exit: { exitCode: 1, signal: null, hostExited: true },
    },
  ] as const)('keeps it when the shell $how', async ({ prints, exit }) => {
    const { launch, answers } = sentFromBox();
    const terminal = openTerminal({ launch });
    await terminal.running();
    for (const chunk of prints) terminal.print(SHELL, chunk);
    terminal.exit({ ptyId: SHELL, ...exit });
    await expect.poll(terminal.status).toBe('exited');
    expect(answers).toEqual([false]);
    terminal.unmount();
    expect(terminal.listeners()).toBe(0);
  });

  test('is not there for a menu, whose Try again still carries the prompt', async () => {
    const host = refusingOnce(terminalHost());
    const terminal = openTerminal({ host, launch: { prompt: PROMPT, cli: 'claude', nonce: 1 } });
    await page.getByRole('button', { name: 'Try again' }).click();
    await terminal.running();
    expect(carried(host)).toEqual([true, true]);
  });

  test('is not there for a menu, whose terminal says the prompt was not sent and sends it on Restart terminal', async () => {
    useFakeStartupClock();
    const terminal = openTerminal({ launch: { prompt: PROMPT, cli: 'hermes', nonce: 1 } });
    await terminal.running();
    terminal.print(SHELL, 'Starting Hermes\r\n');
    await vi.advanceTimersByTimeAsync(HERMES_CAP_MS);
    await expect.element(unsent).toBeVisible();
    expect(terminal.typed()).toEqual([]);

    await unsent.getByRole('button', { name: 'Restart terminal' }).click();
    await expect.poll(() => terminal.requests.start).toEqual([SHELL, 'live-terminal-2']);
    await terminal.running();
    await expect.element(unsent).not.toBeInTheDocument();
    terminal.print('live-terminal-2', '\x1b[?2004h');
    await vi.advanceTimersByTimeAsync(HERMES_CAP_MS);
    expect(terminal.typed()).toEqual([`\x1b[200~${PROMPT}\x1b[201~\r`]);
    await expect.element(unsent).not.toBeInTheDocument();
  });

  const { trustPrompt, afterTrustAnswered } = CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER;
  test.for([
    { launched: 'with a prompt', prompt: PROMPT, says: 'that it was not sent', unsentNotices: 1 },
    { launched: 'without a prompt', prompt: null, says: 'nothing of one', unsentNotices: 0 },
  ] as const)(
    'is not there for a menu, whose terminal says $says, beside a dropped-file warning, when Claude started $launched and the person does not trust the folder',
    async ({ prompt, unsentNotices }) => {
      const terminal = openTerminal({ launch: { prompt, cli: 'claude', nonce: 1 } });
      await terminal.running();
      for (const chunk of [...trustPrompt, afterTrustAnswered[0]]) terminal.print(SHELL, chunk);
      terminal.notify({ ptyId: SHELL, notice: 'launch-exited' });
      dropFiles(terminal.box, ['a\nb.md']);
      await expect.element(pathDrop).toBeVisible();
      expect(unsent.elements()).toHaveLength(unsentNotices);
      expect(terminal.status()).toBe('running');

      if (unsentNotices === 0) return;
      await unsent.getByRole('button', { name: 'Restart terminal' }).click();
      await expect.poll(() => carried(terminal.host)).toEqual([true, true]);
    },
  );

  test.for(['linux', 'darwin', 'win32'] as const)(
    'returns the prompt after declining folder trust on %s and carries it on Restart terminal',
    async (platform) => {
      useFakeStartupClock();
      const { launch, answers } = sentFromBox();
      const terminal = openTerminal({ launch, platform });
      await terminal.running();
      terminal.print(SHELL, 'Welcome\r\n');
      if (platform !== 'win32') await vi.advanceTimersByTimeAsync(STAGE_PASTE_CAP_MS);
      for (const chunk of trustPrompt) terminal.print(SHELL, chunk);
      await vi.advanceTimersByTimeAsync(STAGE_PASTE_CAP_MS);
      expect(answers).toEqual([]);
      const [answered, ...running] = afterTrustAnswered;
      terminal.print(SHELL, answered);
      terminal.print(SHELL, '$ ');
      await vi.advanceTimersByTimeAsync(RUNNING_SIGNATURE_WAIT_MS);
      expect(answers).toEqual([false]);
      terminal.exit({ ptyId: SHELL, exitCode: 0, signal: null });
      await page.getByRole('button', { name: 'Restart terminal' }).click();
      await expect.poll(() => terminal.requests.start).toEqual([SHELL, 'live-terminal-2']);
      const inCommand = platform !== 'win32';
      expect(carried(terminal.host)).toEqual([inCommand, inCommand]);
      for (const chunk of [...trustPrompt, answered]) terminal.print('live-terminal-2', chunk);
      if (inCommand) await vi.advanceTimersByTimeAsync(STAGE_PASTE_CAP_MS + 1_000);
      for (const chunk of running) terminal.print('live-terminal-2', chunk);
      await vi.advanceTimersByTimeAsync(STAGE_PASTE_CAP_MS);
      expect(answers).toEqual([false, true]);
      expect(terminal.typed().filter((data) => data.includes(PROMPT))).toEqual(
        inCommand ? [] : [`\x1b[200~${PROMPT}\x1b[201~`],
      );
    },
  );

  test('stays out of Restart terminal when its box has other words by then', async () => {
    useFakeStartupClock();
    const { launch, answers } = sentFromBox('claude', () => false);
    const terminal = openTerminal({ launch });
    await terminal.running();
    for (const chunk of trustPrompt) terminal.print(SHELL, chunk);
    terminal.exit({ ptyId: SHELL, exitCode: 0, signal: null });
    await page.getByRole('button', { name: 'Restart terminal' }).click();
    await expect.poll(() => carried(terminal.host)).toEqual([true, false]);
    expect(answers).toEqual([false]);
  });

  test.for([
    {
      how: 'typed it',
      cli: 'hermes',
      platform: 'darwin',
      prints: ['\x1b[?2004h'],
      ends: false,
      typed: true,
    },
    {
      how: 'ended before it could be typed',
      cli: 'hermes',
      platform: 'darwin',
      prints: [],
      ends: true,
      typed: false,
    },
    {
      how: 'went back to its shell because the person did not trust the folder',
      cli: 'claude',
      platform: 'win32',
      prints: [...trustPrompt, afterTrustAnswered[0], 'PS C:\\brain> '],
      ends: false,
      typed: false,
    },
  ] as const)(
    'is told about an agent that takes it typed once the terminal $how',
    async ({ cli, platform, prints, ends, typed }) => {
      useFakeStartupClock();
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warned.mockRestore());
      const { launch, answers } = sentFromBox(cli);
      const terminal = openTerminal({ launch, platform });
      await terminal.running();
      expect(answers).toEqual([]);
      for (const chunk of prints) terminal.print(SHELL, chunk);
      if (ends) terminal.exit({ ptyId: SHELL, exitCode: 1, signal: null });
      else await vi.advanceTimersByTimeAsync(startupInjectionFor(cli, platform)?.capMs ?? 0);
      await expect.poll(() => answers).toEqual([typed]);
      expect(terminal.typed().some((data) => data.includes(PROMPT))).toBe(typed);
    },
  );

  test('keeps it when the terminal is closed while it starts', async () => {
    const { launch, answers } = sentFromBox();
    const checked = Promise.withResolvers<{ claude: 'present' }>();
    const host = terminalHost({ claudePreflight: () => checked.promise });
    const terminal = openTerminal({ host, launch });
    terminal.unmount();
    await expect.poll(() => answers).toEqual([false]);
    checked.resolve({ claude: 'present' });
    await promisesSettled();
    expect(host.requests.create).toEqual([]);
  });

  test.for([
    { cli: 'claude', got: true, how: 'carries it in its command' },
    { cli: 'hermes', got: false, how: 'was still to have it typed' },
  ] as const)(
    'is told $got when Home is left while the start of an agent that $how is under way',
    async ({ cli, got }) => {
      const { launch, answers } = sentFromBox(cli);
      const host = terminalHost();
      const { start } = host.terminal;
      const started = Promise.withResolvers<void>();
      host.terminal.start = async (ptyId) => {
        const answer = await start(ptyId);
        await started.promise;
        return answer;
      };
      const leaving = { current: false };
      const terminal = openTerminal({
        host,
        launch,
        wrap: (panel) => (
          <TerminalHostLeavingContext value={leaving}>{panel}</TerminalHostLeavingContext>
        ),
      });
      await expect.poll(() => host.requests.start).toEqual([SHELL]);
      leaving.current = true;
      terminal.unmount();
      started.resolve();
      await promisesSettled();
      expect(answers).toEqual(got ? [] : [false]);
      terminal.print(SHELL, CLAUDE_CODE_TITLE);
      expect(answers).toEqual([got]);
      expect(host.requests.kill).toEqual([]);
    },
  );
});
