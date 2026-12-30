import {
  assembleHandoffPrompt,
  buildClaudeUrl,
  buildCodexUrl,
  buildCursorUrl,
  composeCreatePrompt,
  composeEmptySpacePrompt,
  composeFilePrompt,
  composeFolderPrompt,
  composeSkillPrompt,
  composeTerminalBareLaunchPrompt,
  type HandoffOutcome,
  type HandoffPayload,
  OK_TERMINAL_SURFACE_PREAMBLE,
  withSkillPointer,
} from '@inkeep/openknowledge-core';
import { describe, expect, test, vi } from 'vitest';
import {
  quotedTextMatching,
  withoutQuoteFrames,
} from '../../../../../test-support/agent-quote.test-helper.ts';
import {
  buildBrainScopedHandoffInput,
  buildComposerHandoffInput,
  buildCreateHandoffInput,
  buildFolderHandoffInput,
  buildHandoffInput,
  buildSkillHandoffInput,
  composeTerminalLaunchPrompt,
  getDisplayNameDefault,
  type HandoffDispatchDeps,
  type HandoffDispatchInput,
  runHandoffDispatch,
  selectScopedPrompt,
  type ToastAction,
  threadTitleHintFromInput,
} from './useHandoffDispatch';

const BRAIN = { contentDir: '/Users/tester/repo', pathSeparator: '/' } as const;
const WINDOWS_BRAIN = { contentDir: 'C:\\repo', pathSeparator: '\\' } as const;

const DOC: HandoffDispatchInput = {
  docContext: { relativePath: 'notes/today.md' },
  projectDir: '/Users/tester/repo',
  docPath: '/Users/tester/repo/notes/today.md',
};
const BRAIN_SCOPE: HandoffDispatchInput = {
  docContext: null,
  projectDir: '/Users/tester/repo',
  docPath: '',
};
const FOLDER: HandoffDispatchInput = { ...BRAIN_SCOPE, folderRelativePath: 'specs/foo' };
const SKILL: HandoffDispatchInput = {
  ...BRAIN_SCOPE,
  skill: { name: 'commit-helper', scope: 'project' },
};
const CREATE: HandoffDispatchInput = {
  ...BRAIN_SCOPE,
  createDescription: 'a worldbuilding wiki',
  createScenario: 'existing-repo',
  createMentions: ['notes/lore.md', 'maps/world.md'],
};
const COMPOSE_BRAIN: HandoffDispatchInput = {
  ...BRAIN_SCOPE,
  compose: { scope: 'project', instruction: 'plan the migration', mentions: ['AGENTS.md'] },
};
const COMPOSE_PASSAGE: HandoffDispatchInput = {
  ...DOC,
  docContext: null,
  compose: {
    scope: 'doc',
    docRelativePath: 'notes/today.md',
    instruction: 'make concise',
    mentions: ['guides/style.md', 'AGENTS.md'],
    selection: { kind: 'inline', markdown: 'This sentence is wordy.' },
  },
};

function recordingDeps(outcomes: readonly HandoffOutcome[] = [{ ok: true }], electron = true) {
  const payloads: HandoffPayload[] = [];
  const succeeded: string[] = [];
  const warned: { message: string; copyDetail: string }[] = [];
  const failed: { message: string; action?: ToastAction }[] = [];
  const deps = {
    dispatchHandoff: async (payload: HandoffPayload) => {
      payloads.push(payload);
      return outcomes[payloads.length - 1] ?? expect.unreachable('dispatched once too often');
    },
    recordHandoff: vi.fn(async () => {}),
    toast: {
      success: (message: string) => succeeded.push(message),
      warning: (message: string, copyDetail: string) => warned.push({ message, copyDetail }),
      error: (message: string, options?: { action?: ToastAction }) =>
        failed.push({ message, action: options?.action }),
    },
    now: () => new Date('2026-04-22T03:00:00.000Z'),
    isElectronHost: () => electron,
    getDisplayName: getDisplayNameDefault,
  } satisfies HandoffDispatchDeps;
  return { deps, payloads, succeeded, warned, failed };
}

const STATS = { host: 'electron', ts: '2026-04-22T03:00:00.000Z' };
const UNREACHED: HandoffOutcome = { ok: false, reason: 'dispatch-error' };

describe('what an external app is told', () => {
  test.each<[string, HandoffDispatchInput, string]>([
    ['a page', DOC, withSkillPointer(composeFilePrompt('notes/today.md'))],
    ['a folder', FOLDER, withSkillPointer(composeFolderPrompt('specs/foo'))],
    ['the brain', BRAIN_SCOPE, withSkillPointer(composeEmptySpacePrompt())],
    ['a skill', SKILL, composeSkillPrompt('commit-helper', 'project')],
    [
      'a new-tab prompt',
      CREATE,
      withSkillPointer(
        composeCreatePrompt(
          'a worldbuilding wiki',
          'existing-repo',
          ['notes/lore.md', 'maps/world.md'],
          'cursor',
        ),
      ),
    ],
    [
      'an Ask AI prompt about the brain',
      COMPOSE_BRAIN,
      assembleHandoffPrompt({
        scope: 'project',
        instruction: 'plan the migration',
        mentions: ['AGENTS.md'],
        target: 'cursor',
      }),
    ],
    [
      'an Ask AI prompt about a folder',
      {
        ...BRAIN_SCOPE,
        compose: {
          scope: 'folder',
          folderRelativePath: 'specs/foo',
          instruction: 'audit this folder',
          mentions: ['AGENTS.md'],
        },
      },
      assembleHandoffPrompt({
        scope: 'folder',
        folderRelativePath: 'specs/foo',
        instruction: 'audit this folder',
        mentions: ['AGENTS.md'],
        target: 'cursor',
      }),
    ],
    [
      'an Ask AI prompt with a passage',
      COMPOSE_PASSAGE,
      quotedTextMatching(
        '```\nThis sentence is wordy.\n```',
        "Let's work on @notes/today.md using OpenKnowledge.\n\n> make concise\n\nHere is the passage:\n\n",
        '\n\nAlso reference:\n\n@guides/style.md\n@AGENTS.md',
      ),
    ],
  ])('%s', async (_, input, prompt) => {
    const { deps, payloads } = recordingDeps();

    await runHandoffDispatch('cursor', input, deps);

    expect(payloads).toEqual([
      { target: 'cursor', projectDir: input.projectDir, docPath: input.docPath, prompt },
    ]);
  });

  test('a prompt too long for a link is cut, and says so', async () => {
    const { deps, payloads } = recordingDeps();
    const instruction = 'Keep the rollback steps and cite owners. '.repeat(800).trimEnd();

    await runHandoffDispatch(
      'claude-code',
      { ...COMPOSE_BRAIN, compose: { scope: 'project', instruction, mentions: [] } },
      deps,
    );

    const prompt = payloads[0]?.prompt ?? '';
    expect(prompt).toContain('cite owners. Keep the rollback steps');
    expect(prompt).toContain(' …');
    expect(encodeURIComponent(prompt).length).toBeLessThanOrEqual(4096 - 1024);
  });

  const HINDI = 'मेरी टीम के लिए एक विकी बनाइए। ';
  const HINDI_FOLDER = `/Users/tester/${'दस्तावेज़ों/'.repeat(10)}wiki`;
  const LINKS = [
    ['claude-code', buildClaudeUrl],
    ['codex', buildCodexUrl],
    ['cursor', buildCursorUrl],
  ] as const;

  test('a Hindi request from a new tab that fits a Claude or Codex link reaches it whole', async () => {
    const { deps, payloads, warned } = recordingDeps([{ ok: true }, { ok: true }]);
    const request = HINDI.repeat(10).trimEnd();
    const input = { ...CREATE, createDescription: request, createMentions: [] };

    await runHandoffDispatch('claude-code', input, deps);
    await runHandoffDispatch('codex', input, deps);

    for (const { prompt } of payloads) expect(prompt).toContain(`> ${request}`);
    expect(warned).toEqual([]);
  });

  test.each(LINKS)(
    'a long Hindi request from a folder with a long Hindi path is shortened until the %s link opens',
    async (target, linkTo) => {
      const { deps, payloads } = recordingDeps([{ ok: true }, { ok: true }, { ok: true }]);
      const request = HINDI.repeat(40);
      const compose = { scope: 'project', instruction: request, mentions: [] } as const;
      const passage = {
        kind: 'inline',
        markdown: 'यह अनुच्छेद कल बदलना है। '.repeat(11),
      } as const;

      for (const input of [
        { ...CREATE, createDescription: request },
        { ...BRAIN_SCOPE, compose },
        {
          ...BRAIN_SCOPE,
          compose: { ...compose, scope: 'doc', docRelativePath: 'a.md', selection: passage },
        },
      ] satisfies HandoffDispatchInput[]) {
        await runHandoffDispatch(target, { ...input, projectDir: HINDI_FOLDER }, deps);
      }

      for (const payload of payloads) {
        expect(linkTo(payload).length).toBeLessThanOrEqual(4096);
      }
      expect(payloads.map(({ prompt }) => prompt)).toEqual([
        expect.stringContaining(HINDI),
        expect.stringContaining(HINDI),
        expect.stringContaining(HINDI),
      ]);
    },
  );

  test('a Cursor request keeps the same room however long the path above its folder is', async () => {
    const { deps, payloads } = recordingDeps([{ ok: true }, { ok: true }]);
    const input = { ...CREATE, createDescription: HINDI.repeat(40) };

    await runHandoffDispatch('cursor', { ...input, projectDir: '/Users/tester/wiki' }, deps);
    await runHandoffDispatch('cursor', { ...input, projectDir: HINDI_FOLDER }, deps);

    expect(payloads[1]?.prompt).toBe(payloads[0]?.prompt);
  });

  test('a Cloud brain is named ahead of the same prompt', async () => {
    const { deps, payloads } = recordingDeps();

    await runHandoffDispatch('codex', { ...DOC, brainName: 'acme/field-notes' }, deps);

    const prompt = payloads[0]?.prompt ?? '';
    expect(prompt).toContain('`acme/field-notes`');
    expect(prompt.endsWith(` ${selectScopedPrompt(DOC, 'codex', 'url')}`)).toBe(true);
  });
});

describe('what a person sees and what is recorded after an app was asked to open', () => {
  test('an app that opened is named, and the opening recorded once', async () => {
    const { deps, succeeded, failed } = recordingDeps();

    expect(await runHandoffDispatch('codex', DOC, deps)).toEqual({ ok: true });

    expect(succeeded).toEqual(['Opened in ChatGPT.']);
    expect(failed).toEqual([]);
    expect(deps.recordHandoff.mock.calls).toEqual([[{ ...STATS, target: 'codex', outcome: 'ok' }]]);
  });

  test.each<[string, (request: string) => HandoffDispatchInput]>([
    ['a new-tab prompt', (request) => ({ ...CREATE, createDescription: request })],
    [
      'an Ask AI prompt',
      (request) => ({
        ...BRAIN_SCOPE,
        compose: { scope: 'project', instruction: request, mentions: [] },
      }),
    ],
  ])(
    '%s that lost its end on the way says so and keeps the whole text to copy; one that fits does not',
    async (_, input) => {
      const { deps, succeeded, warned } = recordingDeps([{ ok: true }, { ok: true }]);
      const long = 'Keep the rollback steps.\n\nCite owners. '.repeat(200).trimEnd();

      await runHandoffDispatch(
        'claude-code',
        input('Keep the rollback steps.\n\nCite owners.'),
        deps,
      );
      expect(succeeded).toEqual(['Opened in Claude.']);
      expect(warned).toEqual([]);

      await runHandoffDispatch('claude-code', input(long), deps);
      expect(succeeded).toHaveLength(1);
      expect(warned).toEqual([
        {
          message:
            "Opened in Claude, but your request didn't fit in full. Copy this message to get the whole text.",
          copyDetail: long,
        },
      ]);
    },
  );

  test('a request that a long path pushed out is not taken for sent because the path uses its words', async () => {
    const { deps, payloads, warned } = recordingDeps();
    const request = '用户调研';
    const markdown = `${request}的结果。`.repeat(40);

    await runHandoffDispatch(
      'cursor',
      {
        ...BRAIN_SCOPE,
        compose: {
          scope: 'doc',
          docRelativePath: `${`${request}的结果与后续工作计划/`.repeat(16)}总结.md`,
          instruction: request,
          mentions: [],
          selection: { kind: 'inline', markdown },
        },
      },
      deps,
    );

    expect(payloads[0]?.prompt).not.toContain(`> ${request}`);
    expect(warned).toMatchObject([
      {
        copyDetail: quotedTextMatching(
          `\`\`\`\n${markdown}\n\`\`\``,
          `${request}\n\nHere is the passage:\n\n`,
        ),
      },
    ]);
  });

  const LONG_NAMED_PAGE =
    '产品/二〇二六年移动应用程序产品发布计划与市场推广方案的详细讨论记录以及后续跟进事项.md';
  const REWRITE =
    '把这几行改写成一段更短、更清楚的文字，保留所有数字和日期，把最后的决定放在第一句，并且说明每一项工作由谁负责、什么时候完成，不要改动其他段落。';
  const REWRITE_AND_CHECK = `${REWRITE}改完以后再检查一遍错别字。`;
  const PASSAGE = '会议决定下周提交报告，并由市场部负责跟进客户反馈。\n\n预算不变。'.repeat(8);
  test.each([
    {
      what: 'a passage with no room beside the request',
      request: REWRITE_AND_CHECK,
      selection: { kind: 'anchor', markdown: PASSAGE },
      copy: quotedTextMatching(
        `\`\`\`\n${PASSAGE}\n\`\`\``,
        `${REWRITE_AND_CHECK}\n\nHere is the passage:\n\n`,
      ),
    },
    {
      what: 'lines with no room beside the request',
      request: REWRITE,
      selection: { kind: 'lines', startLine: 10, endLine: 25 },
      copy: `${REWRITE}\n\nThe selected passage is lines 10-25 of @${LONG_NAMED_PAGE}. Read it from @${LONG_NAMED_PAGE} via the OpenKnowledge MCP server before editing.`,
    },
    {
      what: 'a passage that arrives as its first words',
      request: '把这段缩短一点',
      selection: { kind: 'anchor', markdown: PASSAGE },
      copy: null,
    },
    {
      what: 'a short passage that arrives whole',
      request: '把这段缩短一点',
      selection: { kind: 'inline', markdown: '预算不变。' },
      copy: null,
    },
    {
      what: 'lines that arrive with the request',
      request: '把这段缩短一点',
      selection: { kind: 'lines', startLine: 10, endLine: 25 },
      copy: null,
    },
  ] as const)(
    'a selection that was left out is said and is there to copy with the request: $what',
    async ({ request, selection, copy }) => {
      const { deps, payloads, succeeded, warned } = recordingDeps();

      await runHandoffDispatch(
        'cursor',
        {
          ...BRAIN_SCOPE,
          compose: {
            scope: 'doc',
            docRelativePath: LONG_NAMED_PAGE,
            instruction: request,
            mentions: [],
            selection,
          },
        },
        deps,
      );

      expect(payloads[0]?.prompt).toContain(`> ${request}`);
      expect(succeeded).toEqual(copy === null ? ['Opened in Cursor.'] : []);
      expect(warned).toEqual(
        copy === null
          ? []
          : [
              {
                message:
                  "Opened in Cursor, but your request didn't fit in full. Copy this message to get the whole text.",
                copyDetail: copy,
              },
            ],
      );
    },
  );

  test('the record says whether a passage was sent, and that the page was in a browser', async () => {
    const { deps } = recordingDeps([{ ok: true }, { ok: true }], false);

    await runHandoffDispatch('codex', COMPOSE_PASSAGE, deps);
    await runHandoffDispatch('codex', COMPOSE_BRAIN, deps);

    const record = { ...STATS, host: 'web', target: 'codex', outcome: 'ok' };
    expect(deps.recordHandoff.mock.calls).toEqual([[{ ...record, scope: 'selection' }], [record]]);
  });

  test('an app that did not open can be tried twice more with the same prompt, each try recorded', async () => {
    const { deps, payloads, succeeded, failed } = recordingDeps([UNREACHED, UNREACHED, UNREACHED]);

    expect(await runHandoffDispatch('cursor', DOC, deps)).toEqual(UNREACHED);
    failed[0]?.action?.onClick();
    await vi.waitFor(() => expect(failed).toHaveLength(2));
    failed[1]?.action?.onClick();
    await vi.waitFor(() => expect(failed).toHaveLength(3));

    expect(failed.map(({ message, action }) => [message, action?.label])).toEqual([
      ["Couldn't reach Cursor — try again?", 'Try again'],
      ["Still couldn't reach Cursor — try one more time?", 'Try one more time'],
      ["Couldn't reach Cursor — please try again later.", undefined],
    ]);
    expect(succeeded).toEqual([]);
    expect(payloads).toHaveLength(3);
    expect(payloads[1]).toEqual(payloads[0]);
    expect(deps.recordHandoff).toHaveBeenCalledTimes(3);
    expect(deps.recordHandoff).toHaveBeenLastCalledWith({
      ...STATS,
      target: 'cursor',
      outcome: 'error',
      reason: 'dispatch-error',
    });
  });

  test('a failure the caller shows itself raises no notice, and is still recorded', async () => {
    const { deps, failed } = recordingDeps([UNREACHED]);

    await runHandoffDispatch('cursor', DOC, deps, 1, undefined, 'caller');

    expect(failed).toEqual([]);
    expect(deps.recordHandoff).toHaveBeenCalledTimes(1);
  });

  test('a retry that a newer request replaced says so', async () => {
    const { deps, payloads, failed } = recordingDeps([UNREACHED]);

    await runHandoffDispatch('cursor', DOC, deps, 1, async () => ({
      ok: false,
      reason: 'superseded',
    }));
    failed[0]?.action?.onClick();

    await vi.waitFor(() => expect(failed).toHaveLength(2));
    expect(failed[1]?.message).toBe('A newer handoff replaced this retry.');
    expect(payloads).toHaveLength(1);
  });
});

describe('where a request points', () => {
  test('a page carries its path in the brain and on disk, in the computer’s own separators', () => {
    expect(buildHandoffInput({ documentPath: 'notes/today.md', workspace: BRAIN })).toEqual(DOC);
    expect(buildHandoffInput({ documentPath: 'notes/today.md', workspace: WINDOWS_BRAIN })).toEqual(
      {
        docContext: { relativePath: 'notes/today.md' },
        projectDir: 'C:\\repo',
        docPath: 'C:\\repo\\notes\\today.md',
      },
    );
  });

  test('a folder, a skill, the brain, a new-tab prompt and an Ask AI prompt carry what they are about', () => {
    expect(buildFolderHandoffInput({ folderRelativePath: 'specs/foo', workspace: BRAIN })).toEqual(
      FOLDER,
    );
    expect(
      buildSkillHandoffInput({ skillName: 'commit-helper', scope: 'project', workspace: BRAIN }),
    ).toEqual(SKILL);
    expect(buildBrainScopedHandoffInput({ workspace: BRAIN })).toEqual(BRAIN_SCOPE);
    expect(
      buildCreateHandoffInput({
        workspace: BRAIN,
        description: 'a worldbuilding wiki',
        scenario: 'existing-repo',
        mentions: ['notes/lore.md', 'maps/world.md'],
      }),
    ).toEqual(CREATE);
    expect(
      buildComposerHandoffInput({
        documentPath: null,
        workspace: BRAIN,
        instruction: 'plan the migration',
        mentions: ['AGENTS.md'],
      }),
    ).toEqual(COMPOSE_BRAIN);
    expect(
      buildComposerHandoffInput({
        documentPath: 'notes/today.md',
        workspace: BRAIN,
        instruction: 'make concise',
        mentions: ['guides/style.md', 'AGENTS.md'],
        selection: { kind: 'inline', markdown: 'This sentence is wordy.' },
      }),
    ).toEqual(COMPOSE_PASSAGE);
    expect(
      buildComposerHandoffInput({
        documentPath: null,
        folderRelativePath: 'specs/foo',
        workspace: BRAIN,
        instruction: 'audit this folder',
        mentions: [],
      })?.compose,
    ).toEqual({
      scope: 'folder',
      folderRelativePath: 'specs/foo',
      instruction: 'audit this folder',
      mentions: [],
    });
  });

  test('nothing can be sent before the brain’s folder is known, with no page open, or about a folder of a brain that is not on this computer', () => {
    const waiting = { workspace: null };
    expect([
      buildHandoffInput({ documentPath: 'notes/today.md', ...waiting }),
      buildHandoffInput({ documentPath: null, workspace: BRAIN }),
      buildFolderHandoffInput({ folderRelativePath: 'specs/foo', ...waiting }),
      buildSkillHandoffInput({ skillName: 'commit-helper', scope: 'project', ...waiting }),
      buildBrainScopedHandoffInput(waiting),
      buildCreateHandoffInput({
        ...waiting,
        description: 'a wiki',
        scenario: 'new-project',
        mentions: [],
      }),
      buildComposerHandoffInput({
        ...waiting,
        documentPath: 'notes/today.md',
        instruction: 'summarize',
        mentions: [],
      }),
    ]).toEqual(Array(7).fill(null));

    const notOnThisComputer = { workspace: { contentDir: '', pathSeparator: '/' } } as const;
    expect([
      buildFolderHandoffInput({ folderRelativePath: 'specs/foo', ...notOnThisComputer }),
      buildSkillHandoffInput({ skillName: 'helper', scope: 'project', ...notOnThisComputer }),
      buildBrainScopedHandoffInput(notOnThisComputer),
    ]).toEqual([null, null, null]);
  });
});

describe('what a terminal agent is told', () => {
  test('with nothing typed, it reads the page if there is one and stops, whichever agent it is', () => {
    for (const cli of ['claude', 'codex', 'cursor'] as const)
      expect(composeTerminalLaunchPrompt(DOC, cli)).toBe(
        composeTerminalBareLaunchPrompt('notes/today.md'),
      );
    for (const input of [FOLDER, BRAIN_SCOPE])
      expect(composeTerminalLaunchPrompt(input, 'claude')).toBe(
        composeTerminalBareLaunchPrompt(null),
      );
  });

  test.each([
    ['an Ask AI prompt', COMPOSE_PASSAGE, 'make concise'],
    ['a new-tab prompt', CREATE, 'a worldbuilding wiki'],
    ['a skill', SKILL, 'commit-helper'],
  ])('%s keeps what was asked, whichever agent it is', (_, input, asked) => {
    const prompt = `${OK_TERMINAL_SURFACE_PREAMBLE} ${selectScopedPrompt(input, 'codex', 'terminal')}`;
    const quotes = input === COMPOSE_PASSAGE ? 1 : 0;
    for (const cli of ['claude', 'codex', 'cursor'] as const)
      expect(withoutQuoteFrames(composeTerminalLaunchPrompt(input, cli), quotes)).toBe(
        withoutQuoteFrames(prompt, quotes),
      );
    expect(prompt).toContain(asked);
  });

  test('a Home prompt is sent as typed, with nothing added', () => {
    const input: HandoffDispatchInput = {
      ...BRAIN_SCOPE,
      createDescription: '  list my brains  ',
      createScenario: 'home',
      createMentions: [],
    };
    for (const route of [undefined, { kind: 'command', command: 'openknowledge-cloud' } as const])
      expect(composeTerminalLaunchPrompt(input, 'codex', route)).toBe('list my brains');
  });
});

test('a chat is titled by the words the person typed, or not at all', () => {
  expect([COMPOSE_PASSAGE, CREATE, DOC].map(threadTitleHintFromInput)).toEqual([
    'make concise',
    'a worldbuilding wiki',
    null,
  ]);
  expect(threadTitleHintFromInput({ ...CREATE, createDescription: '   ' })).toBeNull();
});
