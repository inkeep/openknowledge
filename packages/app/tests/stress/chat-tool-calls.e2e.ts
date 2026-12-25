import { randomUUID } from 'node:crypto';
import { expect, stubAgentCatalog, test, waitForActiveProviderSynced } from './_helpers';
import { withHiddenChatAgent } from './hidden-chat-transport.test-helper';

const COMMAND = "console.log(6 * 7 + ' tests passed'); setInterval(() => {}, 1000)";
const COMMAND_OUTPUT = '42 tests passed';

const TERMINAL_AGENT = `const sessionId = 'terminal-agent-session';
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const call = { toolCallId: 'run-tests', title: 'Run tests', kind: 'execute' };
const report = (update) =>
  write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { ...call, ...update } } });
const answers = new Map();
const request = (method, params) =>
  new Promise((resolve) => {
    answers.set(method, resolve);
    write({ jsonrpc: '2.0', id: method, method, params: { sessionId, ...params } });
  });
let prompt;
async function runTests() {
  report({ sessionUpdate: 'tool_call', status: 'pending' });
  const { outcome } = await request('session/request_permission', {
    toolCall: call,
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  });
  if (outcome.optionId !== 'allow') return;
  const { terminalId } = await request('terminal/create', {
    command: process.execPath,
    args: ['-e', ${JSON.stringify(COMMAND)}],
  });
  report({
    sessionUpdate: 'tool_call_update',
    status: 'in_progress',
    content: [{ type: 'terminal', terminalId }],
  });
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\\n');
  while (newline !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\\n');
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
    if (frame.method === undefined) answers.get(frame.id)?.(frame.result);
    else if (frame.method === 'initialize')
      reply(frame.id, { protocolVersion: 1, agentCapabilities: {} });
    else if (frame.method === 'session/new') reply(frame.id, { sessionId });
    else if (frame.method === 'session/prompt') {
      prompt = frame.id;
      void runTests();
    } else if (frame.method === 'session/cancel') reply(prompt, { stopReason: 'cancelled' });
    else if (frame.id !== undefined) reply(frame.id, {});
  }
});
`;

test('a command you allow runs in a terminal until you stop it, and Chat history shows it as it ended', async ({
  page,
  api,
  workerServer,
}) => {
  await stubAgentCatalog(page);
  const documentPath = `agent-command-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Agent command\n' }]);
  await withHiddenChatAgent(
    workerServer,
    async ({ threadId }) => {
      await page.goto(`/#/${documentPath}.md`);
      await waitForActiveProviderSynced(page);
      await page.getByTestId('header-pane-button-agents').click();
      const chat = page.locator('[data-slot="pane-card"][data-pane="agents"]');
      await chat.locator(`[role="tab"][data-tab-id="${threadId}"]`).click();
      await chat.getByTestId('agent-thread-composer').click();
      await page.keyboard.insertText('Run the tests');
      await chat.getByTestId('agent-thread-send').click();

      await chat.getByRole('button', { name: 'Allow', exact: true }).click();

      const command = chat.getByRole('button', { name: /^Run tests\b/ });
      const terminal = chat.getByTestId('agent-thread-terminal');
      await expect(command).toHaveAccessibleName(/running$/);
      await command.click();
      await expect(terminal).toContainText(COMMAND_OUTPUT);

      await chat.getByRole('button', { name: 'Stop', exact: true }).click();

      await expect(chat.getByTestId('agent-thread-turn-end')).toHaveText(/^Interrupted after \d/);
      await expect(chat.getByTestId('agent-thread-working')).toHaveCount(0);

      await chat.getByRole('button', { name: 'Close Run the tests' }).click();
      await expect(chat).toBeHidden();
      await page.getByTestId('header-pane-button-agents').click();
      await chat.getByRole('button', { name: 'Chat history' }).click();
      await page.getByTestId(`agent-thread-history-open-${threadId}`).click();

      await chat.getByTestId('agent-thread-turn-end').click();
      await expect(command).toHaveAccessibleName(/stopped$/);
      await command.click();
      await expect(terminal).toContainText(COMMAND_OUTPUT);
    },
    'Terminal agent',
    TERMINAL_AGENT,
  );
});
