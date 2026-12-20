import { useSyncExternalStore } from 'react';
import { createHostCount } from '@/lib/host-count';

// precedent #project-scope-as-one-unit app-wide: counts pages that offer the app's required update themselves, so its banner and toasts do not repeat the offer.
const offers = createHostCount<null>();

export function hostPageUpdateOffer(): () => void {
  return offers.host(null);
}

export function pageOffersUpdate(): boolean {
  return offers.hosted(null);
}

export function usePageOffersUpdate(): boolean {
  return useSyncExternalStore(offers.subscribe, pageOffersUpdate, pageOffersUpdate);
}
