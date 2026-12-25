import { localItem } from '@/lib/browser-storage/web-storage';

const persistenceQuestion = localItem('ok-storage-persistence-asked-v1', {
  per: 'app',
  because: 'the browser asks about storage for the whole site, whichever brain or account is open',
});

function asksThePerson(nav: Navigator): boolean {
  return /\bFirefox\//.test(nav.userAgent);
}

export async function requestStoragePersistence(
  nav: Navigator | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): Promise<boolean> {
  try {
    const storage = nav?.storage;
    if (nav === undefined || storage === undefined || typeof storage.persist !== 'function')
      return false;
    if (await storage.persisted()) return true;
    if (
      asksThePerson(nav) &&
      (persistenceQuestion.read() !== null || !persistenceQuestion.write('asked'))
    )
      return false;
    return await storage.persist();
  } catch {
    return false;
  }
}
