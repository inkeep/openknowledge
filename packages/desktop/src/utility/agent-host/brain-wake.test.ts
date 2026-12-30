import { nativeMcpResource } from '@inkeep/openknowledge-core/cloud-auth';
import type { requestCloudTokenResult } from '@inkeep/openknowledge-core/cloud-token-client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BRAIN_STAYS_AWAKE_MS, createBrainWake } from './brain-wake.ts';

const CLOUD_BRAIN = {
  key: 'cloud:brn_1',
  cloudMcpResource: nativeMcpResource('https://cloud.example'),
};
const signedIn: typeof requestCloudTokenResult = async () => ({
  kind: 'token',
  token: 'own-sign-in',
  expiresAt: Date.now() + 60_000,
});
const log = { debug: vi.fn() };

function cloud(answer: () => Promise<Response> = async () => new Response('{}')) {
  const requests: Request[] = [];
  const send = (async (input: string, init: RequestInit) => {
    requests.push(new Request(input, init));
    return answer();
  }) as typeof fetch;
  return { requests, send };
}

beforeEach(() => {
  log.debug.mockClear();
  vi.useFakeTimers({ toFake: ['performance'] });
});

afterEach(() => {
  vi.useRealTimers();
});

test('runs a command that does nothing in the brain, with the sign-in of the person', async () => {
  const { requests, send } = cloud();
  const requestToken = vi.fn(signedIn);
  await createBrainWake(() => CLOUD_BRAIN, log, requestToken, send)();
  const [request] = requests;
  expect(requests).toHaveLength(1);
  expect(requestToken).toHaveBeenCalledWith(expect.any(String), CLOUD_BRAIN.cloudMcpResource, {
    env: {},
  });
  expect(request?.url).toBe('https://cloud.example/mcp');
  expect(request?.headers.get('authorization')).toBe('Bearer own-sign-in');
  expect(await request?.json()).toMatchObject({
    method: 'tools/call',
    params: { name: 'exec', arguments: { brain: 'brn_1', command: 'true' } },
  });
});

test('asks again only after the brain could have fallen asleep', async () => {
  const { requests, send } = cloud();
  const wake = createBrainWake(() => CLOUD_BRAIN, log, signedIn, send);
  await wake();
  vi.advanceTimersByTime(BRAIN_STAYS_AWAKE_MS - 1);
  await wake();
  expect(requests).toHaveLength(1);
  vi.advanceTimersByTime(1);
  await wake();
  expect(requests).toHaveLength(2);
});

test.each([
  { chat: 'in a local folder', brain: { key: 'folder:notes' } },
  { chat: 'in a Cloud brain without an address', brain: { key: 'cloud:brn_1' } },
])('a chat $chat sends nothing', async ({ brain }) => {
  const { requests, send } = cloud();
  await createBrainWake(() => brain, log, signedIn, send)();
  expect(requests).toEqual([]);
});

test('somebody signed out sends nothing', async () => {
  const { requests, send } = cloud();
  await createBrainWake(
    () => CLOUD_BRAIN,
    log,
    async () => ({ kind: 'signed-out' }),
    send,
  )();
  expect(requests).toEqual([]);
});

test('reads the answer to its end, since closing it early would stop the command', async () => {
  const ended = vi.fn();
  const cancelled = vi.fn();
  const { send } = cloud(
    async () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            await Promise.resolve();
            controller.enqueue(new TextEncoder().encode('{}'));
            controller.close();
            ended();
          },
          cancel: cancelled,
        }),
      ),
  );
  await createBrainWake(() => CLOUD_BRAIN, log, signedIn, send)();
  expect(ended).toHaveBeenCalledOnce();
  expect(cancelled).not.toHaveBeenCalled();
  expect(log.debug).not.toHaveBeenCalled();
});

test.each([
  { failure: 'the network', answer: () => Promise.reject(new TypeError('fetch failed')) },
  { failure: 'the server', answer: async () => new Response('no', { status: 503 }) },
  { failure: 'the command', answer: async () => new Response('{"result":{"isError":true}}') },
])('a failure of $failure is noted and never reaches the chat', async ({ answer }) => {
  const { send } = cloud(answer);
  await expect(createBrainWake(() => CLOUD_BRAIN, log, signedIn, send)()).resolves.toBeUndefined();
  expect(log.debug).toHaveBeenCalledOnce();
});
