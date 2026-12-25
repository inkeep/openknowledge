import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { shellQueries, signedInSessionQueryOptions, skippedAccountQuery } from '../shell-data';
import { landingBridge } from './window-bridge';

export function useRecentBrainNames(): void {
  const session = useQuery(signedInSessionQueryOptions()).data;
  const account = session?.status === 'signed-in' ? session.account : null;
  const server = account?.server;
  const listed = useQuery(
    account === null
      ? skippedAccountQuery
      : { ...shellQueries(account.accountId).discoveredBrains(), enabled: false },
  ).data;
  const passedOn = useRef<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    if (server === undefined || listed === undefined) return;
    const before = passedOn.current;
    passedOn.current = new Map(listed.items.map(({ id, name }) => [id, name]));
    const brains = listed.items.flatMap(({ id, name }) => {
      const brainId = parseCloudBrainId(id);
      return brainId === undefined || before.get(id) === name
        ? []
        : [{ brain: { host: 'cloud' as const, server, brainId }, name }];
    });
    if (brains.length === 0) return;
    landingBridge()
      .nameRecents({ brains })
      .catch((error: unknown) => {
        console.warn('[desktop-window] main did not take the brain names', error);
      });
  }, [server, listed]);
}
