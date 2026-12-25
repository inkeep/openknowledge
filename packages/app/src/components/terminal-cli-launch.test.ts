import type { TerminalScratchNote } from '@inkeep/openknowledge-core/handoff';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { ClaudeReadiness, CliReadiness, OkDesktopBridge } from '@/lib/desktop-bridge-types';
import type { TerminalCliLaunchIntent } from './handoff/terminal-launch-events';
import { resolveCliLaunch } from './terminal-cli-launch';

const SCRATCH_NOTE: TerminalScratchNote = { note: 'The brain is "Wine". Read it with a command.' };

function resolve(
  intent: Omit<TerminalCliLaunchIntent, 'nonce'>,
  {
    claude = { claude: 'present' },
    cli = [{ onPath: 'present' }],
    platform = 'darwin',
    cancelled = false,
  }: {
    readonly claude?: ClaudeReadiness | Error;
    readonly cli?: readonly (CliReadiness | Error)[];
    readonly platform?: OkDesktopBridge['platform'];
    readonly cancelled?: boolean;
  } = {},
) {
  const answerOf = <Answer>(answer: Answer | Error) => {
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const probed: string[] = [];
  const resolved = resolveCliLaunch(
    { nonce: 1, ...intent },
    {
      platform,
      cancelled: () => cancelled,
      terminal: {
        claudePreflight: async () => answerOf(claude),
        cliPreflight: async (id) => {
          probed.push(id);
          return answerOf(cli[Math.min(probed.length, cli.length) - 1]);
        },
      },
    },
  );
  return resolved.then((launch) => ({ launch, probed }));
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('whether the CLI is there to launch', () => {
  test.for([
    { answer: { claude: 'not-found' }, kind: 'not-found' },
    { answer: { claude: 'unknown' }, kind: 'unverified' },
    { answer: new Error('ipc closed'), kind: 'unverified' },
  ] as const)('Claude: $answer is $kind', async ({ answer, kind }) => {
    const { launch } = await resolve({ prompt: 'hi', cli: 'claude' }, { claude: answer });
    expect(launch).toEqual({ kind });
  });

  test.for([
    { answers: [{ onPath: 'not-found' }], kind: 'not-found', probes: 1 },
    { answers: [{ onPath: 'unknown' }], kind: 'unverified', probes: 2 },
    { answers: [{ onPath: 'unknown' }, { onPath: 'present' }], kind: 'launch', probes: 2 },
    { answers: [new Error('ipc closed')], kind: 'unverified', probes: 1 },
  ] as const)('Codex: $answers is $kind', async ({ answers, kind, probes }) => {
    const { launch, probed } = await resolve({ prompt: 'hi', cli: 'codex' }, { cli: answers });
    if (kind === 'launch') expect(launch).toMatchObject({ kind, command: { args: ['hi'] } });
    else expect(launch).toEqual({ kind });
    expect(probed).toEqual(Array.from({ length: probes }, () => 'codex'));
  });

  test('a terminal closed after an unknown answer is not asked about again', async () => {
    const { probed } = await resolve(
      { prompt: 'hi', cli: 'codex' },
      { cli: [{ onPath: 'unknown' }], cancelled: true },
    );
    expect(probed).toEqual(['codex']);
  });
});

describe('what Claude is told to approve', () => {
  const approving = (name: string) => [
    '--settings',
    JSON.stringify({ enabledMcpjsonServers: [name] }),
  ];
  test.for([
    {
      name: 'the server the main process checked, by its own name',
      readiness: { mcpPreApprovable: true, mcpServerName: 'open-knowledge-beta' },
      args: [...approving('open-knowledge-beta'), 'hi'],
    },
    {
      name: 'nothing when the entry in the folder is not ours',
      readiness: { mcpPreApprovable: false, mcpServerName: 'open-knowledge' },
      args: ['hi'],
    },
    {
      name: 'nothing when the check carries no server name',
      readiness: { mcpPreApprovable: true },
      args: ['hi'],
    },
  ])('$name', async ({ readiness, args }) => {
    const { launch } = await resolve(
      { prompt: 'hi', cli: 'claude' },
      { claude: { claude: 'present', ...readiness } },
    );
    expect(launch).toMatchObject({ kind: 'launch', command: { executable: 'claude', args } });
  });
});

test('on Windows Claude is told what to approve in a file beside the command', async () => {
  const { launch } = await resolve(
    { prompt: 'hi', cli: 'claude' },
    {
      platform: 'win32',
      claude: { claude: 'present', mcpPreApprovable: true, mcpServerName: 'open-knowledge-beta' },
    },
  );
  if (launch.kind !== 'launch') throw new Error('Claude was not launched');
  const { args, supportFile } = launch.command;
  expect(args).toEqual(['--settings', supportFile?.relativePath]);
  expect(JSON.parse(supportFile?.contents ?? '')).toEqual({
    enabledMcpjsonServers: ['open-knowledge-beta'],
  });
});

test('on Windows the prompt stays out of the command, to be pasted once the CLI is ready', async () => {
  const { launch } = await resolve(
    { prompt: 'review & calc', cli: 'codex' },
    { platform: 'win32' },
  );
  expect(launch).toEqual({
    kind: 'launch',
    command: { executable: 'codex', args: [] },
    text: { prompt: 'review & calc', stagePaste: undefined },
  });
});

describe('a CLI that starts in a session folder', () => {
  const forFolder = 'Read `plan.md` via the OpenKnowledge MCP server.';
  const forSession = 'Read `plan.md` with the `openknowledge-cloud` command.';
  const { note } = SCRATCH_NOTE;

  test.for([
    {
      name: 'the brain note, then the text worded for the command',
      intent: { prompt: forFolder, scratchPrompt: forSession },
      text: { prompt: `${note}\n\n${forSession}`, stagePaste: undefined },
    },
    {
      name: 'the brain note, then what the person typed, as typed',
      intent: { prompt: forFolder },
      text: { prompt: `${note}\n\n${forFolder}`, stagePaste: undefined },
    },
    {
      name: 'the brain note alone when nothing was asked',
      intent: { prompt: null },
      text: { prompt: note, stagePaste: undefined },
    },
    {
      name: 'the brain note ahead of text staged for review, and no prompt',
      intent: { prompt: null, stagePaste: forFolder, scratchPrompt: forSession },
      text: { prompt: null, stagePaste: `${note}\n\n${forSession}` },
    },
  ])('gets $name', async ({ intent, text }) => {
    const readiness = { claude: 'present', scratchNote: SCRATCH_NOTE } as const;
    const { launch } = await resolve({ cli: 'claude', ...intent }, { claude: readiness });
    expect(launch).toMatchObject({
      text,
      command: { executable: 'claude', args: text.prompt === null ? [] : [text.prompt] },
    });
    const other = await resolve(
      { cli: 'codex', ...intent },
      { cli: [{ onPath: 'present', scratchNote: SCRATCH_NOTE }] },
    );
    expect(other.launch).toMatchObject({ text });
  });

  test('a brain whose name holds quotes, a line break and a control character stays in one argument, the control character as a label', async () => {
    const { launch } = await resolve(
      { prompt: null, cli: 'codex' },
      { cli: [{ onPath: 'present', scratchNote: { note: 'Brain "red"\nWine\u0007' } }] },
    );
    if (launch.kind !== 'launch') throw new Error('codex was not launched');
    expect(launch.command.args).toHaveLength(1);
    expect(launch.command.args[0]).toMatch(/^Brain "red"\nWine<control-0007>/);
    expect(launch.command.args[0]).not.toContain('\u0007');
  });
});

test('a CLI that starts in the brain folder gets its text unchanged', async () => {
  const intent = { prompt: 'as asked', scratchPrompt: 'worded for a session folder' };
  for (const cli of ['claude', 'codex'] as const) {
    const { launch } = await resolve({ cli, ...intent });
    expect(launch).toMatchObject({ text: { prompt: 'as asked' }, command: { args: ['as asked'] } });
    const staged = await resolve({ ...intent, cli, prompt: null, stagePaste: 'to review' });
    expect(staged.launch).toMatchObject({
      text: { prompt: null, stagePaste: 'to review' },
      command: { args: [] },
    });
  }
});
