import { expect, onTestFinished, test, vi } from 'vitest';
import { type McpMessage, startFullServer } from './full-server.ts';

const ANSWERS_UNLESS_ASKED_TO_HANG = `
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line);
    if (id !== undefined && method !== 'hang') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
  }).on('close', () => process.exit(0));
`;

function start(idleMs: number, child = ANSWERS_UNLESS_ASKED_TO_HANG) {
  const lines: string[] = [];
  const lost: McpMessage[] = [];
  const server = startFullServer({
    command: process.execPath,
    args: ['-e', child],
    env: process.env,
    initialize: undefined,
    idleMs,
    answered: (line) => lines.push(line),
    lost: (message) => lost.push(message),
  });
  onTestFinished(() => server.end());
  const send = (message: McpMessage) => server.send(JSON.stringify(message), message);
  return { server, lines, lost, send };
}

test('the full server exits by itself once every request is answered and it stays idle', async () => {
  const { server, lines, lost, send } = start(50);
  send({ id: 1, method: 'ping' });
  await server.exited;
  expect(lines).toEqual(['{"jsonrpc":"2.0","id":1,"result":{}}']);
  expect(lost).toEqual([]);
});

test('a cancelled request no longer keeps the full server busy', async () => {
  const { server, send } = start(50);
  send({ id: 1, method: 'hang' });
  expect(server.busy()).toBe(true);
  server.cancel('{"method":"notifications/cancelled","params":{"requestId":1}}', 1);
  expect(server.busy()).toBe(false);
  await server.exited;
});

test('a request the full server never answered is reported lost when it exits', async () => {
  const { server, lost, send } = start(60_000);
  send({ id: 1, method: 'hang' });
  await vi.waitFor(() => expect(server.busy()).toBe(true));
  await server.end();
  expect(lost).toEqual([{ id: 1, method: 'hang' }]);
});

test('a line from the full server that is not a message goes to the error output, and the answer after it arrives', async () => {
  const errors = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  onTestFinished(() => errors.mockRestore());
  const strays = ['{ level: 1 } {', '{"level":30,"id":1}', 'null', ''];
  const { server, lines, lost, send } = start(
    50,
    `console.log(${JSON.stringify(strays.join('\n'))});${ANSWERS_UNLESS_ASKED_TO_HANG}`,
  );
  send({ id: 1, method: 'ping' });
  await server.exited;
  expect(lines).toEqual(['{"jsonrpc":"2.0","id":1,"result":{}}']);
  expect(lost).toEqual([]);
  expect(errors.mock.calls.map(([line]) => line)).toEqual(
    strays.map((line) => `[openknowledge mcp] ${line}\n`),
  );
});
