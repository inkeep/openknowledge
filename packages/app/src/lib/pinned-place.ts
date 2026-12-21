import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { createContext, use } from 'react';
import type { Brain } from './brain-paths';
import type { ShownBrain } from './brain-scope';

export interface PinnedPlace {
  readonly live: boolean;
  readonly shown: ShownBrain | null;
  readonly view: WindowView | null;
  readonly brain: Brain | null;
}

export const PinnedPlaceContext = createContext<PinnedPlace | null>(null);

export function usePinnedPlace(): PinnedPlace | null {
  const pinned = use(PinnedPlaceContext);
  return pinned === null || pinned.live ? null : pinned;
}

export function usePlaceIsLive(): boolean {
  return use(PinnedPlaceContext)?.live ?? true;
}
