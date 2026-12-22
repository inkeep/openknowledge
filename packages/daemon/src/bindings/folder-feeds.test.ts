import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import { type FolderFeedMessage, FolderFeeds } from './folder-feeds.ts';

test.each([1, 32, 1000])(
  '%i linked folders share one socket and route changes by brain',
  async (count) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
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
      expect(request.headers['openknowledge-folder-feed']).toBe(feeds.device);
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

test('a disconnect, a replacement credential and removal keep only current listeners', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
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
    const [first] = await joined;
    await expect.poll(() => messages, { timeout: 5000 }).toEqual(['connected']);
    const reconnect = once(server, 'connection');
    first.terminate();
    await reconnect;
    await expect
      .poll(() => messages, { timeout: 5000 })
      .toEqual(['connected', 'disconnected', 'connected']);
    const rotate = once(server, 'connection');
    feeds.refresh(host, 'Bearer rotated');
    const [current, request] = await rotate;
    expect(request.headers.authorization).toBe('Bearer rotated');
    current.send(JSON.stringify({ brainId: brain }));
    await expect
      .poll(() => messages.slice(-3), { timeout: 5000 })
      .toEqual(['disconnected', 'connected', 'changed']);
    feeds.refresh(host, undefined);
    await expect.poll(() => server.clients.size, { timeout: 5000 }).toBe(0);
    expect(messages.at(-1)).toBe('disconnected');
    const rejoin = once(server, 'connection');
    feeds.refresh(host, 'Bearer restored');
    const [restored] = await rejoin;
    await expect
      .poll(() => messages.slice(-2), { timeout: 5000 })
      .toEqual(['disconnected', 'connected']);
    restored.send(JSON.stringify({ brainId: brain, revoked: true }));
    await expect.poll(() => messages.at(-1), { timeout: 5000 }).toBe('revoked');
    restored.send(JSON.stringify({ brainId: brain, docs: ['notes.md'] }));
    await expect.poll(() => messages.slice(-2), { timeout: 5000 }).toEqual(['revoked', 'changed']);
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
      .poll(() => [a.at(-1), b.at(-1)], { timeout: 5000 })
      .toEqual(['revoked', 'revoked']);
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
