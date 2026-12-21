import { type BigIntStats, constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { ASSET_CLASS_PROBE_BYTES } from '@inkeep/openknowledge-core/asset-type';

const O_NOFOLLOW_ANY = 0x20000000;
const NO_FOLLOW = process.platform === 'darwin' ? O_NOFOLLOW_ANY : (constants.O_NOFOLLOW ?? 0);
export const UPLOAD_READ_FLAGS = constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0);

export async function readHead(
  handle: FileHandle,
  length = ASSET_CLASS_PROBE_BYTES,
): Promise<Uint8Array> {
  const head = new Uint8Array(length);
  const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
  return head.subarray(0, bytesRead);
}

export function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export async function unchangedSince(handle: FileHandle, admitted: BigIntStats): Promise<boolean> {
  const now = await handle.stat({ bigint: true });
  return (
    now.size === admitted.size &&
    now.mtimeNs === admitted.mtimeNs &&
    now.ctimeNs === admitted.ctimeNs
  );
}

export async function readWhole(handle: FileHandle, size: number): Promise<Buffer | undefined> {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size; ) {
    const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
    if (bytesRead === 0) return undefined;
    offset += bytesRead;
  }
  const { bytesRead } = await handle.read(new Uint8Array(1), 0, 1, size);
  return bytesRead === 0 ? bytes : undefined;
}
