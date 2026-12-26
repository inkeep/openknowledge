import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { cloudBehindAProxy } from '../https-proxy.test-helper.ts';
import { type FolderFeedMessage, FolderFeeds } from './folder-feeds.ts';

interface Request {
  id: number;
  action: 'subscribe' | 'unsubscribe';
  brainIds: string[];
}

function acknowledge(
  server: WebSocketServer,
  outcome: (brainId: string, action: Request['action']) => string | undefined = (_, action) =>
    `${action}d`,
) {
  const requests: Request[] = [];
  server.on('connection', (socket: WebSocket) =>
    socket.on('message', (data) => {
      const message = data.toString();
      if (message === 'ok-ping') return socket.send('ok-pong');
      const request: Request = JSON.parse(message);
      requests.push(request);
      const results = request.brainIds.map((brainId) => ({
        brainId,
        outcome: outcome(brainId, request.action),
      }));
      if (results.every((result) => result.outcome))
        socket.send(JSON.stringify({ id: request.id, results }));
    }),
  );
  return requests;
}

test.each([1, 32, 1000])(
  '%i linked folders share one socket, subscribe in batches and route changes by brain',
  async (count) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const requests = acknowledge(server);
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || !address) throw new Error('No loopback port');
    const origin = `http://127.0.0.1:${address.port}`;
    const feeds = new FolderFeeds();
    const brains = Array.from({ length: count }, () => randomUUID());
    const received: [string, number][] = [];
    const hosts = brains.map((brainId) => ({
      postMessage(message: FolderFeedMessage) {
        if (message.signal === 'changed') received.push([brainId, message.subscription]);
      },
    }));
    try {
      const connected = once(server, 'connection');
      for (const [index, host] of hosts.entries()) {
        feeds.attach(
          host,
          `${origin}/brains/${brains[index]}`,
          'account',
          'Bearer synthetic',
          'global',
          index + 2,
        );
      }
      const [socket, request] = await connected;
      expect(request.url).toBe('/v1/me/folder-sync/changes');
      expect(request.headers.authorization).toBe('Bearer synthetic');
      await expect
        .poll(() => requests.flatMap((sent) => sent.brainIds), { timeout: 5000 })
        .toEqual(brains);
      expect(requests.map((sent) => sent.action)).toEqual(
        Array.from({ length: Math.ceil(count / 32) }, () => 'subscribe'),
      );
      socket.send(JSON.stringify({ brainId: randomUUID() }));
      socket.send(JSON.stringify({ brainId: brains.at(-1) }));
      await expect.poll(() => received, { timeout: 5000 }).toEqual([[brains.at(-1), count + 1]]);
      expect(server.clients.size).toBe(1);
      for (const host of hosts) feeds.detach(host);
      await expect.poll(() => server.clients.size, { timeout: 5000 }).toBe(0);
    } finally {
      feeds.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  15000,
);

test('while Node’s proxy mode is on, the feed reaches a Cloud only the proxy reaches', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  acknowledge(server);
  const proxied = await cloudBehindAProxy(`http://127.0.0.1:${address.port}`);
  const feeds = new FolderFeeds();
  onTestFinished(() => feeds.dispose());

  const subscribed = new Promise<string>((resolve) => {
    feeds.attach(
      { postMessage: ({ signal }) => resolve(signal) },
      `${proxied.origin}/brains/${randomUUID()}`,
      'account',
      'Bearer synthetic',
      'global',
      1,
    );
  });

  expect(await subscribed).toBe('connected');
  expect(proxied.tunnelled).toEqual([proxied.host]);
});

test('a disconnect, a replacement credential and removal keep only current listeners', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  const requests = acknowledge(server);
  const feeds = new FolderFeeds();
  const brain = randomUUID();
  const url = `http://127.0.0.1:${address.port}/brains/${brain}`;
  const messages: string[] = [];
  let changedDocs: readonly string[] | undefined;
  const host = {
    postMessage(msg: FolderFeedMessage) {
      messages.push(msg.signal);
      if (msg.signal === 'changed') changedDocs = msg.docs;
    },
  };
  try {
    const joined = once(server, 'connection');
    feeds.attach(host, url, 'one', 'Bearer original', 'global', 1);
    const [first, opened] = await joined;
    const deviceOf = (request: IncomingMessage) => request.headers['openknowledge-folder-feed'];
    await expect.poll(() => messages, { timeout: 5000 }).toEqual(['connected']);
    const reconnect = once(server, 'connection');
    first.terminate();
    const [, reopened] = await reconnect;
    expect(deviceOf(reopened)).toBe(deviceOf(opened));
    await expect
      .poll(() => messages, { timeout: 5000 })
      .toEqual(['connected', 'disconnected', 'connected']);
    const rotate = once(server, 'connection');
    feeds.refresh(host, 'Bearer rotated');
    const [current, request] = await rotate;
    expect(request.headers.authorization).toBe('Bearer rotated');
    await expect
      .poll(() => messages.slice(-2), { timeout: 5000 })
      .toEqual(['disconnected', 'connected']);
    current.send(JSON.stringify({ brainId: brain }));
    await expect.poll(() => messages.at(-1), { timeout: 5000 }).toBe('changed');
    feeds.refresh(host, undefined);
    await expect.poll(() => server.clients.size, { timeout: 5000 }).toBe(0);
    expect(messages.at(-1)).toBe('disconnected');
    const rejoin = once(server, 'connection');
    feeds.refresh(host, 'Bearer rotated');
    const [restored, relinked] = await rejoin;
    expect(deviceOf(relinked)).not.toBe(deviceOf(request));
    await expect
      .poll(() => messages.slice(-2), { timeout: 5000 })
      .toEqual(['disconnected', 'connected']);
    const asked = requests.length;
    restored.send(JSON.stringify({ brainId: brain, revoked: true }));
    await expect
      .poll(() => messages.slice(-2), { timeout: 5000 })
      .toEqual(['revoked', 'connected']);
    expect(requests.slice(asked)).toMatchObject([{ action: 'subscribe', brainIds: [brain] }]);
    restored.send(JSON.stringify({ brainId: brain, docs: ['notes.md'] }));
    await expect.poll(() => messages.at(-1), { timeout: 5000 }).toBe('changed');
    expect(changedDocs).toEqual(['notes.md']);
  } finally {
    feeds.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 45000);

test('each folder follows its own credential during a staggered rotation', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  acknowledge(server);
  const feeds = new FolderFeeds();
  const url = `http://127.0.0.1:${address.port}/brains/${randomUUID()}`;
  const brainId = url.split('/').at(-1);
  const a: string[] = [];
  const b: string[] = [];
  const first = { postMessage: (m: FolderFeedMessage) => a.push(m.signal) };
  const second = { postMessage: (m: FolderFeedMessage) => b.push(m.signal) };
  try {
    const join = once(server, 'connection');
    feeds.attach(first, url, 'one', 'Bearer old', 'global', 1);
    feeds.attach(second, `${url}/`, 'one', 'Bearer old', 'global', 1);
    const [old] = await join;
    await expect.poll(() => [a, b], { timeout: 5000 }).toEqual([['connected'], ['connected']]);
    old.send(JSON.stringify({ brainId }));
    await expect
      .poll(() => [a.at(-1), b.at(-1)], { timeout: 5000 })
      .toEqual(['changed', 'changed']);
    const rotate = once(server, 'connection');
    feeds.refresh(first, 'Bearer new');
    const [current] = await rotate;
    await expect.poll(() => a.slice(-2), { timeout: 5000 }).toEqual(['disconnected', 'connected']);
    old.send(JSON.stringify({ brainId }));
    await expect.poll(() => b, { timeout: 5000 }).toEqual(['connected', 'changed', 'changed']);
    feeds.refresh(second, 'Bearer new');
    await expect.poll(() => b.slice(-2), { timeout: 5000 }).toEqual(['disconnected', 'connected']);
    await expect.poll(() => server.clients.size, { timeout: 5000 }).toBe(1);
    current.send(JSON.stringify({ brainId, revoked: true }));
    await expect
      .poll(() => [a, b].every((signals) => signals.includes('revoked')), { timeout: 5000 })
      .toBe(true);
  } finally {
    feeds.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 45000);

test('catch-up skips detached listeners and separates jurisdictions', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  acknowledge(server);
  const feeds = new FolderFeeds();
  const urls = Array.from(
    { length: 4 },
    () => `http://127.0.0.1:${address.port}/brains/${randomUUID()}`,
  );
  const joined: number[] = [];
  const regions: string[] = [];
  server.on('connection', (_socket, req) =>
    regions.push(String(req.headers['openknowledge-folder-feed-jurisdiction'])),
  );
  const hosts = urls.map((_, i) => ({
    postMessage: (m: FolderFeedMessage) => {
      if (m.signal === 'connected') joined[i] = performance.now();
    },
  }));
  try {
    for (const [index, host] of hosts.entries())
      feeds.attach(host, urls[index], 'one', 'Bearer old', index === 3 ? 'eu' : 'us', 1);
    await expect.poll(() => joined[0], { timeout: 5000, interval: 5 }).toBeDefined();
    feeds.detach(hosts[1]);
    await expect.poll(() => joined.filter(Boolean).length, { timeout: 5000 }).toBe(3);
    expect(joined[1]).toBeUndefined();
    expect(joined[2] - joined[0]).toBeGreaterThanOrEqual(120);
    expect(regions.sort()).toEqual(['eu', 'us']);
  } finally {
    feeds.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 45000);

test('unlinking a brain unsubscribes it, even after a failure or while offline, and leaves the others connected', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  let failures = 1;
  const requests = acknowledge(server, (_, action) =>
    action === 'unsubscribe' && failures-- > 0 ? 'unavailable' : `${action}d`,
  );
  const feeds = new FolderFeeds();
  const [kept, first, second] = [randomUUID(), randomUUID(), randomUUID()];
  const folder = (brainId: string) => {
    const signals: string[] = [];
    const host = { postMessage: (message: FolderFeedMessage) => signals.push(message.signal) };
    feeds.attach(
      host,
      `http://127.0.0.1:${address.port}/brains/${brainId}`,
      'one',
      'Bearer token',
      'global',
      1,
    );
    return { host, signals };
  };
  const sent = () => requests.map(({ action, brainIds }) => [action, ...brainIds]);
  try {
    const joined = once(server, 'connection');
    const folders = [kept, first, second].map(folder);
    const [socket] = await joined;
    await expect
      .poll(() => folders.map(({ signals }) => signals), { timeout: 5000 })
      .toEqual([['connected'], ['connected'], ['connected']]);
    feeds.detach(folders[1].host);
    await expect.poll(sent, { timeout: 5000 }).toEqual([
      ['subscribe', kept, first, second],
      ['unsubscribe', first],
      ['unsubscribe', first],
    ]);
    expect(server.clients.size).toBe(1);
    requests.length = 0;
    socket.terminate();
    await expect.poll(() => folders[2].signals.at(-1), { timeout: 5000 }).toBe('disconnected');
    feeds.detach(folders[2].host);
    await expect.poll(sent, { timeout: 5000 }).toEqual([
      ['unsubscribe', second],
      ['subscribe', kept],
    ]);
    await expect
      .poll(() => folders[0].signals, { timeout: 5000 })
      .toEqual(['connected', 'disconnected', 'connected']);
  } finally {
    feeds.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30000);

test('a brain Cloud cannot subscribe is retried without holding back the others', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  const answers = new Map<string, string>(
    ['subscribed', 'denied', 'full', 'unavailable'].map((outcome) => [randomUUID(), outcome]),
  );
  const requests = acknowledge(server, (brainId) => answers.get(brainId));
  const feeds = new FolderFeeds();
  const received = new Map<string, string[]>();
  for (const brainId of answers.keys()) {
    const signals: string[] = [];
    received.set(brainId, signals);
    feeds.attach(
      { postMessage: (message: FolderFeedMessage) => signals.push(message.signal) },
      `http://127.0.0.1:${address.port}/brains/${brainId}`,
      'one',
      'Bearer token',
      'global',
      1,
    );
  }
  try {
    await expect.poll(() => requests.length, { timeout: 5000 }).toBeGreaterThan(1);
    const [healthy, ...refused] = answers.keys();
    expect(requests[1].brainIds).toEqual(refused);
    const [connected, denied, full, unavailable] = received.values();
    expect(connected).toEqual(['connected']);
    expect(denied).toEqual([]);
    expect(new Set(full)).toEqual(new Set(['full']));
    expect(unavailable).toEqual([]);
    for (const brainId of refused) answers.set(brainId, 'subscribed');
    await expect
      .poll(() => [...received.values()].map((signals) => signals.at(-1)), { timeout: 10000 })
      .toEqual(['connected', 'connected', 'connected', 'connected']);
    expect(requests.filter(({ brainIds }) => brainIds.includes(healthy))).toHaveLength(1);
    expect(server.clients.size).toBe(1);
  } finally {
    feeds.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30000);

test.each(['before', 'after'])(
  'a brain revoked just %s its confirmation is not reported live until it subscribes again',
  async (moment) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No loopback port');
    const [kept, revoked] = [randomUUID(), randomUUID()];
    let answer: string | undefined;
    const requests = acknowledge(server, () => answer);
    const feeds = new FolderFeeds();
    const joined = once(server, 'connection');
    const [first, second] = [kept, revoked].map((brainId) => {
      const signals: string[] = [];
      feeds.attach(
        { postMessage: (message: FolderFeedMessage) => signals.push(message.signal) },
        `http://127.0.0.1:${address.port}/brains/${brainId}`,
        'one',
        'Bearer token',
        'global',
        1,
      );
      return signals;
    });
    try {
      const [socket] = await joined;
      await expect.poll(() => requests.length, { timeout: 5000 }).toBe(1);
      const { id, brainIds } = requests[0];
      expect(brainIds).toEqual([kept, revoked]);
      answer = 'denied';
      const revocation = JSON.stringify({ brainId: revoked, revoked: true });
      if (moment === 'before') socket.send(revocation);
      socket.send(
        JSON.stringify({
          id,
          results: brainIds.map((brainId) => ({ brainId, outcome: 'subscribed' })),
        }),
      );
      if (moment === 'after') socket.send(revocation);
      await expect.poll(() => requests.length, { timeout: 10000 }).toBeGreaterThan(2);
      expect(requests.slice(1).map((request) => request.brainIds)).toEqual(
        requests.slice(1).map(() => [revoked]),
      );
      expect(second).toEqual(['revoked']);
      answer = 'subscribed';
      await expect.poll(() => second, { timeout: 10000 }).toEqual(['revoked', 'connected']);
      expect(first).toEqual(['connected']);
    } finally {
      feeds.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  30000,
);

test('a subscription request that is never answered reopens the socket', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  let answer: string | undefined;
  const requests = acknowledge(server, () => answer);
  const brainId = randomUUID();
  server.on('connection', (socket) =>
    socket.on('message', (data) => {
      if (data.toString() === 'ok-ping') socket.send(JSON.stringify({ brainId }));
    }),
  );
  const feeds = new FolderFeeds();
  const signals: string[] = [];
  try {
    feeds.attach(
      { postMessage: (message: FolderFeedMessage) => signals.push(message.signal) },
      `http://127.0.0.1:${address.port}/brains/${brainId}`,
      'one',
      'Bearer token',
      'global',
      1,
    );
    await expect.poll(() => requests.length, { timeout: 5000 }).toBe(1);
    vi.advanceTimersByTime(15_000);
    await expect.poll(() => signals, { timeout: 5000 }).toEqual(['changed']);
    expect(server.clients.size).toBe(1);
    answer = 'subscribed';
    vi.advanceTimersByTime(15_000);
    await expect.poll(() => signals.at(-1), { timeout: 5000 }).toBe('connected');
    expect(requests).toHaveLength(2);
  } finally {
    feeds.dispose();
    vi.useRealTimers();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30000);
