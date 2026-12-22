import { createHash } from 'node:crypto';
import { open, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CLOUD_CONVERT_WAITING_CAUSES } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ImportedDocumentSeed } from '@inkeep/openknowledge-daemon';
import type { CloudConversionExport } from '@inkeep/openknowledge-local-brain';
import { z } from 'zod';
import { readCompressed, writeCompressed } from '../shared/convert-files.ts';

const Hold = z.enum(CLOUD_CONVERT_WAITING_CAUSES);
const SeedIndex = z.object({
  count: z.int().nonnegative(),
  stranded: z.array(z.object({ relPath: z.string(), hold: Hold })),
  links: z.array(z.object({ relPath: z.string(), target: z.string() })),
});
const Chunk = z.object({
  index: z.int().positive(),
  size: z.int().nonnegative(),
  sha256: z.string(),
});
const Document = z.object({
  relPath: z.string(),
  documentPath: z.string(),
  replicaUpdate: Chunk,
  baseBytes: Chunk,
  hold: Hold.optional(),
  deletedOnDisk: z.boolean().optional(),
});

type SeedChunk = z.infer<typeof Chunk>;
export type StagedFolder = CloudConversionExport<string, SeedChunk>;

function chunkPath(directory: string, index: number) {
  return join(directory, `seed-${String(index).padStart(6, '0')}`);
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function seedWriter(directory: string) {
  let index = 0;
  return async (bytes: Uint8Array): Promise<SeedChunk> => {
    const chunk = { index: ++index, size: bytes.byteLength, sha256: digest(bytes) };
    await writeCompressed(chunkPath(directory, chunk.index), bytes);
    return chunk;
  };
}

export async function writeSeed(directory: string, folder: StagedFolder) {
  const { seeds, stranded, links } = folder;
  function* documents() {
    for (const seed of seeds) {
      const record = JSON.stringify(seed)
        .replaceAll('\u2028', '\\u2028')
        .replaceAll('\u2029', '\\u2029');
      yield `${record}\n`;
    }
  }
  const index = join(directory, 'seed.json');
  await writeFile(join(directory, 'seed-pages.jsonl'), documents(), { mode: 0o600 });
  await writeFile(index, JSON.stringify({ count: seeds.length, stranded, links }), { mode: 0o600 });
  return index;
}

export async function readSeed(index: string, onProgress?: (done: number, total: number) => void) {
  const directory = dirname(index);
  const { count, stranded, links } = SeedIndex.parse(JSON.parse(await readFile(index, 'utf8')));
  const held: string[] = [];
  async function read(chunk: SeedChunk) {
    const bytes = await readCompressed(chunkPath(directory, chunk.index), Math.max(1, chunk.size));
    if (digest(bytes) !== chunk.sha256)
      throw new Error('The folder snapshot changed during the move');
    return bytes;
  }
  async function* documents(): AsyncGenerator<ImportedDocumentSeed> {
    await using pages = await open(join(directory, 'seed-pages.jsonl'), 'r');
    let seen = 0;
    for await (const line of pages.readLines()) {
      const { relPath, documentPath, hold, deletedOnDisk, baseBytes, replicaUpdate } =
        Document.parse(JSON.parse(line));
      if (hold !== undefined) held.push(relPath);
      seen++;
      yield {
        relPath,
        documentPath,
        replicaUpdate: await read(replicaUpdate),
        baseBytes: await read(baseBytes),
        ...(hold === undefined ? {} : { hold }),
        ...(deletedOnDisk === true ? { deletedOnDisk: true } : {}),
      };
      onProgress?.(seen, count);
    }
    if (seen !== count) throw new Error('The folder snapshot is incomplete');
  }
  return { documents: documents(), held, stranded, links };
}
