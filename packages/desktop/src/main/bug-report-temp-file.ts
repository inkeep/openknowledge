import { rm, writeFile } from 'node:fs/promises';

export async function writeWholeTempFile(path: string, data: string | Uint8Array): Promise<void> {
  try {
    await writeFile(path, data, { mode: 0o600 });
  } catch (err) {
    await rm(path, { force: true }).catch(() => undefined);
    throw err;
  }
}
