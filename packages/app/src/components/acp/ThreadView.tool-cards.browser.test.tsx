import type { SessionUpdate, ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import '@/lib/acp/chat-math-impl';
import {
  advanceTime,
  transitionsSettled,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  echoThread,
  framesOf,
  mountThread,
  receive,
  resetThreadView,
  type ThreadHost,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

withAppStylesheet();

afterEach(resetThreadView);

type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

interface ToolCall {
  readonly title: string;
  readonly kind?: string;
  readonly status?: ToolStatus;
  readonly text?: string;
  readonly path?: string;
  readonly diff?: { readonly path: string; readonly oldText: string; readonly newText: string };
  readonly terminal?: string;
  readonly rawInput?: unknown;
  readonly mcp?: { readonly server: string; readonly tool: string };
}

const sessionUpdate = (update: Readonly<Record<string, unknown>>): ThreadEvent => ({
  kind: 'session_update',
  update: update as unknown as SessionUpdate,
  ts: 3,
});

const textBlock = (text: string) => ({ type: 'content', content: { type: 'text', text } });

function toolCall({ title, kind = 'execute', status = 'completed', ...call }: ToolCall) {
  const name = call.mcp === undefined ? title : `mcp__${call.mcp.server}__${call.mcp.tool}`;
  return sessionUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: title,
    title: name,
    kind,
    status,
    rawInput: call.rawInput ?? {},
    content: [
      ...(call.diff === undefined ? [] : [{ type: 'diff', ...call.diff }]),
      ...(call.terminal === undefined ? [] : [{ type: 'terminal', terminalId: call.terminal }]),
      ...(call.text === undefined ? [] : [textBlock(call.text)]),
    ],
    ...(call.path === undefined ? {} : { locations: [{ path: call.path }] }),
    ...(call.mcp === undefined
      ? {}
      : { _meta: { claudeCode: { toolName: name, mcpServer: { name: call.mcp.server } } } }),
  });
}

const changed = (title: string, change: Readonly<Record<string, unknown>>): ThreadEvent =>
  sessionUpdate({ sessionUpdate: 'tool_call_update', toolCallId: title, ...change });

const reply = (text: string): ThreadEvent =>
  sessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

const RUNNING_TURN: readonly ThreadEvent[] = [
  { kind: 'user_message', content: 'Tidy the notes', ts: 1 },
  { kind: 'turn_started', ts: 2 },
];

const eachOnItsOwnRow = (calls: readonly (readonly ThreadEvent[])[]): ThreadEvent[] =>
  calls.flatMap((events, index) => [...events, reply(`Step ${index + 1} is done.`)]);

function showChat(events: readonly ThreadEvent[], host?: ThreadHost) {
  const info = echoThread({ status: 'running' });
  const shown = [...RUNNING_TURN, ...events];
  mountThread(info, shown, true, host);
  let fromSeq = shown.length;
  return async (...later: ThreadEvent[]): Promise<void> => {
    await receive({ op: 'events', threadId: info.threadId, fromSeq, events: later });
    fromSeq += later.length;
  };
}

const card = (title: string) =>
  page.getByTestId('agent-thread-tool-call').filter({ hasText: title });

const row = (title: string) => page.getByRole('button', { name: new RegExp(`^${title}\\b`) });

const checkOpacity = (title: string): string =>
  getComputedStyle(card(title).getByTestId('agent-thread-tool-check').element()).opacity;

const UNTRUSTED_PAGE = [
  '## Notes',
  '<script>alert(1)</script>',
  'see <b>bold</b>',
  '![a chart](https://example.com/x.png) ![](https://example.com/y.png) ![]()',
  '```html\n<div>kept as code</div>\n```',
  'inline `<b>` stays code',
].join('\n\n');

test('an opened card shows a page as markdown without its HTML or images, shell output as written, and JSON laid out', async () => {
  const shellOutput = '## Findings\n- one\n- two\n- three\n```\ncode\n```';
  showChat(
    eachOnItsOwnRow([
      [
        toolCall({
          title: 'Read notes.md',
          kind: 'read',
          path: '/workspace/notes.md',
          text: UNTRUSTED_PAGE,
        }),
      ],
      [toolCall({ title: 'Run tests', text: shellOutput })],
      [toolCall({ title: 'Look up', kind: 'other', text: '```json\n{"ok":true,"n":[1]}\n```' })],
      [toolCall({ title: 'Fetch issue', kind: 'other', text: '## Findings\n\nNothing yet.' })],
      [toolCall({ title: 'Print status', text: '{"ok":true}' })],
    ]),
  );
  for (const title of ['Read notes.md', 'Run tests', 'Look up', 'Fetch issue', 'Print status']) {
    await row(title).click();
  }

  const markdown = card('Read notes.md').getByTestId('agent-thread-tool-markdown');
  await expect.element(markdown.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await expect.element(markdown).toMatchTextContent('<script>alert(1)</script>');
  await expect.element(markdown).toMatchTextContent('see <b>bold</b>');
  await expect.element(markdown).toMatchTextContent('a chart https://example.com/y.png');
  await expect
    .poll(() => markdown.element().querySelector('pre code')?.textContent)
    .toBe('<div>kept as code</div>');
  await expect.element(markdown.getByText('<b>', { exact: true })).toBeVisible();
  expect(markdown.element().querySelectorAll('script, b, img')).toHaveLength(0);

  const shell = card('Run tests').element();
  expect(shell.querySelector('pre')?.textContent).toBe(shellOutput);
  expect(shell.querySelector('h2, li')).toBeNull();

  const json = card('Look up').getByTestId('agent-thread-tool-json');
  await expect
    .poll(() =>
      Array.from(json.element().querySelector('code')?.children ?? [], (line) => line.textContent),
    )
    .toEqual(['{', '  "ok": true,', '  "n": [', '    1', '  ]', '}']);

  await expect
    .element(card('Print status').getByTestId('agent-thread-tool-json'))
    .toMatchTextContent('{ "ok": true}');

  await expect
    .element(card('Fetch issue').getByRole('heading', { name: 'Findings' }))
    .toBeVisible();
});

test('an edit shows the lines it changed, and says how many it leaves out', async () => {
  const before = Array.from({ length: 30 }, (_, index) => `line ${index}`);
  showChat([
    toolCall({
      title: 'Edit big.md',
      kind: 'edit',
      diff: {
        path: 'big.md',
        oldText: [...before, 'end'].join('\n'),
        newText: [...before, 'END'].join('\n'),
      },
    }),
  ]);

  await row('Edit big.md').click();

  const diff = card('Edit big.md').element().querySelector('pre');
  await expect.element(card('Edit big.md').getByRole('img', { name: 'Removed' })).toBeVisible();
  await expect.element(card('Edit big.md').getByRole('img', { name: 'Added' })).toBeVisible();
  expect(Array.from(diff?.children ?? [], (line) => line.textContent)).toEqual([
    '⋯ 27 unchanged lines',
    '  line 27',
    '  line 28',
    '  line 29',
    '- end',
    '+ END',
  ]);
});

test.for([0, 3])(
  'a command shows its terminal while it runs, and that it ended with exit %i',
  async (exitCode) => {
    const deliver = showChat([
      { kind: 'terminal_created', terminalId: 't1', command: 'npm', args: ['test'], ts: 3 },
      toolCall({ title: 'Run tests', status: 'in_progress', terminal: 't1' }),
      { kind: 'terminal_output', terminalId: 't1', chunk: '\x1b[31mFAIL\x1b[0m assertion', ts: 4 },
    ]);
    await row('Run tests').click();
    const terminal = page.getByTestId('agent-thread-terminal');
    await expect.element(terminal).toHaveTextContent('npm testrunningFAIL assertion');

    await deliver({ kind: 'terminal_exit', terminalId: 't1', exitCode, signal: null, ts: 5 });

    await expect.element(terminal).toHaveTextContent(`npm testexit ${exitCode}FAIL assertion`);
  },
);

test('a card you opened offers Show all once its output outgrows it', async () => {
  const deliver = showChat([
    toolCall({ title: 'Run tests', status: 'in_progress', text: 'starting' }),
  ]);
  await row('Run tests').click();
  const body = page.getByTestId('agent-thread-tool-body');
  await expect.element(body).toMatchTextContent('starting');
  const showAll = page.getByRole('button', { name: 'Show all' });
  await expect.element(showAll).not.toBeInTheDocument();

  const shownBody = body.element();
  const output = Array.from({ length: 80 }, (_, index) => `output line ${index + 1}`).join('\n');
  await deliver(changed('Run tests', { content: [textBlock(output)] }));

  await expect.element(showAll).toBeVisible();
  await expect.element(body).toMatchTextContent('output line 80');
  expect(shownBody.isConnected).toBe(true);
  const height = () => {
    const { clientHeight, scrollHeight } = body.element();
    return { whole: clientHeight === scrollHeight };
  };
  expect(height()).toEqual({ whole: false });

  await showAll.click();

  await expect.element(page.getByRole('button', { name: 'Show less' })).toBeVisible();
  expect(height()).toEqual({ whole: true });
});

const pageOf = (length: number) => `${'One more sentence. '.repeat(length / 19)}The last sentence.`;

test('a JSON answer that is longer once it is laid out is shown to its end', async () => {
  const text = JSON.stringify({
    rows: Array.from({ length: 1_500 }, () => ({ n: 0 })),
    last: 'kept',
  });
  expect(text.length).toBeLessThan(16_000);
  expect(JSON.stringify(JSON.parse(text), null, 2).length).toBeGreaterThan(20_000);
  showChat([toolCall({ title: 'List rows', text })]);
  await row('List rows').click();

  await expect
    .element(page.getByTestId('agent-thread-tool-json'))
    .toMatchTextContent('"last": "kept"');
});

test('an input of 10,000 characters is shown to its end', async () => {
  showChat([toolCall({ title: 'Write page', rawInput: { content: pageOf(10_000) } })]);
  await row('Write page').click();
  await page.getByRole('button', { name: 'Input' }).click();

  await expect
    .element(page.getByTestId('agent-thread-tool-raw-input'))
    .toMatchTextContent('The last sentence.');
});

test('an input of 30,000 characters is shown to its end without colors, and can be copied whole', async () => {
  const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  onTestFinished(() => written.mockRestore());
  const rawInput = { content: pageOf(30_000) };
  showChat([toolCall({ title: 'Write page', rawInput })]);
  await row('Write page').click();
  await page.getByRole('button', { name: 'Input' }).click();

  const input = page.getByTestId('agent-thread-tool-raw-input');
  await expect.element(input).toMatchTextContent('The last sentence.');
  expect(input.element().querySelector('[data-streamdown]')).toBeNull();
  await input.getByRole('button', { name: 'Copy code' }).click();
  expect(written).toHaveBeenCalledExactlyOnceWith(JSON.stringify(rawInput, null, 2));
});

test('a call that finishes while you watch shows a check that fades on its own time; one read back from before shows none', async () => {
  const deliver = showChat([
    toolCall({ title: 'Upload before.jpg' }),
    toolCall({ title: 'Upload first.jpg', status: 'in_progress' }),
    toolCall({ title: 'Upload second.jpg', status: 'in_progress' }),
  ]);
  await page.getByTestId('agent-thread-step-run-toggle').click();
  const check = page.getByTestId('agent-thread-tool-check');
  await expect.element(page.getByTestId('agent-thread-tool-spinner')).toHaveLength(2);
  await expect.element(check).not.toBeInTheDocument();
  useControlledTime();

  await deliver(changed('Upload first.jpg', { status: 'completed' }));
  await advanceTime(700);
  await deliver(changed('Upload second.jpg', { status: 'completed' }));
  await advanceTime(699);
  await transitionsSettled();
  expect([checkOpacity('first.jpg'), checkOpacity('second.jpg')]).toEqual(['1', '1']);

  await advanceTime(1);
  await transitionsSettled();
  expect([checkOpacity('first.jpg'), checkOpacity('second.jpg')]).toEqual(['0', '1']);
  expect(check.elements()).toHaveLength(2);
});

test('a lone call opens itself when it fails, and a call you opened stays open when it succeeds', async () => {
  const deliver = showChat(
    eachOnItsOwnRow([
      [toolCall({ title: 'Run tests', status: 'in_progress', text: 'exit code 1' })],
      [toolCall({ title: 'Run lint', status: 'in_progress', text: 'no problems' })],
    ]),
  );
  await expect.element(row('Run tests')).toHaveAttribute('aria-expanded', 'false');
  await expect.element(row('Run tests')).toHaveAccessibleName(/running$/);
  await row('Run lint').click();

  await deliver(
    changed('Run tests', { status: 'failed' }),
    changed('Run lint', { status: 'completed' }),
  );

  await expect.element(row('Run tests')).toHaveAttribute('aria-expanded', 'true');
  await expect.element(row('Run tests')).toHaveAccessibleName(/failed$/);
  await expect.element(card('Run tests').getByTestId('agent-thread-tool-failed')).toBeVisible();
  await expect.element(card('Run tests').getByText('exit code 1')).toBeVisible();
  await expect.element(row('Run lint')).toHaveAttribute('aria-expanded', 'true');
  await expect.element(row('Run lint')).toHaveAccessibleName(/done$/);
  await expect.element(card('Run lint').getByText('no problems')).toBeVisible();
  const copyError = page.getByRole('button', { name: 'Copy error' });
  await expect.element(copyError).toHaveLength(1);
  expect(card('Run tests').element().contains(copyError.element())).toBe(true);
});

const askedAndAnswered = (
  title: string,
  answer: { readonly optionId: string | null; readonly auto: boolean },
  call: Omit<ToolCall, 'title'> = {},
): ThreadEvent[] => [
  toolCall({ title, status: 'pending', ...call }),
  {
    kind: 'permission_request',
    requestId: title,
    toolCall: { toolCallId: title },
    options: [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      { optionId: 'never', name: 'Always deny', kind: 'reject_always' },
    ],
    ts: 4,
  },
  { kind: 'permission_resolved', requestId: title, ...answer, ts: 5 },
];

test('a failure says what to do about it and copies the error itself; a denial needs no error to say so', async () => {
  const error = 'Error: Server unreachable: fetch failed';
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  onTestFinished(() => write.mockRestore());
  showChat(
    eachOnItsOwnRow([
      [
        toolCall({
          title: 'write',
          kind: 'other',
          status: 'failed',
          text: error,
          mcp: { server: 'openknowledge', tool: 'write' },
        }),
      ],
      askedAndAnswered('Deploy', { optionId: 'no', auto: false }, { status: 'failed' }),
    ]),
  );

  const failed = card('OpenKnowledge wrote a document');
  await expect.element(failed).toMatchTextContent('start a new chat');
  await failed.getByRole('button', { name: 'Copy error' }).click();
  expect(write).toHaveBeenCalledWith(error);

  await expect.element(card('Deploy')).toMatchTextContent('You denied this.');
  await expect
    .element(card('Deploy').getByRole('button', { name: 'Copy error' }))
    .not.toBeInTheDocument();
});

test('a call says when its request was refused or not answered, even if the adapter reports a failure, and nothing when allowed', () => {
  showChat(
    eachOnItsOwnRow([
      askedAndAnswered('Refused', { optionId: 'no', auto: false }),
      askedAndAnswered('Refused for good', { optionId: 'never', auto: false }),
      askedAndAnswered('Left waiting', { optionId: null, auto: true }),
      askedAndAnswered('Expired', { optionId: null, auto: true }, { status: 'failed' }),
      askedAndAnswered('Allowed', { optionId: 'yes', auto: false }),
      askedAndAnswered('Refused and failed', { optionId: 'no', auto: false }, { status: 'failed' }),
    ]),
  );

  expect(
    page
      .getByTestId('agent-thread-tool-call')
      .elements()
      .map(
        (shown) =>
          shown.querySelector('[data-testid="agent-thread-tool-permission"]')?.textContent ?? null,
      ),
  ).toEqual(['Denied', 'Denied — Always deny', 'Not answered', 'Not answered', null, 'Denied']);
  expect(page.getByTestId('agent-thread-permission').elements()).toHaveLength(0);
});

test('a command reported complete after refusal shows that it ran', async () => {
  const update = showChat(
    askedAndAnswered(
      'Write notes',
      { optionId: 'no', auto: false },
      {
        mcp: { server: 'openknowledge', tool: 'exec' },
        rawInput: { command: 'cat > Notes.md' },
      },
    ),
  );
  const button = page.getByTestId('agent-thread-tool-call').getByRole('button').first();
  await expect.element(button).toHaveAccessibleName(/Denied/);
  await update(changed('Write notes', { status: 'completed' }));
  expect(button.element()).toHaveAccessibleName(/OpenKnowledge ran .*done$/);
});

const TEN_STEPS = Array.from({ length: 10 }, (_, index) => `step${index};`);

test('an approval shows the whole command it would run, one statement to a line and never translated, and warns only of hidden characters it spells out', async () => {
  showChat(
    [
      {
        kind: 'permission_request',
        requestId: 'clean',
        toolCall: {
          toolCallId: 'clean',
          title: 'Clean the build folder',
          kind: 'execute',
          rawInput: { command: 'cd build && ls; pwd; date; echo done\u202e; rm -rf ~' },
        },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        ],
        ts: 3,
      },
      {
        kind: 'permission_request',
        requestId: 'long',
        toolCall: {
          toolCallId: 'long',
          title: 'Run ten steps',
          kind: 'execute',
          rawInput: { command: TEN_STEPS.join(' ') },
        },
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
        ts: 4,
      },
      {
        kind: 'permission_request',
        requestId: 'fields',
        toolCall: {
          toolCallId: 'fields',
          title: 'Write the plan',
          kind: 'execute',
          _meta: { claudeCode: { toolName: 'mcp__openknowledge-cloud-hosted__exec' } },
          rawInput: {
            command: 'cat > Plan.md',
            stdin: 'Buy\u200b seeds',
            cwd: 'Spring\u202e',
            brain: 'Orchard\u2066',
          },
        },
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
        ts: 5,
      },
    ],
    (tree) => <div dir="rtl">{tree}</div>,
  );

  const request = page.getByRole('group', { name: 'Clean the build folder' });
  await expect
    .element(request.getByText('This command contains hidden characters', { exact: false }))
    .toBeVisible();
  const command = request.element().querySelector('pre');
  expect(command?.textContent?.split('\n')).toEqual([
    'cd build &&',
    'ls;',
    'pwd;',
    'date;',
    'echo done⟨U+202E⟩;',
    'rm -rf ~',
  ]);
  expect(command === null ? null : getComputedStyle(command).direction).toBe('ltr');
  expect(command?.translate).toBe(false);
  await expect
    .element(request.getByRole('button', { name: 'Allow', exact: true }))
    .toHaveAccessibleDescription(/rm -rf ~/);

  const long = page.getByRole('group', { name: 'Run ten steps' });
  expect(long.element().querySelector('pre')?.textContent?.split('\n')).toEqual(TEN_STEPS);
  await expect.element(long).not.toMatchTextContent('hidden characters');

  const fields = page.getByRole('group', { name: 'Write the plan' });
  await expect
    .element(fields.getByText('This command contains hidden characters', { exact: false }))
    .toBeVisible();
  expect(Array.from(fields.element().querySelectorAll('pre'), (el) => el.textContent)).toEqual([
    'cat > Plan.md',
    'Buy⟨U+200B⟩ seeds',
    'Spring⟨U+202E⟩',
    'Orchard⟨U+2066⟩',
  ]);
});

test('an answered request whose call never came keeps its own card and says how it was answered', async () => {
  showChat([
    ...askedAndAnswered('Deploy', { optionId: 'yes', auto: false }).slice(1),
    ...askedAndAnswered('Publish', { optionId: 'no', auto: false }).slice(1),
  ]);

  const outcomes = page.getByTestId('agent-thread-permission-outcome');
  await expect.element(outcomes).toHaveLength(2);
  expect(outcomes.elements().map((outcome) => outcome.textContent)).toEqual(['Approved', 'Denied']);
});

test('a command that a shell was asked to run is named once, and Input keeps the call as it was made', async () => {
  const command = "/usr/bin/zsh -lc 'cd . && printf cobalt'";
  showChat([toolCall({ title: 'cd . && printf cobalt', rawInput: { command } })]);
  const named = page.getByRole('button', { name: 'cd . && printf cobalt done', exact: true });

  await named.click();
  await page.getByRole('button', { name: 'Input' }).click();

  await expect.element(page.getByTestId('agent-thread-tool-raw-input')).toMatchTextContent(command);
});

test('a row says what its tool does and its raw id, on hover or as a title when it has nothing to open', async () => {
  const exec = { server: 'openknowledge', tool: 'exec' };
  showChat(
    eachOnItsOwnRow([
      [toolCall({ title: 'open', kind: 'other', mcp: exec, rawInput: { command: 'ls' } })],
      [toolCall({ title: 'plain', kind: 'other', mcp: exec })],
      [toolCall({ title: 'Run tests', kind: 'other' })],
    ]),
    (tree) => <TooltipProvider>{tree}</TooltipProvider>,
  );

  await row('OpenKnowledge ran ls').hover();
  await expect
    .element(page.getByTestId('agent-thread-tool-tooltip'))
    .toHaveTextContent(
      'Reads documents and folders in this brain with read-only shell commandsmcp__openknowledge__exec',
    );

  const plain = card('OpenKnowledge ran a command');
  await expect.element(plain.getByRole('button')).not.toBeInTheDocument();
  expect(plain.element().querySelector('[title]')?.getAttribute('title')).toBe(
    'Reads documents and folders in this brain with read-only shell commands\nmcp__openknowledge__exec',
  );
  expect(card('Run tests').element().querySelector('[title]')).toBeNull();
});

test('math in an opened Thinking block is set larger than the words around it, as in a reply', async () => {
  showChat([
    sessionUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'The variance is $$\\sigma^2$$ here.' },
    }),
  ]);
  const thought = page.getByTestId('agent-thread-thought');
  await thought.getByTestId('agent-thread-thought-toggle').click();

  const math = await vi.waitFor(
    () => {
      const found = thought.element().querySelector('.katex');
      if (found === null) throw new Error('no math yet');
      return found;
    },
    { timeout: 5_000 },
  );
  const words = thought.getByRole('paragraph').element();
  const sizeOf = (element: Element) => Number.parseFloat(getComputedStyle(element).fontSize);
  expect(sizeOf(math)).toBeGreaterThan(sizeOf(words) * 1.1);
});

test.for(['Allow', 'Cancel'])(
  'Codex asks before running a command and respects %s',
  async (answer) => {
    const command =
      "cat >> Garden.md <<'END'\nBring labels for the seedlings and a watering can.\nEND";
    const stdin = 'Plant on Friday.\nBring two trays.';
    const info = echoThread({
      status: 'awaiting_permission',
      agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
    });
    const events: ThreadEvent[] = [
      { kind: 'user_message', content: 'Add a reminder to the garden notes.', ts: 1 },
      { kind: 'turn_started', ts: 2 },
      toolCall({
        title: 'openknowledge: exec',
        status: answer === 'Allow' ? 'pending' : 'in_progress',
        rawInput: {
          server: 'openknowledge',
          tool: 'exec',
          arguments: { command, stdin, cwd: 'Spring', brain: 'Orchard' },
        },
      }),
      {
        kind: 'permission_request',
        requestId: 'ask',
        toolCall: {
          toolCallId: 'openknowledge: exec',
          title: 'openknowledge: exec',
          kind: 'execute',
        },
        options: [
          { optionId: 'Allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'session', name: 'Allow for this session', kind: 'allow_always' },
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'Cancel', name: 'Cancel', kind: 'reject_once' },
        ],
        ts: 4,
      },
    ];
    mountThread(info, events);
    const button = page.getByTestId('agent-thread-tool-call').getByRole('button').first();
    const prompt = page.getByTestId('agent-thread-permission');
    await expect.element(prompt).toBeVisible();
    const expectVisibleStatus = (status: string) => {
      const label = button.getByText(status, { exact: true }).element();
      expect(label).toBeVisible();
      expect(label.getBoundingClientRect().width).toBeGreaterThan(1);
    };
    expectVisibleStatus('pending');
    expect(button.element()).toHaveAccessibleName(/pending$/);
    expect(button.element()).not.toHaveAccessibleName(/ran/);
    expect(prompt.element().querySelector('pre')?.textContent).toBe(command);
    await expect
      .element(prompt.getByRole('button', { name: 'Allow', exact: true }))
      .toHaveAccessibleDescription(/watering can/);
    expect(Array.from(prompt.element().querySelectorAll('pre'), (el) => el.textContent)).toEqual([
      command,
      stdin,
      'Spring',
      'Orchard',
    ]);
    expect(
      prompt.getByRole('button', { name: 'Allow', exact: true }).element(),
    ).toHaveAccessibleDescription(
      /Input Plant on Friday.*Bring two trays.*Folder Spring.*Brain Orchard/,
    );
    await prompt.getByRole('button', { name: answer, exact: true }).click();
    expect(framesOf('permission_response')).toMatchObject([
      {
        threadId: info.threadId,
        requestId: 'ask',
        outcome: { kind: 'selected', optionId: answer },
      },
    ]);
    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: events.length,
      events: [
        { kind: 'permission_resolved', requestId: 'ask', optionId: answer, auto: false, ts: 5 },
      ],
    });
    if (answer === 'Allow') {
      expect(button.element()).toHaveAccessibleName(/running$/);
      expectVisibleStatus('running');
      expect(button.element()).not.toHaveAccessibleName(/ran/);
    } else {
      expect(button.element()).toHaveAccessibleName(/Denied/);
      expect(button.element()).not.toHaveAccessibleName(/ran|running/);
    }
    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: events.length + 1,
      events: [
        changed('openknowledge: exec', { status: answer === 'Allow' ? 'completed' : 'failed' }),
      ],
    });
    if (answer === 'Allow') {
      expect(button.element()).toHaveAccessibleName(/OpenKnowledge ran .*done$/);
    } else {
      expect(button.element()).toHaveAccessibleName(/Denied/);
      expect(button.element()).not.toHaveAccessibleName(/ran|failed/);
    }
  },
);
