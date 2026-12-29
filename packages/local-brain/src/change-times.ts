import { statfs } from 'node:fs/promises';
import type { ImportedFile, RootIdentity } from './inventory.ts';

const MACOS_DISK_MAJOR = 1n;
const BTRFS = 0x9123683e;
const COARSE_TIME_NS = 10_000_000n;

function linuxMajor(device: bigint): bigint {
  return ((device >> 8n) & 0xfffn) | ((device >> 32n) & ~0xfffn);
}

export async function diskKeepsChangeTimes(
  { path, device }: Pick<RootIdentity, 'path' | 'device'>,
  platform: NodeJS.Platform = process.platform,
  filesystemOf = async (folder: string) => (await statfs(folder)).type,
): Promise<boolean> {
  switch (platform) {
    case 'darwin':
      return BigInt(device) >> 24n === MACOS_DISK_MAJOR;
    case 'linux':
      return (
        linuxMajor(BigInt(device)) !== 0n ||
        (await filesystemOf(path).catch(() => undefined)) === BTRFS
      );
    default:
      return false;
  }
}

export function keepsFineTimes({ changedNs }: Pick<ImportedFile, 'changedNs'>): boolean {
  return BigInt(changedNs) % COARSE_TIME_NS !== 0n;
}
