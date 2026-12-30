import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BRAIN_SERVER_FACTS } from '@/test-utils/brain-server-reads.test-helper';
import { startArrivalServerRead, takeArrivalServer } from './arrival-server-read';
import type { CloudBrainRef } from './data/clients/clients';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://cloud.example'));
const ACCOUNT = { server: SERVER, accountId: 'usr_ada' };
const PLANS_PATH = '/acme/plans';
const PLANS: CloudBrainRef = {
  host: 'cloud',
  account: ACCOUNT,
  workspaceId: 'wsp_acme',
  brainId: issued(parseCloudBrainId('0195ca00-0000-7000-8000-0000000000c1')),
};
const NOTES: CloudBrainRef = {
  ...PLANS,
  brainId: issued(parseCloudBrainId('0195ca00-0000-7000-8000-0000000000c2')),
};

function serverRead() {
  const { promise, resolve, reject } = Promise.withResolvers<BrainServer>();
  const signals: AbortSignal[] = [];
  return {
    signals,
    answer: () => resolve(BRAIN_SERVER_FACTS),
    fail: reject,
    read: (signal: AbortSignal) => {
      signals.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      return promise;
    },
  };
}

const take = (signal?: AbortSignal, brain = PLANS) => takeArrivalServer(brain, PLANS_PATH, signal);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(async () => {
  await take().catch(() => null);
  vi.useRealTimers();
});

test.each([
  ['its ID', PLANS.brainId],
  ['its address', PLANS_PATH],
])(
  'a read started by %s answers the first configuration read of that brain, and only that one',
  async (_by, brain) => {
    const server = serverRead();
    startArrivalServerRead(ACCOUNT, brain, server.read);
    const taken = take();
    server.answer();
    expect(await taken).toBe(BRAIN_SERVER_FACTS);
    expect(await take()).toBeNull();
    expect(server.signals).toHaveLength(1);
  },
);

test('a read still out when it is taken passes its failure on', async () => {
  const server = serverRead();
  startArrivalServerRead(ACCOUNT, PLANS.brainId, server.read);
  const taken = take();
  const failure = new TypeError('Failed to fetch');
  server.fail(failure);
  await expect(taken).rejects.toBe(failure);
});

test('a read that had failed before it was taken is asked again by the caller', async () => {
  const server = serverRead();
  startArrivalServerRead(ACCOUNT, PLANS.brainId, server.read);
  server.fail(new TypeError('Failed to fetch'));
  await Promise.resolve();
  expect(await take()).toBeNull();
});

test('an answer counts for five seconds, however long it took to come', async () => {
  const slow = serverRead();
  startArrivalServerRead(ACCOUNT, PLANS.brainId, slow.read);
  vi.advanceTimersByTime(20_000);
  slow.answer();
  await Promise.resolve();
  vi.advanceTimersByTime(4_999);
  expect(await take()).toBe(BRAIN_SERVER_FACTS);

  const old = serverRead();
  startArrivalServerRead(ACCOUNT, PLANS.brainId, old.read);
  old.answer();
  await Promise.resolve();
  vi.advanceTimersByTime(5_000);
  expect(await take()).toBeNull();
});

test('a read is not handed to another account or another brain', async () => {
  const server = serverRead();
  startArrivalServerRead(ACCOUNT, PLANS.brainId, server.read);
  server.answer();
  const ben = { ...PLANS, account: { ...ACCOUNT, accountId: 'usr_ben' } };
  expect(await take(undefined, ben)).toBeNull();
  expect(await takeArrivalServer(NOTES, '/acme/notes', undefined)).toBeNull();
  expect(await take()).toBe(BRAIN_SERVER_FACTS);
});

test('leaving the brain stops the read it took', async () => {
  const server = serverRead();
  startArrivalServerRead(ACCOUNT, PLANS.brainId, server.read);
  const leaving = new AbortController();
  const taken = take(leaving.signal);
  leaving.abort();
  await expect(taken).rejects.toBe(leaving.signal.reason);
  expect(server.signals[0]?.aborted).toBe(true);
});

test('opening another brain stops the read of the one not reached', async () => {
  const first = serverRead();
  startArrivalServerRead(ACCOUNT, NOTES.brainId, first.read);
  const second = serverRead();
  startArrivalServerRead(ACCOUNT, PLANS.brainId, second.read);
  expect(first.signals[0]?.aborted).toBe(true);
  second.answer();
  expect(await take()).toBe(BRAIN_SERVER_FACTS);
});
