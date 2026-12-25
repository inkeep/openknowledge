import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import {
  classifyPublicApiError,
  PAGE_LIMIT_MAX,
  paginate,
} from '@inkeep/openknowledge-core/public-api';
import { i18n } from '@lingui/core';
import { t } from '@lingui/core/macro';
import { type QueryClient, type QueryFunctionContext, queryOptions } from '@tanstack/react-query';
import type { ReadAgainSignals } from './clients/clients';
import { clients } from './clients/installed-clients';
import { queryClient } from './query-client';
import { DEVICE_ROOT } from './query-roots';
import { readAgain } from './read-again';

export type NamedLocalBrain = LocalListedBrain & { readonly unnamed?: true };

const THIS_COMPUTER_BRAINS_KEY = [DEVICE_ROOT, 'brains'] as const;

// precedent #project-scope-as-one-unit app-wide: the clients whose signals already make this page read the list again, one subscription for every reader.
let signalsReadingTheList: ReadAgainSignals | null = null;

function readTheListAgainOnSignals(client: QueryClient): void {
  const { signals } = clients();
  if (signalsReadingTheList === signals) return;
  signalsReadingTheList = signals;
  signals.subscribe((signal) => {
    if (signal === 'brains' || signal === 'resync')
      void readAgain(client, { queryKey: THIS_COMPUTER_BRAINS_KEY });
  });
}

// precedent #project-scope-as-one-unit app-wide: the one list this page holds follows the page's language while the app names a brain in it.
let stopFollowingTheLanguage: (() => void) | undefined;

// precedent #project-scope-as-one-unit app-wide: a brain without a name keeps its number for the page's life, so deleting one never passes its number to another.
const numbersOfNameless = new Map<string, number>();

export function resetNamelessNumbersForTests(): void {
  numbersOfNameless.clear();
}

function isNameless(id: string, name: string): boolean {
  return name === id || name.trim() === '';
}

function nameTheNameless(
  brains: readonly LocalListedBrain[],
  client: QueryClient,
): readonly NamedLocalBrain[] {
  stopFollowingTheLanguage?.();
  const nameless = brains.filter(({ id, name }) => isNameless(id, name));
  if (nameless.length === 0) return brains;
  stopFollowingTheLanguage = i18n.on(
    'change',
    () => void readAgain(client, { queryKey: THIS_COMPUTER_BRAINS_KEY }),
  );
  for (const { id } of nameless)
    if (!numbersOfNameless.has(id)) numbersOfNameless.set(id, numbersOfNameless.size + 1);
  return brains.map((brain) => {
    const number = nameless.includes(brain) ? numbersOfNameless.get(brain.id) : undefined;
    if (number === undefined) return brain;
    return {
      ...brain,
      name: numbersOfNameless.size === 1 ? t`Unnamed brain` : t`Brain ${number} (unnamed)`,
      unnamed: true,
    };
  });
}

async function listThisComputersBrains({
  client,
  signal,
}: QueryFunctionContext): Promise<readonly NamedLocalBrain[]> {
  readTheListAgainOnSignals(client);
  const { thisComputer } = clients();
  if (thisComputer === null) throw new Error('This page has no computer to list brains from.');
  const { api } = thisComputer;
  const brains: LocalListedBrain[] = [];
  let answered = false;
  const pages = paginate(
    async (input) => {
      const page = await api.brains.list(input, { signal });
      answered = true;
      return page;
    },
    { limit: PAGE_LIMIT_MAX },
  );
  try {
    for await (const brain of pages) brains.push(brain);
  } catch (error) {
    if (!answered || signal.aborted || !noAnswerFromThisComputer(error)) throw error;
    throw new Error('This computer answered part of its list of brains, then stopped answering.', {
      cause: error,
    });
  }
  return nameTheNameless(brains, client);
}

export function listedLocalBrains(): readonly LocalListedBrain[] | undefined {
  return queryClient.getQueryData(thisComputerBrainsReadOptions().queryKey);
}

export function listedLocalBrain(brainId: string): LocalListedBrain | null {
  return listedLocalBrains()?.find((brain) => brain.id === brainId) ?? null;
}

export function shownLocalBrainName({
  brainId,
  name,
}: {
  readonly brainId: string;
  readonly name: string;
}): string {
  return isNameless(brainId, name) ? (listedLocalBrain(brainId)?.name ?? t`Unnamed brain`) : name;
}

export function thisComputerBrainsReadOptions() {
  return queryOptions({
    queryKey: THIS_COMPUTER_BRAINS_KEY,
    queryFn: listThisComputersBrains,
    retry: false,
    refetchOnWindowFocus: 'always',
    gcTime: Number.POSITIVE_INFINITY,
  });
}

export function noAnswerFromThisComputer(error: unknown): boolean {
  const { source, kind } = classifyPublicApiError(error);
  const neverSent = source === 'client' && kind === 'internal';
  const connectionFailed = source === 'transport' && kind === 'network';
  return neverSent || connectionFailed;
}
