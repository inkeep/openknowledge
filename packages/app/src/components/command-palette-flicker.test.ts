import { expect, test } from 'vitest';
import { computeVisibleSearchResults } from './CommandPalette';
import type { BrainEntry, PaletteSearchStatus } from './command-palette-search';

const FILE_NAME_MATCHES: readonly BrainEntry[] = [{ kind: 'file', path: 'cc.md', name: 'cc' }];

test.each([
  { searchStatus: 'idle', shown: FILE_NAME_MATCHES },
  { searchStatus: 'loading', shown: FILE_NAME_MATCHES },
  { searchStatus: 'error', shown: FILE_NAME_MATCHES },
  { searchStatus: 'not-ready', shown: FILE_NAME_MATCHES },
  { searchStatus: 'paused', shown: FILE_NAME_MATCHES },
  { searchStatus: 'disabled', shown: FILE_NAME_MATCHES },
  { searchStatus: 'unavailable', shown: FILE_NAME_MATCHES },
  { searchStatus: 'success', shown: [] },
] satisfies { searchStatus: PaletteSearchStatus; shown: readonly BrainEntry[] }[])(
  'a search that found nothing and is $searchStatus shows file-name matches unless it answered',
  ({ searchStatus, shown }) => {
    expect(
      computeVisibleSearchResults({
        searchResults: [],
        fallbackSearchResults: FILE_NAME_MATCHES,
        searchStatus,
      }),
    ).toEqual(shown);
  },
);
