import type { SessionUpdate, ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { assert, expect, test } from 'vitest';
import { buildThreadRenderModel } from './thread-event-model';
import { describeToolCall } from './tool-call-display';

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
    rawInput: { command: "/bin/zsh -lc 'printf cyan'", arguments: { command: 'printf gold' } },
  });

  expect(display.preview).toBe('printf gold');
});
