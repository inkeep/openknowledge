import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core/handoff';
import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { isCloudHost } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import {
  type InstalledApps,
  installedAppsAfter,
  type ListedInstallState,
  NO_ANSWER,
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

export async function checkInstalledAgents(): Promise<Record<HandoffTarget, InstallState>> {
  const check = thisHostsAppCheck();
  const checked =
    check === null
      ? undefined
      : await queryClient.query(installedAppsReadOptions(check)).catch(() => undefined);
  return schemeStatesToTargetStates(checked?.states ?? {});
}

interface UseInstalledAgentsResult {
  states: Record<HandoffTarget, ListedInstallState>;
  detects: boolean;
  complete: boolean;
  refresh: () => Promise<Record<HandoffTarget, InstallState> | null>;
}

export function useInstalledAgents(): UseInstalledAgentsResult {
  const [check] = useState(() => thisHostsAppCheck());
  const { data } = useQuery(installedAppsReadOptions(check), queryClient);
  const states = schemeStatesToTargetStates(
    data === undefined ? {} : { ...NO_ANSWER, ...data.lastAnswers },
  );
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return {
    states,
    detects: check !== null,
    complete: data?.complete === true,
    refresh: async () => {
      const checked = await checkInstalledAgents();
      return mounted.current ? checked : null;
    },
  };
}
