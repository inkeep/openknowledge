import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { requestStoragePersistence } from './request-storage-persistence';

const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';
const CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

function browser(
  userAgent: string,
  persist: () => Promise<boolean>,
  persisted = false,
): { nav: Navigator; persist: ReturnType<typeof vi.fn> } {
  const asked = vi.fn(persist);
  return {
    nav: {
      userAgent,
      storage: { persist: asked, persisted: async () => persisted },
    } as unknown as Navigator,
    persist: asked,
  };
}

beforeEach(() => {
  const items = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => items.set(name, value),
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
});

describe('requestStoragePersistence', () => {
  it('asks the browser for persistent storage and returns its answer', async () => {
    const { nav, persist } = browser(CHROME, async () => true);

    expect(await requestStoragePersistence(nav)).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('asks a person in Firefox once, also when they close the question without an answer', async () => {
    const firstLoad = browser(FIREFOX, () => new Promise(() => {}));
    void requestStoragePersistence(firstLoad.nav);
    await vi.waitFor(() => expect(firstLoad.persist).toHaveBeenCalledTimes(1));

    const nextLoad = browser(FIREFOX, async () => false);
    expect(await requestStoragePersistence(nextLoad.nav)).toBe(false);
    expect(nextLoad.persist).not.toHaveBeenCalled();
  });

  it('asks nothing in Firefox when the browser refuses to note that it asked', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
    });
    const { nav, persist } = browser(FIREFOX, async () => true);

    expect(await requestStoragePersistence(nav)).toBe(false);
    expect(persist).not.toHaveBeenCalled();
  });

  it('asks again at each load in a browser that decides without a question', async () => {
    const { nav, persist } = browser(CHROME, async () => false);

    await requestStoragePersistence(nav);
    await requestStoragePersistence(nav);

    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('asks nothing when storage is already persistent', async () => {
    const { nav, persist } = browser(FIREFOX, async () => true, true);

    expect(await requestStoragePersistence(nav)).toBe(true);
    expect(persist).not.toHaveBeenCalled();
  });

  it('returns false without throwing when the API is absent', async () => {
    const granted = await requestStoragePersistence({} as Navigator);
    expect(granted).toBe(false);
  });

  it('returns false without throwing when navigator is undefined', async () => {
    const granted = await requestStoragePersistence(undefined);
    expect(granted).toBe(false);
  });

  it('swallows a rejecting persist() and returns false', async () => {
    const { nav, persist } = browser(CHROME, () => Promise.reject(new Error('insecure context')));

    const granted = await requestStoragePersistence(nav);

    expect(persist).toHaveBeenCalledTimes(1);
    expect(granted).toBe(false);
  });
});
