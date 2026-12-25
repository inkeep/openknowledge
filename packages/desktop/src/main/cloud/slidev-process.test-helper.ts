import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SlidevDeckCheck, SlidevProcess } from '../slidev-server.ts';

export function liveProcess(
  checks: Pick<SlidevProcess, 'onDeckCheck' | 'checkDeck'>,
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
  const listeners = new Set<(check: SlidevDeckCheck) => void>();
  return liveProcess({
    onDeckCheck(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    checkDeck() {
      const content = readFileSync(entry(), 'utf8');
      const digest = createHash('sha256').update(content, 'utf8').digest('hex');
      const sourceIndex = refusedSourceIndex(content);
      const check: SlidevDeckCheck =
        sourceIndex === undefined
          ? { digest, admitted: true }
          : { digest, admitted: false, sourceIndex };
      queueMicrotask(() => {
        for (const notify of listeners) notify(check);
      });
    },
  });
}

export const silentDeckChecks: Pick<SlidevProcess, 'onDeckCheck' | 'checkDeck'> = {
  onDeckCheck: () => () => undefined,
  checkDeck: () => undefined,
};
