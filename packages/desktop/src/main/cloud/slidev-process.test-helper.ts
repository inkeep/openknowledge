import { createHash } from 'node:crypto';
import { statSync, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { SlidevDeckCheck, SlidevProcess } from '../slidev-server.ts';

export function liveProcess(
  checks: Pick<SlidevProcess, 'onDeckCheck'>,
): SlidevProcess & { exit(code: number | null): void } {
  let alive = true;
  const exits: ((code: number | null) => void)[] = [];
  const exit = (code: number | null) => {
    alive = false;
    for (const notify of exits.splice(0)) notify(code);
  };
  return {
    ...checks,
    exit,
    pid: undefined,
    isAlive: () => alive,
    onExit: (callback) => {
      exits.push(callback);
    },
    signal: async () => exit(null),
  };
}

export function compilingSlidevProcess(
  entry: () => string,
  refusedSourceIndex: (content: string) => number | undefined = () => undefined,
): SlidevProcess {
  const compiler = liveProcess({
    onDeckCheck(notify) {
      const deck = entry();
      const previous = statSync(deck, { bigint: true });
      let subscribed = true;
      let failure: unknown;
      let inspect = process.platform !== 'win32';
      const watcher = inspect
        ? undefined
        : watch(dirname(deck), (_event, name) => {
            if (name === null || name === basename(deck)) inspect = true;
          });
      const stop = () => {
        clearInterval(published);
        watcher?.close();
      };
      const fail = (error: unknown) => {
        if (!subscribed) return;
        failure = error;
        stop();
        compiler.exit(1);
      };
      watcher?.on('error', fail);
      const report = (content: string) => {
        if (!subscribed) return;
        const digest = createHash('sha256').update(content, 'utf8').digest('hex');
        const sourceIndex = refusedSourceIndex(content);
        const check: SlidevDeckCheck =
          sourceIndex === undefined
            ? { digest, admitted: true }
            : { digest, admitted: false, sourceIndex };
        notify(check);
      };
      const published = setInterval(() => {
        if (!inspect) return;
        try {
          const current = statSync(deck, { bigint: true });
          if (
            current.ino === previous.ino &&
            current.mtimeMs === previous.mtimeMs &&
            current.size === previous.size
          )
            return;
        } catch (error) {
          fail(error);
          return;
        }
        stop();
        void readFile(deck, 'utf8').then(report, fail);
      }, 10);
      return () => {
        if (!subscribed) return;
        subscribed = false;
        stop();
        if (failure !== undefined) throw failure;
      };
    },
  });
  return compiler;
}

export const silentDeckChecks: Pick<SlidevProcess, 'onDeckCheck'> = {
  onDeckCheck: () => () => undefined,
};
