import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { echoThread, mountThread, resetThreadView } from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(() => {
  resetThreadView();
  vi.restoreAllMocks();
});

type Fields = Readonly<Record<string, unknown>>;

const CALL = 'call-1';
const TERMINAL = [{ type: 'terminal', terminalId: CALL }];
const PRINTED = '  3 alpha.txt\n  5 beta.txt\n';

const textBlock = (text: string) => ({ type: 'content', content: { type: 'text', text } });

const chunk = (data: string): Fields => ({
  _meta: { terminal_output_delta: { data, terminal_id: CALL } },
});

function openChat(start: Fields, updates: readonly Fields[], before: readonly ThreadEvent[] = []) {
  const events = [
    { kind: 'user_message', content: 'Count the lines' },
    { kind: 'turn_started' },
    ...before,
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: CALL,
        title: 'wc -l *.txt',
        kind: 'execute',
        status: 'in_progress',
        ...start,
      },
    },
    ...updates.map((fields) => ({
      kind: 'session_update',
      update: { sessionUpdate: 'tool_call_update', toolCallId: CALL, ...fields },
    })),
  ].map((event, index) => ({ ts: index + 1, ...event }) as ThreadEvent);
  mountThread(
    echoThread({
      agent: { id: 'codex-acp', source: 'registry', name: 'Codex' },
      archived: true,
      status: 'exited',
      lastSeq: events.length - 1,
    }),
    events,
  );
}

const card = page.getByTestId('agent-thread-tool-call');
const body = page.getByTestId('agent-thread-tool-body');
const openCard = () => card.getByRole('button', { expanded: false }).first().click();
const shownText = () => body.element().querySelector('pre')?.textContent;

test.for<{ form: string; start?: Fields; updates: Fields[] }>([
  {
    form: 'as chunks beside the update, with only the exit code as the raw output',
    start: { content: TERMINAL },
    updates: [
      chunk('  3 alpha.txt\n'),
      chunk('  5 beta.txt\n'),
      { status: 'completed', rawOutput: { exit_code: 0 } },
    ],
  },
  {
    form: 'both as chunks and formatted in the raw output',
    start: { content: TERMINAL },
    updates: [
      chunk(PRINTED),
      { status: 'completed', rawOutput: { formatted_output: PRINTED, exit_code: 0 } },
    ],
  },
  {
    form: 'both as chunks and as a content block',
    start: { content: TERMINAL },
    updates: [chunk('  3 alpha.txt\n'), { status: 'completed', content: [textBlock(PRINTED)] }],
  },
  {
    form: 'as the text of a tool server result',
    updates: [
      {
        status: 'completed',
        rawOutput: { result: { content: [{ type: 'text', text: PRINTED }] }, error: null },
      },
    ],
  },
])(
  'a finished command shows once what it printed when the agent sends it $form',
  async ({ start = {}, updates }) => {
    openChat(start, updates);
    await openCard();

    await expect.element(body).toMatchTextContent('3 alpha.txt');
    expect(shownText()?.trimEnd()).toBe(PRINTED.trimEnd());
    expect(body.element().textContent?.split('3 alpha.txt')).toHaveLength(2);
  },
);

const clientTerminal = [
  { kind: 'terminal_created', terminalId: CALL, command: 'wc', args: ['-l'], cwd: '/work' },
  { kind: 'terminal_output', terminalId: CALL, chunk: PRINTED },
] as unknown as ThreadEvent[];

test('a command that ran in the client terminal shows its output only there', async () => {
  openChat(
    { content: TERMINAL },
    [{ status: 'completed', rawOutput: { stdout: PRINTED, stderr: '', exitCode: 0 } }],
    clientTerminal,
  );
  await openCard();

  await expect.element(page.getByTestId('agent-thread-terminal')).toMatchTextContent('3 alpha.txt');
  expect(body.element().textContent?.split('3 alpha.txt')).toHaveLength(2);
});

test.for<{ where: string; before: ThreadEvent[] }>([
  { where: 'its card', before: [] },
  { where: 'the client terminal', before: clientTerminal },
])(
  'command output in $where reads left to right in a right-to-left language',
  async ({ before }, { onTestFinished }) => {
    const { dir } = document.documentElement;
    onTestFinished(() => {
      document.documentElement.dir = dir;
    });
    document.documentElement.dir = 'rtl';
    openChat({ content: TERMINAL }, [chunk(PRINTED), { status: 'completed' }], before);
    await openCard();

    await expect.element(body).toMatchTextContent('3 alpha.txt');
    expect(card.element().matches(':dir(rtl)')).toBe(true);
    expect(body.element().querySelector('pre')?.matches(':dir(ltr)')).toBe(true);
  },
);

test('an edit card shows its changed lines without the agent-only confirmation', async () => {
  openChat({ kind: 'edit', title: 'Edit notes.md' }, [
    { content: [{ type: 'diff', path: 'notes.md', oldText: 'old', newText: 'new' }] },
    { status: 'completed', rawOutput: 'The file notes.md has been updated.' },
  ]);
  await openCard();

  await expect.element(body).toMatchTextContent('+ new');
  expect(body.element().textContent).not.toContain('has been updated');
});

test('what a command printed is drawn as the text it is, never as Markdown or HTML', async () => {
  const printed = '# heading\n- one\n- two\n- three\n<img src="x" alt="drawn"> **bold** {"id":1}';
  openChat({ kind: 'read', title: 'List files', locations: [{ path: 'notes.md' }] }, [
    chunk(printed),
    { status: 'completed', rawOutput: { exit_code: 0 } },
  ]);
  await openCard();

  await expect.element(body).toMatchTextContent('# heading');
  expect(shownText()).toBe(printed);
  expect(body.element().querySelector('h1, li, img, strong')).toBeNull();
});

test('a failed command can be copied when its error is only in the raw output', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  openChat({}, [
    {
      status: 'failed',
      rawOutput: { formatted_output: 'wc: alpha.txt: No such file or directory\n', exit_code: 1 },
    },
  ]);

  await page.getByRole('button', { name: 'Copy error' }).click();
  expect(write).toHaveBeenCalledWith('wc: alpha.txt: No such file or directory');
});

test('a failed OpenKnowledge call says what to do when its error is only in the raw output', async () => {
  openChat(
    {
      title: 'openknowledge: write',
      rawInput: { server: 'openknowledge', tool: 'write', arguments: {} },
    },
    [
      {
        status: 'failed',
        rawOutput: { result: null, error: { message: 'Error: Server unreachable: fetch failed' } },
      },
    ],
  );

  await expect
    .element(page.getByTestId('agent-thread-tool-failure-help'))
    .toMatchTextContent("couldn't reach the server");
});
