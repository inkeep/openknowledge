import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import type { NativeAccountHolder } from '@inkeep/openknowledge-core/cloud-auth';
import { CLOUD_REQUEST_MAX_BYTES } from '@inkeep/openknowledge-core/cloud-constants';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { DROPPED_SOCKET_RECONNECTS_WITHIN_MS } from '@inkeep/openknowledge-core/collaboration-reconnect';
import {
  LOCAL_ENDPOINT_CLOSE_CODES,
  LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE,
  LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
} from '@inkeep/openknowledge-core/local-api';
import { proxyAgentFor } from '@inkeep/openknowledge-core/server';
import WebSocket, { WebSocketServer } from 'ws';
import type { HostFrontDoor } from '../auth/host-auth.ts';
import { failureCode } from './failure-code.ts';
import type { RelayedSocketLine, RelayedUpgrade } from './local-endpoint.ts';
import { createUnansweredChanges, type UnansweredChanges } from './unanswered-changes.ts';

export const RELAY_DEADLINE_MS = 10_000;

const SENT_AGAIN_WITHIN_MS = DROPPED_SOCKET_RECONNECTS_WITHIN_MS + RELAY_DEADLINE_MS;

const UNSENT_HIGH_WATER_BYTES = 1024 * 1024;

const GOING_AWAY = LOCAL_ENDPOINT_CLOSE_CODES.goingAway;
const NO_CODE = 1005;
const DROPPED = 1006;
const UPSTREAM_FAILED = LOCAL_ENDPOINT_CLOSE_CODES.upstreamFailed;

const NO_REASON = Buffer.alloc(0);

export type RelayAccount = Pick<
  NativeAccountHolder,
  'apiToken' | 'rejectToken' | 'signedInAccount'
> &
  Pick<HostFrontDoor, 'onAccountChange'>;

export interface CloudRelay {
  relay(upgrade: RelayedUpgrade): void;
  endRelayedSockets(): void;
  changesArrive(until: number): Promise<number>;
  closeRelayedSockets(): Promise<void>;
  close(): void;
}

interface EndpointClose {
  readonly code: typeof GOING_AWAY | typeof UPSTREAM_FAILED;
  readonly failure: string;
}

const SIGNED_OUT: EndpointClose = { code: GOING_AWAY, failure: 'signed-out' };
const STOPPING: EndpointClose = { code: GOING_AWAY, failure: 'stopping' };
const SIMULATED_OFFLINE: EndpointClose = { code: UPSTREAM_FAILED, failure: 'simulated-offline' };

type Attempt =
  | { readonly kind: 'joined' }
  | { readonly kind: 'refused'; readonly status: number | undefined; readonly challenged: boolean }
  | { readonly kind: 'failed'; readonly failure: string };

type Forward = (data: WebSocket.RawData, binary: boolean) => void;

type RelayState =
  | { readonly kind: 'opening' }
  | {
      readonly kind: 'joined';
      readonly cloud: WebSocket;
      readonly toCloud: Forward;
      readonly toPage: Forward;
    }
  | { readonly kind: 'ended' };

interface Relayed {
  end(close: EndpointClose): void;
  checkPage(): void;
  pageChecked(): boolean;
  sendsChanges(): boolean;
  readonly closed: Promise<void>;
}

function betweenMessages(page: WebSocket): boolean {
  return (
    '_receiver' in page &&
    page._receiver instanceof Writable &&
    '_fragmented' in page._receiver &&
    page._receiver._fragmented === 0
  );
}

function closeLike(socket: WebSocket, code: number, reason: Buffer): void {
  socket.resume();
  if (code === DROPPED) socket.terminate();
  else if (code === NO_CODE) socket.close();
  else socket.close(code, reason);
}

function forwarding(from: WebSocket, to: WebSocket): Forward {
  let unsent = 0;
  return (data, binary) => {
    unsent += 1;
    to.send(data, { binary }, () => {
      unsent -= 1;
      if (unsent === 0 && from.isPaused) from.resume();
    });
    if (to.bufferedAmount > UNSENT_HIGH_WATER_BYTES) from.pause();
  };
}

function failedTo(attempt: Exclude<Attempt, { readonly kind: 'joined' }>): EndpointClose {
  return {
    code: UPSTREAM_FAILED,
    failure: attempt.kind === 'refused' ? `refused-${attempt.status}` : attempt.failure,
  };
}

export function createCloudRelay(options: {
  readonly origin: string;
  readonly account: RelayAccount;
  readonly appVersion: string | undefined;
  readonly armDeadline?: (expired: () => void) => () => void;
  readonly simulatingOffline: () => boolean;
}): CloudRelay {
  const { origin, account, appVersion, simulatingOffline } = options;
  const armDeadline =
    options.armDeadline ??
    ((expired: () => void) => {
      const timer = setTimeout(expired, RELAY_DEADLINE_MS);
      timer.unref();
      return () => clearTimeout(timer);
    });
  const pages = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: CLOUD_REQUEST_MAX_BYTES,
    handleProtocols: () => LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
  });
  const relayed = new Set<Relayed>();
  const toTheCloud = new Map<WebSocket, Relayed>();
  const reconnecting = new Map<string, UnansweredChanges>();
  const waiting = new Set<() => void>();
  let endedWithChanges = 0;
  let renewedAfterARefusal: string | undefined;

  const windowsWithChanges = () =>
    [...new Set([...relayed, ...toTheCloud.values()])].filter((entry) => entry.sendsChanges())
      .length + [...reconnecting.values()].filter((changes) => changes.any()).length;
  const recheckArrivals = () => {
    for (const check of waiting) check();
  };

  const bearer = (): Promise<string | undefined> =>
    account.apiToken(origin, { interactive: false }).then(
      (result) => (result.kind === 'token' ? result.token.accessToken : undefined),
      () => undefined,
    );

  const withoutABearer = async (): Promise<EndpointClose> =>
    (await account.signedInAccount(origin)).status === 'signed-out'
      ? SIGNED_OUT
      : { code: UPSTREAM_FAILED, failure: 'no-token' };

  const renewsAfter = (attempt: Attempt, refused: string): boolean =>
    attempt.kind === 'refused' &&
    attempt.status === 401 &&
    attempt.challenged &&
    refused !== renewedAfterARefusal;

  const relaySocket = (page: WebSocket, upgrade: RelayedUpgrade): void => {
    let state: RelayState = { kind: 'opening' };
    let pending: WebSocket | undefined;
    let renewed = false;
    let pageFailure: string | undefined;
    let cloudFailure: string | undefined;
    const held: [WebSocket.RawData, boolean][] = [];
    const { href } = upgrade.address;
    const unanswered = reconnecting.get(href) ?? createUnansweredChanges(SENT_AGAIN_WITHIN_MS);
    reconnecting.delete(href);
    let awaitedPong: Buffer | undefined;
    const { promise: closed, resolve: pageClosed } = Promise.withResolvers<void>();
    const opening = () => state.kind === 'opening';

    const closedLine = (
      by: Extract<RelayedSocketLine, { readonly event: 'local-endpoint.relay-closed' }>['by'],
      code: number,
      failure: string | undefined,
    ) =>
      upgrade.record({
        event: 'local-endpoint.relay-closed',
        by,
        code: String(code),
        ...(failure === undefined ? {} : { failure }),
      });

    const disarm = armDeadline(() => end({ code: UPSTREAM_FAILED, failure: 'deadline' }));

    const windowReconnects = () => {
      unanswered.connectionLost();
      for (const [address, changes] of reconnecting)
        if (!changes.any()) reconnecting.delete(address);
      if (unanswered.any()) reconnecting.set(href, unanswered);
    };

    const end = (close: EndpointClose): void => {
      if (state.kind === 'ended') return;
      if (opening() && close.code === UPSTREAM_FAILED) windowReconnects();
      const cloud = state.kind === 'joined' ? state.cloud : pending;
      state = { kind: 'ended' };
      held.length = 0;
      disarm();
      closedLine('endpoint', close.code, close.failure);
      if (cloud !== undefined) closeLike(cloud, GOING_AWAY, NO_REASON);
      page.resume();
      page.close(close.code);
    };

    const entry: Relayed = {
      end,
      checkPage: () => {
        awaitedPong = randomBytes(16);
        page.ping(awaitedPong);
      },
      pageChecked: () => state.kind === 'ended' || awaitedPong === undefined,
      sendsChanges: () =>
        state.kind === 'ended' ? unanswered.owed() : !betweenMessages(page) || unanswered.any(),
      closed,
    };
    relayed.add(entry);

    page.on('error', (error) => {
      pageFailure = failureCode(error);
    });
    page.on('pong', (data) => {
      if (!awaitedPong?.equals(data)) return;
      awaitedPong = undefined;
      recheckArrivals();
    });
    void closed.then(recheckArrivals);
    page.on('message', (data, binary) => {
      if (state.kind !== 'ended' && binary && Buffer.isBuffer(data)) unanswered.sent(data);
      if (state.kind === 'opening') held.push([data, binary]);
      else if (state.kind === 'joined') state.toCloud(data, binary);
      recheckArrivals();
    });
    page.on('close', (code, reason) => {
      relayed.delete(entry);
      pageClosed();
      if (state.kind === 'ended') return;
      const cloud = state.kind === 'joined' ? state.cloud : pending;
      state = { kind: 'ended' };
      held.length = 0;
      disarm();
      closedLine('page', code, pageFailure);
      if (cloud === undefined) return;
      closeLike(cloud, code === DROPPED && unanswered.owed() ? GOING_AWAY : code, reason);
    });

    const attempt = (token: string): Promise<Attempt> => {
      if (simulatingOffline())
        return Promise.resolve({ kind: 'failed', failure: SIMULATED_OFFLINE.failure });
      return new Promise((settle) => {
        const cloud = new WebSocket(upgrade.address.href, {
          agent: proxyAgentFor(upgrade.address),
          handshakeTimeout: RELAY_DEADLINE_MS,
          headers: {
            authorization: `Bearer ${token}`,
            ...(appVersion === undefined ? {} : { [CLOUD_REQUEST_HEADER.appVersion]: appVersion }),
          },
        });
        toTheCloud.set(cloud, entry);
        pending = cloud;
        cloudFailure = undefined;
        let refusal: Attempt | undefined;
        cloud.on('error', (error) => {
          pending = undefined;
          cloudFailure = failureCode(error);
          settle(refusal ?? { kind: 'failed', failure: cloudFailure });
        });
        cloud.on('unexpected-response', (_request, response) => {
          refusal = {
            kind: 'refused',
            status: response.statusCode,
            challenged: response.headers['www-authenticate'] !== undefined,
          };
          cloud.terminate();
        });
        cloud.once('open', () => {
          pending = undefined;
          page.send(LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE);
          const toCloud = forwarding(page, cloud);
          state = { kind: 'joined', cloud, toCloud, toPage: forwarding(cloud, page) };
          disarm();
          upgrade.record({ event: 'local-endpoint.relay-joined', renewed });
          for (const [data, binary] of held.splice(0)) toCloud(data, binary);
          settle({ kind: 'joined' });
        });
        cloud.on('message', (data, binary) => {
          if (binary && Buffer.isBuffer(data)) unanswered.received(data);
          recheckArrivals();
          if (state.kind === 'joined') state.toPage(data, binary);
        });
        cloud.on('close', (code, reason) => {
          if (state.kind === 'ended' && unanswered.owed()) endedWithChanges += 1;
          toTheCloud.delete(cloud);
          recheckArrivals();
          pending = undefined;
          if (state.kind !== 'joined') return;
          windowReconnects();
          state = { kind: 'ended' };
          closedLine('cloud', code, cloudFailure);
          closeLike(page, code, reason);
        });
      });
    };

    const open = async (): Promise<void> => {
      const signedIn = await account.signedInAccount(origin);
      if (!opening()) return;
      if (signedIn.status === 'signed-out') return end(SIGNED_OUT);
      const first = await bearer();
      if (!opening()) return;
      if (first === undefined) return end(await withoutABearer());
      const answered = await attempt(first);
      if (answered.kind === 'joined' || !opening()) return;
      if (!renewsAfter(answered, first)) return end(failedTo(answered));
      renewed = true;
      account.rejectToken(origin, first);
      const renewal = await bearer();
      if (!opening()) return;
      if (renewal === undefined) return end(await withoutABearer());
      renewedAfterARefusal = renewal;
      const again = await attempt(renewal);
      if (again.kind === 'joined' || !opening()) return;
      end(failedTo(again));
    };

    upgrade.record({ event: 'local-endpoint.relay-opened' });
    open().catch((error: unknown) => end({ code: UPSTREAM_FAILED, failure: failureCode(error) }));
  };

  const stopSignOuts = account.onAccountChange((changed, signedIn) => {
    if (signedIn || changed !== origin) return;
    for (const entry of relayed) entry.end(SIGNED_OUT);
  });

  return {
    relay: (upgrade) =>
      pages.handleUpgrade(upgrade.request, upgrade.socket, upgrade.head, (page) =>
        relaySocket(page, upgrade),
      ),
    endRelayedSockets: () => {
      for (const entry of relayed) entry.end(SIMULATED_OFFLINE);
    },
    changesArrive: (until) =>
      new Promise((resolve) => {
        const endedBefore = endedWithChanges;
        const settle = () => {
          clearTimeout(limit);
          waiting.delete(check);
          resolve(windowsWithChanges() + endedWithChanges - endedBefore);
        };
        const checked = new Set<Relayed>();
        const check = () => {
          if (windowsWithChanges() > 0) {
            checked.clear();
            return;
          }
          for (const entry of relayed) {
            if (checked.has(entry)) continue;
            checked.add(entry);
            entry.checkPage();
          }
          if ([...relayed].every((entry) => entry.pageChecked())) settle();
        };
        const limit = setTimeout(settle, Math.max(0, until - performance.now()));
        waiting.add(check);
        check();
      }),
    closeRelayedSockets: async () => {
      pages.close();
      await Promise.all(
        [...relayed].map((entry) => {
          entry.end(STOPPING);
          return entry.closed;
        }),
      );
    },
    close: () => {
      stopSignOuts();
      for (const cloud of toTheCloud.keys()) cloud.terminate();
    },
  };
}
