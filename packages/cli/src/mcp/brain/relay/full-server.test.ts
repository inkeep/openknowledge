import { expect, onTestFinished, test, vi } from 'vitest';
import { type McpMessage, startFullServer } from './full-server.ts';

const ANSWERS_UNLESS_ASKED_TO_HANG = `
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line);
    if (id !== undefined && method !== 'hang') console.log(JSON.stringify({ id, result: {} }));
  }).on('close', () => process.exit(0));
`;

function start(idleMs: number) {
  const lines: string[] = [];
  const lost: McpMessage[] = [];
  const server = startFullServer({
    command: process.execPath,
    args: ['-e', ANSWERS_UNLESS_ASKED_TO_HANG],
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
  expect(lines).toEqual(['{"id":1,"result":{}}']);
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
