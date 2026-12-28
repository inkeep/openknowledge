import type { SessionUpdate, ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { OPEN_KNOWLEDGE_MCP_TOOLS } from '@inkeep/openknowledge-core/constants/mcp';
import { assert, describe, expect, test } from 'vitest';
import { buildThreadRenderModel } from './thread-event-model';
import { describeToolCall, describeToolPurpose } from './tool-call-display';

const edit = {
  sessionUpdate: 'tool_call',
  toolCallId: 'patch',
  kind: 'edit',
  title: 'Editing files',
  status: 'in_progress',
  locations: [{ path: 'notes.md' }, { path: 'index.md' }],
} satisfies SessionUpdate;
const start: ThreadEvent = { kind: 'session_update', ts: 1, update: edit };
const completion = {
  sessionUpdate: 'tool_call_update',
  toolCallId: 'patch',
  status: 'completed',
} satisfies SessionUpdate;

function display(...events: ThreadEvent[]) {
  const [call] = buildThreadRenderModel(events, { source: 'registry', id: 'codex-acp' }).items;
  assert(call?.kind === 'tool_call');
  return describeToolCall(call);
}

function label(...events: ThreadEvent[]) {
  return display(...events).text;
}

test('shows a finished edit after a status-only update', () => {
  expect(label(start, { kind: 'session_update', ts: 2, update: completion })).toMatch(/^Edited\b/);
});

test('shows an edit received already complete as finished', () => {
  expect(label({ ...start, update: { ...edit, status: 'completed' } })).toMatch(/^Edited\b/);
});

const diff = (path: string) =>
  ({ type: 'diff', path, oldText: 'before', newText: 'after' }) as const;

test.for([
  {
    reported: 'the diffs of an edit that needed no approval, two of them in one file',
    facts: { locations: [], content: [diff('/a/notes.md'), diff('/a/notes.md'), diff('/a/b.ts')] },
    text: 'Edited 2 files',
  },
  {
    reported: 'the path of each file beside its diff',
    facts: {
      locations: [{ path: '/a/notes.md' }, { path: '/a/b.ts' }],
      content: [diff('/a/notes.md'), diff('/a/b.ts')],
    },
    text: 'Edited 2 files',
  },
  {
    reported: 'the old and the new path of one renamed file',
    facts: {
      locations: [{ path: '/a/draft.md' }, { path: '/a/notes.md' }],
      content: [diff('/a/notes.md')],
    },
    text: 'Edited notes.md',
  },
  {
    reported: 'a name with a character that turns the reading direction',
    facts: { locations: [], content: [diff('/a/\u202Egnp.md')] },
    text: 'Edited \\u202egnp.md',
  },
  {
    reported: 'one file',
    facts: { locations: [], content: [diff('/a/notes.md')] },
    text: 'Edited notes.md',
  },
  {
    reported: 'one file by its Windows path',
    facts: { locations: [{ path: 'C:\\a\\notes.md' }] },
    text: 'Edited notes.md',
  },
  { reported: 'no file', facts: { locations: [] }, text: 'Edited files' },
])('a finished Codex edit that reports $reported reads "$text"', ({ facts, text }) => {
  const started: ThreadEvent = { ...start, update: { ...edit, ...facts } };
  expect(label(started, { kind: 'session_update', ts: 2, update: completion })).toBe(text);
});

test.for([
  {
    tool: 'write',
    rawInput: { document: { path: 'a/\u202Egnp.md' } },
    text: 'OpenKnowledge wrote to a/\\u202egnp',
  },
  {
    tool: 'move',
    rawInput: { from: 'a/draft.md', to: 'a/\u202Egnp.md' },
    text: 'OpenKnowledge moved a/draft to a/\\u202egnp',
  },
  {
    tool: 'links',
    rawInput: { op: { kind: 'list_backlinks', path: 'a/\u202Egnp.md' } },
    text: 'OpenKnowledge looked up backlinks to a/\\u202egnp',
  },
])(
  'an OpenKnowledge $tool row spells out a character in a page name that turns the reading direction',
  ({ tool, rawInput, text }) => {
    const { text: shown } = describeToolCall({
      title: tool,
      toolKind: 'other',
      status: 'completed',
      identity: { name: `mcp__openknowledge__${tool}`, server: 'openknowledge', tool },
      locations: [],
      diffs: [],
      rawInput,
    });
    expect(shown).toBe(text);
  },
);

test('keeps the specific title supplied on completion', () => {
  const title = 'Updated the index';
  expect(label(start, { kind: 'session_update', ts: 2, update: { ...completion, title } })).toBe(
    title,
  );
});

test('keeps the active title while editing', () => {
  expect(label(start)).toBe('Editing files');
});

test('does not report a failed edit as successful', () => {
  expect(
    label(start, { kind: 'session_update', ts: 2, update: { ...completion, status: 'failed' } }),
  ).toBe('Editing files');
});

test('does not report a stopped edit as successful', () => {
  expect(label(start, { kind: 'turn_ended', ts: 2, stopReason: 'end_turn' })).toBe('Editing files');
});

test('compares the preview of a finished edit with the label it shows', () => {
  const preview = (path: string) =>
    display({ ...start, update: { ...edit, status: 'completed', rawInput: { path } } }).preview;
  expect(preview('Editing')).toBe('Editing');
  expect(preview('Edited')).toBeUndefined();
});

interface ReportedCall {
  readonly title: string;
  readonly kind: string;
  readonly rawInput?: unknown;
  readonly _meta?: Record<string, unknown>;
}

function reported(call: ReportedCall) {
  const update = {
    sessionUpdate: 'tool_call',
    toolCallId: 'reported',
    status: 'completed',
    ...call,
  } as SessionUpdate;
  const [item] = buildThreadRenderModel([{ kind: 'session_update', ts: 1, update }], null).items;
  assert(item?.kind === 'tool_call');
  return item;
}

function mcp(server: string, tool: string, rawInput: unknown = {}, kind = 'other'): ReportedCall {
  const toolName = `mcp__${server}__${tool}`;
  return {
    title: toolName,
    kind,
    rawInput,
    _meta: { claudeCode: { toolName, mcpServer: { name: server } } },
  };
}

const ok = (tool: string, rawInput?: unknown) => mcp('openknowledge', tool, rawInput);
const cloudLinks = (op: Record<string, unknown>) =>
  mcp('openknowledge-cloud', 'links', { project: 'acme/wiki', op });

describe('an OpenKnowledge call says what OpenKnowledge did', () => {
  test.for<[label: string, glyph: string, call: ReportedCall]>([
    [
      'wrote to reports/data/REPORT',
      'edit',
      ok('write', { summary: 'Map the stores', document: { path: 'reports/data/REPORT.md' } }),
    ],
    [
      'wrote to 2 documents',
      'edit',
      ok('write', { documents: [{ path: 'malbec' }, { path: 'merlot' }] }),
    ],
    ['wrote to images/diagram.png', 'edit', ok('write', { asset: { path: 'images/diagram.png' } })],
    ['wrote a document', 'edit', ok('write')],
    [
      'edited articles/merlot',
      'edit',
      ok('edit', { tool: 'edit', arguments: { document: { path: 'articles/merlot.md' } } }),
    ],
    [
      'edited meetings/standup',
      'edit',
      ok('edit', { arguments: JSON.stringify({ document: { path: 'meetings/standup' } }) }),
    ],
    [
      'moved notes/draft to a/draft',
      'move',
      ok('move', { from: 'notes/draft.md', to: 'a/draft.md' }),
    ],
    ['ran git add -A git push', 'execute', ok('exec', { command: 'git add -A\n     git push' })],
    [
      `searched for ${'q'.repeat(118)}…`,
      'search',
      ok('search', { query: `${'q'.repeat(118)}\u{1F600}${'r'.repeat(10)}` }),
    ],
    ['read the history of log', 'history', ok('history', { document: 'log' })],
    ['installed trip-log', 'install', ok('install', { name: 'trip-log' })],
    ['opened the live preview', 'fetch', ok('preview_url')],
    ['restored an earlier version', 'restore', ok('restore_version')],
    ['looked up links for merlot', 'link', ok('links', { kind: 'backlinks', document: 'merlot' })],
    [
      'looked up backlinks to guides/setup',
      'link',
      cloudLinks({ kind: 'list_backlinks', path: 'guides/setup.md' }),
    ],
    [
      'looked up the links in setup',
      'link',
      cloudLinks({ kind: 'list_forward', path: 'setup.md' }),
    ],
    [
      'looked for broken links in setup',
      'link',
      cloudLinks({ kind: 'list_dead', sourcePaths: ['setup.md'] }),
    ],
    ['looked for broken links in the brain', 'link', cloudLinks({ kind: 'list_dead' })],
    [
      'looked at the link graph',
      'link',
      cloudLinks({ kind: 'list_dead', sourcePaths: ['a.md', 'b.md'] }),
    ],
    ['looked for orphan pages', 'link', cloudLinks({ kind: 'list_orphans' })],
    ['looked up the most-linked pages', 'link', cloudLinks({ kind: 'list_hubs' })],
  ])('OpenKnowledge %s', ([did, glyph, call]) => {
    expect(describeToolCall(reported(call))).toEqual({ text: `OpenKnowledge ${did}`, glyph });
  });

  test('every tool has its own label and its own purpose', () => {
    const calls = OPEN_KNOWLEDGE_MCP_TOOLS.map((tool) => ({ tool, call: reported(ok(tool)) }));
    for (const { tool, call } of calls) {
      expect(describeToolCall(call).text).not.toBe(`OpenKnowledge ran ${tool}`);
    }
    const purposes = calls.map(({ call }) => describeToolPurpose(call));
    expect(purposes).not.toContain(null);
    expect(new Set(purposes).size).toBe(OPEN_KNOWLEDGE_MCP_TOOLS.length);
  });

  test('an import made through skills has the purpose of an import, and a listing keeps its own', () => {
    const purpose = (tool: string, rawInput?: unknown) =>
      describeToolPurpose(reported(ok(tool, rawInput)));
    expect(purpose('skills', { op: { kind: 'import', source: 'team/routes' } })).toBe(
      purpose('import'),
    );
    expect(purpose('skills', { op: { kind: 'list' } })).toBe(purpose('skills'));
  });
});

const LONG_COMMAND = `echo ${'a'.repeat(80)}`;

describe("another source keeps the agent's name for its call", () => {
  test.for<[label: string, glyph: string, preview: string | undefined, call: ReportedCall]>([
    ['ok-payments · write', 'other', undefined, mcp('ok-payments', 'write', { teamId: 'abc' })],
    ['linear · save', 'other', 'assignee:me', mcp('linear', 'save', { query: 'assignee:me' })],
    ['github · create', 'execute', undefined, mcp('github', 'create', {}, 'execute')],
    [
      'mcp__openknowledge__delete',
      'other',
      undefined,
      { title: 'mcp__openknowledge__delete', kind: 'other', rawInput: {} },
    ],
    ['Something new', 'other', undefined, { title: 'Something new', kind: 'teleport' }],
    [
      'sh',
      'execute',
      'make build',
      { title: 'sh', kind: 'execute', rawInput: { command: 'make build\nmake test' } },
    ],
    [
      'bash',
      'execute',
      `${'x'.repeat(59)}…`,
      {
        title: 'bash',
        kind: 'execute',
        rawInput: { command: `${'x'.repeat(59)}\u{1F600}${'y'.repeat(10)}` },
      },
    ],
    [
      'git status',
      'execute',
      undefined,
      { title: 'git status', kind: 'execute', rawInput: { command: 'git status' } },
    ],
    [
      LONG_COMMAND,
      'execute',
      undefined,
      { title: LONG_COMMAND, kind: 'execute', rawInput: { command: LONG_COMMAND } },
    ],
  ])('%s', ([text, glyph, preview, call]) => {
    const { preview: shown, ...rest } = describeToolCall(reported(call));
    expect(rest).toEqual({ text, glyph, verbatim: true });
    expect(shown).toBe(preview);
  });

  test('each kind of work an agent reports has a kind of its own', () => {
    const kinds = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch'];
    const all = [...kinds, 'switch_mode', 'other'];
    expect(all.map((kind) => describeToolCall(reported({ title: kind, kind })).glyph)).toEqual(all);
  });

  test('its purpose names the MCP server, or the kind of work, or nothing', () => {
    expect(describeToolPurpose(reported(mcp('linear', 'get_issue')))).toBe(
      'get_issue from the linear MCP server',
    );
    expect(describeToolPurpose(reported({ title: 'Read', kind: 'read' }))).toBe('Reads a file');
    expect(describeToolPurpose(reported({ title: 'Run tests', kind: 'other' }))).toBeNull();
  });
});

const longScript = `cd . && printf ${'abcdef'.repeat(12)}-A`;

test.for([
  { kind: 'system', title: 'printf cyan', command: "/bin/zsh -lc 'printf cyan'" },
  {
    kind: 'escaped double-quoted',
    title: 'printf \'%s\' "$name"',
    command: String.raw`/bin/bash -c "printf '%s' \"\$name\""`,
  },
  { kind: 'single-word', title: 'pwd', command: 'sh -c pwd' },
  {
    kind: 'login',
    title: 'cd . && printf cyan',
    command: "/usr/bin/zsh -lc 'cd . && printf cyan'",
  },
  {
    kind: 'non-login',
    title: 'cd . && printf cyan',
    command: "/usr/bin/zsh -c 'cd . && printf cyan'",
  },
  {
    kind: 'double-quoted',
    title: "cd . && printf 'lake'",
    command: `/usr/bin/zsh -lc "cd . && printf 'lake'"`,
  },
  { kind: 'long', title: longScript, command: `/usr/bin/zsh -lc '${longScript}'` },
  {
    kind: 'multiline',
    title: 'cd . && printf north\nprintf south',
    command: "/usr/bin/zsh -lc 'cd . && printf north\nprintf south'",
  },
  {
    kind: 'backslash',
    title: String.raw`printf 'a\n'`,
    command: String.raw`/bin/zsh -lc "printf 'a\\n'"`,
  },
  {
    kind: 'split at a dollar sign',
    title: "ps aux | awk '{print $2}'",
    command: `/bin/zsh -lc "ps aux | awk '{print "'$2}'"'"`,
  },
  {
    kind: 'split at a caret',
    title: 'git diff HEAD^; git status',
    command: "/bin/zsh -lc 'git diff HEAD''^; git status'",
  },
  {
    kind: 'still-quoted',
    title: `'rg -n "''^export" src && cat a.md'`,
    command: `/bin/zsh -lc 'rg -n "''^export" src && cat a.md'`,
  },
  { kind: 'Homebrew', title: 'printf cyan', command: "/opt/homebrew/bin/bash -lc 'printf cyan'" },
  {
    kind: 'Nix',
    title: 'printf cyan',
    command: "/nix/store/0c1f9p2k-bash-interactive-5.3p3/bin/bash -lc 'printf cyan'",
  },
])('a compact command shows the $kind shell script once', ({ title, command }) => {
  const display = describeToolCall({
    title,
    toolKind: 'execute',
    status: 'completed',
    identity: null,
    locations: [],
    diffs: [],
    rawInput: { command },
  });

  expect(display.text).toBe(title);
  expect(display.preview).toBeUndefined();
});

test.for([
  { difference: 'another shell', command: "/opt/homebrew/bin/fish -lc 'printf cyan'" },
  { difference: 'another shell option', command: "/bin/zsh -xc 'printf cyan'" },
  { difference: 'an unquoted argument', command: '/bin/zsh -c printf cyan' },
  { difference: 'a changed argument', command: "/bin/zsh -lc 'printf cyan2'" },
  {
    difference: 'another action in the script',
    command: "/bin/zsh -lc 'printf cyan && printf gold'",
  },
  { difference: 'an extra argument after the script', command: "/bin/zsh -lc 'printf cyan' extra" },
  { difference: 'a pipeline outside the script', command: "/bin/zsh -lc 'printf cyan' | cat" },
  { difference: 'a different executable', command: "/opt/bin/custom -lc 'printf cyan'" },
])('a compact command keeps the preview for $difference', ({ command }) => {
  const display = describeToolCall({
    title: 'printf cyan',
    toolKind: 'execute',
    status: 'completed',
    identity: null,
    locations: [],
    diffs: [],
    rawInput: { command },
  });

  expect(display.text).toBe('printf cyan');
  expect(display.preview).toBe(command);
});

test.for([
  {
    difference: 'an expansion in the outer shell',
    title: 'printf $name',
    command: '/bin/bash -c "printf $name"',
    visible: 'printf $name',
  },
  {
    difference: 'an additional line',
    title: 'printf cyan',
    command: "/bin/zsh -lc 'printf cyan\nprintf gold'",
    visible: 'printf cyan',
  },
  {
    difference: 'a change past the preview limit',
    title: longScript,
    command: `/usr/bin/zsh -lc 'cd . && printf ${'abcdef'.repeat(12)}-B'`,
    visible: 'printf abcdef',
  },
])('a compact command keeps the preview for $difference', ({ title, command, visible }) => {
  const display = describeToolCall({
    title,
    toolKind: 'execute',
    status: 'completed',
    identity: null,
    locations: [],
    diffs: [],
    rawInput: { command },
  });

  expect(display.text).toBe(title);
  expect(display.preview).toContain(visible);
});

test('a compact command keeps the selected argument from an envelope', () => {
  const display = describeToolCall({
    title: 'printf cyan',
    toolKind: 'execute',
    status: 'completed',
    identity: null,
    locations: [],
    diffs: [],
    rawInput: { command: "/bin/zsh -lc 'printf cyan'", arguments: { command: 'printf gold' } },
  });

  expect(display.preview).toBe('printf gold');
});

test.for([
  {
    call: ok('write', { documents: [{ path: 'Map.md' }, { path: 'Route.md' }] }),
    preview: '2 documents',
  },
  { call: ok('move', { from: 'Plan.md', to: 'Archive/Plan.md' }), preview: 'Plan → Archive/Plan' },
  { call: ok('import', { source: 'team/maps' }), preview: 'team/maps' },
  { call: ok('skills', { op: { kind: 'import', source: 'team/routes' } }), preview: 'team/routes' },
  { call: cloudLinks({ kind: 'list_backlinks', path: 'Route.md' }), preview: 'Route' },
])('a waiting or running tool shows its subject $preview', ({ call, preview }) => {
  for (const status of ['pending', 'in_progress'] as const) {
    expect(describeToolCall({ ...reported(call), status }).preview).toBe(preview);
  }
});
