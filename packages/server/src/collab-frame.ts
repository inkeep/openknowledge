export const MESSAGE_SYNC = 0;
export const MESSAGE_AWARENESS = 1;
export const MESSAGE_AUTH = 2;
export const MESSAGE_SYNC_REPLY = 4;
export const MESSAGE_CLOSE = 7;
export const MESSAGE_SYNC_STATUS = 8;
export const SYNC_STEP_1 = 0;
export const SYNC_STEP_2 = 1;
export const SYNC_UPDATE = 2;
const AUTH_TOKEN = 0;
export const AUTH_PERMISSION_DENIED = 1;

const addressDecoder = new TextDecoder();
const addressEncoder = new TextEncoder();

export interface FrameHeader {
  readonly address: Uint8Array;
  readonly type: number;
  readonly next: number;
}

export function readVarUint(bytes: Uint8Array, start: number): [number, number] | undefined {
  let value = 0;
  let shift = 0;
  for (let pos = start; pos < bytes.length && shift <= 49; pos += 1) {
    const byte = bytes[pos] ?? 0;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return [value, pos + 1];
    shift += 7;
  }
  return undefined;
}

function writeVarUint(target: number[], value: number): void {
  let rest = value;
  while (rest > 0x7f) {
    target.push(0x80 | (rest & 0x7f));
    rest = Math.floor(rest / 0x80);
  }
  target.push(rest);
}

export function readFrameHeader(bytes: Uint8Array): FrameHeader | undefined {
  const length = readVarUint(bytes, 0);
  if (!length) return undefined;
  const [addressLength, addressStart] = length;
  const addressEnd = addressStart + addressLength;
  if (addressEnd > bytes.length) return undefined;
  const type = readVarUint(bytes, addressEnd);
  if (!type) return undefined;
  return { address: bytes.subarray(addressStart, addressEnd), type: type[0], next: type[1] };
}

export function frameAddress(header: FrameHeader): string {
  return addressDecoder.decode(header.address);
}

export function readPayload(bytes: Uint8Array, start: number): Uint8Array {
  const length = readVarUint(bytes, start);
  return length ? bytes.subarray(length[1], length[1] + length[0]) : new Uint8Array();
}

function readSyncStep(frame: Uint8Array, header: FrameHeader): [number, number] | undefined {
  return header.type === MESSAGE_SYNC || header.type === MESSAGE_SYNC_REPLY
    ? readVarUint(frame, header.next)
    : undefined;
}

export function readAnswer(frame: Uint8Array, header: FrameHeader): Uint8Array | undefined {
  const step = readSyncStep(frame, header);
  return step?.[0] === SYNC_STEP_2 ? readPayload(frame, step[1]) : undefined;
}

export function readChange(frame: Uint8Array, header: FrameHeader): Uint8Array | undefined {
  const step = readSyncStep(frame, header);
  if (!step || (step[0] !== SYNC_STEP_2 && step[0] !== SYNC_UPDATE)) return undefined;
  const update = readPayload(frame, step[1]);
  return update.some((byte) => byte !== 0) ? update : undefined;
}

export interface PresenceEntry {
  readonly clientId: number;
  readonly present: boolean;
}

export function readPresence(frame: Uint8Array): readonly PresenceEntry[] {
  const header = readFrameHeader(frame);
  const size = header && readVarUint(frame, header.next);
  const count = size && readVarUint(frame, size[1]);
  if (!count) return [];
  const entries: PresenceEntry[] = [];
  let next = count[1];
  while (entries.length < count[0]) {
    const clientId = readVarUint(frame, next);
    const clock = clientId && readVarUint(frame, clientId[1]);
    const state = clock && readVarUint(frame, clock[1]);
    if (!state) return [];
    next = state[1] + state[0];
    entries.push({
      clientId: clientId[0],
      present: addressDecoder.decode(frame.subarray(state[1], next)) !== 'null',
    });
  }
  return entries;
}

export function addressDocument(address: string): string {
  const separator = address.indexOf('\0');
  return separator === -1 ? address : address.slice(0, separator);
}

export function authSubtype(bytes: Uint8Array, header: FrameHeader): number | undefined {
  return header.type === MESSAGE_AUTH ? readVarUint(bytes, header.next)?.[0] : undefined;
}

export function readToken(frame: Uint8Array, header: FrameHeader): string | undefined {
  const subtype = header.type === MESSAGE_AUTH ? readVarUint(frame, header.next) : undefined;
  return subtype?.[0] === AUTH_TOKEN
    ? addressDecoder.decode(readPayload(frame, subtype[1]))
    : undefined;
}

function encodeFrame(address: Uint8Array, head: readonly number[], payload?: Uint8Array) {
  const prefix: number[] = [];
  writeVarUint(prefix, address.byteLength);
  const middle = [...head];
  if (payload) writeVarUint(middle, payload.byteLength);
  const frame = new Uint8Array(
    prefix.length + address.byteLength + middle.length + (payload?.byteLength ?? 0),
  );
  frame.set(prefix, 0);
  frame.set(address, prefix.length);
  frame.set(middle, prefix.length + address.byteLength);
  if (payload) frame.set(payload, prefix.length + address.byteLength + middle.length);
  return frame;
}

export function encodePermissionDeniedFrame(address: Uint8Array | string, reason: string) {
  return encodeFrame(
    typeof address === 'string' ? addressEncoder.encode(address) : address,
    [MESSAGE_AUTH, AUTH_PERMISSION_DENIED],
    addressEncoder.encode(reason),
  );
}

export function encodeRejoinFrame(address: string): Uint8Array {
  return encodePermissionDeniedFrame(address, 'temporarily-unavailable');
}

export function encodeTokenRequestFrame(address: string): Uint8Array {
  return encodeFrame(addressEncoder.encode(address), [MESSAGE_AUTH, AUTH_TOKEN]);
}

export function encodeTokenFrame(address: string, token: string): Uint8Array {
  return encodeFrame(
    addressEncoder.encode(address),
    [MESSAGE_AUTH, AUTH_TOKEN],
    addressEncoder.encode(token),
  );
}

export function encodeSyncStep1Frame(
  address: Uint8Array | string,
  stateVector: Uint8Array,
): Uint8Array {
  return encodeFrame(
    typeof address === 'string' ? addressEncoder.encode(address) : address,
    [MESSAGE_SYNC, SYNC_STEP_1],
    stateVector,
  );
}

export function encodeUpdateFrame(address: Uint8Array | string, update: Uint8Array): Uint8Array {
  return encodeFrame(
    typeof address === 'string' ? addressEncoder.encode(address) : address,
    [MESSAGE_SYNC, SYNC_UPDATE],
    update,
  );
}
