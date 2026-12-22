import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { createDaemonLiveness } from '../collaboration-liveness.ts';
import { openServerChangeFeed } from '../server-change-feed.ts';
import { folderFeedTransport } from './folder-feed-transport.ts';

test('the socket and the listing both have to belong to the current authorization', async () => {
  const device = randomUUID();
  const joined: (string | undefined)[] = [];
  const delivered: string[] = [];
  const live: boolean[] = [];
  const serverUrl = `https://example.test/brains/${randomUUID()}`;
  const listing = `${serverUrl}/files`;
  const stale = Promise.withResolvers<Response>();
  let pending = false;
  let region = 'eu';
  const confirmed = () =>
    new Response(null, { status: 304, headers: { 'openknowledge-folder-feed': region } });
  const shared = folderFeedTransport(
    {
      async fetch(_url, init) {
        expect(new Headers(init?.headers).get('openknowledge-folder-feed')).toBe(device);
        return pending ? stale.promise : confirmed();
      },
    },
    device,
    (region) => joined.push(region),
  );
  await shared.transport.fetch(listing);
  const feed = openServerChangeFeed({
    serverUrl,
    transport: shared.transport,
    liveness: createDaemonLiveness(),
    onChange: (event) => delivered.push(event),
    onLiveChange: (state) => live.push(state),
  });
  try {
    expect(joined).toEqual(['eu']);
    expect(feed.live).toBe(false);
    shared.signalFeed({ type: 'folder-feed', subscription: 1, signal: 'connected' });
    expect(feed.live).toBe(true);
    pending = true;
    const old = shared.transport.fetch(listing);
    shared.invalidate();
    shared.signalFeed({ type: 'folder-feed', subscription: 1, signal: 'disconnected' });
    expect(live.at(-1)).toBe(false);
    shared.signalFeed({ type: 'folder-feed', subscription: 1, signal: 'connected' });
    stale.resolve(confirmed());
    await old;
    expect(feed.live).toBe(false);
    pending = false;
    await shared.transport.fetch(listing);
    expect(feed.live).toBe(true);
    shared.signalFeed({ type: 'folder-feed', subscription: 1, signal: 'disconnected' });
    expect(live.at(-1)).toBe(false);
    expect(feed.live).toBe(false);
    shared.signalFeed({ type: 'folder-feed', subscription: 1, signal: 'connected' });
    await shared.transport.fetch(listing);
    shared.signalFeed({ type: 'folder-feed', subscription: 1, signal: 'revoked' });
    expect(feed.live).toBe(false);
    expect(delivered.at(-1)).toBe('listing-changed');
    region = 'us';
    await shared.transport.fetch(listing);
    shared.signalFeed({ type: 'folder-feed', subscription: 1, signal: 'connected' });
    expect(feed.live).toBe(false);
    shared.signalFeed({ type: 'folder-feed', subscription: 2, signal: 'connected' });
    expect(feed.live).toBe(true);
  } finally {
    feed.stop();
  }
  expect(joined).toEqual(['eu', 'us', undefined]);
});
