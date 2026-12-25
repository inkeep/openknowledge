import {
  buildPosixCliLaunch,
  shellSingleQuote,
  TERMINAL_CLI_IDS,
  TERMINAL_INLINE_PROMPT_BUDGET,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import type { HandoffDispatchInput } from './useHandoffDispatch';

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
