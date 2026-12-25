import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { readFailureText } from '@/lib/brain-call-failure';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import { useBrainReadScope } from '@/lib/data/brain-read-scope';
import { heldReadFailure, queryClient } from '@/lib/data/query-client';
import {
  brainSkillsReadOptions,
  globalSkillsReadOptions,
  skillListsGeneration,
  whenSkillsListShows,
} from '@/lib/data/skill-lists';
import { machineSkillsHidden } from '@/lib/device-skills';
import {
  applyOptimisticSkillMoves,
  optimisticSkillMoves,
  subscribeToSkillsChanged,
} from '@/lib/documents-events';
import { subscribeRuntimeProfile } from '@/lib/runtime-profile';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';

export {
  isSkillsListCurrent,
  whenSkillListsCatchUp,
  whenSkillsListShows,
} from '@/lib/data/skill-lists';

export type AsyncState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; message: string };

export function whenSkillsListContains(
  scope: SkillsListEntry['scope'],
  name: string,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<void> {
  return whenSkillsListShows(
    (skills) => skills.some((s) => s.scope === scope && s.name === name),
    timeoutMs,
    signal,
  );
}

export function useSkills({ enabled = true }: { enabled?: boolean } = {}): AsyncState<
  readonly SkillsListEntry[]
> & {
  generation: number;
  machineError: string | null;
  machinePending: boolean;
  machineUnread: boolean;
  refresh: () => void;
} {
  const scope = useBrainReadScope();
  const globalHidden = useSyncExternalStore(
    subscribeRuntimeProfile,
    machineSkillsHidden,
    machineSkillsHidden,
  );
  const moving = useSyncExternalStore(
    subscribeToSkillsChanged,
    optimisticSkillMoves,
    optimisticSkillMoves,
  );
  const readsBrain = enabled && scope.brainId !== null;
  const readsGlobal = enabled && !globalHidden;
  const brainRead = brainSkillsReadOptions(scope);
  const globalRead = globalSkillsReadOptions();
  const brain = useQuery({ ...brainRead, enabled: readsBrain }, queryClient);
  const global = useQuery({ ...globalRead, enabled: readsGlobal }, queryClient);
  const globalList = globalHidden ? undefined : global.data;
  const brainFailure = heldReadFailure(brain, brainRead.queryKey);
  const globalFailure = globalHidden ? undefined : heldReadFailure(global, globalRead.queryKey);
  const failure =
    brainFailure !== undefined && (brain.data === undefined || isCloudNetworkError(brainFailure))
      ? readFailureText(brainFailure)
      : null;
  const refresh = () => {
    if (readsBrain) void brain.refetch({ cancelRefetch: false });
    if (readsGlobal) void global.refetch({ cancelRefetch: false });
  };
  useCloudOfflineRetry(failure === null ? null : brainFailure, refresh);

  const state: AsyncState<readonly SkillsListEntry[]> =
    failure !== null
      ? { status: 'error', message: failure }
      : brain.data === undefined
        ? { status: enabled ? 'loading' : 'idle' }
        : {
            status: 'ready',
            data: applyOptimisticSkillMoves(
              globalList === undefined
                ? brain.data.skills
                : [...brain.data.skills, ...globalList.skills],
              moving,
            ),
          };
  return {
    ...state,
    generation: skillListsGeneration(brain.data, globalList),
    machineError: globalFailure === undefined ? null : readFailureText(globalFailure),
    machinePending: !globalHidden && globalFailure === undefined && global.isStale,
    machineUnread: !globalHidden && globalFailure === undefined && global.data === undefined,
    refresh,
  };
}
