import { commentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import { DEFAULT_BODY_RESULT_CAP } from '@inkeep/openknowledge-core/search/brain-search';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  PALETTE_BRAINS_SEARCH_MAX_ROWS,
  PALETTE_BRAINS_SEARCH_PER_BRAIN,
} from '@/components/command-palette-filters';
import { MENTION_PAGES_SEARCH } from '@/components/command-palette-search';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import type {
  SettingsApiBrainSeed,
  SettingsApiFilesSeed,
  SettingsApiOperation,
  SettingsApiStoredDocument,
} from '@/lib/data/settings-api.test-helper';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DIMA = { userId: 'usr_dima00000001', name: 'Dima Ode', email: 'dima@acme.test' };
const LENA = { userId: 'usr_lena00000001', name: 'Lena Park', email: 'lena@acme.test' };
const OMAR = { userId: 'usr_omar00000001', name: 'Omar Said', email: 'omar@acme.test' };

type Person = typeof DIMA;
type DocumentSeed = Pick<SettingsApiStoredDocument, 'text' | 'tags'>;

interface Brain {
  readonly seed: SettingsApiBrainSeed;
  readonly files: SettingsApiFilesSeed;
}

function brain(
  name: string,
  documents: Readonly<Record<string, DocumentSeed>>,
  people: readonly Person[] = [],
): Brain {
  return {
    seed: {
      brainId: crypto.randomUUID(),
      workspaceId: ACME.workspaceId,
      name,
      alias: name.toLowerCase(),
      audience: 'restricted',
      people: people.map((person) => ({
        ...person,
        role: 'editor',
        workspaceIds: [ACME.workspaceId],
      })),
    },
    files: {
      documents: Object.entries(documents).map(([path, document]) => ({
        id: crypto.randomUUID(),
        path,
        size: 0,
        historyBytes: 0,
        ...document,
      })),
      assets: [],
    },
  };
}

const HANDBOOK = brain(
  'Handbook',
  {
    'Roadmap.md': { tags: ['plan'] },
    'Onboarding.md': { tags: ['hiring'], text: `Ask ${commentMentionToken(DIMA.userId)} first.` },
  },
  [DIMA, OMAR],
);
const WIKI = brain(
  'Wiki',
  {
    'Roadmap.md': { tags: ['plan'] },
    'Runbook.md': {
      tags: ['plan', 'ops'],
      text: `${commentMentionToken(DIMA.userId)} is on call.`,
    },
  },
  [DIMA, LENA],
);

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  vi.useRealTimers();
  cleanupCloudWeb();
  switchBrainScope({ brainPath: null });
});

async function openAt(path: string, brains: readonly Brain[] = [HANDBOOK, WIKI]) {
  const shell = renderCloudWebAt(path, {
    workspaces: [ACME],
    brains: brains.map(({ seed }) => seed),
    files: Object.fromEntries(brains.map(({ seed, files }) => [seed.brainId, files])),
  });
  await shell.shownAt(path);
  const asked = (operation: SettingsApiOperation) =>
    new Set(
      shell.fake.requests.flatMap((request) =>
        request.operation === operation
          ? [brains.find(({ seed }) => seed.brainId === request.params.brainId)?.seed.name]
          : [],
      ),
    );
  return { ...shell, asked };
}

function searchButton() {
  return page
    .getByRole('banner', { name: 'Application' })
    .getByRole('button', { name: /^Search(\s|$)/ });
}

async function openSearch(name: 'Search' | 'Workspace Command Palette') {
  await expect.element(searchButton()).toBeEnabled();
  await searchButton().click();
  const dialog = page.getByRole('dialog', { name, exact: true });
  const input = dialog.getByRole('combobox');
  await expect.element(input).toHaveFocus();
  const group = (heading: string) => dialog.getByRole('group', { name: heading, exact: true });
  return {
    dialog,
    input,
    group,
    row: (heading: string, file: string) =>
      group(heading).getByRole('option', { name: file, exact: false }),
    badge: (value: string) =>
      dialog.getByRole('button', { name: `Remove filter ${value}`, exact: true }),
    note: (text: string) => dialog.getByText(text, { exact: true }),
  };
}

const TOO_MANY_ENTRIES =
  'This list can be incomplete, because a brain has more entries than one answer holds.';

function undo() {
  return userEvent.keyboard(`{${primaryModifierKey()}>}z{/${primaryModifierKey()}}`);
}

test('Enter on Home opens the page when its brain answers', async () => {
  const { fake, shownAt } = await openAt('/acme', [WIKI]);
  const answer = fake.hold('brains.search');
  onTestFinished(() => answer.release());
  const { input } = await openSearch('Search');
  await input.fill('Runbook');

  await userEvent.keyboard('{Enter}');
  await answer.reached;
  answer.release();

  await shownAt('/acme/wiki/~/Runbook.md');
});

test('the Search button on Home and on a settings page finds settings and the pages of every brain, and opens what is picked', async () => {
  const { shownAt } = await openAt('/acme');
  let search = await openSearch('Search');

  await userEvent.keyboard('Runbook');
  await expect.element(search.row('Wiki', 'Runbook.md')).toBeVisible();
  await expect
    .element(search.group('Wiki').getByText('Wiki', { exact: true }))
    .toHaveAttribute('translate', 'no');
  await search.input.fill('Members');
  await search.dialog.getByRole('option', { name: /^Members/ }).click();
  await shownAt('/acme/~/settings/members');

  search = await openSearch('Search');
  await search.input.fill('Onboarding');
  await search.row('Handbook', 'Onboarding.md').click();
  await shownAt('/acme/handbook/~/Onboarding.md');
});

test('By mention and By tag on Home read every brain, and Backspace and undo take the picked badge away and bring it back', async () => {
  const { asked, shownAt } = await openAt('/acme');
  const { dialog, input, group, row, badge, note } = await openSearch('Search');
  const people = group('All people').getByRole('option');

  await dialog.getByRole('button', { name: 'By mention' }).click();
  await expect.element(input).toHaveAttribute('placeholder', 'Find a mention');
  await expect
    .element(dialog.getByRole('button', { name: 'By mention' }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect.element(people.nth(3)).toBeVisible();
  expect(people.elements().map((person) => person.textContent)).toEqual([
    'Dima Odedima@acme.test',
    'Omar Saidomar@acme.test',
    'Samsam@example.com',
    'Lena Parklena@acme.test',
  ]);
  await people.first().click();
  await expect.element(badge(DIMA.name)).toBeVisible();
  await expect.element(row('Handbook', 'Onboarding.md')).toBeVisible();
  await expect.element(row('Wiki', 'Runbook.md')).toBeVisible();
  await expect.element(dialog.getByRole('option')).toHaveLength(2);

  await userEvent.keyboard('{Backspace}');
  await expect.element(badge(DIMA.name)).not.toBeInTheDocument();
  await expect.element(row('Wiki', 'Runbook.md')).not.toBeInTheDocument();
  await undo();
  await expect.element(badge(DIMA.name)).toBeVisible();
  await expect.element(row('Wiki', 'Runbook.md')).toBeVisible();
  await userEvent.keyboard('{Backspace}');

  await dialog.getByRole('button', { name: 'In a brain' }).click();
  await expect.element(input).toHaveAttribute('placeholder', 'Find a brain');
  await dialog.getByRole('option', { name: /Wiki$/ }).click();
  await expect.element(badge('Wiki')).toBeVisible();
  await userEvent.keyboard('{Backspace}');
  await expect.element(badge('Wiki')).not.toBeInTheDocument();

  await dialog.getByRole('button', { name: 'By tag' }).click();
  await expect.element(input).toHaveAttribute('placeholder', 'Find a tag');
  await expect.element(group('All tags').getByRole('option')).toHaveLength(3);
  await group('All tags').getByRole('option', { name: 'plan 3 docs' }).click();
  await expect.element(badge('plan')).toBeVisible();
  await expect.element(input).toHaveAttribute('placeholder', 'Search brains, pages, or settings');
  await expect.element(row('Wiki', 'Roadmap.md')).toBeVisible();
  await expect.element(row('Handbook', 'Roadmap.md')).toBeVisible();
  await expect.element(dialog.getByRole('option')).toHaveLength(3);
  expect(asked('brains.tags.list')).toEqual(new Set(['Handbook', 'Wiki']));
  await input.fill('Roadmap');
  await expect.element(dialog.getByRole('option')).toHaveLength(2);
  await expect.element(note('Searching')).not.toBeInTheDocument();
  await expect.element(dialog.getByRole('option')).toHaveLength(2);

  await row('Handbook', 'Roadmap.md').click();
  await shownAt('/acme/handbook/~/Roadmap.md');
});

function quarterly(name: string, pages: number): Brain {
  return brain(
    name,
    Object.fromEntries(Array.from({ length: pages }, (_, index) => [`Quarterly ${index}.md`, {}])),
  );
}

test('a search from Home says when a brain has more, and picking that brain lists as many as an open brain does', async () => {
  await openAt('/acme', [quarterly('Alps', 60), quarterly('Baltic', 20)]);
  const { dialog, input } = await openSearch('Search');
  const rows = dialog.getByRole('option');
  const notice = dialog.getByText('There are more matches than this list shows.', { exact: false });
  const searchIn = async (name: string) => {
    await dialog.getByRole('button', { name: 'In a brain' }).click();
    await dialog.getByRole('option', { name: new RegExp(`${name}$`) }).click();
    await input.fill('Quarterly');
  };

  await input.fill('Quarterly');
  await expect.element(rows).toHaveLength(2 * PALETTE_BRAINS_SEARCH_PER_BRAIN);
  await expect.element(notice).toMatchTextContent('Type in: to search one brain');

  await searchIn('Alps');
  await expect.element(rows).toHaveLength(50);
  await expect
    .element(notice)
    .toHaveTextContent('There are more matches than this list shows. Use more specific words.');

  await searchIn('Baltic');
  await expect.element(rows).toHaveLength(20);
  expect(notice.query()).toBeNull();
});

test('a search of every brain does not advise to pick one when that would list the same pages', async () => {
  const pages = Array.from({ length: 9 }, (_, index) => [
    `Page ${index}.md`,
    { text: 'quarterly' },
  ]);
  await openAt('/acme', [
    brain('Alps', Object.fromEntries(pages)),
    quarterly('Baltic', PALETTE_BRAINS_SEARCH_PER_BRAIN),
  ]);
  const { dialog, input, note } = await openSearch('Search');

  await input.fill('quarterly');
  await expect
    .element(dialog.getByRole('option'))
    .toHaveLength(DEFAULT_BODY_RESULT_CAP + PALETTE_BRAINS_SEARCH_PER_BRAIN);
  await expect
    .element(note('There are more matches than this list shows. Use more specific words.'))
    .toBeVisible();
});

test('a search of every brain that matches more pages than it lists says so above them, also while another brain still searches', async () => {
  const slow = brain('Archive', {});
  const { fake } = await openAt('/acme', [
    slow,
    ...['Alps', 'Baltic', 'Celtic', 'Danube', 'Etna', 'Fjord'].map((name) => quarterly(name, 7)),
  ]);
  const answer = fake.hold('brains.search', {
    only: ({ params }) => params.brainId === slow.seed.brainId,
  });
  const { dialog, input, note } = await openSearch('Search');
  const rows = dialog.getByRole('option');
  const notice = dialog.getByText('There are more matches than this list shows.', { exact: false });

  await input.fill('Quarterly');
  await expect.element(notice).toBeInViewport({ ratio: 1 });
  await expect.element(note('Searching')).toBeInTheDocument();
  const listed = rows.elements().length;
  expect(listed).toBe(PALETTE_BRAINS_SEARCH_MAX_ROWS);
  expect(
    fake.requests.findLast(({ operation }) => operation === 'brains.search')?.body,
  ).toMatchObject({ limit: PALETTE_BRAINS_SEARCH_PER_BRAIN });
  await expect.element(notice).toMatchTextContent('Type in: to search one brain');
  expect(notice.element().querySelector('code')).toHaveAttribute('dir', 'ltr');
  rows.last().element().scrollIntoView();
  await expect.element(rows.last()).toBeInViewport({ ratio: 1 });
  await expect.element(notice).toBeInViewport({ ratio: 1 });

  answer.release();
  await expect.element(note('Searching')).not.toBeInTheDocument();
  await expect.element(rows).toHaveLength(listed);
  await expect.element(notice).toBeInViewport({ ratio: 1 });
});

test('a search of every brain shows the pages of a ready brain while another cannot answer yet, and asks that one again after the wait it names', async () => {
  const opening = brain('Archive', { 'Roadmap.md': {} });
  const { fake } = await openAt('/acme', [WIKI, opening]);
  const askedAt: number[] = [];
  let ready = false;
  const recordAskAndRefuse = (request: { readonly params: Readonly<Record<string, string>> }) => {
    if (request.params.brainId !== opening.seed.brainId) return false;
    askedAt.push(performance.now());
    return !ready;
  };
  const answerTexts = vi.spyOn(Response.prototype, 'text');
  onTestFinished(() => answerTexts.mockRestore());
  const refusalRead = (code: string) =>
    expect
      .poll(() =>
        answerTexts.mock.settledResults.some(
          ({ type, value }) => type === 'fulfilled' && value.includes(code),
        ),
      )
      .toBe(true);
  const moveClockUntilAsked = async (times: number) => {
    for (let second = 0; second < 80 && askedAt.length < times; second++)
      await vi.advanceTimersByTimeAsync(1_000);
  };
  const refuse = (failure: { readonly code: string; readonly data?: unknown }) =>
    fake.failEvery(
      'brains.search',
      { status: 503, retryAfterSeconds: 60, ...failure },
      recordAskAndRefuse,
    );
  refuse({ code: 'DERIVED_INDEX_BUILDING', data: { retryAfterSeconds: 60 } });
  const { input, row, note } = await openSearch('Search');
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });

  await input.fill('Roadmap');
  await expect.element(row('Wiki', 'Roadmap.md')).toBeVisible();
  await expect.poll(() => askedAt).toHaveLength(1);
  await refusalRead('DERIVED_INDEX_BUILDING');
  await expect.element(note('Searching')).toBeInTheDocument();

  refuse({ code: 'SERVICE_UNAVAILABLE' });
  await moveClockUntilAsked(2);
  await expect.poll(() => askedAt).toHaveLength(2);
  await refusalRead('SERVICE_UNAVAILABLE');
  await expect.element(row('Wiki', 'Roadmap.md')).toBeVisible();
  await expect.element(note('Searching')).toBeInTheDocument();

  ready = true;
  await moveClockUntilAsked(3);
  await expect.element(row('Archive', 'Roadmap.md')).toBeVisible();
  await expect.element(row('Wiki', 'Roadmap.md')).toBeVisible();
  await expect.element(note('Searching')).not.toBeInTheDocument();
  const waits = askedAt.slice(1).map((at, index) => at - Number(askedAt[index]));
  expect(waits).toHaveLength(2);
  expect(Math.min(...waits)).toBeGreaterThanOrEqual(60_000);
});

test('typing in: over an open brain picks another one, and then pages, tags and people come from that brain only', async () => {
  const { fake, asked, shownAt } = await openAt('/acme/handbook/');
  const { dialog, input, group, row, badge, note } = await openSearch('Workspace Command Palette');
  await expect.element(badge('Handbook')).toBeVisible();

  await userEvent.keyboard('{Backspace}in:');
  await expect.element(input).toHaveValue('');
  await expect.element(input).toHaveAttribute('placeholder', 'Find a brain');
  await expect
    .element(dialog.getByRole('button', { name: 'Remove filter', exact: true }))
    .toBeVisible();
  await dialog.getByRole('option', { name: /Wiki$/ }).click();
  await expect.element(badge('Wiki')).toBeVisible();
  await expect.element(input).toHaveFocus();

  const before = fake.requests.length;
  await userEvent.keyboard('Roadmap');
  await expect.element(row('Search in Wiki', 'Roadmap.md')).toBeVisible();
  await expect.element(note('No matches.')).not.toBeInTheDocument();
  await input.fill('Onboarding');
  await expect.element(note('No matches.')).toBeVisible();
  expect(
    new Set(
      fake.requests
        .slice(before)
        .filter(({ operation }) => operation === 'brains.search')
        .map(({ params }) => params.brainId),
    ),
  ).toEqual(new Set([WIKI.seed.brainId]));
  await input.fill('');

  await dialog.getByRole('button', { name: 'By tag' }).click();
  await expect.element(input).toHaveAttribute('placeholder', 'Find a tag');
  const tags = group('All tags').getByRole('option');
  await expect.element(tags).toHaveLength(2);
  expect(tags.elements().map((tag) => tag.textContent)).toEqual(['plan2 docs', 'ops1 doc']);
  await tags.first().click();
  await expect.element(group('Docs tagged #plan').getByRole('option')).toHaveLength(2);
  await expect.element(input).toHaveAttribute('placeholder', 'Search files, folders, or commands');
  await input.fill('run');
  await expect.element(row('Docs tagged #plan', 'Runbook.md')).toBeVisible();
  await expect.element(group('Docs tagged #plan').getByRole('option')).toHaveLength(1);
  expect(asked('brains.tags.documents.list')).toEqual(new Set(['Wiki']));
  expect(
    fake.requests.filter(({ operation }) => operation === 'brains.tags.documents.list'),
  ).toHaveLength(1);

  await input.fill('');
  await userEvent.keyboard('{Backspace}');
  await expect.element(badge('plan')).not.toBeInTheDocument();
  await dialog.getByRole('button', { name: 'By mention' }).click();
  const people = group('All people').getByRole('option');
  await expect.element(input).toHaveAttribute('placeholder', 'Find a mention');
  await expect
    .element(dialog.getByRole('button', { name: 'By mention' }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect.element(people).toHaveLength(3);
  await expect
    .element(group('All people').getByRole('option', { name: /^Lena Park/ }))
    .toBeVisible();
  await people.first().click();
  await expect.element(group('Docs mentioning Dima Ode').getByRole('option')).toHaveLength(1);
  expect(
    fake.requests.findLast(({ operation }) => operation === 'brains.search')?.body,
  ).toMatchObject(MENTION_PAGES_SEARCH);
  await row('Docs mentioning Dima Ode', 'Runbook.md').click();

  await shownAt('/acme/wiki/~/Runbook.md');
});

test('taking the brain off a typed search leaves the marked row at the top', async () => {
  const text = 'We asked support.';
  await openAt('/acme/handbook/', [brain('Handbook', { 'Support.md': {}, 'Memo.md': { text } })]);
  const { dialog, input, row, badge } = await openSearch('Workspace Command Palette');
  await input.fill('support');
  await expect.element(row('Search', 'Memo.md')).toBeVisible();

  await badge('Handbook').click();
  await expect.element(row('Handbook', 'Memo.md')).toBeInTheDocument();
  const marked = dialog.getByRole('option', { selected: true });
  await expect.poll(() => dialog.getByRole('option').elements().indexOf(marked.element())).toBe(0);
});

test('By tag over every brain counts a tag once, says when the list can be incomplete while a brain still searches, and names the brain of each page', async () => {
  const more = Array.from({ length: 2_000 }, (_, index) => `zz-${index}`);
  const crowded = brain('Archive', {
    'Roadmap.md': { tags: ['plan'] },
    ...Object.fromEntries(more.map((name) => [`${name}.md`, { tags: ['plan', name] }])),
  });
  const { fake, shownAt } = await openAt('/acme/handbook/', [HANDBOOK, crowded]);
  const { dialog, input, group, row, badge, note } = await openSearch('Workspace Command Palette');
  await expect.element(badge('Handbook')).toBeVisible();
  await userEvent.keyboard('{Backspace}');
  await expect.element(badge('Handbook')).not.toBeInTheDocument();

  await input.fill('tag:pla');
  const tags = group('Tags matching "pla"').getByRole('option');
  await expect.element(tags).toHaveLength(1);
  await expect.element(tags.first()).toHaveTextContent('plan2,002 docs');
  await expect.element(note(TOO_MANY_ENTRIES)).toBeVisible();

  const answer = fake.hold('brains.tags.documents.list', {
    only: ({ params }) => params.brainId === HANDBOOK.seed.brainId,
  });
  await tags.first().click();
  await expect.element(badge('plan')).toBeVisible();
  await expect.element(row('Archive', 'Roadmap.md')).toBeVisible();
  await input.fill('Roadmap');
  await expect.element(dialog.getByRole('option')).toHaveLength(1);
  await expect.element(note('Searching')).toBeVisible();
  await expect.element(note(TOO_MANY_ENTRIES)).toBeVisible();

  answer.release();
  await expect.element(row('Handbook', 'Roadmap.md')).toBeVisible();
  await expect.element(row('Archive', 'Roadmap.md')).toBeVisible();
  await expect.element(note('Searching')).not.toBeInTheDocument();
  await expect.element(note(TOO_MANY_ENTRIES)).toBeVisible();

  await input.fill('');
  await userEvent.keyboard('{Backspace}');
  await expect.element(badge('plan')).not.toBeInTheDocument();
  await expect.element(row('Archive', 'Roadmap.md')).not.toBeInTheDocument();
  await undo();
  await expect.element(badge('plan')).toBeVisible();
  await expect.element(row('Archive', 'Roadmap.md')).toBeVisible();

  await dialog.getByRole('button', { name: 'In a brain' }).click();
  await dialog.getByRole('option', { name: /Archive$/ }).click();
  await dialog.getByRole('button', { name: 'By tag' }).click();
  await input.fill('pla');
  await expect.element(note(TOO_MANY_ENTRIES)).toBeVisible();
  await tags.first().click();
  await expect.element(row('Docs tagged #plan', 'Roadmap.md')).toBeVisible();
  await expect.element(note(TOO_MANY_ENTRIES)).toBeVisible();
  await input.fill('no such page');
  await expect.element(note('No matches.')).toBeVisible();
  await expect.element(note(TOO_MANY_ENTRIES)).toBeVisible();
  await input.fill('Roadmap');
  await row('Docs tagged #plan', 'Roadmap.md').click();
  await shownAt('/acme/archive/~/Roadmap.md');
});

async function openEmptySearch() {
  const { fake } = await openAt('/acme');
  const { input, row, note } = await openSearch('Search');
  const searches = () => fake.requests.filter((r) => r.operation === 'brains.search').length;
  const looksSettled = (looks: number) =>
    expect
      .poll(() =>
        queryClient
          .getQueryCache()
          .getAll()
          .filter(({ queryKey }) => JSON.stringify(queryKey).includes('Glaciology'))
          .map(({ state }) => state.dataUpdateCount + state.errorUpdateCount),
      )
      .toEqual([looks, looks]);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  await input.fill('Glaciology');
  await vi.advanceTimersByTimeAsync(500);
  await expect.element(note('No matches.')).toBeVisible();
  await looksSettled(1);
  expect(searches()).toBe(2);
  return { fake, row, note, searches, looksSettled };
}

test('an empty search across brains finds a new page after a look told to wait and a lost one, each one request for a brain', async () => {
  const { fake, row, note, searches, looksSettled } = await openEmptySearch();
  for (const failure of [
    {
      status: 503,
      code: 'DERIVED_INDEX_UNAVAILABLE',
      data: { retryAfterSeconds: 2 },
      retryAfterSeconds: 2,
    },
    { answer: 'none', applied: false },
  ] as const) {
    fake.failNext('brains.search', failure);
    fake.failNext('brains.search', failure);
  }

  await vi.advanceTimersByTimeAsync(6_000);
  await looksSettled(2);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(searches()).toBe(4);
  expect(note('No matches.').query()).not.toBeNull();
  await vi.advanceTimersByTimeAsync(2_000);
  await looksSettled(3);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(searches()).toBe(6);
  expect(note('No matches.').query()).not.toBeNull();

  fake.files.get(WIKI.seed.brainId)?.documents.push({
    id: crypto.randomUUID(),
    path: 'Glaciology.md',
    size: 0,
    historyBytes: 0,
  });
  await vi.advanceTimersByTimeAsync(6_000);
  await expect.element(row('Wiki', 'Glaciology.md')).toBeVisible();
  await vi.advanceTimersByTimeAsync(90_000);
  expect(searches()).toBe(8);
});

test('a search across brains that stays empty stops asking after its fourth look', async () => {
  const { note, searches, looksSettled } = await openEmptySearch();
  for (const [index, wait] of [6_000, 6_000, 18_000, 30_000].entries()) {
    await vi.advanceTimersByTimeAsync(wait);
    await looksSettled(index + 2);
  }
  await vi.advanceTimersByTimeAsync(600_000);
  expect(searches()).toBe(10);
  expect(note('No matches.').query()).not.toBeNull();
});

test('a later look across brains that finds search paused is the last one and leaves the empty answer', async () => {
  const { fake, note, searches, looksSettled } = await openEmptySearch();
  onTestFinished(fake.failEvery('brains.search', { status: 503, code: 'DERIVED_INDEX_PAUSED' }));
  await vi.advanceTimersByTimeAsync(6_000);
  await looksSettled(2);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(searches()).toBe(4);
  expect(note('No matches.').query()).not.toBeNull();
});
