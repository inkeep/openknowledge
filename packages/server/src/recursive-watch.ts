import { type WatchEventType, watch } from 'node:fs';

export interface RecursiveWatch {
  close(): Promise<void>;
}

export function watchRecursively(
  folder: string,
  onEvent: (eventType: WatchEventType, filename: string | null) => void,
  onError: (error: unknown) => void,
): RecursiveWatch {
  let closed = false;
  let terminal = false;
  const ended = Promise.withResolvers<void>();
  const watcher = watch(folder, { recursive: true, encoding: 'utf8' }, (eventType, filename) => {
    if (!closed) onEvent(eventType, filename);
  });
  watcher.once('close', () => {
    terminal = true;
    ended.resolve();
  });
  watcher.on('error', (error) => {
    terminal = true;
    ended.resolve();
    if (!closed) onError(error);
  });
  return {
    async close() {
      if (closed) return;
      closed = true;
      if (!terminal) watcher.close();
      await ended.promise;
    },
  };
}
