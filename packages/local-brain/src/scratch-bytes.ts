import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export function packScratchBytes(data: string | Uint8Array): Uint8Array {
  return zstdCompressSync(data, { params: { [constants.ZSTD_c_compressionLevel]: 1 } });
}

export function unpackScratchBytes(packed: Uint8Array): Uint8Array {
  return zstdDecompressSync(packed);
}
