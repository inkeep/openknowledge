import { afterEach, describe, expect, test, vi } from 'vitest';
import { isExplicitInitialDocumentNavigation } from './narrow-workspace-session';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('whether the page was opened at a document on purpose', () => {
  test.each([
    {
      start: 'a document address',
      navigation: { type: 'navigate', name: 'http://localhost/#/chosen-document' },
      shown: 'http://localhost/#/chosen-document',
      deliberate: true,
    },
    {
      start: 'no document, then the last tab restored',
      navigation: { type: 'navigate', name: 'http://localhost/' },
      shown: 'http://localhost/#/start',
      deliberate: false,
    },
    {
      start: 'a reload of a document address',
      navigation: { type: 'reload', name: 'http://localhost/#/start' },
      shown: 'http://localhost/#/start',
      deliberate: false,
    },
    {
      start: 'a navigation the browser does not name',
      navigation: { type: 'navigate', name: '' },
      shown: 'about:blank',
      deliberate: false,
    },
  ])('$start: $deliberate', ({ navigation, shown, deliberate }) => {
    vi.stubGlobal('window', {
      location: new URL(shown),
      performance: {
        getEntriesByType: (entryType: string) => (entryType === 'navigation' ? [navigation] : []),
      },
    });

    expect(isExplicitInitialDocumentNavigation()).toBe(deliberate);
  });
});
