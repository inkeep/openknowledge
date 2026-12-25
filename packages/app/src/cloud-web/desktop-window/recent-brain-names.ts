import { brainKey, parseCloudBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { NameRecentsRequest } from '@inkeep/openknowledge-core/shell-bridge';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { shellQueries, signedInSessionQueryOptions, skippedAccountQuery } from '../shell-data';
import { landingBridge } from './window-bridge';

export function useRecentBrainNames(): void {
  const session = useQuery(signedInSessionQueryOptions()).data;
  const account = session?.status === 'signed-in' ? session.account : null;
  const server = account?.server;
  const cloud = useQuery(
    account === null
      ? skippedAccountQuery
      : { ...shellQueries(account.accountId).discoveredBrains(), enabled: false },
  ).data;
  const local = useQuery({ ...thisComputerBrainsReadOptions(), enabled: false }).data;
  const passedOn = useRef<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    const listed: NameRecentsRequest['brains'] = [];
    for (const { id, name, unnamed } of local ?? []) {
      const brainId = parseDeviceBrainId(id);
      if (brainId !== undefined && !unnamed)
        listed.push({ brain: { host: 'device', brainId }, name });
    }
    for (const { id, name } of cloud?.items ?? []) {
      const brainId = parseCloudBrainId(id);
      if (brainId !== undefined && server !== undefined)
        listed.push({ brain: { host: 'cloud', server, brainId }, name });
    }
    const before = passedOn.current;
    passedOn.current = new Map(listed.map(({ brain, name }) => [brainKey(brain), name]));
    const brains = listed.filter(({ brain, name }) => before.get(brainKey(brain)) !== name);
    if (brains.length === 0) return;
    landingBridge()
      .nameRecents({ brains })
      .catch((error: unknown) => {
        console.warn('[desktop-window] main did not take the brain names', error);
      });
  }, [server, cloud, local]);
}
