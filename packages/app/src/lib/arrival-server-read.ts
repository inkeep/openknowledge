import type { CloudAccountRef } from '@inkeep/openknowledge-core/names';
import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import type { CloudBrainRef } from './data/clients/clients';

const ARRIVAL_ANSWER_USABLE_MS = 5_000;

interface ArrivalServerRead {
  readonly account: CloudAccountRef;
  readonly brain: string;
  readonly controller: AbortController;
  readonly answer: Promise<BrainServer>;
  settled: { readonly at: number; readonly failed: boolean } | null;
}

// precedent #project-scope-as-one-unit app-wide: the server read of the brain this window is about to open, started before the switch into it and taken once by that brain's first configuration read.
let arriving: ArrivalServerRead | null = null;

export function startArrivalServerRead(
  account: CloudAccountRef,
  brain: string,
  read: (signal: AbortSignal) => Promise<BrainServer>,
): void {
  arriving?.controller.abort();
  const controller = new AbortController();
  const started: ArrivalServerRead = {
    account,
    brain,
    controller,
    answer: read(controller.signal),
    settled: null,
  };
  const settle = (failed: boolean) => () => {
    started.settled = { at: Date.now(), failed };
  };
  started.answer.then(settle(false), settle(true));
  arriving = started;
}

function usable({ settled }: ArrivalServerRead): boolean {
  return (
    settled === null || (!settled.failed && Date.now() - settled.at < ARRIVAL_ANSWER_USABLE_MS)
  );
}

export async function takeArrivalServer(
  { account, brainId }: CloudBrainRef,
  brainPath: string | null,
  signal: AbortSignal | undefined,
): Promise<BrainServer | null> {
  const read = arriving;
  if (
    read === null ||
    read.account.server !== account.server ||
    read.account.accountId !== account.accountId ||
    (read.brain !== brainId && read.brain !== brainPath)
  )
    return null;
  arriving = null;
  if (!usable(read)) return null;
  signal?.throwIfAborted();
  const abort = () => read.controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await read.answer;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
