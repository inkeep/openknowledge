import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE } from '@inkeep/openknowledge-core/public-api';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { listAssetVersions } from '@/lib/asset-versions-client';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { assetItem, FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';

import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { FileTimeline } from './FileTimeline';

vi.mock(import('@/lib/asset-versions-client'), { spy: true });

const PATH = 'images/diagram.png';
const ADA = writtenBy('principal-ada', 'Ada Lovelace');

function version(
  id: string,
  minutesAgo: number,
  overrides: Partial<AssetVersion> = {},
): AssetVersion {
  return {
    brainId: FIXTURE_BRAIN_ID,
    assetId: assetIdOf(PATH),
    version: id,
    name: 'diagram.png',
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'image/png',
    assetClass: 'png',
    source: 'upload',
    ...ADA,
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    current: false,
    restoredFrom: null,
    ...overrides,
  };
}

interface ListCall {
  readonly assetId: string;
  readonly cursor: string | null;
}

let listCalls: ListCall[] = [];
let originalFetch: typeof globalThis.fetch;

type VersionPage = { items: AssetVersion[]; nextCursor: string | null };

function serveVersions(answer: (call: ListCall) => Response | VersionPage | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const versions = assetVersionsRequest(input);
    if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
    if (versions?.kind === 'list') {
      const call = { assetId: versions.assetId, cursor: versions.query.get('cursor') };
      listCalls.push(call);
      const answered = await answer(call);
      return answered instanceof Response ? answered : Response.json(answered);
    }
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
}

async function finishHeldPage(
  body: VersionPage,
  cursor: string,
  release: (response: Response) => void,
): Promise<void> {
  const listings = vi.mocked(listAssetVersions).mock;
  const held = await vi.waitFor(() => {
    const asked = listings.calls.findLastIndex(([, options]) => options?.cursor === cursor);
    expect(asked).toBeGreaterThanOrEqual(0);
    return asked;
  });
  await act(async () => {
    release(Response.json(body));
    await vi.waitFor(() => expect(listings.settledResults[held]?.type).toBe('fulfilled'));
  });
}

function routeNotFound(): Response {
  return Response.json({ code: 'NOT_FOUND', message: 'Route not found' }, { status: 404 });
}

function renderTimeline() {
  return renderWithI18n(<FileTimeline path={PATH} onScreen />);
}

function versionRows() {
  return screen.getAllByTestId('file-version-row');
}

function renderingFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (remaining: number) => {
      if (remaining === 0) resolve();
      else requestAnimationFrame(() => step(remaining - 1));
    };
    step(count);
  });
}

function offeredAsUnavailable(button: HTMLElement | null): boolean | null {
  if (button === null) return null;
  return (button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled') === 'true';
}

beforeEach(() => {
  listCalls = [];
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('FileTimeline list', () => {
  test('lists the file’s versions newest first, badging only the current one, with who, size and source', async () => {
    serveVersions(() => ({
      items: [
        version('v3', 1, { current: true, source: 'editor_save', size: 512 }),
        version('v2', 90, {
          source: 'synced_folder',
          ...writtenBy('principal-bo', 'Bo Chen'),
          size: 3 * 1024,
        }),
        version('v1', 300, {
          source: 'agent',
          ...writtenBy('principal-ada', 'Ada Lovelace', 'Agent'),
          size: 2048,
        }),
      ],
      nextCursor: null,
    }));

    renderTimeline();
    await waitFor(() => expect(versionRows()[0]?.textContent).toContain('Ada Lovelace'));

    expect(await screen.findAllByTestId('file-version-row')).toHaveLength(3);
    const [newest, middle, oldest] = versionRows();
    if (!newest || !middle || !oldest) throw new Error('three version rows expected');
    expect(within(newest).getByText('Current')).toBeTruthy();
    expect(within(middle).queryByText('Current')).toBeNull();
    expect(within(oldest).queryByText('Current')).toBeNull();
    expect(newest.textContent).toContain('Ada Lovelace');
    expect(newest.textContent).toContain('Created');
    expect(newest.textContent).toContain('512 B');
    expect(middle.textContent).toContain('Bo Chen');
    expect(middle.textContent).toContain('From a synced folder');
    expect(middle.textContent).toContain('3 KiB');
    expect(oldest.textContent).toContain('Ada Lovelace');
    expect(oldest.textContent).toContain('By an agent');
    expect(oldest.textContent).not.toContain('agent-claude-code');
    expect(listCalls[0]).toEqual({ assetId: assetIdOf(PATH), cursor: null });
  });

  test('Show older pressed with the keyboard reads each next page by its cursor once, keeps visible focus while it loads, and ends on the first of the oldest versions', async () => {
    const olderPages: Record<string, VersionPage> = {
      'before-v5': { items: [version('v4', 600), version('v3', 660)], nextCursor: 'before-v3' },
      'before-v3': { items: [version('v2', 6000), version('v1', 6060)], nextCursor: null },
    };
    let held = Promise.withResolvers<void>();
    serveVersions(async ({ cursor }) => {
      if (cursor === null)
        return Response.json({
          items: [version('v6', 1, { current: true }), version('v5', 60)],
          nextCursor: 'before-v5',
        });
      await held.promise;
      return Response.json(olderPages[cursor]);
    });
    const showOlder = () => screen.getByRole('button', { name: 'Show older' });
    const listed = () =>
      versionRows().map((row) => row.closest('[data-version]')?.getAttribute('data-version'));
    const visiblyFocused = () =>
      document.activeElement?.matches(':focus-visible') ? document.activeElement : null;

    renderTimeline();
    await waitFor(() => expect(listed()).toEqual(['v6', 'v5']));
    versionRows()[1]?.focus();
    await userEvent.keyboard('{Tab}');
    for (const [cursor, versions] of [
      ['before-v5', ['v6', 'v5', 'v4', 'v3']],
      ['before-v3', ['v6', 'v5', 'v4', 'v3', 'v2', 'v1']],
    ] as const) {
      expect(visiblyFocused()).toBe(showOlder());
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(offeredAsUnavailable(showOlder())).toBe(true));
      await userEvent.keyboard('{Enter}');
      await renderingFrames(3);
      expect(visiblyFocused()).toBe(showOlder());

      held.resolve();
      await waitFor(() => expect(listed()).toEqual(versions));
      held = Promise.withResolvers<void>();
      expect(listCalls.filter((call) => call.cursor !== null).at(-1)).toEqual({
        assetId: assetIdOf(PATH),
        cursor,
      });
    }

    expect(listCalls.flatMap(({ cursor }) => cursor ?? [])).toEqual(['before-v5', 'before-v3']);
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
    await waitFor(() =>
      expect(visiblyFocused()).toBe(
        document.querySelector('[data-version="v2"] [data-testid="file-version-row"]'),
      ),
    );
    expect(screen.queryByText(/No earlier versions/)).toBeNull();
  });

  test('a last older page that lands after the person moved on leaves them where they are typing', async () => {
    const lastPage = Promise.withResolvers<Response>();
    serveVersions(({ cursor }) =>
      cursor === null
        ? { items: [version('v2', 1, { current: true })], nextCursor: 'last-page' }
        : lastPage.promise,
    );
    renderWithI18n(
      <>
        <textarea aria-label="Comment" />
        <FileTimeline path={PATH} onScreen />
      </>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Show older' }));
    const comment = screen.getByRole('textbox', { name: 'Comment' });
    await userEvent.click(comment);
    await userEvent.keyboard('half a sen');

    await finishHeldPage(
      { items: [version('v1', 60)], nextCursor: null },
      'last-page',
      lastPage.resolve,
    );
    await waitFor(() => expect(versionRows()).toHaveLength(2));
    await userEvent.keyboard('tence');

    expect(comment).toHaveValue('half a sentence');
  });

  test('a last older page that lands after the person moved to another version leaves focus on that version', async () => {
    const lastPage = Promise.withResolvers<Response>();
    serveVersions(({ cursor }) =>
      cursor === null
        ? { items: [version('v2', 1, { current: true })], nextCursor: 'last-page' }
        : lastPage.promise,
    );
    renderTimeline();
    await userEvent.click(await screen.findByRole('button', { name: 'Show older' }));
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    const [row] = versionRows();
    expect(document.activeElement).toBe(row);

    await finishHeldPage(
      { items: [version('v1', 60)], nextCursor: null },
      'last-page',
      lastPage.resolve,
    );
    await waitFor(() => expect(versionRows()).toHaveLength(2));

    expect(document.activeElement).toBe(row);
  });

  test('an older page that fails to load says so under Show older and keeps the versions already shown', async () => {
    serveVersions((call) =>
      call.cursor === null
        ? {
            items: [version('v4', 1, { current: true }), version('v3', 60)],
            nextCursor: 'older-page',
          }
        : publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable'),
    );

    renderTimeline();
    const showOlder = await screen.findByRole('button', { name: 'Show older' });
    const announcer = showOlder.parentElement?.querySelector('[role="status"]');
    expect(announcer?.textContent).toBe('');

    showOlder.focus();
    fireEvent.click(showOlder);

    expect(await screen.findByText('History unavailable')).toBe(announcer);
    expect(document.activeElement).toBe(showOlder);
    expect(versionRows()).toHaveLength(2);
    expect(offeredAsUnavailable(screen.getByRole('button', { name: 'Show older' }))).toBe(false);
  });

  test('a version recorded while the list is open appears on the next poll, above the ones already shown, though the browser wrongly reads offline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    let page: VersionPage = {
      items: [version('v2', 5, { current: true }), version('v1', 60)],
      nextCursor: null,
    };
    serveVersions(() => page);

    renderTimeline();
    await vi.waitFor(() => expect(versionRows()).toHaveLength(2));
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    page = {
      items: [
        version('v3', 0, { current: true, source: 'restored', restoredFrom: 'v1' }),
        version('v2', 5),
        version('v1', 60),
      ],
      nextCursor: null,
    };
    await act(() => vi.advanceTimersByTimeAsync(10_000));

    await vi.waitFor(() => expect(versionRows()).toHaveLength(3));
    const rows = versionRows();
    expect(within(rows[0] as HTMLElement).getByText('Current')).toBeTruthy();
    expect(rows.filter((row) => within(row).queryByText('Current') !== null)).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('Restored from an earlier version');
    expect(screen.queryByText('Loading timeline history')).toBeNull();
  });

  test('an older last page dropped by a refresh that replaced the list moves no focus when a later page lists its versions, and newer versions still arrive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const PAGE_SIZE = 3;
    const hoursAgo = (id: string, hours: number) => version(id, hours * 60);
    let recorded = Array.from({ length: PAGE_SIZE + 2 }, (_, index) =>
      hoursAgo(`a${index}`, 100 + index),
    );
    const pageAfter = (cursor: string | null): VersionPage => {
      const start =
        cursor === null
          ? 0
          : recorded.findIndex((entry) => `before-${entry.version}` === cursor) + 1;
      const items = recorded
        .slice(start, start + PAGE_SIZE)
        .map((entry, index) => ({ ...entry, current: start + index === 0 }));
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          start + PAGE_SIZE < recorded.length && last !== undefined
            ? `before-${last.version}`
            : null,
      };
    };
    const older = new Map(
      ['before-a2', 'before-n2'].map((cursor) => [cursor, Promise.withResolvers<Response>()]),
    );
    serveVersions(({ cursor }) => older.get(cursor ?? '')?.promise ?? pageAfter(cursor));
    const answerOlder = (cursor: string) =>
      finishHeldPage(pageAfter(cursor), cursor, (response) => older.get(cursor)?.resolve(response));
    const listed = () =>
      versionRows().map((row) => row.closest('[data-version]')?.getAttribute('data-version'));
    const showOlder = () => screen.getByRole('button', { name: 'Show older' });
    const pressShowOlder = async () => {
      showOlder().focus();
      fireEvent.click(showOlder());
      await act(() => vi.advanceTimersByTimeAsync(0));
    };

    renderTimeline();
    await vi.waitFor(() => expect(listed()).toHaveLength(PAGE_SIZE));
    await pressShowOlder();
    await vi.waitFor(() =>
      expect(listCalls.at(-1)).toEqual({ assetId: assetIdOf(PATH), cursor: 'before-a2' }),
    );

    recorded = [
      ...Array.from({ length: 5 }, (_, index) => hoursAgo(`n${index}`, index)),
      ...recorded,
    ];
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await vi.waitFor(() => expect(listed().at(0)).toBe('n0'));
    await pressShowOlder();
    await vi.waitFor(() => expect(listCalls.at(-1)?.cursor).toBe('before-n2'));
    await answerOlder('before-a2');
    expect(offeredAsUnavailable(showOlder())).toBe(true);
    expect(listed()).toEqual(['n0', 'n1', 'n2']);

    await answerOlder('before-n2');
    await vi.waitFor(() => expect(listed()).toContain('a0'));
    await pressShowOlder();
    await vi.waitFor(() => expect(listed()).toContain('a3'));

    expect(listed()).not.toContain('a4');
    recorded = [hoursAgo('newest', 0), ...recorded];
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await vi.waitFor(() => expect(listed().slice(0, 2)).toEqual(['newest', 'n0']));
    expect(listed()).toContain('a3');
    const focused = document.activeElement;
    expect({
      onShowOlder: focused === showOlder(),
      row: focused?.closest('[data-version]')?.getAttribute('data-version') ?? null,
    }).toEqual({ onShowOlder: true, row: null });
  });
});

describe('FileTimeline while versions keep arriving', () => {
  test('a selected and focused current version keeps its row, selection and focus when a new version takes its place as current', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    const save = (id: string, seconds: number, current = false) =>
      version(id, 0, { source: 'editor_save', createdAt: secondsAgo(seconds), current });
    let page: VersionPage = {
      items: [save('v4', 5, true), save('v3', 10), save('v2', 15), version('v1', 600)],
      nextCursor: null,
    };
    serveVersions(() => page);

    renderTimeline();
    await vi.waitFor(() => expect(versionRows()).toHaveLength(4));
    const rowOf = (id: string) =>
      document.querySelector<HTMLElement>(
        `[data-version="${id}"] [data-testid="file-version-row"]`,
      );
    const current = rowOf('v4');
    if (current === null) throw new Error('the current version should be listed');
    current.focus();
    fireEvent.click(current);
    expect(within(current).queryByText('Current')).not.toBeNull();

    page = {
      items: [
        save('v5', 2, true),
        save('v4', 5),
        save('v3', 10),
        save('v2', 15),
        version('v1', 600),
      ],
      nextCursor: null,
    };
    await act(() => vi.advanceTimersByTimeAsync(10_000));

    await vi.waitFor(() =>
      expect(
        versionRows().map((row) => row.closest('[data-version]')?.getAttribute('data-version')),
      ).toEqual(['v5', 'v4', 'v3', 'v2', 'v1']),
    );
    expect(rowOf('v4')).toBe(current);
    expect(within(current).queryByText('Current')).toBeNull();
    expect(current.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(current);
  });
});

describe('FileTimeline states', () => {
  test('a file with one version says no earlier versions exist and that versions are kept from when file history started, until a second version is listed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let page: VersionPage = {
      items: [version('v1', 60, { current: true, source: 'existing' })],
      nextCursor: null,
    };
    serveVersions(() => page);
    const noEarlierVersions = () =>
      screen.queryByText(
        'No earlier versions. Versions are kept from the day file history started.',
      );

    renderTimeline();

    await vi.waitFor(() => expect(noEarlierVersions()).toBeTruthy());
    const [only] = versionRows();
    expect(only?.textContent).toContain('2 KiB');
    expect(only?.textContent).not.toContain('·');

    page = {
      items: [version('v2', 0, { current: true }), version('v1', 60, { source: 'existing' })],
      nextCursor: null,
    };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await vi.waitFor(() => expect(versionRows()).toHaveLength(2));
    expect(noEarlierVersions()).toBeNull();
  });

  test('a browser whose server does not serve the list keeps the unavailable copy', async () => {
    serveVersions(() => routeNotFound());

    renderTimeline();

    expect(await screen.findByText('History unavailable')).toBeTruthy();
  });
});

describe('FileTimeline rows', () => {
  withAppStylesheet();

  test('a restore row names its source version and jumps to it, scrolling to and focusing that version', async () => {
    serveVersions(() => ({
      items: [
        version('v6', 1, { current: true, source: 'restored', restoredFrom: 'v5' }),
        version('v5', 20, { source: 'editor_save', size: 7 }),
        version('v4', 30, { source: 'editor_save' }),
        version('v3', 40, { source: 'editor_save' }),
        version('v2', 50, { source: 'editor_save' }),
        version('v1', 600, { source: 'upload' }),
      ],
      nextCursor: null,
    }));

    renderWithI18n(
      <div style={{ height: 220 }}>
        <FileTimeline path={PATH} onScreen />
      </div>,
    );

    const jump = await screen.findByTestId('file-version-restored-from');
    expect(jump.textContent).toMatch(/^Restored to the version from /);
    expect(jump.getAttribute('title')).toBe(jump.textContent);

    const origin = screen.getByRole('list', { name: 'Versions' }).parentElement;
    const target = versionRows()[1];
    if (!origin || !target)
      throw new Error('Expected the scrolling version list and its source row');
    expect(target.textContent).toContain('7 B');
    const targetTopInScrollport = () =>
      target.getBoundingClientRect().top - origin.getBoundingClientRect().top;
    const centeredTop = (origin.clientHeight - target.getBoundingClientRect().height) / 2;
    expect(origin.scrollHeight).toBeGreaterThan(origin.clientHeight);
    expect(targetTopInScrollport()).toBeGreaterThan(centeredTop);
    expect(targetTopInScrollport() + target.getBoundingClientRect().height).toBeLessThanOrEqual(
      origin.clientHeight,
    );

    await act(async () => {
      await userEvent.click(page.getByTestId('file-version-restored-from'));
    });

    expect(target).toHaveFocus();
    expect(targetTopInScrollport()).toBeCloseTo(centeredTop, 0);
  });

  test('in a narrow panel, a restore row’s link to its source stays inside its row and ends in an ellipsis', async () => {
    serveVersions(() => ({
      items: [
        version('v3', 1, { current: true, source: 'restored', restoredFrom: 'v1' }),
        version('v2', 30),
        version('v1', 600),
      ],
      nextCursor: null,
    }));
    renderWithI18n(
      <div style={{ width: 300, height: 400 }}>
        <FileTimeline path={PATH} onScreen />
      </div>,
    );
    const link = page.getByTestId('file-version-restored-from');
    await expect.element(link).toBeVisible();
    const button = link.element();
    const row = button.parentElement;
    const scroller = page.getByRole('list', { name: 'Versions' }).element().parentElement;
    if (row === null || scroller === null)
      throw new Error('Expected the restore row inside the scrolling version list');
    const label = page.getByText(/^Restored to the version from /).element();
    const { display, overflowX, textOverflow } = getComputedStyle(label);
    const words = document.createRange();
    words.selectNodeContents(label);

    expect({
      cutShort: label.scrollWidth > label.clientWidth,
      cutWith: { display, overflowX, textOverflow },
      startsInView: words.getBoundingClientRect().left >= button.getBoundingClientRect().left - 0.5,
      endsInView: label.getBoundingClientRect().right <= button.getBoundingClientRect().right + 0.5,
      staysInRow: button.getBoundingClientRect().right <= row.getBoundingClientRect().right,
      listScrollsSideways: scroller.scrollWidth > scroller.clientWidth,
    }).toEqual({
      cutShort: true,
      cutWith: { display: 'block', overflowX: 'hidden', textOverflow: 'ellipsis' },
      startsInView: true,
      endsInView: true,
      staysInRow: true,
      listScrollsSideways: false,
    });
  });

  test('a restore row whose source is not loaded yet names no version to jump to', async () => {
    serveVersions(() => ({
      items: [version('v9', 1, { current: true, source: 'restored', restoredFrom: 'v1' })],
      nextCursor: 'older-page',
    }));

    renderTimeline();

    const [row] = await screen.findAllByTestId('file-version-row');
    expect(row?.textContent).toContain('Restored from an earlier version');
    expect(screen.queryByTestId('file-version-restored-from')).toBeNull();
  });
});

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

test.each([
  {
    problem: 'does not serve the version list',
    answer: () => {
      const missing = publicApiErrorEnvelope('NOT_FOUND', PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE);
      return new Response(missing.body, { status: missing.status, headers: missing.headers });
    },
    copy: 'Update OpenKnowledge Desktop to keep working with this brain',
  },
  {
    problem: 'returns a version list without items',
    answer: () => Response.json({ nextCursor: null }),
    copy: "This version of OpenKnowledge cannot read the server's answer. Update the OpenKnowledge desktop app, then try again.",
  },
])('Desktop suggests an update when the server $problem', async ({ answer, copy }) => {
  const CLOUD_SERVER = issued(parseCloudServer('https://ok.example.com'));
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
  });
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: { config: {} } });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerCloud('brains.assets.lookup', () =>
    assetItem(PATH, {
      path: PATH,
      id: assetIdOf(PATH),
      contentType: 'image/png',
      size: 1,
      etag: '"diagram"',
      link: 'https://files.example/diagram.png',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    }),
  );
  endpoint.answerCloud('brains.assets.versions.list', answer);
  endpoint.answerCloud('brains.members.list', () => {
    const unavailable = publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'Unavailable');
    return new Response(unavailable.body, {
      status: unavailable.status,
      headers: unavailable.headers,
    });
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'account-a' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    name: 'Cloud brain',
  });

  renderWithI18n(<FileTimeline path={PATH} onScreen />);

  expect(await screen.findByText(copy)).toBeTruthy();
  expect(screen.queryByText('History unavailable')).toBeNull();
});
