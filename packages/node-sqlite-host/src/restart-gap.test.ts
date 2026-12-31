import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { BRAIN_OPEN_HOLD_MS, BRAIN_OPEN_READ_HOLD_MS } from './brain-open-gate.ts';
import { createRestartGap } from './restart-gap.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('the gap routes only requests still within their own limit when their turn comes, and the desktop app can read the busy answer the rest get', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let now = 1_000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const gap = createRestartGap({
    ownsLocal: (path) => path.startsWith('/v1/local/'),
    brainMcpPath: null,
    outsideApi: () => undefined,
  });
  const server = createServer((request, response) => gap.hold(request, response));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP listener');
  const url = `http://127.0.0.1:${address.port}`;
  const documents = '/v1/brains/local/documents';
  const desktop = { origin: 'ok-app://localhost' };
  const cli = { 'openknowledge-connection-type': 'cli' };
  const send = async (
    method: 'GET' | 'POST',
    path: string,
    name: string,
    headers: Record<string, string>,
  ) => {
    const arrived = once(server, 'request');
    const answer = fetch(`${url}${path}?name=${name}`, { method, headers });
    await arrived;
    return { answer };
  };

  const expiredWrite = await send('POST', documents, 'expired-write', desktop);
  now += BRAIN_OPEN_HOLD_MS - BRAIN_OPEN_READ_HOLD_MS;
  const expiredRead = await send('GET', '/v1/local/metrics/reconciliation', 'expired-read', cli);
  const timely = await send('POST', documents, 'timely', desktop);
  const expiredInRelease = await send('POST', documents, 'expired-in-release', {
    ...cli,
    origin: url,
  });
  now += BRAIN_OPEN_READ_HOLD_MS;

  const routed: Array<string | null> = [];
  gap.release((request, response) => {
    routed.push(new URL(request.url ?? '', 'http://127.0.0.1').searchParams.get('name'));
    now += BRAIN_OPEN_HOLD_MS;
    response.end();
  });

  expect(routed).toEqual(['timely']);
  expect((await timely.answer).status).toBe(200);
  const notGranted = { readableBy: null, exposes: null };
  for (const { sent, ...access } of [
    {
      sent: expiredWrite,
      readableBy: 'ok-app://localhost',
      exposes: expect.stringMatching(/\bretry-after\b/i),
      vary: 'Origin',
    },
    { sent: expiredRead, ...notGranted, vary: 'Origin' },
    { sent: expiredInRelease, ...notGranted, vary: null },
  ]) {
    const refused = await sent.answer;
    expect({
      status: refused.status,
      retryAfter: refused.headers.get('retry-after'),
      readableBy: refused.headers.get('access-control-allow-origin'),
      exposes: refused.headers.get('access-control-expose-headers'),
      vary: refused.headers.get('vary'),
      body: await refused.json(),
    }).toEqual({
      status: 429,
      retryAfter: '2',
      ...access,
      body: { code: 'BRAIN_BUSY', message: 'The brain is still opening.' },
    });
  }
});
