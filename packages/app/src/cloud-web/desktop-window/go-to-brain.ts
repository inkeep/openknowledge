import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { BrainDestination } from '@inkeep/openknowledge-core/shell-bridge';
import { t } from '@lingui/core/macro';
import { heldLocalServerRelease } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  type NavigationOrder,
  openShellPage,
  switchToBrain,
  takePlaceInNavigationOrder,
} from '../brain-switch';
import type { ShellRouter } from '../router';
import { shellQueries } from '../shell-data';
import { cloudBrainPath } from '../this-computer-paths';
import { arrivalHash, cloudBrainSearch, finishArrival, prepareArrival } from './brain-arrival';
import { type CloudBrainIdentity, classifyCloudBrain, startShownBrainEntry } from './brain-route';
import { switchToLocalBrain } from './local-brain-navigation';

export interface BrainArrival {
  readonly focus: 'stay' | 'heading' | 'files';
  readonly destination?: BrainDestination;
  readonly hash?: string;
  readonly onAccepted?: () => void;
  readonly reopenAfterMove?: true;
}

function goToCloudBrainByIdentity(
  router: ShellRouter,
  brain: CloudBrainIdentity,
  { destination, hash }: Pick<BrainArrival, 'destination' | 'hash'>,
  order: NavigationOrder,
): Promise<void> {
  return openShellPage(
    router,
    {
      name: t`a brain`,
      arrivalPath: cloudBrainPath(brain.brainId),
      focus: 'heading',
      navigate: () =>
        router.navigate({
          to: '/cloud_brain/$brainId',
          params: { brainId: brain.brainId },
          search: cloudBrainSearch(brain, destination),
          hash: hash?.replace(/^#/, ''),
        }),
    },
    order.attempt(),
  );
}

export async function goToBrain(
  router: ShellRouter,
  brain: BrainIdentity,
  { focus, destination, hash: route, onAccepted, reopenAfterMove }: BrainArrival,
): Promise<void> {
  const hash = arrivalHash(brain, destination) ?? route;
  const at = hash === undefined ? { keepsShownPage: true } : { hash };
  const accepted = () => {
    finishArrival(brain, destination);
    onAccepted?.();
  };
  if (brain.host === 'device') {
    prepareArrival(brain, destination);
    await switchToLocalBrain(router, {
      brainId: brain.brainId,
      focus,
      ...at,
      onAccepted: accepted,
    });
    return;
  }
  const order = takePlaceInNavigationOrder(router);
  const arrival = await classifyCloudBrain(brain, { opens: true });
  if (reopenAfterMove) await heldLocalServerRelease();
  if (order.superseded()) return;
  if (arrival.kind !== 'shown') {
    await goToCloudBrainByIdentity(router, brain, { destination, hash: route }, order);
    return;
  }
  const shown = arrival.brain;
  prepareArrival(brain, destination);
  const entry = startShownBrainEntry(shown, hash);
  await switchToBrain(
    router,
    {
      workspace: shown.workspace,
      brain: shown.brain,
      brainId: brain.brainId,
      name: shown.name,
      refreshBrains: () =>
        queryClient.invalidateQueries({
          queryKey: shellQueries(shown.accountId).brains(shown.workspaceId).queryKey,
        }),
      focus,
      ...at,
      onAccepted: accepted,
    },
    order.attempt(),
  ).finally(() => entry?.dropUnlessEntered());
}
