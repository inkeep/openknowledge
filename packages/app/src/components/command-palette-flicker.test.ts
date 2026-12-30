import { expect, test } from 'vitest';
import type { BrainEntry, PaletteSearchStatus } from './command-palette-search';
import { computeVisibleSearchResults, searchWorkspaceEntries } from './command-palette-search';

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
        query: 'cc checklist',
        searchResults: [],
        fallbackSearchResults: FILE_NAME_MATCHES,
        searchStatus,
      }),
    ).toEqual(shown);
  },
);

test('a complete name stays first with its excerpt, followed by the other body hits in order', () => {
  const name: BrainEntry = {
    kind: 'file',
    path: 'access.md',
    name: 'access.md',
    title: 'Workspaces and members',
    docId: 'access',
  };
  const first = {
    ...name,
    path: 'join.md',
    name: 'join.md',
    title: 'Join',
    docId: 'join',
    snippet: 'Members of workspaces',
  };
  const second = {
    ...name,
    path: 'leave.md',
    name: 'leave.md',
    title: 'Leave',
    docId: 'leave',
    snippet: 'Workspaces with members',
  };
  const answer = { ...name, snippet: 'Workspaces and members' };
  expect(
    computeVisibleSearchResults({
      query: 'workspaces members',
      fallbackSearchResults: [name],
      searchResults: [first, answer, second],
      searchStatus: 'success',
    }),
  ).toEqual([answer, first, second]);
});

test.each(['staf deli', 'dsr', 'delviery', 'crew staffing'])(
  'a listed page found by %s survives an empty reply',
  (query) => {
    const page: BrainEntry = {
      kind: 'file',
      path: 'Crew/notes.md',
      name: 'notes.md',
      title: 'Delivery staffing review',
      docId: 'review',
    };
    expect(
      computeVisibleSearchResults({
        query,
        fallbackSearchResults: [page],
        searchResults: [],
        searchStatus: 'success',
      }),
    ).toEqual([page]);
  },
);

test('a later reply uses a moved page once and never pins a stale name over its replacement', () => {
  const old: BrainEntry = {
    kind: 'file',
    path: 'notes.md',
    name: 'notes.md',
    title: 'Board minutes',
    docId: 'board',
  };
  const moved = { ...old, path: 'Archive/notes.md', snippet: 'Minutes' };
  const replacement = { ...old, docId: 'new', title: 'Event', snippet: 'Ten minutes' };
  const show = (searchResults: BrainEntry[]) =>
    computeVisibleSearchResults({
      query: 'minutes',
      fallbackSearchResults: [old],
      searchResults,
      searchStatus: 'success',
    });
  expect(show([replacement, moved])).toEqual([moved, replacement]);
  expect(show([replacement])).toEqual([replacement]);
});

test.each(['birds at sea', 'birds'])(
  'the server leads for %s when a name matches only partly or trails an exact file',
  (query) => {
    const page: BrainEntry = {
      kind: 'file',
      path: 'daily.md',
      name: 'daily.md',
      title: 'Birds not flying',
      docId: 'birds',
    };
    const asset: BrainEntry = { kind: 'file', path: 'birds', name: 'birds', bodyIndexed: false };
    const body = {
      ...page,
      path: 'ocean.md',
      name: 'ocean.md',
      title: 'Ocean',
      docId: 'ocean',
      snippet: 'Birds at sea',
    };
    const answer = query === 'birds' ? asset : body;
    expect(
      computeVisibleSearchResults({
        query,
        fallbackSearchResults: [page],
        searchResults: [answer],
        searchStatus: 'success',
      }),
    ).toEqual(query === 'birds' ? [answer, page] : [answer]);
  },
);

test('other complete names remain reachable when two titles share initials', () => {
  const names: BrainEntry[] = [
    { kind: 'file', path: 'crew.md', name: 'crew.md', title: 'Daily standup notes', docId: 'crew' },
    {
      kind: 'file',
      path: 'lab.md',
      name: 'lab.md',
      title: 'December survey numbers',
      docId: 'lab',
    },
  ];
  expect(
    computeVisibleSearchResults({
      query: 'dsn',
      searchResults: [],
      fallbackSearchResults: names,
      searchStatus: 'success',
    }),
  ).toEqual(names);
  const body: BrainEntry = {
    kind: 'file',
    path: 'glossary.md',
    name: 'glossary.md',
    docId: 'glossary',
  };
  expect(
    computeVisibleSearchResults({
      query: 'dsn',
      searchResults: [body],
      fallbackSearchResults: searchWorkspaceEntries(names, 'dsn'),
      searchStatus: 'success',
    }),
  ).toEqual([names[0], body, names[1]]);
});

test('while typing on, a matching name leads the previous answer and keeps its excerpt', () => {
  const prior: BrainEntry = { kind: 'file', path: 'events.md', name: 'events.md' };
  const match: BrainEntry = {
    kind: 'file',
    path: 'trip.md',
    name: 'trip.md',
    title: 'Winter trip',
    docId: 'trip',
  };
  const excerpt = { ...match, snippet: 'Plan the winter trip.' };
  const rows = [prior, match];
  expect(
    computeVisibleSearchResults({
      query: 'winter trip',
      searchResults: [prior, excerpt],
      fallbackSearchResults: searchWorkspaceEntries(rows, 'winter trip'),
      searchStatus: 'loading',
    }),
  ).toEqual([excerpt, prior]);
  expect(rows).toEqual([prior, match]);
});

test.each(['filed', 'wam'])(
  'a body containing %s outranks a swap or the middle of a word',
  (query) => {
    const page: BrainEntry = {
      kind: 'file',
      path: 'field.md',
      name: 'field.md',
      title: 'Swamp',
      docId: 'field',
    };
    const body = {
      kind: 'file' as const,
      path: 'manual.md',
      name: 'manual.md',
      docId: 'manual',
      snippet: query,
    };
    expect(
      computeVisibleSearchResults({
        query,
        searchResults: [body],
        fallbackSearchResults: [page],
        searchStatus: 'success',
      }),
    ).toEqual([body, page]);
  },
);

test('a partial name stays until the new answer replaces it as the query grows', () => {
  const birds: BrainEntry = {
    kind: 'file',
    path: 'birds.md',
    name: 'birds.md',
    title: 'Birds flying',
    docId: 'birds',
  };
  const query = 'birds NOT flying';
  const names = searchWorkspaceEntries([birds], query);
  expect(names).toContain(birds);
  expect(
    computeVisibleSearchResults({
      query,
      searchStatus: 'loading',
      fallbackSearchResults: names,
      searchResults: [birds],
    }),
  ).toEqual([birds]);
  expect(
    computeVisibleSearchResults({
      query,
      searchStatus: 'success',
      fallbackSearchResults: names,
      searchResults: [],
    }),
  ).toEqual([]);
});

test('an exact folder still leads the handbook when the answer arrives', () => {
  const folder: BrainEntry = { kind: 'folder', name: 'Design', path: 'Design' };
  const page: BrainEntry = {
    kind: 'file',
    path: 'handbook.md',
    name: 'handbook.md',
    title: 'Design Systems Handbook',
    docId: 'handbook',
  };
  const query = 'Design';
  const fallbackSearchResults = searchWorkspaceEntries([page, folder], query);
  expect(fallbackSearchResults).toEqual([folder, page]);
  expect(
    computeVisibleSearchResults({
      query,
      fallbackSearchResults,
      searchResults: [folder, page],
      searchStatus: 'success',
    }),
  ).toEqual([folder, page]);
});

test.each(['Lisbon', 'Garden', 'Boiler'])(
  'equal prefixes for %s put the page before its folder and attachments',
  (word) => {
    const page: BrainEntry = {
      kind: 'file',
      name: 'notes.md',
      path: 'notes.md',
      title: `${word} trip notes`,
      docId: 'doc_notes',
    };
    const folder: BrainEntry = { kind: 'folder', path: `${word} plans`, name: `${word} plans` };
    const name = word + (word === 'Boiler' ? '.pdf' : '.png');
    const file: BrainEntry = { kind: 'file', path: name, name, bodyIndexed: false };
    const query = word.toLowerCase();
    expect(searchWorkspaceEntries([file, page], query)[0]).toEqual(page);
    const fallbackSearchResults = searchWorkspaceEntries([file, folder, page], query);
    expect(fallbackSearchResults).toEqual([page, folder, file]);
    const rows = computeVisibleSearchResults({
      query,
      fallbackSearchResults,
      searchResults: [file, folder, page],
      searchStatus: 'success',
    });
    expect(rows[0]).toEqual(page);
  },
);

test('the folder typed in full still leads when only the handbook comes back', () => {
  const folder: BrainEntry = { kind: 'folder', path: 'Design', name: 'Design' };
  const handbook: BrainEntry = {
    kind: 'file',
    path: 'handbook.md',
    name: 'handbook.md',
    title: 'Design Systems Handbook',
    docId: 'doc_design',
  };
  const query = 'Design';
  const names = searchWorkspaceEntries([folder, handbook], query);
  expect(names[0]).toBe(folder);
  expect(
    computeVisibleSearchResults({
      query,
      fallbackSearchResults: names,
      searchResults: [names[1]],
      searchStatus: 'success',
    })[0],
  ).toBe(folder);
});

test('an equally exact folder in the answer does not displace a page', () => {
  const page: BrainEntry = {
    kind: 'file',
    path: 'Garden.md',
    name: 'Garden.md',
    docId: 'doc_garden',
  };
  const folder: BrainEntry = { kind: 'folder', name: 'Garden', path: 'Garden' };
  const query = 'garden';
  const names = searchWorkspaceEntries([folder, page], query);
  expect(names[0]).toBe(page);
  expect(
    computeVisibleSearchResults({
      query,
      fallbackSearchResults: names,
      searchResults: [folder, page],
      searchStatus: 'success',
    })[0],
  ).toBe(page);
});
