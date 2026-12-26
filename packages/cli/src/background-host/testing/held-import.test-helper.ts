import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const IMPORT_BATCH = 32;

function note(folder: string, index: number) {
  return join(folder, `note-${String(index).padStart(2, '0')}.md`);
}

export function writeImportNotes(folder: string, count: number) {
  for (let index = 0; index < count; index++)
    writeFileSync(note(folder, index), `# Note ${index}\n\nA line of note ${index}.\n`);
}

function gatePath(file: string) {
  return join(dirname(dirname(file)), `import-${basename(file)}`);
}

export function withImportHolds(
  env: NodeJS.ProcessEnv,
  ...holds: ReturnType<typeof holdImport>[]
): NodeJS.ProcessEnv {
  return {
    ...env,
    NODE_OPTIONS: [env.NODE_OPTIONS, ...holds.map((hold) => hold.preload)]
      .filter(Boolean)
      .join(' '),
  };
}

export function holdImport(folder: string, after = IMPORT_BATCH) {
  const file = note(folder, after);
  const gate = gatePath(file);
  const url = new URL(import.meta.url);
  url.searchParams.set('holdNote', file);
  const release = () => writeFileSync(`${gate}.release`, '');
  return {
    preload: `--import=${url.href}`,
    held: () => existsSync(gate),
    attempt() {
      const path = readFileSync(gate, 'utf8');
      return { path, id: readFileSync(path, 'utf8') };
    },
    release,
    [Symbol.dispose]: release,
  };
}

const held = new URL(import.meta.url).searchParams.get('holdNote');
if (held !== null && process.argv[2] === 'start') {
  const gate = gatePath(held);
  fs.open = new Proxy(fs.open, {
    async apply(open, receiver, args: Parameters<typeof fs.open>) {
      if (args[0] === held && !existsSync(`${gate}.release`)) {
        const prefix = '--import-attempt-file=';
        const path = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
        writeFileSync(`${gate}.tmp`, path ?? '');
        renameSync(`${gate}.tmp`, gate);
        const signal = AbortSignal.timeout(120_000);
        while (!existsSync(`${gate}.release`)) await delay(10, undefined, { signal });
      }
      return Reflect.apply(open, receiver, args);
    },
  });
  syncBuiltinESMExports();
}
