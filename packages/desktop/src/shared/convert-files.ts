import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { constants, zstdCompressSync, zstdDecompress } from 'node:zlib';
import { CLOUD_REQUEST_MAX_BYTES } from '@inkeep/openknowledge-core/cloud-constants';

const decompress = promisify(zstdDecompress);

export async function writeCompressed(path: string, data: string | Uint8Array) {
  const compressed = zstdCompressSync(data, {
    params: { [constants.ZSTD_c_compressionLevel]: 1 },
  });
  await writeFile(path, compressed, { mode: 0o600 });
}

export async function readCompressed(path: string, maxOutputLength: number) {
  const chunkSize = Math.min(128 * 1024, Math.max(constants.Z_DEFAULT_CHUNK, maxOutputLength));
  return decompress(await readFile(path), { maxOutputLength, chunkSize });
}

export async function readExportText(path: string): Promise<string> {
  if (!path.endsWith('.zst')) return readFile(path, 'utf8');
  return (await readCompressed(path, CLOUD_REQUEST_MAX_BYTES)).toString('utf8');
}
