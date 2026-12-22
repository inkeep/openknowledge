import {
  FOLDER_FEED_HEADER,
  type FolderFeedRegion,
  folderFeedRegion,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  openServerChangeFeed,
  type ServerChangeFeed,
  type ServerChangeFeedConfig,
} from '../server-change-feed.ts';
import type { DaemonTransport } from '../transport.ts';
import type { FolderFeedMessage } from './folder-feeds.ts';

export function folderFeedTransport(
  authenticated: DaemonTransport,
  device: string,
  subscribe: (region: FolderFeedRegion | undefined, subscription: number) => void,
) {
  let config: ServerChangeFeedConfig | undefined;
  let region: FolderFeedRegion | undefined;
  let legacy: ServerChangeFeed | undefined;
  let connected = false;
  let registered = false;
  let generation = 0;
  let subscription = 0;

  function setSubscription(target: FolderFeedRegion | undefined) {
    subscription++;
    subscribe(target, subscription);
  }

  function selectFeed(next: FolderFeedRegion | undefined) {
    const changed = region !== next;
    region = next;
    registered = next !== undefined;
    if (!config) return;
    if (changed) {
      connected = false;
      legacy?.stop();
      legacy = undefined;
      config.onLiveChange?.(false);
      setSubscription(region);
      if (!region) legacy = openServerChangeFeed({ ...config, transport: authenticated });
    } else if (connected && registered) config.onLiveChange?.(true);
  }

  function invalidate() {
    generation++;
    registered = false;
    if (region) config?.onLiveChange?.(false);
  }

  function signalFeed({ signal, docs, subscription: from }: FolderFeedMessage) {
    if (!config || !region || from !== subscription) return;
    switch (signal) {
      case 'revoked':
        invalidate();
        config.onChange('listing-changed');
        break;
      case 'changed':
        if (docs) config.onChange('content-changed', docs);
        else config.onChange('listing-changed');
        break;
      case 'restarted':
        config.onChange('server-restarted');
        break;
      case 'connected':
      case 'disconnected':
        connected = signal === 'connected';
        if (!connected) invalidate();
        else {
          config.onLiveChange?.(registered);
          config.onChange('subscribed');
        }
    }
  }

  const transport: DaemonTransport = {
    ...authenticated,
    async fetch(input, init) {
      if ((init?.method ?? 'GET') !== 'GET') return authenticated.fetch(input, init);
      if (!new URL(input).pathname.endsWith('/files')) return authenticated.fetch(input, init);
      const requestGeneration = generation;
      const headers = new Headers(init?.headers);
      headers.set(FOLDER_FEED_HEADER, device);
      const response = await authenticated.fetch(input, { ...init, headers });
      if (requestGeneration === generation) {
        if (response.ok || response.status === 304)
          selectFeed(folderFeedRegion(response.headers.get(FOLDER_FEED_HEADER)));
        else if (response.status === 401 || response.status === 403) invalidate();
      }
      return response;
    },
    openFolderFeed(listener) {
      config = listener;
      if (region) setSubscription(region);
      else legacy = openServerChangeFeed({ ...listener, transport: authenticated });
      return {
        get live() {
          return legacy?.live ?? (registered && connected);
        },
        stop() {
          config = undefined;
          if (region) setSubscription(undefined);
          connected = false;
          legacy?.stop();
          legacy = undefined;
        },
      };
    },
  };
  return { transport, signalFeed, invalidate };
}
