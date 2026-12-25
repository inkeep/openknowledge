import type { LocalSettingsThemeList } from '@inkeep/openknowledge-core/local-api';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { SavedThemeScheme } from '@inkeep/openknowledge-core/schemas/api';
import { base16ToTokens } from '@inkeep/openknowledge-core/theme/base16';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { type PersonalSettingsPlace, SettingsRoot } from '@/settings/root/settings-root';
import { COLOR_THEMES, DEFAULT_CUSTOM_SCHEME } from './color-themes';
import {
  type PersonalSettingsClient,
  PersonalSettingsSignedOut,
  ThemeListIncomplete,
} from './data/clients/personal-settings-client';
import { SIGNED_IN_SESSION_KEY } from './data/query-roots';
import { SavedThemesProvider, useSavedThemesClient } from './saved-themes-client';

type ThemeRecord = LocalSettingsThemeList['items'][number];
type SavedThemes = ReturnType<typeof useSavedThemesClient>;

const listThemes = vi.fn<PersonalSettingsClient['listThemes']>();
const createTheme = vi.fn<PersonalSettingsClient['createTheme']>();
const updateTheme = vi.fn<PersonalSettingsClient['updateTheme']>();
const deleteTheme = vi.fn<PersonalSettingsClient['deleteTheme']>();
const client: PersonalSettingsClient = {
  host: 'desktop',
  read: async () => ({ settings: {} }),
  change: async () => ({ settings: {} }),
  listThemes,
  createTheme,
  updateTheme,
  deleteTheme,
};
let queries: QueryClient;
let shown: SavedThemes | undefined;

beforeEach(() => {
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  shown = undefined;
  for (const call of [listThemes, createTheme, updateTheme, deleteTheme]) call.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function scheme(name: string, variant: 'dark' | 'light' = 'dark'): SavedThemeScheme {
  return { name, variant, palette: DEFAULT_CUSTOM_SCHEME.palette };
}

function record(id: string, saved: SavedThemeScheme, version = 'r1'): ThemeRecord {
  return {
    schemaVersion: 1,
    id,
    etag: `"local.${id}.${version}"`,
    scheme: { ...saved, author: null },
    createdAt: '2026-10-01T00:00:00.000Z',
  };
}

function listed(
  items: ThemeRecord[],
  unusable: LocalSettingsThemeList['unusable'] = [],
): LocalSettingsThemeList {
  return { items, unusable, nextCursor: null };
}

const OCEAN = record('saved-ocean', scheme('Ocean'));

const NO_ANSWER = null;

const CODES = {
  400: 'BAD_REQUEST',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  412: 'PRECONDITION_FAILED',
  503: 'SERVICE_UNAVAILABLE',
} as const;

async function refusal(status: keyof typeof CODES | typeof NO_ANSWER): Promise<unknown> {
  const { me } = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example',
    validation: 'full',
    fetch: async () => {
      if (status === NO_ANSWER) throw new DOMException('No answer', 'TimeoutError');
      return Response.json({ code: CODES[status], message: 'refused' }, { status });
    },
  });
  return me.settings.themes.list({}).then(
    () => assert.fail('the call was not refused'),
    (error: unknown) => error,
  );
}

function Probe() {
  shown = useSavedThemesClient();
  return null;
}

function current(): SavedThemes {
  assert(shown, 'SavedThemesProvider has rendered');
  return shown;
}

function renderProvider(place: PersonalSettingsPlace | null = { person: 'device', client }) {
  return render(
    <QueryClientProvider client={queries}>
      <SettingsRoot place={place}>
        <SavedThemesProvider>
          <Probe />
        </SavedThemesProvider>
      </SettingsRoot>
    </QueryClientProvider>,
  );
}

async function renderWith(...items: ThemeRecord[]) {
  listThemes.mockResolvedValue(listed(items));
  const view = renderProvider();
  await expect.poll(() => current().loaded).toBe(true);
  return view;
}

const saved = () => current().themes.slice(COLOR_THEMES.length);
const savedLabels = () => saved().map((theme) => theme.label);
const create = (name: string, colors: Partial<SavedThemeScheme['palette']> = {}) => {
  const { palette, ...rest } = scheme(name);
  return act(async () =>
    current().createTheme({ name, scheme: { ...rest, palette: { ...palette, ...colors } } }),
  );
};
const update = (id: string, next: SavedThemeScheme) =>
  act(async () => current().updateTheme({ id, scheme: next }));
const remove = (id: string) => act(async () => current().deleteTheme(id));
const refresh = () => act(async () => current().refresh());

describe('listing', () => {
  test('with no account place, only the built-in themes are offered and none can be saved', async () => {
    renderProvider(null);

    await expect.poll(() => current().loaded).toBe(true);
    expect(current()).toMatchObject({ canSaveThemes: false, loadError: false });
    expect(current().themes).toBe(COLOR_THEMES);
    expect(listThemes).not.toHaveBeenCalled();
  });

  test('saved themes come after the built-in ones, each in its own mode, with the unreadable ones named', async () => {
    const day = scheme('Day', 'light');
    const broken = { id: 'saved-broken', reason: 'invalid', createdAt: null } as const;
    listThemes.mockResolvedValue(
      listed([record('saved-day', day), record('saved-night', scheme('Night'))], [broken]),
    );

    renderProvider();

    await expect.poll(() => current().loaded).toBe(true);
    expect(current().themes.slice(0, COLOR_THEMES.length)).toEqual(COLOR_THEMES);
    expect(saved()).toMatchObject([
      { id: 'saved-day', label: 'Day', kind: 'light', scheme: day },
      { id: 'saved-night', label: 'Night', kind: 'dark' },
    ]);
    expect(saved()[0]?.toTokens?.()).toEqual(base16ToTokens(day));
    expect(current().warnings).toEqual([broken]);
  });

  test('a first list that fails is tried again by itself, and a refresh that works ends the trying', async () => {
    listThemes.mockRejectedValue(await refusal(503));
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    renderProvider();
    await act(() => vi.advanceTimersByTimeAsync(249));
    expect(listThemes).toHaveBeenCalledTimes(1);
    expect(current()).toMatchObject({ loaded: false, loadError: true });
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(listThemes).toHaveBeenCalledTimes(2);

    listThemes.mockResolvedValue(listed([OCEAN]));
    await refresh();
    expect(current()).toMatchObject({ loaded: true, loadError: false });
    expect(savedLabels()).toEqual(['Ocean']);
    await act(() => vi.runAllTimersAsync());
    expect(listThemes).toHaveBeenCalledTimes(3);
  });

  test('a list that keeps failing is given up after three more tries, and says so', async () => {
    listThemes.mockRejectedValue(await refusal(503));
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    renderProvider();
    await act(() => vi.runAllTimersAsync());

    expect(listThemes).toHaveBeenCalledTimes(4);
    expect(current()).toMatchObject({ loaded: false, loadError: true });
  });

  test('a refresh that fails keeps what the last list and the changes since then showed', async () => {
    await renderWith(OCEAN);
    updateTheme.mockResolvedValue(record('saved-ocean', scheme('Ocean revised'), 'r2'));
    await update('saved-ocean', scheme('Ocean revised'));

    listThemes.mockRejectedValue(await refusal(503));
    await refresh();

    expect(current()).toMatchObject({ loaded: true, loadError: true });
    expect(savedLabels()).toEqual(['Ocean revised']);
  });

  test('a refresh that fails after one page shows what that page said and keeps every theme it did not mention', async () => {
    await renderWith(
      record('saved-a', scheme('Alder')),
      record('saved-b', scheme('Birch')),
      record('saved-c', scheme('Cedar')),
      record('saved-d', scheme('Dogwood')),
    );
    const broken = { id: 'saved-b', reason: 'invalid', createdAt: null } as const;
    const cause = await refusal(503);
    listThemes.mockRejectedValue(
      new ThemeListIncomplete(
        { items: [record('saved-c', scheme('Cedar renamed'), 'r2')], unusable: [broken] },
        { cause },
      ),
    );

    await refresh();

    expect(current().loadError).toBe(true);
    expect(savedLabels().toSorted()).toEqual(['Alder', 'Cedar renamed', 'Dogwood']);
    expect(current().warnings).toEqual([broken]);
  });

  test('refreshes asked for during a list are answered together by one newer list', async () => {
    const requests: PromiseWithResolvers<LocalSettingsThemeList>[] = [];
    listThemes.mockImplementation(() => {
      const request = Promise.withResolvers<LocalSettingsThemeList>();
      requests.push(request);
      return request.promise;
    });
    renderProvider();
    await expect.poll(() => requests.length).toBe(1);

    let answered = false;
    const refreshes = Promise.all([current().refresh(), current().refresh()]).then(() => {
      answered = true;
    });
    await act(async () => requests[0]?.resolve(listed([])));
    await expect.poll(() => requests.length).toBe(2);
    expect(answered).toBe(false);

    await act(async () => {
      requests[1]?.resolve(listed([OCEAN]));
      await refreshes;
    });
    expect(requests).toHaveLength(2);
    expect(savedLabels()).toEqual(['Ocean']);
  });
});

test.for([
  { change: 'create', run: () => create('Dusk') },
  { change: 'update', run: () => update('saved-ocean', scheme('Changed')) },
  { change: 'delete', run: () => remove('saved-ocean') },
])('a signed-out $change changes nothing here and reads the session again', async ({ run }) => {
  await renderWith(OCEAN);
  const session = vi.fn().mockResolvedValueOnce('signed-in').mockResolvedValue('signed-out');
  await queries.query({ queryKey: SIGNED_IN_SESSION_KEY, queryFn: session });
  for (const call of [createTheme, updateTheme, deleteTheme])
    call.mockRejectedValue(new PersonalSettingsSignedOut());

  expect(await run()).toEqual({ ok: false, reason: 'superseded' });
  expect(queries.getQueryData(SIGNED_IN_SESSION_KEY)).toBe('signed-out');
  expect(savedLabels()).toEqual(['Ocean']);
});

describe('creating', () => {
  test('shows the new theme without listing again', async () => {
    await renderWith();
    createTheme.mockResolvedValue(record('saved-midnight', scheme('Midnight')));

    expect(await create('Midnight')).toEqual({ ok: true, id: 'saved-midnight' });
    expect(createTheme).toHaveBeenCalledWith({
      schemaVersion: 1,
      name: 'Midnight',
      scheme: scheme('Midnight'),
    });
    expect(savedLabels()).toEqual(['Midnight']);
    expect(listThemes).toHaveBeenCalledTimes(1);
  });

  test.for([
    { answer: 'a 409', status: 409, reason: 'name-taken' },
    { answer: 'a 400', status: 400, reason: 'name-invalid' },
    { answer: 'a 503', status: 503, reason: 'unexpected' },
    { answer: 'nothing', status: NO_ANSWER, reason: 'unexpected' },
  ] as const)('answered $answer says $reason and shows no theme', async ({ status, reason }) => {
    await renderWith();
    createTheme.mockRejectedValue(await refusal(status));

    expect(await create('Midnight')).toEqual({ ok: false, reason });
    expect(savedLabels()).toEqual([]);
  });
});

describe('a change whose answer never arrived', () => {
  test('is a created theme once the list shows it', async () => {
    await renderWith();
    const unanswered = await refusal(NO_ANSWER);
    createTheme.mockImplementation(async () => {
      listThemes.mockResolvedValue(listed([record('saved-midnight', scheme('Midnight'))]));
      throw unanswered;
    });

    const { base0A } = DEFAULT_CUSTOM_SCHEME.palette;
    const inCapitals = base0A.toUpperCase();
    expect(inCapitals).not.toBe(base0A);
    expect(await create('Midnight', { base0A: inCapitals })).toEqual({
      ok: true,
      id: 'saved-midnight',
    });
    expect(savedLabels()).toEqual(['Midnight']);
  });

  test('is a taken name when the list shows other colors under it', async () => {
    await renderWith();
    const unanswered = await refusal(NO_ANSWER);
    createTheme.mockImplementation(async () => {
      listThemes.mockResolvedValue(listed([record('saved-midnight', scheme('Midnight'))]));
      throw unanswered;
    });

    expect(await create('Midnight', { base00: '#123456' })).toEqual({
      ok: false,
      reason: 'name-taken',
    });
    expect(savedLabels()).toEqual(['Midnight']);
  });

  test('is not a created theme when the list shows an older one of that name', async () => {
    await renderWith(OCEAN);
    createTheme.mockRejectedValue(await refusal(NO_ANSWER));

    expect(await create('Ocean')).toEqual({ ok: false, reason: 'unexpected' });
  });

  test('is a deleted theme once the list no longer shows it', async () => {
    await renderWith(OCEAN);
    const unanswered = await refusal(NO_ANSWER);
    deleteTheme.mockImplementation(async () => {
      listThemes.mockResolvedValue(listed([]));
      throw unanswered;
    });

    expect(await remove('saved-ocean')).toMatchObject({
      ok: true,
      existed: true,
      scheme: { name: 'Ocean' },
    });
    expect(savedLabels()).toEqual([]);
  });

  test('stays unconfirmed while the list cannot be read either', async () => {
    await renderWith(OCEAN);
    listThemes.mockRejectedValue(await refusal(503));
    createTheme.mockRejectedValue(await refusal(NO_ANSWER));
    deleteTheme.mockRejectedValue(await refusal(NO_ANSWER));

    expect(await create('Midnight')).toEqual({ ok: false, reason: 'unconfirmed' });
    expect(await remove('saved-ocean')).toEqual({ ok: false, reason: 'unconfirmed' });
    expect(savedLabels()).toEqual(['Ocean']);
  });
});

describe('updating', () => {
  test('replaces the version that was listed and shows the answer', async () => {
    await renderWith(OCEAN);
    const revised = scheme('Ocean revised', 'light');
    updateTheme.mockResolvedValue(record('saved-ocean', revised, 'r2'));

    expect(await update('saved-ocean', revised)).toEqual({ ok: true, id: 'saved-ocean' });
    expect(updateTheme).toHaveBeenCalledWith({
      schemaVersion: 1,
      themeId: 'saved-ocean',
      ifMatch: '"local.saved-ocean.r1"',
      scheme: revised,
    });
    expect(saved()).toMatchObject([{ label: 'Ocean revised', kind: 'light' }]);
  });

  test('is sent once more over a version saved elsewhere, and then given up', async () => {
    await renderWith(OCEAN);
    const elsewhere = record('saved-ocean', scheme('Ocean elsewhere'), 'r2');
    listThemes.mockResolvedValue(listed([elsewhere]));
    updateTheme
      .mockRejectedValueOnce(await refusal(412))
      .mockResolvedValueOnce(record('saved-ocean', scheme('Ocean mine'), 'r3'));

    expect(await update('saved-ocean', scheme('Ocean mine'))).toMatchObject({ ok: true });
    expect(updateTheme.mock.calls.map(([sent]) => sent.ifMatch)).toEqual([
      '"local.saved-ocean.r1"',
      '"local.saved-ocean.r2"',
    ]);
    expect(savedLabels()).toEqual(['Ocean mine']);

    updateTheme.mockReset().mockRejectedValue(await refusal(412));
    expect(await update('saved-ocean', scheme('Ocean mine'))).toEqual({
      ok: false,
      reason: 'unexpected',
    });
    expect(updateTheme).toHaveBeenCalledTimes(2);
    expect(savedLabels()).toEqual(['Ocean elsewhere']);
  });

  test('says a theme is gone when the host or the list no longer has it', async () => {
    await renderWith(OCEAN);
    updateTheme.mockRejectedValue(await refusal(404));
    const gone = { ok: false, reason: 'not-found' };

    expect(await update('saved-ocean', scheme('Ocean'))).toEqual(gone);
    expect(await update('saved-absent', scheme('Absent'))).toEqual(gone);
    expect(updateTheme).toHaveBeenCalledTimes(1);
  });

  test('a theme another window brought back is saved, not called gone', async () => {
    await renderWith();
    listThemes.mockResolvedValue(listed([OCEAN]));
    updateTheme.mockResolvedValue(record('saved-ocean', scheme('Ocean revised'), 'r2'));

    expect(await update('saved-ocean', scheme('Ocean revised'))).toMatchObject({ ok: true });
    expect(savedLabels()).toEqual(['Ocean revised']);
  });
});

describe('deleting', () => {
  test('removes the version that was listed, hands back its colors, and marks the id as reused', async () => {
    await renderWith(OCEAN);
    deleteTheme.mockResolvedValue(undefined);
    expect(current().themeIncarnations['saved-ocean'] ?? 0).toBe(0);

    expect(await remove('saved-ocean')).toMatchObject({
      ok: true,
      existed: true,
      scheme: scheme('Ocean'),
    });
    expect(deleteTheme).toHaveBeenCalledWith({
      params: { themeId: 'saved-ocean' },
      query: { ifMatch: '"local.saved-ocean.r1"' },
    });
    expect(savedLabels()).toEqual([]);
    expect(current().themeIncarnations['saved-ocean']).toBe(1);
  });

  test('says a theme did not exist when the host or the list no longer has it', async () => {
    await renderWith(OCEAN);
    deleteTheme.mockRejectedValue(await refusal(404));
    const absent = { ok: true, existed: false };

    expect(await remove('saved-absent')).toEqual(absent);
    expect(deleteTheme).not.toHaveBeenCalled();
    expect(savedLabels()).toEqual(['Ocean']);
    expect(await remove('saved-ocean')).toEqual(absent);
    expect(savedLabels()).toEqual([]);
  });

  test('that is refused keeps the theme', async () => {
    await renderWith(OCEAN);
    deleteTheme.mockRejectedValue(await refusal(503));

    expect(await remove('saved-ocean')).toEqual({ ok: false, reason: 'unexpected' });
    expect(savedLabels()).toEqual(['Ocean']);
  });

  test('waits for an update of the same theme and removes the version it made', async () => {
    await renderWith(OCEAN);
    const updated = Promise.withResolvers<ThemeRecord>();
    updateTheme.mockReturnValue(updated.promise);
    deleteTheme.mockResolvedValue(undefined);

    const changes = Promise.all([
      current().updateTheme({ id: 'saved-ocean', scheme: scheme('Latest') }),
      current().deleteTheme('saved-ocean'),
    ]);
    await expect.poll(() => updateTheme.mock.calls.length).toBe(1);
    expect(deleteTheme).not.toHaveBeenCalled();

    await act(async () => {
      updated.resolve(record('saved-ocean', scheme('Latest'), 'r2'));
      await changes;
    });
    expect(deleteTheme.mock.calls.map(([sent]) => sent.query?.ifMatch)).toEqual([
      '"local.saved-ocean.r2"',
    ]);
  });

  test('that is answered after the page closed reports nothing', async () => {
    const view = await renderWith(OCEAN);
    const answer = Promise.withResolvers<void>();
    deleteTheme.mockReturnValue(answer.promise);

    const deleted = current().deleteTheme('saved-ocean');
    await expect.poll(() => deleteTheme.mock.calls.length).toBe(1);
    view.unmount();
    answer.resolve();

    await expect(deleted).resolves.toEqual({ ok: false, reason: 'superseded' });
  });
});
