import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { createDaemonLiveness } from '../collaboration-liveness.ts';
import { openServerChangeFeed } from '../server-change-feed.ts';
import { folderFeedTransport } from './folder-feed-transport.ts';
import type { FolderFeedMessage } from './folder-feeds.ts';

test('a folder is live only while the shared socket confirms its own subscription', async () => {
  const joined: (string | undefined)[] = [];
  const delivered: string[] = [];
  const live: boolean[] = [];
  const serverUrl = `https://example.test/brains/${randomUUID()}`;
  const listing = `${serverUrl}/files`;
  const stale = Promise.withResolvers<Response>();
  let respond = (): Response | Promise<Response> => confirmed('eu');
  const confirmed = (region: string) =>
    new Response(null, {
      status: 304,
      headers: { 'openknowledge-folder-feed-jurisdiction': region },
    });
  const shared = folderFeedTransport(
    {
      async fetch(_url, init) {
        expect(new Headers(init?.headers).has('openknowledge-folder-feed')).toBe(false);
        return respond();
      },
    },
    (region) => joined.push(region),
  );
  const signal = (name: FolderFeedMessage['signal'], subscription: number) =>
    shared.signalFeed({ type: 'folder-feed', subscription, signal: name });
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
    signal('connected', 1);
    expect(feed.live).toBe(true);
    expect(delivered).toEqual(['subscribed']);
    signal('disconnected', 1);
    expect(live).toEqual([true, false]);
    signal('connected', 1);
    signal('revoked', 1);
    expect(feed.live).toBe(false);
    expect(delivered.at(-1)).toBe('listing-changed');
    signal('connected', 1);
    expect(feed.live).toBe(true);

    respond = () => stale.promise;
    const old = shared.transport.fetch(listing);
    shared.invalidate();
    stale.resolve(new Response(null, { status: 403 }));
    await old;
    expect(feed.live).toBe(true);
    respond = () => new Response(null, { status: 403 });
    await shared.transport.fetch(listing);
    expect(feed.live).toBe(false);
    expect(joined).toEqual(['eu', undefined]);

    respond = () => confirmed('us');
    await shared.transport.fetch(listing);
    expect(joined).toEqual(['eu', undefined, 'us']);
    signal('connected', 1);
    expect(feed.live).toBe(false);
    signal('connected', 3);
    expect(feed.live).toBe(true);
  } finally {
    feed.stop();
  }
  expect(joined).toEqual(['eu', undefined, 'us', undefined]);
});
