import {
  buildPosixCliLaunch,
  type ComposeSelection,
  shellSingleQuote,
  TERMINAL_CLI_IDS,
  TERMINAL_INLINE_PROMPT_BUDGET,
} from '@inkeep/openknowledge-core';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { toast } from '@/lib/toast';
import { withoutQuoteFrames } from '../../../../../test-support/agent-quote.test-helper.ts';
import { desktopTerminalLaunch } from './DesktopTerminalLaunchProvider';
import { subscribeToTerminalLaunchRequests } from './terminal-launch-events';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from './thread-launch-events';
import {
  buildComposerHandoffInput,
  composeTerminalLaunchPrompt,
  type HandoffDispatchInput,
  startAgentThreadForInput,
} from './useHandoffDispatch';

const TRUNCATION_MARKER = ' …';

const MACOS_ARG_MAX = 1_048_576;

function launchArgvBytes(cli: (typeof TERMINAL_CLI_IDS)[number], prompt: string): number {
  const launch = buildPosixCliLaunch(cli, prompt);
  const encoder = new TextEncoder();
  return [launch.executable, ...launch.args].reduce(
    (total, arg) => total + encoder.encode(arg).length + 1,
    0,
  );
}

const workspace = { contentDir: '/Users/u/notes', pathSeparator: '/' as const };

function terminalProse(chars: number): string {
  const unit = 'Please restructure the migration plan, keep the rollback steps, and cite owners. ';
  return unit
    .repeat(Math.ceil(chars / unit.length))
    .slice(0, chars)
    .trimEnd();
}

describe('composeTerminalLaunchPrompt — terminal transport carries long instructions in full', () => {
  test('compose scope: a 40,000-char Ask-AI instruction survives a docked-terminal launch un-truncated for every CLI', async () => {
    const { buildComposerHandoffInput, composeTerminalLaunchPrompt } = await import(
      './useHandoffDispatch'
    );
    const instruction = terminalProse(40_000);
    const input = buildComposerHandoffInput({
      documentPath: 'plans/migration',
      workspace,
      instruction,
      mentions: [],
    });
    expect(input).not.toBeNull();
    if (input === null) return;
    for (const cli of TERMINAL_CLI_IDS) {
      const prompt = composeTerminalLaunchPrompt(input, cli);
      expect(prompt).toContain(instruction);
      expect(prompt).not.toContain(TRUNCATION_MARKER);
      expect(launchArgvBytes(cli, prompt)).toBeLessThanOrEqual(MACOS_ARG_MAX);
    }
  });

  test('create scope: a 32,768-char create brief survives a terminal launch un-truncated', async () => {
    const { composeTerminalLaunchPrompt } = await import('./useHandoffDispatch');
    const brief = terminalProse(32_768);
    const input: HandoffDispatchInput = {
      docContext: null,
      createDescription: brief,
      createScenario: 'new-project',
      projectDir: '/proj',
      docPath: '',
    };
    const prompt = composeTerminalLaunchPrompt(input, 'claude');
    expect(prompt).toContain(brief);
    expect(prompt).not.toContain(TRUNCATION_MARKER);
  });

  test('terminal transport stays bounded: a ~950KB instruction is trimmed to TERMINAL_INLINE_PROMPT_BUDGET, marked, and the argv stays under ARG_MAX', async () => {
    const { buildComposerHandoffInput, composeTerminalLaunchPrompt } = await import(
      './useHandoffDispatch'
    );
    const instruction = terminalProse(950_000);
    const input = buildComposerHandoffInput({
      documentPath: 'plans/migration',
      workspace,
      instruction,
      mentions: [],
    });
    expect(input).not.toBeNull();
    if (input === null) return;
    const prompt = composeTerminalLaunchPrompt(input, 'claude');
    expect(new TextEncoder().encode(shellSingleQuote(prompt)).length).toBeLessThanOrEqual(
      TERMINAL_INLINE_PROMPT_BUDGET + 1024,
    );
    expect(launchArgvBytes('claude', prompt)).toBeLessThanOrEqual(MACOS_ARG_MAX);
    expect(prompt).not.toContain(instruction);
    expect(prompt).toContain(TRUNCATION_MARKER);
    expect(prompt.length).toBeGreaterThan(TERMINAL_INLINE_PROMPT_BUDGET - 2_000);
  });
});

describe('a request longer than a command line can carry', () => {
  const TASK = 'List every request that failed.';
  const log = terminalProse(150_000);
  const longRequest = `${log}\n${TASK}`;

  function askAiAbout(instruction: string, selection?: ComposeSelection): HandoffDispatchInput {
    const input = buildComposerHandoffInput({
      documentPath: 'plans/migration',
      workspace,
      instruction,
      mentions: [],
      selection,
    });
    if (input === null) throw new Error('Ask AI built nothing to send');
    return input;
  }

  test('reaches a chat in the app whole', () => {
    const launched: AgentThreadLaunchDetail[] = [];
    onTestFinished(
      subscribeToAgentThreadLaunchRequests((detail) => {
        launched.push(detail);
      }),
    );

    startAgentThreadForInput(askAiAbout(longRequest));

    expect(launched.map(({ prompt }) => prompt?.endsWith(`> ${log}\n> ${TASK}`))).toEqual([true]);
  });

  const said = (copyDetail: string) => ({
    title:
      "Opened in Claude, but your request didn't fit in full. Copy this message to get the whole text.",
    copyDetail,
    lifetime: { kind: 'until-closed' },
  });
  const justFits = terminalProse(TERMINAL_INLINE_PROMPT_BUDGET - 100);
  const passage = { kind: 'anchor', markdown: terminalProse(400) } as const;
  const lines = { kind: 'lines', startLine: 10, endLine: 25 } as const;
  const fromHome: HandoffDispatchInput = {
    docContext: null,
    createDescription: longRequest,
    createScenario: 'home',
    projectDir: '',
    docPath: '',
  };
  test('fits the quoted Home request and its references for the terminal only', () => {
    const description = "林's ".repeat(30_000).trimEnd();
    const input = { ...fromHome, createDescription: description, createMentions: ['notes.md'] };
    const prompt = composeTerminalLaunchPrompt(input, 'claude');
    const launched: AgentThreadLaunchDetail[] = [];
    onTestFinished(subscribeToAgentThreadLaunchRequests((detail) => launched.push(detail)));
    startAgentThreadForInput(input);
    expect(launched[0]?.prompt).toBe(`${description}\n\nAlso reference:\n\n@notes.md`);
    const sent = new TextEncoder().encode(shellSingleQuote(prompt)).length;
    expect(sent).toBeLessThanOrEqual(TERMINAL_INLINE_PROMPT_BUDGET);
    expect(sent).toBeGreaterThan(TERMINAL_INLINE_PROMPT_BUDGET / 2);
    expect(prompt.endsWith(`${TRUNCATION_MARKER}\n\nAlso reference:\n\n@notes.md`)).toBe(true);
  });

  test.each([
    {
      what: 'one that was cut',
      input: askAiAbout(longRequest),
      taken: true,
      says: [said(longRequest)],
    },
    { what: 'one that fits', input: askAiAbout(TASK), taken: true, says: [] },
    {
      what: 'one that left no room for the passage',
      input: askAiAbout(justFits, passage),
      taken: true,
      says: [said(`${justFits}\n\nHere is the passage:\n\n\`\`\`\n${passage.markdown}\n\`\`\``)],
    },
    {
      what: 'one that left no room for the selected lines',
      input: askAiAbout(justFits, lines),
      taken: true,
      says: [
        said(
          `${justFits}\n\nThe selected passage is lines 10-25 of @plans/migration. Read it from @plans/migration via the OpenKnowledge MCP server before editing.`,
        ),
      ],
    },
    {
      what: 'one whose passage arrives as its first words',
      input: askAiAbout(TASK, passage),
      taken: true,
      says: [],
    },
    { what: 'one from Home that was cut', input: fromHome, taken: true, says: [said(longRequest)] },
    {
      what: 'one from Home that fits',
      input: { ...fromHome, createDescription: TASK },
      taken: true,
      says: [],
    },
    {
      what: 'one that no terminal took, which stays in the box',
      input: askAiAbout(longRequest),
      taken: false,
      says: [],
    },
  ])('sent to a terminal agent, the box says what did not fit: $what', ({ input, taken, says }) => {
    const shown = vi.spyOn(toast, 'show');
    onTestFinished(() => shown.mockRestore());
    onTestFinished(
      subscribeToTerminalLaunchRequests((request) => {
        if (request.kind === 'cli') request.receipt?.settle(taken);
      }),
    );
    const heard: boolean[] = [];

    desktopTerminalLaunch({ cliCommandName: null } as OkDesktopBridge, {}).launchInTerminal(
      input,
      'claude',
      (started) => heard.push(started),
    );

    expect(heard).toEqual([taken]);
    const notices = shown.mock.calls.map(([notice]) =>
      input.compose?.scope === 'doc' &&
      input.compose.selection?.kind === 'anchor' &&
      'copyDetail' in notice &&
      notice.copyDetail !== undefined
        ? [{ ...notice, copyDetail: withoutQuoteFrames(notice.copyDetail, 1) }]
        : [notice],
    );
    expect(notices).toMatchObject(says.map((notice) => [notice]));
  });
});

describe('a passage is never cut short', () => {
  test('terminal transport: an oversized anchored selection degrades to a locus anchor + MCP re-read directive — no content loss', async () => {
    const { buildComposerHandoffInput, composeTerminalLaunchPrompt } = await import(
      './useHandoffDispatch'
    );
    const selection = terminalProse(40_000);
    const input = buildComposerHandoffInput({
      documentPath: 'plans/migration',
      workspace,
      instruction: 'tighten this',
      mentions: [],
      selection: { kind: 'anchor', markdown: selection },
    });
    expect(input).not.toBeNull();
    if (input === null) return;
    const prompt = composeTerminalLaunchPrompt(input, 'claude');
    expect(prompt).toContain('The passage begins:');
    expect(prompt).toContain('Read the full passage from');
    expect(prompt).not.toContain(selection.slice(0, 500));
    expect(prompt).toContain('tighten this');
  });
});
