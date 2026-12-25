import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { expectFocusMark } from './ui/focus-mark.test-helper';

const DISCOVERED = {
  items: [
    {
      name: 'knowledge-base',
      source: 'inkeep/openknowledge-plugins',
      description: 'Starter pack.',
      installs: 21,
    },
    {
      name: 'open-knowledge',
      source: 'inkeep/openknowledge-plugins',
      description: 'The runtime contract.',
      installs: 478,
    },
  ],
};
let answerDiscover: () => Response;
let requested: string[];
const searchSkills = vi.fn<typeof import('@/lib/skills-api').searchSkills>(async () => ({
  ok: true as const,
  items: [],
  backend: 'skills.sh' as const,
  degraded: false,
}));
vi.doMock('@/lib/skills-api', () => ({
  SKILL_SEARCH_LIMIT: 50,
  searchSkills,
}));
let popularFailed = false;
let popularItems: readonly object[] = [];
let popularReads: string[] = [];
const openResult = vi.fn();
vi.doMock('@/hooks/use-skill-directory', () => ({
  useSkillDirectory: () => ({ addedScopes: () => [], openResult }),
}));

const { ExploreSkills } = await import('./ExploreSkills.tsx');

afterEach(async () => {
  cleanup();
  queryClient.clear();
  await commands.stopServingPathBytes();

  vi.unstubAllGlobals();
});
beforeEach(async () => {
  await commands.servePathBytes({
    origin: 'https://github.com',
    pathname: '/inkeep.png',
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
  });
  popularFailed = false;
  popularItems = [];
  popularReads = [];
  openResult.mockClear();
  answerDiscover = () => Response.json(DISCOVERED);
  requested = [];
  const beneath = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const read =
        (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET';
      if (read && url.pathname === '/v1/skill-registry') {
        popularReads.push(url.search);
        return popularFailed
          ? Response.json({}, { status: 500 })
          : Response.json({ items: popularItems });
      }
      requested.push(`${url.pathname}${url.search}`);
      if (read && url.pathname === '/v1/skill-registry/discover') return answerDiscover();
      return beneath(input, init);
    }),
  );
});

function drawn(image: HTMLImageElement): Promise<unknown> {
  if (image.complete && image.naturalWidth > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    image.addEventListener('load', resolve, { once: true });
    image.addEventListener('error', () => reject(new Error(`${image.src} did not load`)), {
      once: true,
    });
  });
}

async function loadedGrid() {
  await screen.findByText('open-knowledge');
  const rows = screen.getAllByRole('listitem');
  const avatars = rows.flatMap((row) => [...row.querySelectorAll('img')]);
  expect(avatars).toHaveLength(2);
  await Promise.all(avatars.map(drawn));
  return rows.map((row) => row.textContent);
}

function renderExplore() {
  return renderWithI18n(<ExploreSkills />);
}

test('in forced colors, a filter that has the keyboard shows its whole outline', async () => {
  await emulateForcedColors('light');
  renderExplore();
  const [first, second] = within(screen.getByRole('group', { name: 'Filter skills' })).getAllByRole(
    'button',
  );
  if (first === undefined || second === undefined) throw new Error('there are no filters');
  screen.getByRole('textbox').focus();
  await expectFocusMark(second, async () => {
    first.focus();
    await userEvent.keyboard('{ArrowRight}');
  });
});

describe('ExploreSkills — Open Knowledge toggle', () => {
  test('popular skills that fail to load say so, and Retry shows the top 24', async () => {
    popularFailed = true;
    renderExplore();
    expect((await screen.findByRole('alert')).textContent).toContain('popular skills');
    popularFailed = false;
    popularItems = [{ name: 'design', source: 'inkeep/kit', description: null, installs: 900 }];
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'View design' })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(popularReads).toEqual(['?limit=24', '?limit=24']);
    await userEvent.click(screen.getByRole('button', { name: 'View design' }));
    expect(openResult).toHaveBeenCalledExactlyOnceWith({
      id: 'inkeep/kit/design',
      name: 'design',
      source: 'inkeep/kit',
      description: '',
      installs: 900,
      publisher: 'inkeep',
    });
  });

  test('fills the grid from our repo, ranked by installs, in place', async () => {
    renderExplore();
    expect(await screen.findByText('No skills found.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'OpenKnowledge' }));
    const order = await loadedGrid();
    expect(requested).toEqual([
      '/v1/skill-registry/discover?source=inkeep%2Fopenknowledge-plugins',
    ]);
    expect(order[0]).toContain('open-knowledge');
    expect(order[1]).toContain('knowledge-base');
    await userEvent.click(screen.getByRole('button', { name: 'View open-knowledge' }));
    expect(openResult).toHaveBeenCalledExactlyOnceWith({
      id: 'inkeep/openknowledge-plugins/open-knowledge',
      name: 'open-knowledge',
      source: 'inkeep/openknowledge-plugins',
      description: 'The runtime contract.',
      installs: 478,
      publisher: 'inkeep',
    });
  });

  test('an unrankable list still renders, in repository order', async () => {
    answerDiscover = () =>
      Response.json({ items: DISCOVERED.items.map((skill) => ({ ...skill, installs: null })) });
    renderExplore();
    await userEvent.click(screen.getByRole('button', { name: 'OpenKnowledge' }));
    const order = await loadedGrid();
    expect(order[0]).toContain('knowledge-base');
    expect(order[1]).toContain('open-knowledge');
  });

  test('a list that will not load says so, rather than rendering an empty grid', async () => {
    answerDiscover = () => new Response('{}', { status: 500 });
    renderExplore();
    await userEvent.click(screen.getByRole('button', { name: 'OpenKnowledge' }));
    await waitFor(() =>
      expect(screen.getByText(/Couldn't load the OpenKnowledge skills/)).toBeTruthy(),
    );
    expect(screen.queryByRole('listitem')).toBeNull();
  });

  test('search results arrive install-ranked without touching the sort control', async () => {
    onTestFinished(() => {
      searchSkills.mockReset();
    });
    const ranked: Awaited<ReturnType<typeof searchSkills>> = {
      ok: true,
      items: [
        {
          id: 'a',
          name: 'rarely-used',
          source: 'o/r',
          description: '',
          installs: 3,
          publisher: null,
        },
        {
          id: 'b',
          name: 'widely-used',
          source: 'o/r',
          description: '',
          installs: 900,
          publisher: null,
        },
      ],
      backend: 'skills.sh',
      degraded: false,
    };
    searchSkills.mockImplementation(async (query) =>
      query === 'design' ? ranked : { ok: true, items: [], backend: 'skills.sh', degraded: false },
    );
    renderExplore();
    await userEvent.type(screen.getByLabelText('Search skills'), 'design');
    await waitFor(() => expect(screen.getByText('widely-used')).toBeTruthy());
    const order = screen.getAllByRole('listitem').map((li) => li.textContent ?? '');
    expect(order[0]).toContain('widely-used');
    expect(order[1]).toContain('rarely-used');
  });

  test('a search that filled its list says, also to a screen reader, that it shows only the best matches; one that did not says nothing', async () => {
    onTestFinished(() => {
      searchSkills.mockReset();
    });
    searchSkills.mockImplementation(async (query) => ({
      ok: true,
      items: Array.from({ length: query === 'design' ? 50 : 49 }, (_, index) => ({
        id: `o/r/skill-${index}`,
        name: `skill-${index}`,
        source: 'o/r',
        description: '',
        installs: index,
        publisher: null,
      })),
      backend: 'skills.sh',
      degraded: false,
    }));
    renderExplore();
    const search = screen.getByLabelText('Search skills');
    await userEvent.fill(search, 'design tokens');
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(49));
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');

    await userEvent.fill(search, 'design');
    await waitFor(() =>
      expect(status.textContent).toBe(
        'These are the 50 best matches. For others, use more specific words.',
      ),
    );
    expect(status).toBeVisible();
    expect(screen.getAllByRole('listitem')).toHaveLength(50);
  });

  test('a topic chip turns it back off, and pressed again takes its own word out of the search', async () => {
    renderExplore();
    const ok = screen.getByRole('button', { name: 'OpenKnowledge' });
    await userEvent.click(ok);
    await waitFor(() => expect(ok.getAttribute('aria-pressed')).toBe('true'));
    await loadedGrid();
    const design = screen.getByRole('button', { name: 'Design' });
    await userEvent.click(design);
    expect(ok.getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(screen.queryByText('open-knowledge')).toBeNull());
    expect(screen.getByLabelText('Search skills')).toHaveValue('design');

    await userEvent.click(design);
    expect(screen.getByLabelText('Search skills')).toHaveValue('');
  });
});

describe('skill search offline loading', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    searchSkills.mockReset();
  });
  test('cloud offline search reloads on reconnect', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    searchSkills.mockResolvedValue({
      ok: false,
      error: 'Not available offline. This will load when you reconnect.',
    });
    renderExplore();
    await userEvent.type(screen.getByLabelText('Search skills'), 'design');
    expect(
      await screen.findByText('Not available offline. This will load when you reconnect.'),
    ).toBeTruthy();
    searchSkills.mockResolvedValue({
      ok: true,
      items: [],
      degraded: false,
      backend: 'skills.sh',
    });
    const { notifyConnectionRecovered } = await import('@/lib/connectivity-retry');
    await act(async () => notifyConnectionRecovered());
    expect(await screen.findByText('No skills found.')).toBeTruthy();
  });
  test('a cloud search that fails while online asks to try again', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    searchSkills.mockResolvedValue({ ok: false, error: 'Permission denied' });
    renderExplore();
    await userEvent.type(screen.getByLabelText('Search skills'), 'design');
    expect(await screen.findByText('Search failed. Try again.')).toBeTruthy();
  });
});
