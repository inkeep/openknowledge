import { createHash, randomUUID } from 'node:crypto';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  FOLDER_FEED_HEADER,
  FOLDER_FEED_JURISDICTION_HEADER,
  type FolderFeedRegion,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { LIVENESS_IDLE_MS } from '@inkeep/openknowledge-core/collaboration-liveness';
import { subscriptionRetryDelayMs } from '@inkeep/openknowledge-core/collaboration-reconnect';
import WebSocket from 'ws';
import { getDaemonLogger } from '../logger.ts';
import { REQUEST_INTERVAL_MS } from './brain-request-pacing.ts';

export type FolderFeedMessage = {
  subscription: number;
  type: 'folder-feed';
  signal: 'changed' | 'connected' | 'disconnected' | 'restarted' | 'revoked';
  docs?: readonly string[];
};

interface Host {
  postMessage(message: FolderFeedMessage): void;
}

interface Receiver {
  postMessage(message: Omit<FolderFeedMessage, 'subscription'>): void;
}

class AccountFeed {
  readonly hosts = new Map<string, Set<Receiver>>();
  readonly #region: FolderFeedRegion;
  readonly #origin: string;
  readonly #device: string;
  readonly #authorization: string;
  #socket: WebSocket | undefined;
  #retry?: ReturnType<typeof setTimeout>;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #attempt = 0;
  readonly #waiting = new Set<Receiver>();

  constructor(origin: string, device: string, authorization: string, region: FolderFeedRegion) {
    this.#region = region;
    this.#origin = origin;
    this.#device = device;
    this.#authorization = authorization;
    this.#connect();
  }

  add(brainId: string, host: Receiver) {
    let hosts = this.hosts.get(brainId);
    if (!hosts) {
      hosts = new Set();
      this.hosts.set(brainId, hosts);
    }
    hosts.add(host);
    if (this.#socket?.readyState === WebSocket.OPEN) this.#queue(host);
  }

  remove(brainId: string, host: Receiver) {
    this.#waiting.delete(host);
    const hosts = this.hosts.get(brainId);
    hosts?.delete(host);
    if (hosts?.size === 0) this.hosts.delete(brainId);
  }

  #queue(host: Receiver) {
    this.#waiting.add(host);
    if (!this.#timer) this.#advance();
  }

  #advance() {
    const next = this.#waiting.values().next();
    if (next.done) {
      this.#timer = undefined;
      return;
    }
    this.#waiting.delete(next.value);
    next.value.postMessage({ type: 'folder-feed', signal: 'connected' });
    this.#timer = setTimeout(() => this.#advance(), REQUEST_INTERVAL_MS);
    this.#timer.unref();
  }

  #connect() {
    const url = new URL('/v1/me/folder-sync/changes', this.#origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, {
      followRedirects: false,
      handshakeTimeout: 30_000,
      maxPayload: 64 * 1024,
      headers: {
        origin: this.#origin,
        authorization: this.#authorization,
        [FOLDER_FEED_HEADER]: this.#device,
        [FOLDER_FEED_JURISDICTION_HEADER]: this.#region,
      },
    });
    this.#socket = socket;
    socket.on('open', () => {
      if (socket !== this.#socket) return;
      for (const hosts of this.hosts.values()) for (const host of hosts) this.#queue(host);
      let awaitingPong = false;
      this.#heartbeat = setInterval(() => {
        if (awaitingPong) {
          getDaemonLogger('folder-feed').warn(
            { event: 'heartbeat-timeout' },
            'Folder feed missed a heartbeat',
          );
          return socket.terminate();
        }
        awaitingPong = true;
        socket.send('ok-ping');
      }, LIVENESS_IDLE_MS);
      this.#heartbeat.unref();
      socket.on('message', (data) => {
        if (socket !== this.#socket) return;
        const payload = data.toString();
        if (payload === 'ok-pong') {
          this.#attempt = 0;
          awaitingPong = false;
          return;
        }
        let frame: unknown;
        try {
          frame = JSON.parse(payload);
        } catch {
          socket.terminate();
          return;
        }
        if (
          !frame ||
          typeof frame !== 'object' ||
          !('brainId' in frame) ||
          typeof frame.brainId !== 'string'
        )
          return socket.terminate();
        const docs = 'docs' in frame ? frame.docs : undefined;
        if (
          docs !== undefined &&
          (!Array.isArray(docs) || !docs.every((doc) => typeof doc === 'string'))
        )
          return socket.terminate();
        for (const host of this.hosts.get(frame.brainId) ?? [])
          host.postMessage({
            type: 'folder-feed',
            signal:
              'revoked' in frame && frame.revoked === true
                ? 'revoked'
                : 'restarted' in frame && frame.restarted === true
                  ? 'restarted'
                  : 'changed',
            ...(docs && { docs }),
          });
      });
    });
    socket.on('unexpected-response', (_request, response) => {
      getDaemonLogger('folder-feed').warn(
        { status: response.statusCode },
        'Folder feed upgrade failed',
      );
      response.destroy();
      socket.terminate();
    });
    socket.on('error', (err) => {
      if (socket === this.#socket)
        getDaemonLogger('folder-feed').warn({ error: err.name }, 'Folder feed connection failed');
      socket.terminate();
    });
    socket.on('close', (code) => {
      if (socket !== this.#socket) return;
      getDaemonLogger('folder-feed').info({ code }, 'Folder feed disconnected');
      this.stop();
      this.#retry = setTimeout(
        () => this.#connect(),
        subscriptionRetryDelayMs(this.#attempt++, Math.random()),
      );
      this.#retry.unref();
    });
  }

  stop() {
    clearTimeout(this.#timer);
    clearTimeout(this.#retry);
    this.#timer = undefined;
    this.#waiting.clear();
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.terminate();
    if (!this.#heartbeat) return;
    clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    for (const hosts of this.hosts.values())
      for (const host of hosts) host.postMessage({ type: 'folder-feed', signal: 'disconnected' });
  }
}

interface Link {
  readonly subscription: number;
  readonly receiver: Receiver;
  readonly origin: string;
  readonly brain: string;
  readonly principal: string;
  readonly region: FolderFeedRegion;
  key?: string;
}

export class FolderFeeds {
  readonly device = randomUUID();
  readonly #accounts = new Map<string, AccountFeed>();
  readonly #links = new Map<Host, Link>();

  attach(
    host: Host,
    projectUrl: string,
    principal: string,
    authorization: string | undefined,
    region: FolderFeedRegion,
    subscription: number,
  ) {
    const address = parseCloudBrainUrl(projectUrl);
    if (!address) return;
    const { origin, projectId: brain } = address;
    const previous = this.#links.get(host);
    if (
      !previous ||
      previous.origin !== origin ||
      previous.brain !== brain ||
      previous.principal !== principal ||
      previous.region !== region ||
      previous.subscription !== subscription
    ) {
      this.detach(host);
      const receiver: Receiver = {
        postMessage: (message) => host.postMessage({ ...message, subscription }),
      };
      this.#links.set(host, { origin, brain, principal, region, subscription, receiver });
    }
    this.refresh(host, authorization);
  }

  refresh(host: Host, authorization: string | undefined) {
    const link = this.#links.get(host);
    if (!link) return;
    const key =
      authorization &&
      JSON.stringify([
        link.origin,
        link.principal,
        link.region,
        createHash('sha256').update(authorization).digest('hex'),
      ]);
    if (link.key === key) return;
    if (link.key) link.receiver.postMessage({ type: 'folder-feed', signal: 'disconnected' });
    this.#unsubscribe(link);
    if (!key || !authorization) return;
    let feed = this.#accounts.get(key);
    if (!feed) {
      feed = new AccountFeed(link.origin, this.device, authorization, link.region);
      this.#accounts.set(key, feed);
    }
    link.key = key;
    feed.add(link.brain, link.receiver);
  }

  detach(host: Host) {
    const link = this.#links.get(host);
    if (!link) return;
    this.#unsubscribe(link);
    this.#links.delete(host);
  }

  #unsubscribe(link: Link) {
    if (!link.key) return;
    const feed = this.#accounts.get(link.key);
    if (!feed) return;
    feed.remove(link.brain, link.receiver);
    if (feed.hosts.size === 0) {
      feed.stop();
      this.#accounts.delete(link.key);
    }
    delete link.key;
  }

  dispose() {
    for (const feed of this.#accounts.values()) feed.stop();
    this.#accounts.clear();
    this.#links.clear();
  }
}
