import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { orderByRecent } from '@/lib/cloud-brain-catalog';
import {
  noAnswerFromThisComputer,
  thisComputerBrainsReadOptions,
} from '@/lib/data/this-computer-brains';
import type { BrainsReadFailed } from './this-mac-home-inputs';

export interface ListedBrain {
  readonly brain: LocalListedBrain;
  readonly name: string;
  readonly lastOpenedAt: string | null;
}

export function listedByRecent(brains: readonly LocalListedBrain[]): ListedBrain[] {
  return orderByRecent(
    brains.map((brain) => ({
      brain,
      name: brain.name,
      lastOpenedAt: brain.lastOpenedAt,
    })),
  );
}

export interface ThisComputerBrainsShown {
  readonly brains: readonly LocalListedBrain[] | BrainsReadFailed | null;
  readonly refreshing: boolean;
}

function readFailed(read: { readonly isError: boolean; readonly error: unknown }): boolean {
  return read.isError && !noAnswerFromThisComputer(read.error);
}

export function useThisComputerBrains(): ThisComputerBrainsShown {
  const list = useQuery(thisComputerBrainsReadOptions());
  const failed = readFailed(list);
  const [failedLastRead, setFailedLastRead] = useState(failed);
  if (!list.isFetching && failedLastRead !== failed) setFailedLastRead(failed);
  return {
    brains:
      list.data ??
      (failed || (failedLastRead && list.isFetching)
        ? {
            tryAgain: async () => {
              const read = await list.refetch();
              const failedSincePress = read.errorUpdateCount > list.errorUpdateCount;
              return { isError: failedSincePress && readFailed(read) };
            },
          }
        : null),
    refreshing: list.data !== undefined && list.isFetching,
  };
}
