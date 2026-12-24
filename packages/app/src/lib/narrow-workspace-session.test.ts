import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { windowAt } from '@/test-utils/window-address.test-helper';

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function startNavigation(href: string, type: PerformanceNavigationTiming['type']) {
  const shown = windowAt(href);
  const { location } = shown;
  const navigation: Pick<PerformanceNavigationTiming, 'name' | 'type' | 'entryType'> = {
    name: location.href,
    type,
    entryType: 'navigation',
  };
  vi.stubGlobal('window', {
    ...shown,
    performance: {
      getEntriesByType: (entryType: string) => (entryType === 'navigation' ? [navigation] : []),
    },
  });
  const { isExplicitInitialDocumentNavigation } = await import('./narrow-workspace-session');
  const { navigateToHash } = await import('./doc-hash');
  return { location, navigation, isExplicitInitialDocumentNavigation, navigateToHash };
}

describe('initial document navigation intent', () => {
  test('restoring the last tab address does not become a deliberate startup open', async () => {
    const { location, isExplicitInitialDocumentNavigation, navigateToHash } = await startNavigation(
      'http://localhost/',
      'navigate',
    );
    expect(location.hash).toBe('');

    navigateToHash('#/start');

    expect(location.hash).toBe('#/start');
    expect(isExplicitInitialDocumentNavigation()).toBe(false);
  });

  test('an empty initial navigation name does not become a deliberate open', async () => {
    const { navigation, isExplicitInitialDocumentNavigation } = await startNavigation(
      'about:blank',
      'navigate',
    );
    navigation.name = '';

    expect(isExplicitInitialDocumentNavigation()).toBe(false);
  });

  test('an initial document address remains a deliberate open', async () => {
    const { location, isExplicitInitialDocumentNavigation } = await startNavigation(
      'http://localhost/#/chosen-document',
      'navigate',
    );

    expect(location.hash).toBe('#/chosen-document');
    expect(isExplicitInitialDocumentNavigation()).toBe(true);
  });

  test('reloading a document address does not become a deliberate open', async () => {
    const { location, isExplicitInitialDocumentNavigation } = await startNavigation(
      'http://localhost/#/start',
      'reload',
    );

    expect(location.hash).toBe('#/start');
    expect(isExplicitInitialDocumentNavigation()).toBe(false);
  });
});
