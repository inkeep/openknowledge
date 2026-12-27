import { ONBOARDING_CARD_STORAGE_KEY } from './onboarding-card-store';

export function clearSavedOnboardingWhileShown(): void {
  localStorage.removeItem(ONBOARDING_CARD_STORAGE_KEY);
  window.dispatchEvent(
    new StorageEvent('storage', { key: ONBOARDING_CARD_STORAGE_KEY, storageArea: localStorage }),
  );
}
