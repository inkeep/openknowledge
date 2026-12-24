import { createHash, randomUUID } from 'node:crypto';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  FOLDER_FEED_HEADER,
  FOLDER_FEED_JURISDICTION_HEADER,
  type FolderFeedRegion,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { LIVENESS_IDLE_MS } from '@inkeep/openknowledge-core/collaboration-liveness';
import { subscriptionRetryDelayMs } from '@inkeep/openknowledge-core/collaboration-reconnect';
import {
  FOLDER_FEED_BATCH_LIMIT,
  type FolderFeedReply,
  type FolderFeedRequest,
  parseFolderFeedFrame,
} from '@inkeep/openknowledge-core/folder-feed';
import { proxyAgentFor } from '@inkeep/openknowledge-core/server';
import WebSocket from 'ws';
import { getDaemonLogger } from '../logger.ts';
import { REQUEST_INTERVAL_MS } from './brain-request-pacing.ts';

export type FolderFeedMessage = {
  subscription: number;
  type: 'folder-feed';
  signal: 'changed' | 'connected' | 'disconnected' | 'full' | 'restarted' | 'revoked';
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
  readonly #device = randomUUID();
  readonly #authorization: string;
  #socket: WebSocket | undefined;
  #retry?: ReturnType<typeof setTimeout>;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #attempt = 0;
  readonly #waiting = new Set<Receiver>();
  readonly #held = new Set<string>();
  readonly #confirmed = new Set<string>();
  readonly #postponed = new Set<string>();
  #request: FolderFeedRequest | undefined;
  #requestId = 0;
  #postponement: ReturnType<typeof setTimeout> | undefined;
  #postponements = 0;

  constructor(origin: string, authorization: string, region: FolderFeedRegion) {
    this.#region = region;
    this.#origin = origin;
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
    if (this.#confirmed.has(brainId)) this.#queue(host);
    else this.#subscribe();
  }

  remove(brainId: string, host: Receiver) {
    this.#waiting.delete(host);
    const hosts = this.hosts.get(brainId);
    hosts?.delete(host);
    if (hosts?.size !== 0) return;
    this.hosts.delete(brainId);
    this.#subscribe();
  }

  #subscribe() {
    const socket = this.#socket;
    if (this.#request || socket?.readyState !== WebSocket.OPEN) return;
    const ready = (brainId: string) => !this.#postponed.has(brainId);
    const unlinked = [...this.#held].filter((id) => ready(id) && !this.hosts.has(id));
    const linked = [...this.hosts.keys()].filter((id) => ready(id) && !this.#confirmed.has(id));
    const action = unlinked.length ? 'unsubscribe' : 'subscribe';
    const brainIds = (unlinked.length ? unlinked : linked).slice(0, FOLDER_FEED_BATCH_LIMIT);
    if (!brainIds.length) return;
    for (const brainId of brainIds) {
      if (action === 'subscribe') this.#held.add(brainId);
      else this.#confirmed.delete(brainId);
    }
    this.#request = { id: ++this.#requestId, action, brainIds };
    socket.send(JSON.stringify(this.#request));
  }

  #settle({ id, results }: FolderFeedReply) {
    if (this.#request?.id !== id) return;
    const { brainIds } = this.#request;
    this.#request = undefined;
    const outcomes = new Map(results.map((result) => [result.brainId, result.outcome]));
    for (const brainId of brainIds) {
      const outcome = outcomes.get(brainId);
      const hosts = this.hosts.get(brainId) ?? [];
      if (outcome === 'unsubscribed') this.#held.delete(brainId);
      else if (outcome === 'subscribed') {
        this.#confirmed.add(brainId);
        for (const host of hosts) this.#queue(host);
      } else {
        this.#postpone(brainId);
        if (outcome === 'full')
          for (const host of hosts) host.postMessage({ type: 'folder-feed', signal: 'full' });
      }
    }
    this.#subscribe();
  }

  #revoke(brainId: string) {
    this.#confirmed.delete(brainId);
    if (this.#request)
      this.#request.brainIds = this.#request.brainIds.filter((id) => id !== brainId);
    for (const host of this.hosts.get(brainId) ?? []) this.#waiting.delete(host);
    this.#postpone(brainId);
  }

  #postpone(brainId: string) {
    this.#postponed.add(brainId);
    if (this.#postponement) return;
    this.#postponement = setTimeout(
      () => {
        this.#postponement = undefined;
        this.#postponed.clear();
        this.#subscribe();
      },
      subscriptionRetryDelayMs(this.#postponements++, Math.random()),
    );
    this.#postponement.unref();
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
      agent: proxyAgentFor(url),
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
      this.#subscribe();
      let awaitingPong = false;
      let awaitedReply: number | undefined;
      this.#heartbeat = setInterval(() => {
        const replyOverdue = this.#request && this.#request.id === awaitedReply;
        awaitedReply = this.#request?.id;
        if (awaitingPong || replyOverdue) {
          getDaemonLogger('folder-feed').warn(
            { event: awaitingPong ? 'heartbeat-timeout' : 'reply-timeout' },
            'Folder feed stopped answering',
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
        const frame = parseFolderFeedFrame(payload);
        if (!frame) return socket.terminate();
        if ('results' in frame) return this.#settle(frame);
        const { brainId, docs, restarted, revoked } = frame;
        if (revoked) this.#revoke(brainId);
        for (const host of this.hosts.get(brainId) ?? [])
          host.postMessage({
            type: 'folder-feed',
            signal: revoked ? 'revoked' : restarted ? 'restarted' : 'changed',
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
    clearTimeout(this.#postponement);
    this.#timer = undefined;
    this.#postponement = undefined;
    this.#postponements = 0;
    this.#request = undefined;
    this.#waiting.clear();
    this.#confirmed.clear();
    this.#postponed.clear();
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
      feed = new AccountFeed(link.origin, authorization, link.region);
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
