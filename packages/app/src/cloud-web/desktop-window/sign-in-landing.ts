import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';
import { msSince } from '@/lib/time';
import type { CloudBrainIdentity } from './brain-route';

export type SignInLanding =
  | { readonly kind: 'stay' }
  | { readonly kind: 'where-a-new-window-opens' }
  | { readonly kind: 'workspace-setup' }
  | { readonly kind: 'cloud-brain'; readonly brain: CloudBrainIdentity };

export const NEW_ACCOUNT_WINDOW_MS = 30 * 60 * 1000;

export function isNewAccount(createdAt: string, now: number): boolean {
  const age = msSince(createdAt, now);
  return age !== null && Math.abs(age) <= NEW_ACCOUNT_WINDOW_MS;
}

export async function signInLanding(
  listedBrains: readonly LocalListedBrain[] | undefined,
  arrival: ThisMacArrival | undefined,
  atCloudAddress: boolean,
  newAccountWithoutWorkspace: () => Promise<boolean>,
): Promise<SignInLanding> {
  if (arrival?.kind === 'folder-needs-sign-in')
    return { kind: 'cloud-brain', brain: arrival.brain };
  if (atCloudAddress) return { kind: 'stay' };
  if (await newAccountWithoutWorkspace()) return { kind: 'workspace-setup' };
  return listedBrains?.length === 0 ? { kind: 'where-a-new-window-opens' } : { kind: 'stay' };
}
