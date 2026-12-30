import type { Connection, Hocuspocus, WebSocketLike } from '@hocuspocus/server';
import { documentSourceBytes, growsPastPageLine } from '@inkeep/openknowledge-core';
import { isExcalidrawDocFile } from '@inkeep/openknowledge-core/constants/upload';
import * as Y from 'yjs';
import { isTextOnlyDoc } from './cc1-broadcast.ts';
import { createInboundCoalescer, type InboundCoalescer } from './collab-inbound-coalescer.ts';
import { RICH_TEXT_BYTES_PER_FRAME_BYTE } from './collaboration-size-guard.ts';
import { readObservedBridgeState } from './server-observers.ts';

const SOCKET_OPEN = 1;
const REST_AFTER_WORK = 0.1;

interface Spot {
  readonly text: Y.Text;
  readonly from: number;
  readonly to: number;
}

type Change = Spot & { readonly inserted: number };

function changeAtOneSpot(event: Y.YEvent<Y.Text>): Change | undefined {
  if (!(event instanceof Y.YTextEvent)) return undefined;
  let from = 0;
  let removed = 0;
  let inserted = 0;
  for (const [index, part] of event.delta.entries()) {
    if (part.retain !== undefined) {
      if (index > 0 || part.attributes !== undefined) return undefined;
      from = part.retain;
    } else if (part.delete !== undefined) removed += part.delete;
    else if (typeof part.insert === 'string') inserted += part.insert.length;
    else return undefined;
  }
  return { text: event.target, from, to: from + removed, inserted };
}

function spotAfter(change: Change, spot: Spot): Spot | undefined {
  if (change.text !== spot.text || change.from > spot.to || change.to < spot.from) return undefined;
  return {
    text: spot.text,
    from: Math.min(spot.from, change.from),
    to: Math.max(spot.to, change.to) + change.inserted - (change.to - change.from),
  };
}

function runsAtOneSpot(
  document: Y.Doc,
  updates: readonly Uint8Array[],
  unacknowledged: readonly (Uint8Array | undefined)[],
): number[] {
  const trial = new Y.Doc();
  let changes: (Change | undefined)[] = [];
  let spot: Spot | undefined;
  const record = (events: Y.YEvent<Y.Text>[]) => {
    for (const event of events) changes.push(changeAtOneSpot(event));
  };
  const onlyChangeOf = (update: Uint8Array | undefined): Change | undefined => {
    changes = [];
    try {
      if (update) Y.applyUpdate(trial, update);
    } catch {
      return undefined;
    }
    return changes.length === 1 ? changes[0] : undefined;
  };
  const staysAtSpot = (update: Uint8Array | undefined): boolean => {
    const change = onlyChangeOf(update);
    const joined = change && spot && spotAfter(change, spot);
    spot = joined ?? (change && spotAfter(change, change));
    return joined !== undefined;
  };
  try {
    Y.applyUpdate(trial, Y.encodeStateAsUpdate(document));
    trial.getText('source').observeDeep(record);
    trial.getXmlFragment('default').observeDeep(record);
    const underWayApart = unacknowledged.map(staysAtSpot).includes(false, 1);
    const pageBytes = documentSourceBytes(trial.getText('source').toString());
    let bytes = pageBytes;
    const runs: number[] = [];
    for (const update of updates) {
      bytes += update.byteLength * RICH_TEXT_BYTES_PER_FRAME_BYTE;
      const joined = staysAtSpot(update);
      if (runs.length === 0 && unacknowledged.length > 0 && (underWayApart || !joined))
        spot = undefined;
      runs.push(joined && !growsPastPageLine(pageBytes, bytes) ? (runs.pop() ?? 0) + 1 : 1);
    }
    return runs;
  } finally {
    trial.destroy();
  }
}

type OpenPage = Y.Doc & {
  getConnections(): readonly Pick<Connection, 'webSocket' | 'readOnly'>[];
};

export function joinableRuns(
  { documents }: { readonly documents: ReadonlyMap<string, OpenPage> },
  socket: WebSocketLike,
  documentName: string,
  updates: readonly Uint8Array[],
  unacknowledged: readonly (Uint8Array | undefined)[],
): number[] {
  const document = documents.get(documentName);
  const oneByOne = updates.map(() => 1);
  if (
    updates.length < 2 ||
    !document?.getConnections().some(({ webSocket, readOnly }) => webSocket === socket && !readOnly)
  )
    return oneByOne;
  if (isTextOnlyDoc(documentName)) return [updates.length];
  const bridge = readObservedBridgeState(document);
  if (bridge !== undefined && bridge !== 'clean') return oneByOne;
  return runsAtOneSpot(document, updates, unacknowledged);
}

function createTurns(): (work: () => void) => void {
  const waiting: (() => void)[] = [];
  let taken = false;
  const next = () => {
    const work = waiting.shift();
    taken = work !== undefined;
    if (work === undefined) return;
    const startedAt = performance.now();
    setTimeout(() => setTimeout(next, (performance.now() - startedAt) * REST_AFTER_WORK), 0);
    work();
  };
  return (work) => {
    waiting.push(work);
    if (!taken) next();
  };
}

export function joinWaitingUpdates(hocuspocus: Hocuspocus): (documentName: string) => boolean {
  const open = new Set<InboundCoalescer>();
  const takeTurn = createTurns();
  const connect = hocuspocus.handleConnection.bind(hocuspocus);
  hocuspocus.handleConnection = (...args) => {
    const [incoming, ...rest] = args;
    const socket: WebSocketLike = incoming;
    const openUntilClosed: WebSocketLike & { readonly bufferedAmount: unknown } = {
      readyState: SOCKET_OPEN,
      get bufferedAmount() {
        return 'bufferedAmount' in socket ? socket.bufferedAmount : undefined;
      },
      send(data) {
        const copies = data instanceof Uint8Array ? inbound.acknowledgements(data) : 1;
        if (socket.readyState !== SOCKET_OPEN) return;
        for (let copy = 0; copy < copies; copy += 1) socket.send(data);
      },
      close: (code, reason) => socket.close(code, reason),
    };
    const client = connect(openUntilClosed, ...rest);
    const receive = client.handleMessage.bind(client);
    const close = client.handleClose.bind(client);
    const inbound = createInboundCoalescer({
      deliver: receive,
      joinableRuns: (...waiting) => joinableRuns(hocuspocus, openUntilClosed, ...waiting),
      awarenessSkipsHeldUpdates: isExcalidrawDocFile,
      takeTurn,
      pace: { windowAfter: () => 0 },
    });
    open.add(inbound);
    client.handleMessage = inbound.receive;
    client.handleClose = (event) => {
      open.delete(inbound);
      inbound.flush();
      inbound.close();
      const received = [...hocuspocus.documents.values()]
        .flatMap((document) => document.getConnections())
        .filter((connection) => connection.webSocket === openUntilClosed)
        .map((connection) => connection.waitForPendingMessages());
      void Promise.allSettled(received).then(() => close(event));
    };
    return client;
  };
  return (documentName) =>
    [...open].map((inbound) => inbound.flushDocument(documentName)).includes(true);
}
