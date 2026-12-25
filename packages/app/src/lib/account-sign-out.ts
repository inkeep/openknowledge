import {
  ACCOUNT_SIGN_OUT_CHANNEL,
  ACCOUNT_SIGN_OUT_MESSAGES,
} from '@inkeep/openknowledge-core/cloud-constants';

export const SIGN_OUT_REQUEST_TIMEOUT_MS = 10_000;

export type WaitUntilSignOutSettles = (
  withinMs: number,
) => Promise<{ readonly signedOut: boolean }>;

export function subscribeAccountSignOut(
  onSignOut: (waitUntilSettled: WaitUntilSignOutSettles) => void,
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(ACCOUNT_SIGN_OUT_CHANNEL);
  let stopped = false;
  let pending: {
    readonly settled: ReturnType<WaitUntilSignOutSettles>;
    readonly settle: () => void;
    signedOut: boolean;
  } | null = null;
  const closeWhenIdle = () => {
    if (!stopped || pending !== null) return;
    channel.onmessage = null;
    channel.close();
  };
  const waitUntilSettled: WaitUntilSignOutSettles = (withinMs) => {
    if (pending !== null) return pending.settled;
    const { promise, resolve } = Promise.withResolvers<{ readonly signedOut: boolean }>();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(timeout);
      const signedOut = pending?.signedOut === true;
      pending = null;
      resolve({ signedOut });
      closeWhenIdle();
    };
    timeout = setTimeout(settle, withinMs);
    pending = { settled: promise, settle, signedOut: false };
    return promise;
  };
  channel.onmessage = (event: MessageEvent<unknown>) => {
    const { began, succeeded, settled } = ACCOUNT_SIGN_OUT_MESSAGES;
    if (event.data === settled) pending?.settle();
    else if (event.data === succeeded && pending !== null) pending.signedOut = true;
    else if (!stopped && event.data === began) onSignOut(waitUntilSettled);
  };
  return () => {
    stopped = true;
    closeWhenIdle();
  };
}
