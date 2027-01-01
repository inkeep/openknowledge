import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  LOCAL_ENDPOINT_CLOSE_CODES,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
  type LocalEndpointEvent,
  type LocalEndpointEventType,
  type LocalEndpointNotice,
} from '@inkeep/openknowledge-core/local-api';
import { addWaitingPages } from '@inkeep/openknowledge-core/local-brain-deletion';
import { WebSocket, WebSocketServer } from 'ws';

export interface LocalEndpointEvents {
  open(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  send(type: LocalEndpointEventType): void;
  notify(notice: LocalEndpointNotice): void;
  close(): Promise<void>;
}

export function servesEvents(target: string | undefined): boolean {
  const [path] = (target ?? '').split('?', 1);
  return path === LOCAL_ENDPOINT_EVENTS_PATH;
}

export function createLocalEndpointEvents(options: {
  readonly streamsChanged: (open: number) => void;
}): LocalEndpointEvents {
  const streams = new WebSocketServer({
    noServer: true,
    handleProtocols: () => LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
  });
  let held: LocalEndpointNotice | undefined;
  const hold = (notice: LocalEndpointNotice) => {
    held =
      held === undefined
        ? notice
        : { ...notice, ...addWaitingPages(held, notice), count: held.count + notice.count };
  };
  const failed = new WeakSet<WebSocket>();
  const deliverHeld = () => {
    if (held === undefined) return;
    const stream = [...streams.clients].find(
      (open) => open.readyState === WebSocket.OPEN && !failed.has(open),
    );
    if (stream === undefined) return;
    const notice = held;
    held = undefined;
    stream.send(JSON.stringify(notice), (error) => {
      if (error === undefined || error === null) return;
      failed.add(stream);
      hold(notice);
      deliverHeld();
    });
  };
  return {
    open: (request, socket, head) =>
      streams.handleUpgrade(request, socket, head, (stream) => {
        stream.on('error', () => stream.terminate());
        stream.once('close', () => options.streamsChanged(streams.clients.size));
        options.streamsChanged(streams.clients.size);
        deliverHeld();
      }),
    notify: (notice) => {
      hold(notice);
      deliverHeld();
    },
    send: (type) => {
      const message = JSON.stringify({ type } satisfies LocalEndpointEvent);
      for (const stream of streams.clients) stream.send(message);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const stream of streams.clients) stream.close(LOCAL_ENDPOINT_CLOSE_CODES.goingAway);
        streams.close(() => resolve());
      }),
  };
}
