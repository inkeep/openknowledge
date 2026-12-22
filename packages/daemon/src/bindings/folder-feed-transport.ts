import {
  FOLDER_FEED_JURISDICTION_HEADER,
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
  subscribe: (region: FolderFeedRegion | undefined, subscription: number) => void,
) {
  let config: ServerChangeFeedConfig | undefined;
  let region: FolderFeedRegion | undefined;
  let brainFeed: ServerChangeFeed | undefined;
  let connected = false;
  let generation = 0;
  let subscription = 0;

  function setSubscription(target: FolderFeedRegion | undefined) {
    subscription++;
    subscribe(target, subscription);
  }

  function openBrainFeed(listener: ServerChangeFeedConfig) {
    brainFeed ??= openServerChangeFeed({ ...listener, transport: authenticated });
  }

  function closeBrainFeed() {
    brainFeed?.stop();
    brainFeed = undefined;
  }

  function disconnect() {
    if (!connected) return;
    connected = false;
    config?.onLiveChange?.(false);
  }

  function selectRegion(next: FolderFeedRegion | undefined) {
    if (region === next) return;
    region = next;
    if (!config) return;
    disconnect();
    setSubscription(region);
  }

  function invalidate() {
    generation++;
  }

  function signalFeed({ signal, docs, subscription: from }: FolderFeedMessage) {
    if (!config || !region || from !== subscription) return;
    switch (signal) {
      case 'connected':
        connected = true;
        closeBrainFeed();
        config.onLiveChange?.(true);
        config.onChange('subscribed');
        break;
      case 'disconnected':
        disconnect();
        break;
      case 'full':
        openBrainFeed(config);
        break;
      case 'revoked':
        invalidate();
        disconnect();
        config.onChange('listing-changed');
        break;
      case 'restarted':
        config.onChange('server-restarted');
        break;
      case 'changed':
        if (docs) config.onChange('content-changed', docs);
        else config.onChange('listing-changed');
    }
  }

  const transport: DaemonTransport = {
    ...authenticated,
    async fetch(input, init) {
      const requestGeneration = generation;
      const response = await authenticated.fetch(input, init);
      if (
        (init?.method ?? 'GET') !== 'GET' ||
        !new URL(input).pathname.endsWith('/files') ||
        requestGeneration !== generation
      )
        return response;
      if (response.ok || response.status === 304) {
        selectRegion(folderFeedRegion(response.headers.get(FOLDER_FEED_JURISDICTION_HEADER)));
        if (config && !region) openBrainFeed(config);
      } else if (response.status === 401 || response.status === 403) selectRegion(undefined);
      return response;
    },
    openFolderFeed(listener) {
      config = listener;
      if (region) setSubscription(region);
      else openBrainFeed(listener);
      return {
        get live() {
          return connected || (brainFeed?.live ?? false);
        },
        stop() {
          config = undefined;
          if (region) setSubscription(undefined);
          connected = false;
          closeBrainFeed();
        },
      };
    },
  };
  return { transport, signalFeed, invalidate };
}
