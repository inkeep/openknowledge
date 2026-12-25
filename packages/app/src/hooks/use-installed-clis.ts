import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';

type InstalledClis = Partial<Record<TerminalCli, boolean>>;
type CliCheck = () => Promise<InstalledClis>;

interface CliAnswer {
  readonly installed: InstalledClis;
  readonly lastKnown: InstalledClis;
}

interface CliProbe {
  readonly installedClis: InstalledClis;
  readonly lastKnownClis: InstalledClis;
  readonly confirmed: boolean;
  readonly answered: boolean;
  readonly pending: boolean;
}

function thisHostsCliCheck(): CliCheck | null {
  const terminal = window.okDesktop?.terminal;
  return typeof terminal?.cliInstalledMap === 'function' ? () => terminal.cliInstalledMap() : null;
}

const INSTALLED_CLIS_KEY = [DEVICE_ROOT, 'installed-clis'] as const;

function installedClisReadOptions(check: CliCheck | null) {
  return queryOptions<CliAnswer, Error, CliAnswer, typeof INSTALLED_CLIS_KEY>({
    queryKey: INSTALLED_CLIS_KEY,
    queryFn:
      check === null
        ? skipToken
        : async ({ client }) => {
            const installed = await check();
            const known = client.getQueryData<CliAnswer>(INSTALLED_CLIS_KEY)?.lastKnown;
            return { installed, lastKnown: { ...known, ...installed } };
          },
    refetchOnWindowFocus: 'always',
    meta: { diagnostic: 'installed-clis' },
  });
}

export function useInstalledCliProbe(): CliProbe {
  const [check] = useState(() => thisHostsCliCheck());
  const { data, isSuccess, isFetching } = useQuery(installedClisReadOptions(check), queryClient);
  return {
    installedClis: data?.installed ?? {},
    lastKnownClis: data?.lastKnown ?? {},
    confirmed: isSuccess,
    answered: data !== undefined,
    pending: isFetching,
  };
}

export function useInstalledClis(): InstalledClis {
  return useInstalledCliProbe().installedClis;
}
