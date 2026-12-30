import * as Y from 'yjs';
import {
  AUTH_PERMISSION_DENIED,
  addressDocument,
  authSubtype,
  encodeUpdateFrame,
  type FrameHeader,
  MESSAGE_AUTH,
  MESSAGE_AWARENESS,
  MESSAGE_CLOSE,
  MESSAGE_SYNC,
  MESSAGE_SYNC_REPLY,
  MESSAGE_SYNC_STATUS,
  readFrameHeader,
  readVarUint,
  SYNC_STEP_2,
  SYNC_UPDATE,
} from './collab-frame.ts';

const COLLAB_COALESCE_MAX_HOLD_MS = 2_000;
export const MAX_HELD_UPDATES = 256;
const MAX_HELD_BYTES = 1024 * 1024;
const MAX_SOCKET_HELD_BYTES = 256 * 1024;
const MAX_ADDRESSES = 1024;

const addressDecoder = new TextDecoder();

interface UpdateFrame {
  readonly frame: Uint8Array;
  readonly kind: 'update';
  readonly update: Uint8Array;
}

type InboundFrame =
  | UpdateFrame
  | {
      readonly frame: Uint8Array;
      readonly kind: 'awareness' | 'acknowledged' | 'close' | 'other';
      readonly update?: undefined;
    };

function classifyInbound(frame: Uint8Array, { type, next }: FrameHeader): InboundFrame {
  if (type === MESSAGE_AWARENESS) return { frame, kind: 'awareness' };
  if (type === MESSAGE_CLOSE) return { frame, kind: 'close' };
  if (type !== MESSAGE_SYNC && type !== MESSAGE_SYNC_REPLY) return { frame, kind: 'other' };
  const sync = readVarUint(frame, next);
  if (!sync || (sync[0] !== SYNC_STEP_2 && sync[0] !== SYNC_UPDATE))
    return { frame, kind: 'other' };
  if (type === MESSAGE_SYNC && sync[0] === SYNC_UPDATE) {
    const length = readVarUint(frame, sync[1]);
    if (length && length[1] + length[0] === frame.length)
      return { frame, kind: 'update', update: frame.subarray(length[1]) };
  }
  return { frame, kind: 'acknowledged' };
}

interface UnacknowledgedFrame {
  readonly acknowledgements: number;
  readonly update: Uint8Array | undefined;
}

interface AddressState {
  readonly key: string;
  readonly address: Uint8Array;
  readonly awaitingAcknowledgements: UnacknowledgedFrame[];
  held: InboundFrame[];
  heldBytes: number;
  heldSince: number;
  windowUntil: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  turn: object | undefined;
}

function updatesAhead({ held }: AddressState): UpdateFrame[] {
  const end = held.findIndex(({ kind }) => kind !== 'update' && kind !== 'awareness');
  return (end < 0 ? held : held.slice(0, end)).filter((entry) => entry.kind === 'update');
}

function mergedUpdate(updates: readonly UpdateFrame[]): Uint8Array | undefined {
  if (updates.length < 2) return undefined;
  try {
    return Y.mergeUpdates(updates.map(({ update }) => update));
  } catch {
    return undefined;
  }
}

interface InboundCoalescerOptions {
  readonly deliver: (frame: Uint8Array) => void;
  readonly joinableRuns?: (
    documentName: string,
    updates: readonly Uint8Array[],
    unacknowledged: readonly (Uint8Array | undefined)[],
  ) => readonly number[];
  readonly awarenessSkipsHeldUpdates?: (documentName: string) => boolean;
  readonly takeTurn?: (release: () => void) => void;
  readonly pace: { windowAfter(address: string, sentAt: number): number };
  readonly now?: () => number;
  readonly maxHoldMs?: number;
  readonly maxAddresses?: number;
  readonly maxSocketHeldBytes?: number;
}

export interface InboundCoalescer {
  receive(frame: Uint8Array): void;
  acknowledgements(outbound: Uint8Array): number;
  flush(): void;
  flushDocument(documentName: string): boolean;
  close(): void;
}

export function createInboundCoalescer(options: InboundCoalescerOptions): InboundCoalescer {
  const now = options.now ?? Date.now;
  const takeTurn = options.takeTurn ?? ((release) => release());
  const { pace } = options;
  const maxHoldMs = options.maxHoldMs ?? COLLAB_COALESCE_MAX_HOLD_MS;
  const maxAddresses = options.maxAddresses ?? MAX_ADDRESSES;
  const maxSocketHeldBytes = options.maxSocketHeldBytes ?? MAX_SOCKET_HELD_BYTES;
  const states = new Map<string, AddressState>();
  let socketHeldBytes = 0;
  let passingThrough = false;
  let closed = false;

  const stateFor = (key: string, address: Uint8Array): AddressState | undefined => {
    let state = states.get(key);
    if (!state) {
      if (passingThrough || states.size >= maxAddresses) return undefined;
      state = {
        key,
        address: address.slice(),
        awaitingAcknowledgements: [],
        held: [],
        heldBytes: 0,
        heldSince: 0,
        windowUntil: 0,
        timer: undefined,
        turn: undefined,
      };
      states.set(key, state);
    }
    return state;
  };

  const send = (
    state: AddressState,
    { frame, kind, update }: InboundFrame,
    acknowledgements = 1,
  ) => {
    if (kind === 'update' || kind === 'acknowledged')
      state.awaitingAcknowledgements.push({ acknowledgements, update });
    options.deliver(frame);
    if (kind === 'close') state.awaitingAcknowledgements.length = 0;
  };

  const sendJoined = (state: AddressState, updates: readonly UpdateFrame[]) => {
    const update = mergedUpdate(updates);
    if (update === undefined) for (const held of updates) send(state, held);
    else {
      const frame = encodeUpdateFrame(state.address, update);
      send(state, { frame, kind: 'update', update }, updates.length);
    }
  };

  const runsOf = (state: AddressState, updates: readonly UpdateFrame[]) =>
    options.joinableRuns?.(
      addressDocument(state.key),
      updates.map(({ update }) => update),
      state.awaitingAcknowledgements.map(({ update }) => update),
    ) ?? [updates.length];

  const openWindow = (state: AddressState) => {
    const at = now();
    state.windowUntil = at + pace.windowAfter(state.key, at);
  };

  const release = (state: AddressState, updates: readonly UpdateFrame[]) => {
    const waiting = state.held.filter((held) => held.kind !== 'update' || !updates.includes(held));
    const next = waiting.findIndex(({ kind }) => kind === 'update');
    const following = waiting.splice(0, next < 0 ? waiting.length : next);
    for (const { frame } of [...updates, ...following]) {
      state.heldBytes -= frame.byteLength;
      socketHeldBytes -= frame.byteLength;
    }
    state.held = waiting;
    state.heldSince = now();
    openWindow(state);
    sendJoined(state, updates);
    for (const held of following) send(state, held);
  };

  const cancel = (state: AddressState) => {
    clearTimeout(state.timer);
    state.timer = undefined;
    state.turn = undefined;
  };

  const settle = (state: AddressState) => {
    if (closed || state.held.length > 0 || state.awaitingAcknowledgements.length > 0) return;
    cancel(state);
    const open = state.windowUntil - now();
    if (open <= 0) states.delete(state.key);
    else state.timer = setTimeout(() => settle(state), open);
  };

  const releaseAt = (state: AddressState) =>
    state.awaitingAcknowledgements.length === 0 ? state.windowUntil : state.heldSince + maxHoldMs;

  const arm = (state: AddressState) => {
    if (state.turn !== undefined) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(
      () => (now() < releaseAt(state) ? arm(state) : askForTurn(state)),
      Math.max(0, releaseAt(state) - now()),
    );
  };

  const isFull = (state: AddressState) =>
    updatesAhead(state).length >= MAX_HELD_UPDATES ||
    state.heldBytes >= MAX_HELD_BYTES ||
    socketHeldBytes >= maxSocketHeldBytes;

  const askForTurn = (state: AddressState) => {
    if (state.turn !== undefined) return;
    cancel(state);
    const turn = {};
    state.turn = turn;
    takeTurn(() => {
      if (closed || state.turn !== turn) return;
      state.turn = undefined;
      const everything = isFull(state);
      const updates = updatesAhead(state);
      for (const count of runsOf(state, updates)) {
        release(state, updates.splice(0, count));
        if (!everything) break;
      }
      if (state.held.length > 0) arm(state);
      else settle(state);
    });
  };

  const releaseAll = (state: AddressState) => {
    cancel(state);
    while (state.held.length > 0) {
      const updates = updatesAhead(state);
      for (const count of runsOf(state, updates)) release(state, updates.splice(0, count));
    }
    settle(state);
  };

  const hold = (state: AddressState, inbound: InboundFrame) => {
    const first = state.held.length === 0;
    if (first) state.heldSince = now();
    state.held.push(inbound);
    state.heldBytes += inbound.frame.byteLength;
    socketHeldBytes += inbound.frame.byteLength;
    if ((inbound.kind !== 'update' && inbound.kind !== 'awareness') || isFull(state))
      askForTurn(state);
    else if (first) arm(state);
  };

  return {
    receive(frame) {
      if (closed) return;
      const header = readFrameHeader(frame);
      if (!header) {
        options.deliver(frame);
        return;
      }
      const inbound = classifyInbound(frame, header);
      const { kind } = inbound;
      const key = addressDecoder.decode(header.address);
      const state = stateFor(key, header.address);
      if (!state) {
        if (kind === 'update' || kind === 'acknowledged') passingThrough = true;
        options.deliver(frame);
        return;
      }
      if (header.type === MESSAGE_AUTH) releaseAll(state);
      const waits =
        state.held.length > 0
          ? kind !== 'awareness' || !options.awarenessSkipsHeldUpdates?.(addressDocument(key))
          : kind === 'update' &&
            (state.awaitingAcknowledgements.length > 0 || now() < state.windowUntil);
      if (waits) {
        hold(state, inbound);
        return;
      }
      if (kind === 'update') openWindow(state);
      send(state, inbound);
      settle(state);
    },
    acknowledgements(outbound) {
      const header = readFrameHeader(outbound);
      if (
        !header ||
        (header.type !== MESSAGE_SYNC_STATUS &&
          header.type !== MESSAGE_CLOSE &&
          header.type !== MESSAGE_AUTH)
      )
        return 1;
      const state = states.get(addressDecoder.decode(header.address));
      if (!state) return 1;
      if (header.type === MESSAGE_SYNC_STATUS) {
        const copies = state.awaitingAcknowledgements.shift()?.acknowledgements ?? 1;
        if (!closed && state.awaitingAcknowledgements.length === 0 && state.held.length > 0)
          arm(state);
        settle(state);
        return copies;
      }
      if (header.type === MESSAGE_CLOSE || authSubtype(outbound, header) === AUTH_PERMISSION_DENIED)
        state.awaitingAcknowledgements.length = 0;
      settle(state);
      return 1;
    },
    flush() {
      if (closed) return;
      for (const state of states.values()) releaseAll(state);
    },
    flushDocument(documentName) {
      if (closed) return false;
      let hasReleased = false;
      for (const [key, state] of states)
        if (addressDocument(key) === documentName) {
          hasReleased ||= state.held.length > 0;
          releaseAll(state);
        }
      return hasReleased;
    },
    close() {
      closed = true;
      for (const state of states.values()) clearTimeout(state.timer);
      states.clear();
      socketHeldBytes = 0;
    },
  };
}
