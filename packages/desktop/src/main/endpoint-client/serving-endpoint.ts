import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import type { MainEndpointSource } from './account-read.ts';

const SERVE_WAIT_MS = 3 * 60_000;

export interface EndpointServing {
  readonly mainEndpoint: MainEndpointSource;
  statusForWindows(): BackgroundHostStatus;
  onStatusForWindows(listener: (status: BackgroundHostStatus) => void): () => void;
}

export async function whenEndpointServes(source: EndpointServing): Promise<void> {
  const { mainEndpoint } = source;
  const serves = Promise.withResolvers<void>();
  const giveUp = () =>
    serves.reject(
      new Error(`The background process does not serve this app: ${source.statusForWindows()}.`),
    );
  const look = () => {
    if (mainEndpoint.current() !== null) serves.resolve();
    else if (source.statusForWindows() === 'newer-host') giveUp();
  };
  const stops = [mainEndpoint.subscribe(look), source.onStatusForWindows(look)];
  const limit = setTimeout(giveUp, SERVE_WAIT_MS);
  look();
  try {
    await serves.promise;
  } finally {
    clearTimeout(limit);
    for (const stop of stops) stop();
  }
}
