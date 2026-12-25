import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core/handoff';
import { noop, queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { isCloudHost } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import {
  type InstalledApps,
  installedAppsAfter,
  probeViaElectron,
  probeViaLocalApi,
  type SchemeStates,
  schemeStatesToTargetStates,
} from '@/lib/handoff/install-detect';
import { localServerOrigin } from '@/lib/local-api-client';
import '@/lib/desktop-bridge-types';

type AppCheck = () => Promise<SchemeStates>;

function thisHostsAppCheck(): AppCheck | null {
  const bridge = window.okDesktop;
  if (bridge)
    return () =>
      probeViaElectron({ detectProtocol: (scheme) => bridge.shell.detectProtocol(scheme) });
  return isCloudHost() || localServerOrigin() === undefined ? null : () => probeViaLocalApi();
}

const INSTALLED_APPS_KEY = [DEVICE_ROOT, 'installed-apps'] as const;
const INSTALLED_APPS_FRESH_MS = 10_000;

function installedAppsReadOptions(check: AppCheck | null) {
  return queryOptions<InstalledApps, Error, InstalledApps, typeof INSTALLED_APPS_KEY>({
    queryKey: INSTALLED_APPS_KEY,
    queryFn:
      check === null
        ? skipToken
        : async ({ client }) =>
            installedAppsAfter(
              client.getQueryData<InstalledApps>(INSTALLED_APPS_KEY),
              await check(),
            ),
    staleTime: ({ state }) => (state.data?.complete === true ? INSTALLED_APPS_FRESH_MS : 0),
  });
}

interface UseInstalledAgentsResult {
  states: Record<HandoffTarget, InstallState>;
  detects: boolean;
  refresh: () => Promise<void>;
}

export function useInstalledAgents(): UseInstalledAgentsResult {
  const [check] = useState(() => thisHostsAppCheck());
  const options = installedAppsReadOptions(check);
  const { data } = useQuery(options, queryClient);
  return {
    states: schemeStatesToTargetStates(data?.states ?? {}),
    detects: check !== null,
    refresh: async () => {
      if (check !== null) await queryClient.query(options).catch(noop);
    },
  };
}
