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

// precedent #project-scope-as-one-unit app-wide: counts pages showing the answer to a check asked on them, so the update toasts do not repeat it.
const checkAnswers = createHostCount<null>();

export function hostPageCheckAnswer(): () => void {
  return checkAnswers.host(null);
}

export function pageShowsUpdate(): boolean {
  return pageOffersUpdate() || checkAnswers.hosted(null);
}

export function usePageShowsUpdate(): boolean {
  const offersUpdate = usePageOffersUpdate();
  const answersCheck = useSyncExternalStore(
    checkAnswers.subscribe,
    () => checkAnswers.hosted(null),
    () => checkAnswers.hosted(null),
  );
  return offersUpdate || answersCheck;
}

// precedent #project-scope-as-one-unit app-wide: counts the required-update notices on screen, a banner, the sync dot's toast or a failure that offers the update, so the update toasts leave the ready update to them.
const notices = createHostCount<null>();

export function hostRequiredUpdateNotice(): () => void {
  return notices.host(null);
}

export function requiredUpdateNoticeShown(): boolean {
  return notices.hosted(null);
}

export function useRequiredUpdateNoticeShown(): boolean {
  return useSyncExternalStore(
    notices.subscribe,
    requiredUpdateNoticeShown,
    requiredUpdateNoticeShown,
  );
}
