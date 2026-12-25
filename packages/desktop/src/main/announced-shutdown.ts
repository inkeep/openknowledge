import { OS_SHUTDOWN_MARKER_TTL_MS } from './crash-detection.ts';

export function followAnnouncedShutdown(
  monitor: { on(event: 'shutdown', listener: () => void): unknown },
  follow: { readonly announced: () => void; readonly outlived: () => void },
): void {
  let waiting: ReturnType<typeof setTimeout> | undefined;
  monitor.on('shutdown', () => {
    follow.announced();
    clearTimeout(waiting);
    waiting = setTimeout(follow.outlived, OS_SHUTDOWN_MARKER_TTL_MS);
  });
}
