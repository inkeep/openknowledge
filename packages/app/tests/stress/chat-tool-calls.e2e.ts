import type { Locator } from '@playwright/test';
import { expect } from './_helpers';
import { type ScriptedStep, says, thinks } from './scripted-chat-agent.test-helper';
import { test } from './scripted-chat-thread.test-helper';

type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

interface ToolCall {
  readonly toolCallId: string;
  readonly title: string;
  readonly kind:
    | 'execute'
    | 'other'
    | 'switch_mode'
    | 'read'
    | 'edit'
    | 'search'
    | 'delete'
    | 'move'
    | 'fetch';
  readonly status: ToolStatus;
  readonly text?: string;
  readonly path?: string;
  readonly toolName?: string;
}

const textContent = (text: string) => [{ type: 'content', content: { type: 'text', text } }];

const toolCallUpdate = (call: ToolCall) => ({
  sessionUpdate: 'tool_call',
  toolCallId: call.toolCallId,
  title: call.title,
  kind: call.kind,
  status: call.status,
  ...(call.path === undefined ? {} : { locations: [{ path: call.path }] }),
  ...(call.toolName === undefined ? {} : { _meta: { claudeCode: { toolName: call.toolName } } }),
  ...(call.text === undefined ? {} : { content: textContent(call.text) }),
});

const toolCall = (call: ToolCall): ScriptedStep => ({ update: toolCallUpdate(call) });

const runTests = (status: ToolStatus, text?: string): ToolCall => ({
  toolCallId: 'run-tests',
  title: 'Run tests',
  kind: 'execute',
  status,
  text,
});

const upload = (file: string, status: ToolStatus): ScriptedStep =>
  toolCall({
    toolCallId: `upload-${file}`,
    title: `Upload ${file}`,
    kind: 'execute',
    status,
    path: `/workspace/artworks/${file}`,
    text: `Could not upload ${file}`,
  });

const note = (
  kind: 'read' | 'edit',
  name: string,
  status: ToolStatus = 'completed',
): ScriptedStep =>
  toolCall({
    toolCallId: `${kind}-${name}`,
    title: `${kind === 'read' ? 'Read' : 'Edit'} ${name}`,
    kind,
    status,
    path: `/workspace/notes/${name}`,
  });

const toolUpdate = (
  toolCallId: string,
  change: Readonly<Record<string, unknown>>,
): ScriptedStep => ({
  update: { sessionUpdate: 'tool_call_update', toolCallId, ...change },
});

const uploadStatus = (file: string, status: ToolStatus): ScriptedStep =>
  toolUpdate(`upload-${file}`, { status });

const allowOnce = (file: string): ScriptedStep => ({
  permission: {
    toolCall: { toolCallId: `upload-${file}`, title: `Upload ${file}`, kind: 'execute' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  },
});

const CUBISTS = ['gleizes.jpg', 'exter.jpg', 'rivera.jpg'];
const FAUVES = ['matisse.jpg', 'derain.jpg', 'vlaminck.jpg'];

const TRANSCRIPT_ROWS = [
  'agent-thread-user-message',
  'agent-thread-step-run-label',
  'agent-thread-tool-call',
  'agent-thread-thought',
  'agent-thread-permission',
  'agent-thread-agent-message',
  'agent-thread-turn-end',
]
  .map((testId) => `[data-testid="${testId}"]`)
  .join(', ');

const WORKED = /^Worked for (?:\d+m )?\d{1,2}s$/;
const WORKED_ONE_FAILED = /^Worked for (?:\d+m )?\d{1,2}s1 tool call failed$/;

test('a running tool call reads as stopped from the moment Stop is pressed', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Run the tests': [
        {
          terminal: {
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000)'],
            toolCall: toolCallUpdate(runTests('in_progress')),
          },
        },
        { untilCancelled: true },
        { gate: 'stop-acknowledged' },
      ],
    },
    async ({ surface, send, openGate, row, showTurnSteps }) => {
      await send('Run the tests');
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toBeVisible();
      await expect(surface.getByTestId('agent-thread-working')).toContainText('Run tests');

      await surface.getByRole('button', { name: 'Stop' }).click();

      await expect(surface.getByTestId('agent-thread-tool-stopped')).toBeVisible();
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toHaveCount(0);
      await expect(surface.getByTestId('agent-thread-working')).toContainText('Stopping…');
      await row('Run tests').click();
      await expect(surface.getByTestId('agent-thread-terminal-stopped')).toBeVisible();

      openGate('stop-acknowledged');

      await expect(surface.getByTestId('agent-thread-working')).toHaveCount(0);
      await showTurnSteps('Run the tests');
      await expect(surface.getByTestId('agent-thread-tool-stopped')).toBeVisible();
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toHaveCount(0);
      await expect(row('Run tests')).toHaveAccessibleName(
        /^Run tests\s*(?:\d+(?:ms|s)\s*)?stopped$/,
      );
    },
  );
});

test('a tool call that ran when its chat closed reads as stopped in Chat history', async ({
  page,
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Run the tests': [toolCall(runTests('in_progress', 'starting')), { gate: 'never' }],
    },
    async ({ surface, send, row, threadId, showTurnSteps }) => {
      await send('Run the tests');
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toBeVisible();

      await surface.getByRole('button', { name: 'Close Run the tests' }).click();
      await expect(surface).toBeHidden();
      await page.getByTestId('header-pane-button-agents').click();
      await surface.getByRole('button', { name: 'Chat history' }).click();
      await page.getByTestId(`agent-thread-history-open-${threadId}`).click();

      await showTurnSteps('Run the tests');
      await expect(row('Run tests')).toHaveAccessibleName(
        /^Run tests\s*(?:\d+(?:ms|s)\s*)?stopped$/,
      );
      await expect(surface.getByTestId('agent-thread-tool-stopped')).toBeVisible();
      await expect(surface.getByTestId('agent-thread-tool-spinner')).toHaveCount(0);
      await expect(surface.getByTestId('agent-thread-turn-end')).toHaveText([
        /^Interrupted after (?:\d+m )?\d{1,2}s$/,
      ]);
    },
  );
});

test('tool calls in a row read as one line per run, live while one runs, and fold behind Worked for once the turn ends', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Tidy the notes': [
        thinks('Looking at the notes first.'),
        note('read', 'a.md'),
        note('edit', 'b.md', 'in_progress'),
        { gate: 'edit-done' },
        toolUpdate('edit-b.md', { status: 'completed' }),
        says('Checking the next files.'),
        toolCall(runTests('completed')),
        note('read', 'c.md'),
        upload('cover.jpg', 'failed'),
        { gate: 'finish' },
        says('All tidy.'),
      ],
    },
    async ({ surface, send, openGate, stepRun, turnEnd, showTurnSteps }) => {
      const rows = surface.locator(TRANSCRIPT_ROWS);
      const firstRun = 'Read 1 file and edited 1 file';
      const secondRun = 'Ran 1 command, read 1 file, and tried to run 1 command';

      await send('Tidy the notes');
      await expect(rows).toHaveText([/Tidy the notes/, 'Reading 1 file and editing 1 file']);

      openGate('edit-done');
      await expect(rows).toHaveText([
        /Tidy the notes/,
        firstRun,
        /Checking the next files\./,
        secondRun,
      ]);
      await expect(stepRun(secondRun).getByTestId('agent-thread-step-run-failed')).toHaveText(
        '1 failed',
      );
      await expect(stepRun(firstRun).getByTestId('agent-thread-step-run-failed')).toHaveCount(0);

      openGate('finish');
      const folded = [/Tidy the notes/, WORKED_ONE_FAILED, /All tidy\./];
      await expect(rows).toHaveText(folded);
      await expect(turnEnd('Tidy the notes')).toHaveAttribute('aria-expanded', 'false');
      await expect(
        turnEnd('Tidy the notes').getByTestId('agent-thread-turn-end-failed'),
      ).toHaveText('1 tool call failed');

      await turnEnd('Tidy the notes').click();
      await expect(rows).toHaveText([
        /Tidy the notes/,
        WORKED_ONE_FAILED,
        firstRun,
        /Checking the next files\./,
        secondRun,
        /All tidy\./,
      ]);
      await expect(turnEnd('Tidy the notes')).toHaveAttribute('aria-expanded', 'true');
      await expect(
        turnEnd('Tidy the notes').getByTestId('agent-thread-turn-end-failed'),
      ).toHaveText('1 tool call failed');
      await expect(stepRun(firstRun)).toHaveAttribute('aria-expanded', 'false');
      await expect(stepRun(secondRun)).toHaveAttribute('aria-expanded', 'false');

      await stepRun(firstRun).click();
      await expect(surface.getByTestId('agent-thread-thought')).toBeVisible();
      await expect(rows).toHaveText([
        /Tidy the notes/,
        WORKED_ONE_FAILED,
        firstRun,
        /Looking at the notes first\./,
        /^Read a\.md/,
        /^Edit b\.md/,
        /Checking the next files\./,
        secondRun,
        /All tidy\./,
      ]);

      await turnEnd('Tidy the notes').click();
      await expect(rows).toHaveText(folded);

      await showTurnSteps('Tidy the notes');
      await expect(rows).toHaveText([
        /Tidy the notes/,
        WORKED_ONE_FAILED,
        firstRun,
        /Looking at the notes first\./,
        /^Read a\.md/,
        /^Edit b\.md/,
        /Checking the next files\./,
        secondRun,
        /^Run tests/,
        /^Read c\.md/,
        /^Upload cover\.jpg/,
        /All tidy\./,
      ]);
    },
  );
});

test('a permission request and the call waiting on it keep their own rows outside the summary of the calls before them, and the request can still be answered', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Upload the artworks': [
        note('read', 'list.md'),
        note('read', 'sizes.md'),
        toolCall({
          toolCallId: 'upload-logo.png',
          title: 'Upload logo.png',
          kind: 'execute',
          status: 'pending',
        }),
        { gate: 'ask' },
        allowOnce('logo.png'),
        uploadStatus('logo.png', 'completed'),
        note('read', 'credits.md'),
        { gate: 'finish' },
      ],
    },
    async ({ surface, send, openGate, stepRun }) => {
      const rows = surface.locator(TRANSCRIPT_ROWS);
      const permission = surface.getByTestId('agent-thread-permission');

      await send('Upload the artworks');
      await expect(rows).toHaveText([
        /Upload the artworks/,
        'Reading 2 files and running 1 command',
      ]);
      openGate('ask');
      await expect(rows).toHaveText([
        /Upload the artworks/,
        'Read 2 files',
        /Upload logo\.png/,
        /Upload logo\.png/,
      ]);
      await expect(surface.getByTestId('agent-thread-tool-call')).toHaveText(/Upload logo\.png/);
      await expect(permission.getByRole('button', { name: 'Allow' })).toBeVisible();
      await expect(stepRun('Read 2 files')).toHaveAttribute('aria-expanded', 'false');

      await permission.getByRole('button', { name: 'Allow' }).click();

      await expect(rows).toHaveText([/Upload the artworks/, 'Read 3 files and ran 1 command']);
      await expect(permission).toHaveCount(0);

      openGate('finish');
      await expect(rows).toHaveText([/Upload the artworks/, WORKED]);
    },
  );
});

test('a summary line and a turn end line toggle from the keyboard and say whether they are expanded', async ({
  page,
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Upload the cubists': [
        ...CUBISTS.map((file) => upload(file, 'failed')),
        { gate: 'finish' },
        says('None of the cubists uploaded.'),
      ],
    },
    async ({ surface, send, openGate, row, stepRun, turnEnd }) => {
      const line = stepRun('Tried to run 3 commands');
      const end = turnEnd('Upload the cubists');
      const cards = surface.getByTestId('agent-thread-tool-call');

      await send('Upload the cubists');
      await expect(line).toHaveAccessibleName(/^Tried to run 3 commands\s*3 failed$/);
      await surface.getByTestId('agent-thread-user-message-edit').focus();
      await page.keyboard.press('Tab');
      await expect(line).toBeFocused();
      await expect(line).toHaveAttribute('aria-expanded', 'false');

      await page.keyboard.press('Enter');
      await expect(line).toHaveAttribute('aria-expanded', 'true');
      await expect(line).toBeFocused();
      await expect(cards).toHaveCount(3);
      for (const file of CUBISTS) {
        await expect(row(`Upload ${file}`)).toHaveAttribute('aria-expanded', 'false');
        await expect(row(`Upload ${file}`).getByTestId('agent-thread-tool-failed')).toBeVisible();
      }
      await expect(surface.getByText('Could not upload gleizes.jpg')).toHaveCount(0);

      await page.keyboard.press('Space');
      await expect(line).toHaveAttribute('aria-expanded', 'false');
      await expect(line).toBeFocused();
      await expect(cards).toHaveCount(0);

      openGate('finish');
      await expect(line).toHaveCount(0);
      await expect(end).toHaveAttribute('aria-expanded', 'false');
      await expect(end).toBeFocused();

      await surface.getByRole('button', { name: 'Copy reply' }).focus();
      await page.keyboard.press('Shift+Tab');
      await expect(end).toBeFocused();

      await page.keyboard.press('Enter');
      await expect(end).toHaveAttribute('aria-expanded', 'true');
      await expect(line).toHaveAttribute('aria-expanded', 'false');
      await expect(end).toBeFocused();

      await page.keyboard.press('Space');
      await expect(end).toHaveAttribute('aria-expanded', 'false');
      await expect(line).toHaveCount(0);
    },
  );
});

test('a lone call keeps its own row, and calls of any tools and statuses in a row read as one line that shows its failures', async ({
  withScriptedThread,
}) => {
  const failedOther = (toolCallId: string, title: string): ScriptedStep =>
    toolCall({ toolCallId, title, kind: 'other', status: 'failed', text: 'blocked' });
  await withScriptedThread(
    {
      'Run the tests': [toolCall(runTests('failed', 'The tests did not start'))],
      'Upload the fauves': [
        ...FAUVES.map((file) => upload(file, 'completed')),
        upload('dufy.jpg', 'failed'),
      ],
      'Tidy the artworks': [
        failedOther('fetch', 'Fetch the price list'),
        failedOther('resize', 'Resize the thumbnails'),
        failedOther('retitle', 'Retitle the scans'),
      ],
    },
    async ({ surface, send, row, stepRun, turnEnd, showTurnSteps }) => {
      await send('Run the tests');
      await showTurnSteps('Run the tests');
      await expect(row('Run tests')).toHaveAccessibleName(
        /^Run tests\s*(?:\d+(?:ms|s)\s*)?failed$/,
      );
      await expect(surface.getByTestId('agent-thread-step-run')).toHaveCount(0);

      await send('Upload the fauves');
      await turnEnd('Upload the fauves').click();
      const fauves = stepRun('Ran 3 commands and tried to run 1 command');
      await expect(fauves).toHaveAccessibleName(
        /^Ran 3 commands and tried to run 1 command\s*1 failed$/,
      );
      await expect(fauves).toHaveAttribute('aria-expanded', 'false');
      await expect(row('Upload dufy.jpg')).toHaveCount(0);
      await expect(surface.getByText('Could not upload dufy.jpg')).toHaveCount(0);

      await send('Tidy the artworks');
      await turnEnd('Tidy the artworks').click();
      await expect(stepRun('Tried to use 3 tools')).toHaveAccessibleName(
        /^Tried to use 3 tools\s*3 failed$/,
      );
      for (const title of ['Fetch the price list', 'Resize the thumbnails', 'Retitle the scans']) {
        await expect(row(title)).toHaveCount(0);
      }
      await expect(surface.getByTestId('agent-thread-step-run')).toHaveCount(2);
    },
  );
});

test('a call that joins a run you expanded shows as a closed row, and a call you opened stays open when it fails', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Upload the cubists': [
        ...CUBISTS.map((file) => upload(file, 'failed')),
        upload('leger.jpg', 'in_progress'),
        { gate: 'leger-fails' },
        uploadStatus('leger.jpg', 'failed'),
        { gate: 'gris-joins' },
        upload('gris.jpg', 'in_progress'),
        { gate: 'gris-fails' },
        uploadStatus('gris.jpg', 'failed'),
        { gate: 'finish' },
      ],
    },
    async ({ surface, send, openGate, row, stepRun }) => {
      const line = surface.getByTestId('agent-thread-step-run-toggle');
      await send('Upload the cubists');
      await expect(stepRun('Running 1 command and tried to run 3 commands')).toHaveAccessibleName(
        /^Running 1 command and tried to run 3 commands\s*3 failed$/,
      );
      await line.click();
      await expect(row('Upload leger.jpg')).toHaveAccessibleName(/running$/);
      await row('Upload leger.jpg').click();
      await expect(row('Upload leger.jpg')).toHaveAttribute('aria-expanded', 'true');

      openGate('leger-fails');
      await expect(row('Upload leger.jpg')).toHaveAccessibleName(/failed$/);
      await expect(row('Upload leger.jpg')).toHaveAttribute('aria-expanded', 'true');
      await expect(surface.getByText('Could not upload leger.jpg')).toBeVisible();

      openGate('gris-joins');
      await expect(stepRun('Running 1 command and tried to run 4 commands')).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      await expect(row('Upload gris.jpg')).toHaveAccessibleName(/running$/);
      await expect(row('Upload gris.jpg')).toHaveAttribute('aria-expanded', 'false');

      openGate('gris-fails');
      await expect(stepRun('Tried to run 5 commands')).toHaveAccessibleName(
        /^Tried to run 5 commands\s*5 failed$/,
      );
      await expect(stepRun('Tried to run 5 commands')).toHaveAttribute('aria-expanded', 'true');
      await expect(row('Upload gris.jpg')).toHaveAccessibleName(/failed$/);
      await expect(row('Upload gris.jpg')).toHaveAttribute('aria-expanded', 'false');
      await expect(surface.getByText('Could not upload gris.jpg')).toHaveCount(0);
      for (const file of CUBISTS) {
        await expect(row(`Upload ${file}`)).toHaveAttribute('aria-expanded', 'false');
      }
    },
  );
});

test('a lone failure that a new call joins hands focus to the summary line only if focus was inside it', async ({
  page,
  withScriptedThread,
}) => {
  const joining = (first: string, second: string, gate: string): ScriptedStep[] => [
    upload(first, 'failed'),
    { gate },
    upload(second, 'in_progress'),
    { gate: `${gate}-done` },
  ];
  await withScriptedThread(
    {
      'Upload the cubists': joining('gleizes.jpg', 'exter.jpg', 'exter-joins'),
      'Upload the fauves': joining('matisse.jpg', 'derain.jpg', 'derain-joins'),
    },
    async ({ send, openGate, row, card, stepRun }) => {
      const copyError = (file: string): Locator =>
        card(`Upload ${file}`).getByRole('button', { name: 'Copy error' });

      await send('Upload the cubists');
      await expect(row('Upload gleizes.jpg')).toHaveAttribute('aria-expanded', 'true');
      await row('Upload gleizes.jpg').press('Tab');
      await expect(copyError('gleizes.jpg')).toBeFocused();
      openGate('exter-joins');
      await expect(stepRun('Running 1 command and tried to run 1 command')).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await expect(stepRun('Running 1 command and tried to run 1 command')).toBeFocused();
      openGate('exter-joins-done');

      await send('Upload the fauves');
      await expect(row('Upload matisse.jpg')).toHaveAttribute('aria-expanded', 'true');
      await row('Upload matisse.jpg').press('Tab');
      await expect(copyError('matisse.jpg')).toBeFocused();
      await page.getByRole('banner').click({ position: { x: 300, y: 10 } });
      await expect(page.locator('body')).toBeFocused();
      openGate('derain-joins');
      await expect(stepRun('Running 1 command and tried to run 1 command')).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await expect(page.locator('body')).toBeFocused();
    },
  );
});

test('a success that joins a run you expanded fades its check at its own deadline', async ({
  page,
  withScriptedThread,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await withScriptedThread(
    {
      'Upload the cubists': [
        ...CUBISTS.map((file) => upload(file, 'completed')),
        upload('leger.jpg', 'in_progress'),
        upload('gris.jpg', 'in_progress'),
        { gate: 'gris-done' },
        uploadStatus('gris.jpg', 'completed'),
        { gate: 'leger-done' },
        uploadStatus('leger.jpg', 'completed'),
        { gate: 'finish' },
      ],
    },
    async ({ send, openGate, row, stepRun }) => {
      const check = (file: string): Locator =>
        row(`Upload ${file}`).getByTestId('agent-thread-tool-check');
      const pageTaskTurn = (): Promise<void> =>
        page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              const { port1, port2 } = new MessageChannel();
              port1.onmessage = () => resolve();
              port2.postMessage(null);
            }),
        );
      await send('Upload the cubists');
      await stepRun('Running 5 commands').click();
      await expect(row('Upload gris.jpg')).toHaveAccessibleName(/running$/);
      const clockPauseAt = await page.evaluate(() => Date.now());
      await page.clock.setFixedTime(clockPauseAt);
      await page.clock.pauseAt(clockPauseAt);
      await page.clock.setSystemTime(clockPauseAt);

      openGate('gris-done');
      await expect(check('gris.jpg')).toHaveCSS('opacity', '1');
      await page.clock.runFor(700);
      openGate('leger-done');
      await expect(check('leger.jpg')).toHaveCSS('opacity', '1');
      await page.clock.runFor(699);
      await pageTaskTurn();
      await expect(check('gris.jpg')).toHaveCSS('opacity', '1');

      await page.clock.runFor(1);
      await expect(check('gris.jpg')).toHaveCSS('opacity', '0');
      await expect(check('leger.jpg')).toHaveCSS('opacity', '1');
    },
  );
});

test('a run whose summary names many kinds of work leaves its failed badge in view in a narrow chat', async ({
  page,
  withScriptedThread,
}) => {
  const longName = 'mcp__a-very-long-upload-server-name__upload_artwork_with_a_long_tool_name';
  const kinds = ['execute', 'edit', 'read', 'search', 'delete', 'move', 'fetch'] as const;
  await page.setViewportSize({ width: 400, height: 800 });
  await withScriptedThread(
    {
      'Tidy the artworks': [
        ...kinds.map((kind) =>
          toolCall({ toolCallId: kind, title: `A ${kind} step`, kind, status: 'completed' }),
        ),
        toolCall({
          toolCallId: 'long',
          title: longName,
          kind: 'other',
          status: 'failed',
          toolName: longName,
          text: 'Could not upload the artwork',
        }),
        { gate: 'finish' },
      ],
    },
    async ({ surface, send }) => {
      await send('Tidy the artworks');

      const line = surface.getByTestId('agent-thread-step-run-toggle');
      const label = line.getByTestId('agent-thread-step-run-label');
      const badge = line.getByTestId('agent-thread-step-run-failed');
      await expect(label).toHaveText(/^Ran 1 command, edited 1 file, .+, and tried to use 1 tool$/);
      await expect(badge).toHaveText('1 failed');
      await expect(badge).toBeInViewport({ ratio: 1 });
      expect(await label.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
      const [badgeBox, lineBox, surfaceBox] = await Promise.all([
        badge.boundingBox(),
        line.boundingBox(),
        surface.boundingBox(),
      ]);
      if (badgeBox === null || lineBox === null || surfaceBox === null) {
        throw new Error('The summary line, its badge or the chat has no box');
      }
      expect(lineBox.width).toBeLessThan(400);
      expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(lineBox.x + lineBox.width);
      expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(surfaceBox.x + surfaceBox.width);
    },
  );
});

test('an expanded tool card offers Show all once its output outgrows the cap', async ({
  withScriptedThread,
}) => {
  const output = Array.from({ length: 80 }, (_, index) => `output line ${index + 1}`).join('\n');
  await withScriptedThread(
    {
      'Run the tests': [
        toolCall(runTests('in_progress', 'starting')),
        { gate: 'output-grows' },
        toolUpdate('run-tests', { content: textContent(output) }),
        { gate: 'never' },
      ],
    },
    async ({ surface, send, openGate, row }) => {
      await send('Run the tests');
      await row('Run tests').click();
      const body = surface.getByTestId('agent-thread-tool-body');
      await expect(body).toContainText('starting');
      await expect(surface.getByTestId('agent-thread-tool-show-all')).toHaveCount(0);
      const bodyBeforeGrowth = await body.elementHandle();

      openGate('output-grows');

      await expect(body).toContainText(/output line 80$/);
      await expect(surface.getByTestId('agent-thread-tool-show-all')).toHaveText('Show all');
      await expect(body).toHaveAttribute('data-capped', 'true');
      await expect(row('Run tests')).toHaveAccessibleName(/running$/);
      expect(await bodyBeforeGrowth?.evaluate((element) => element.isConnected)).toBe(true);
    },
  );
});

test('Edit and resend after an approved tool call brings back the message that failed', async ({
  withScriptedThread,
}) => {
  await withScriptedThread(
    {
      'Add the logo': [
        upload('logo.png', 'in_progress'),
        allowOnce('logo.png'),
        uploadStatus('logo.png', 'completed'),
      ],
      'Now add the banner': [{ fail: 'the agent stopped' }],
    },
    async ({ surface, send, submit }) => {
      await send('Add the logo');
      await surface.getByRole('button', { name: 'Allow' }).click();
      await submit('Now add the banner');

      await surface.getByTestId('agent-thread-restore').click();

      await expect(surface.getByTestId('agent-thread-composer')).toHaveText('Now add the banner');
      await expect(surface.getByTestId('agent-thread-user-message')).toHaveCount(1);
      await expect(surface.getByTestId('agent-thread-user-message')).toContainText('Add the logo');
      await expect(surface.getByTestId('agent-thread-restore')).toHaveCount(0);
      await expect(surface.getByTestId('agent-thread-notice')).toHaveCount(0);
    },
  );
});
