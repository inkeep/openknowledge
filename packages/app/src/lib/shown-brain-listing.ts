import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { useQuery } from '@tanstack/react-query';
import { getShownBrain, type ShownBrain, useShownBrain } from './brain-scope';
import { queryClient } from './data/query-client';
import { listedLocalBrain, thisComputerBrainsReadOptions } from './data/this-computer-brains';

function useShownLocalBrainListing(load = false): LocalListedBrain | undefined {
  const shown = useShownBrain();
  const brainId = shown?.kind === 'local' ? shown.brain.brainId : null;
  return useQuery(
    {
      ...thisComputerBrainsReadOptions(),
      enabled: load && brainId !== null,
      select: (brains) => brains.find((brain) => brain.id === brainId),
    },
    queryClient,
  ).data;
}

export function useListedLocalBrains(load: boolean): readonly LocalListedBrain[] | undefined {
  return useQuery({ ...thisComputerBrainsReadOptions(), enabled: load }, queryClient).data;
}

export function useShownBrainName(): string | null {
  const shown = useShownBrain();
  const listed = useShownLocalBrainListing();
  return shown?.kind === 'cloud' ? shown.name : (listed?.name ?? null);
}

export function useShownLocalBrainFolder({ load = false } = {}): string | null {
  return useShownLocalBrainListing(load)?.folder ?? null;
}

export function shownLocalBrainFolder(): string | null {
  const shown = getShownBrain();
  return shown?.kind === 'local' ? (listedLocalBrain(shown.brain.brainId)?.folder ?? null) : null;
}

export function brainNameOf(brain: ShownBrain | null): string | null {
  if (brain?.kind === 'cloud') return brain.name;
  return brain?.kind === 'local' ? (listedLocalBrain(brain.brain.brainId)?.name ?? null) : null;
}
