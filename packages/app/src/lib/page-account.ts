import { useSyncExternalStore } from 'react';
import {
  accountChangeNoted,
  boundAccountId,
  PAGE_ACCOUNT_START,
  type PageAccountEvent,
  type PageAccountSession,
  type PageAccountState,
  transitionPageAccount,
  withoutAccountChange,
} from './page-account-state';

// precedent #project-scope-as-one-unit app-wide: the page's account and its session, which outlive every project and end only with a reload.
let current: PageAccountState = PAGE_ACCOUNT_START;
const listeners = new Set<() => void>();

function replace(next: PageAccountState): boolean {
  if (next === current) return false;
  current = next;
  for (const listener of listeners) listener();
  return true;
}

function dispatch(event: PageAccountEvent): boolean {
  return replace(transitionPageAccount(current, event));
}

function replaceSession(session: PageAccountSession): void {
  if (session !== current.session) replace({ ...current, session });
}

export function bindPageAccount(accountId: string): boolean {
  dispatch({ kind: 'account-answered', accountId });
  return boundAccountId(current.session) === accountId;
}

export function resetPageAccountForTests(): void {
  replace(PAGE_ACCOUNT_START);
}

export function pageAccountId(): string | null {
  return boundAccountId(current.session);
}

export function usePageAccountId(): string | null {
  return useSyncExternalStore(subscribeAccountSession, pageAccountId, pageAccountId);
}

export function activePageAccountId(): string | null {
  return current.session.kind === 'bound' && current.signOut.kind === 'idle'
    ? current.session.accountId
    : null;
}

export function useActivePageAccountId(): string | null {
  return useSyncExternalStore(subscribeAccountSession, activePageAccountId, activePageAccountId);
}

export function notePageAccountChanged(): void {
  dispatch({ kind: 'another-account-answered' });
}

export function takeBackPageAccountChange(): boolean {
  return dispatch({ kind: 'change-taken-back' });
}

export function endPageAccountChange(): void {
  replaceSession(withoutAccountChange(current.session));
}

export function pageAccountChangeNoted(): boolean {
  return accountChangeNoted(current.session);
}

export function endPageAccountSession(): boolean {
  return dispatch({ kind: 'session-ended' });
}

export function subscribeAccountSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function hasAccountSessionEnded(): boolean {
  return current.session.kind === 'ended';
}

export function useAccountSessionEnded(): boolean {
  return useSyncExternalStore(
    subscribeAccountSession,
    hasAccountSessionEnded,
    hasAccountSessionEnded,
  );
}

export function pageAccountGone(): boolean {
  return hasAccountSessionEnded() || pageAccountChangeNoted();
}

export function usePageAccountGone(): boolean {
  return useSyncExternalStore(subscribeAccountSession, pageAccountGone, pageAccountGone);
}

export function pageAccountSigningOut(): boolean {
  return current.signOut.kind === 'signing-out';
}

export function pageAccountOutOfReach(): boolean {
  return pageAccountGone() || pageAccountSigningOut();
}

export function beginPageAccountSignOut(): boolean {
  return dispatch({ kind: 'sign-out-began' });
}

export function cancelPageAccountSignOut(): boolean {
  return dispatch({ kind: 'sign-out-cancelled' });
}
