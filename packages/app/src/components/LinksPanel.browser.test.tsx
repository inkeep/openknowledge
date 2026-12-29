import { CloudServerSchema, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { resolveLinkTargetIntent } from '@/components/link-target-intent';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { LINT_NAV_EVENT } from '@/editor/lint-nav';
import { consumePendingSourceNavigation } from '@/editor/source-editor-navigation';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import {
  brainApiQuery,
  brainApiRoute,
  createsPage,
  pageCreatedAnswer,
} from '@/test-utils/brain-api-fetch.test-helper';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const pageListState = vi.hoisted(() => ({ current: null as PageList | null }));

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListState.current ?? pageListDouble({ pages: new Set(['notes.md']) }),
}));

const { LinksPanel } = await import('./LinksPanel');
const { queryClient } = await import('@/lib/data/query-client');
const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');

const MAIL = 'mailto:team@example.com';
const PAGE = 'https://app.openknowledge.com/acme/team-wiki/~/plan';
const JETBRAINS = 'jetbrains://idea/navigate/reference?project=example&path=src/Main.java';
const LISTING_ERROR = 'The file list could not be loaded.';

let opened: unknown[][];
let servedPath: string;
let forwardItems: readonly unknown[];
let backlinksAnswer: () => Response;
let forwardAssets: readonly unknown[] | undefined;
let failing: ReadonlyMap<string, string>;
let createdPath: string;

function external(url: string, title = url) {
  return { kind: 'external', url, title };
}

function backlinksOf(items: readonly unknown[]): Response {
  return Response.json({ items, unindexedDocuments: [], unindexedDocumentCount: 0 });
}

beforeEach(() => {
  opened = [];
  servedPath = 'notes.md';
  forwardItems = [external(MAIL)];
  backlinksAnswer = () => backlinksOf([]);
  forwardAssets = [];
  failing = new Map();
  createdPath = '';
  pageListState.current = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (createsPage(input, init)) return pageCreatedAnswer(createdPath);
      if (brainApiQuery(input).get('path') !== servedPath)
        return new Response(null, { status: 404 });
      const route = brainApiRoute(input);
      const failure = failing.get(route ?? '');
      if (failure !== undefined)
        return Response.json({ code: 'SERVICE_UNAVAILABLE', message: failure }, { status: 503 });
      switch (route) {
        case 'links/forward':
          return Response.json({ items: forwardItems, assets: forwardAssets });
        case 'links/backlinks':
          return backlinksAnswer();
        default:
          return new Response(null, { status: 404 });
      }
    }),
  );
});

function stubDesktopBridge(): void {
  vi.stubGlobal('okDesktop', {
    shell: {
      openExternal: async (...call: unknown[]) => {
        opened.push(call);
      },
    },
  });
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

test('Outgoing opens the addresses the app may open, shows the others, and counts only the links it can show', async () => {
  forwardItems = [
    { kind: 'tag', name: 'roadmap' },
    external(MAIL),
    external(PAGE),
    external(JETBRAINS),
    external('cursor://example/notes'),
    external('cursor://example/release', 'Release notes'),
  ];
  renderWithI18n(<LinksPanel documentPath="notes.md" />);
  expect(await screen.findByRole('button', { name: 'Outgoing 5' })).toBeVisible();

  const [mail, brainPage, jetbrains] = [MAIL, PAGE, JETBRAINS].map((url) =>
    screen.getByRole('link', { name: `${url} (opens in a new tab or window)` }),
  );
  expect(screen.getAllByRole('link')).toEqual([mail, brainPage, jetbrains]);
  expect(jetbrains).toBeVisible();
  expect(jetbrains).toHaveAttribute('href', JETBRAINS);
  expect(jetbrains).toHaveAttribute('target', '_blank');
  expect(screen.getByRole('button', { name: 'cursor://example/notes' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Release notes' })).toBeDisabled();
  expect(screen.getByText('cursor://example/release')).toBeVisible();

  stubDesktopBridge();
  expect(fireEvent.click(mail)).toBe(false);
  expect(
    fireEvent(mail, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })),
  ).toBe(false);
  expect(opened.map(([url]) => url)).toEqual([MAIL, MAIL]);

  opened = [];
  expect(fireEvent.click(brainPage)).toBe(false);
  expect(opened).toEqual([[PAGE, { newWindow: true }]]);
});

test('a web link in the Links panel shows where the keyboard is in forced colors', async () => {
  forwardItems = [external('https://example.com/docs')];
  await emulateForcedColors('light');
  renderWithI18n(
    <>
      <button type="button">Before the panel</button>
      <LinksPanel documentPath="notes.md" />
    </>,
  );
  const link = await screen.findByRole('link', {
    name: 'https://example.com/docs (opens in a new tab or window)',
  });
  await userEvent.click(screen.getByRole('button', { name: 'Before the panel' }));

  for (let press = 0; press < 12 && document.activeElement !== link; press += 1) {
    await userEvent.tab();
  }

  expect(link).toHaveFocus();
  expect(getComputedStyle(link).outlineStyle).not.toBe('none');
});

test('a click on a file of the local brain in the Links panel leaves the file to the app, also when its address looks like a brain page', async () => {
  const server = 'http://127.0.0.1:5200';
  enterBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server,
  });
  const file = `${server}/acme/wiki/~/plan.pdf`;
  forwardItems = [external(file)];
  renderWithI18n(<LinksPanel documentPath="notes.md" />);
  const link = await screen.findByRole('link', {
    name: `${file} (opens in its default app or shows it in its folder)`,
  });
  stubDesktopBridge();

  expect(fireEvent.click(link)).toBe(true);
  expect(opened).toEqual([]);
});

test.each([
  [
    'desktop',
    "This version of OpenKnowledge can't show these links. Update the app, then try again.",
  ],
  [
    'web',
    "This version of OpenKnowledge can't show these links. Reload the page to get the latest version.",
  ],
])(
  'Outgoing distinguishes unsupported links from a page with no links on %s',
  async (host, message) => {
    if (host === 'desktop') {
      stubDesktopBridge();
      installClients(
        createDesktopClients({
          cloudServer: CloudServerSchema.parse(window.location.origin),
          ...createLocalEndpointStandIn().inputs,
          fetch: (url, init) => fetch(url, init),
        }),
      );
      const brainId =
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses');
      enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
    }
    forwardItems = [{ kind: 'tag', name: 'roadmap' }];
    renderWithI18n(<LinksPanel documentPath="notes.md" />);

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Outgoing' })).toBeVisible();
    expect(screen.queryByText("This page doesn't link to anything yet.")).toBeNull();
  },
);

test('unfamiliar assets do not make the assets section look empty', async () => {
  forwardItems = [];
  forwardAssets = [{ kind: 'generated' }];
  renderWithI18n(<LinksPanel documentPath="notes.md" />);
  expect(await screen.findByText(/can't show these links/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Assets' })).toBeVisible();
  expect(screen.queryByText('This page references no assets.')).toBeNull();
});

test('Outgoing rows follow the status the server gives each link, not a page with a matching slug', async () => {
  const pageList = pageListDouble({
    pages: new Set(['notes.md', 'guides/setup-guide.md']),
    pagesBySlug: new Map([['setup-guide', 'guides/setup-guide.md']]),
    pagesByBasename: new Map([['setup-guide', 'guides/setup-guide.md']]),
    folderPaths: new Set(['guides']),
  });
  expect(resolveLinkTargetIntent('setup-guide', pageList)).toMatchObject({
    kind: 'navigate',
    hashPath: 'guides/setup-guide.md',
  });
  pageListState.current = pageList;
  forwardItems = [
    { kind: 'missing_document', target: 'setup-guide', anchor: null },
    { kind: 'missing_document', target: 'board.excalidraw', anchor: null },
    { kind: 'folder', target: 'guides', path: 'guides' },
    {
      kind: 'document',
      target: 'guides/setup-guide.md',
      id: '00000000-0000-4000-8000-0000000000a1',
      path: 'guides/setup-guide.md',
      title: 'Setup Guide',
      anchor: null,
    },
  ];
  renderWithI18n(<LinksPanel documentPath="notes.md" />);

  const resolved = await screen.findByRole('link', { name: /Setup Guide/ });
  expect(resolved.getAttribute('href')).toContain('guides/setup-guide');

  const missing = screen.getByRole('button', {
    name: 'Missing page: setup-guide. Click to create.',
  });
  expect(missing.tagName).toBe('BUTTON');
  expect(missing.closest('a')).toBeNull();
  expect(
    screen
      .getAllByRole('link')
      .filter((link) => link.getAttribute('href')?.includes('guides/setup-guide')),
  ).toEqual([resolved]);

  expect(screen.getByRole('button', { name: 'Missing board: board.excalidraw.' })).toBeDisabled();
  expect(screen.getAllByRole('button', { name: /^Missing page/ })).toEqual([missing]);

  const folder = screen.getByRole('link', {
    name: 'Folder target: guides. Click to open the overview.',
  });
  expect(folder.getAttribute('href')).toContain('guides');
});

test('a link whose heading is encoded shows the heading, and Outgoing opens it', async () => {
  const link = {
    kind: 'document',
    target: 'Friday.md',
    id: '00000000-0000-4000-8000-0000000000f1',
    path: 'Friday.md',
    title: 'Plan for Friday',
    anchor: 'Phase%20One',
  };
  forwardItems = [link];
  backlinksAnswer = () =>
    backlinksOf([{ id: link.id, path: 'review.md', title: 'Review', anchor: 'Costs%7CBudget' }]);
  renderWithI18n(<LinksPanel documentPath="notes.md" />);

  expect(await screen.findByRole('link', { name: 'Plan for Friday' })).toHaveAttribute(
    'href',
    '#/Friday.md#Phase%20One',
  );
  expect(screen.getByText('· #Phase One')).toBeVisible();
  expect(await screen.findByText('· #Costs|Budget')).toBeVisible();
});

test('creating a missing link target opens the path the server chose', async () => {
  const addPage = vi.fn();
  pageListState.current = pageListDouble({ pages: new Set(['notes.md']), addPage });
  forwardItems = [{ kind: 'missing_document', target: 'setup-guide', anchor: null }];
  createdPath = 'chosen/setup-guide.md';
  window.location.hash = '#/notes.md';
  renderWithI18n(<LinksPanel documentPath="notes.md" />);
  fireEvent.click(
    await screen.findByRole('button', { name: 'Missing page: setup-guide. Click to create.' }),
  );
  await waitFor(() => expect(addPage).toHaveBeenCalledOnce());
  expect(addPage.mock.calls[0]?.[0]).toBe(createdPath);
  expect(window.location.hash).toBe('#/chosen/setup-guide.md');
});

test('files that exist, are gone or were left out on purpose each say so, and each reference is a row that goes to its line', async () => {
  forwardAssets = [
    { kind: 'generated' },
    {
      kind: 'untracked',
      target: 'dist/bundle.js',
      path: 'dist/bundle.js',
      references: [{ role: 'link', line: 4, column: 2 }],
    },
    {
      kind: 'missing',
      target: 'gone.png',
      reason: 'no_such_asset',
      references: [
        { role: 'image', line: 6, column: 0 },
        { role: 'link', line: 9, column: 4 },
        { role: 'link', line: 11, column: 1 },
      ],
    },
    {
      kind: 'resolved',
      target: 'assets/logo.png',
      id: 'ast_logo',
      path: 'assets/logo.png',
      references: [{ role: 'image', line: 7, column: 0 }],
    },
    {
      kind: 'missing',
      target: 'ignored/draft.png',
      reason: 'excluded',
      references: [{ role: 'image', line: 8, column: 0 }],
    },
  ];
  const navigations: unknown[] = [];
  const onNav = (event: Event) => navigations.push((event as CustomEvent).detail);
  window.addEventListener(LINT_NAV_EVENT, onNav);
  try {
    renderWithI18n(<LinksPanel documentPath="notes.md" />);
    const row = await screen.findByRole('button', {
      name: 'File dist/bundle.js, line 5. Go to reference.',
    });
    const firstReference = screen.getByRole('button', {
      name: 'Missing image gone.png, line 7. Go to reference.',
    });
    const secondReference = screen.getByRole('button', {
      name: 'Missing file gone.png, line 10. Go to reference.',
    });
    const thirdReference = screen.getByRole('button', {
      name: 'Missing file gone.png, line 12. Go to reference.',
    });
    expect(
      screen.getByRole('button', { name: 'Image assets/logo.png, line 8. Go to reference.' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'Excluded image ignored/draft.png, line 9. Go to reference.',
      }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show 1 more' })).toBeNull();
    expect(screen.getAllByText('Missing')).toHaveLength(3);
    expect(screen.getAllByText('Excluded')).toHaveLength(1);
    expect(screen.queryByText('Unresolvable')).toBeNull();
    fireEvent.click(row);
    expect(navigations).toEqual([
      expect.objectContaining({ documentPath: 'notes.md', line: 5, column: 3 }),
    ]);
    expect(consumePendingSourceNavigation('notes.md')).toEqual({
      kind: 'lint',
      detail: expect.objectContaining({ documentPath: 'notes.md', line: 5, column: 3 }),
    });
    fireEvent.click(firstReference);
    fireEvent.click(secondReference);
    fireEvent.click(thirdReference);
    expect(navigations.slice(1)).toEqual([
      expect.objectContaining({ line: 7, column: 1 }),
      expect.objectContaining({ line: 10, column: 5 }),
      expect.objectContaining({ line: 12, column: 2 }),
    ]);
  } finally {
    window.removeEventListener(LINT_NAV_EVENT, onNav);
  }
});

test.each([
  { route: 'links/backlinks', failed: ['Backlinks'], counted: ['Outgoing 1', 'Assets 0'] },
  { route: 'links/forward', failed: ['Outgoing', 'Assets'], counted: ['Backlinks 0'] },
])(
  'when $route cannot be read, $failed say so with no count, and the other sections keep theirs',
  async ({ route, failed, counted }) => {
    retryReadsAtOnce();
    failing = new Map([[route, 'The link index is not ready']]);
    renderWithI18n(<LinksPanel documentPath="notes.md" />);

    await waitFor(() =>
      expect(screen.getAllByText('The link index is not ready')).toHaveLength(failed.length),
    );
    for (const name of [...failed, ...counted])
      expect(await screen.findByRole('button', { name })).toBeVisible();
  },
);

const json = { 'content-type': 'application/json' };

test.each([
  {
    answer: 'was cut off',
    reply: () => new Response('{"items":[{"path":"else', { headers: json }),
    shown: 'Failed to load backlinks',
  },
  {
    answer: 'came from a proxy',
    reply: () => new Response('<h1>Sign in</h1>', { status: 403 }),
    shown: 'Failed to load backlinks',
  },
  {
    answer: 'has no list',
    reply: () => new Response('{}', { headers: json }),
    shown:
      "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
  },
  {
    answer: 'is a refusal',
    reply: () => Response.json({ code: 'FORBIDDEN', message: 'Ask the owner.' }, { status: 403 }),
    shown: 'Ask the owner.',
  },
])('backlinks whose answer $answer show "$shown"', async ({ reply, shown }) => {
  retryReadsAtOnce();
  backlinksAnswer = reply;
  renderWithI18n(<LinksPanel documentPath="notes.md" />);

  expect(await screen.findByText(shown)).toBeVisible();
});

test('a response without assets says so and keeps the outgoing links', async () => {
  forwardItems = [external('https://example.com')];
  forwardAssets = undefined;
  renderWithI18n(<LinksPanel documentPath="notes.md" />);

  expect(await screen.findByText("Asset details aren't available yet.")).toBeTruthy();
  expect(screen.getByRole('link', { name: /example\.com/ })).toBeTruthy();
});

test('an .mdx page shows the links of its own file', async () => {
  servedPath = 'draft.mdx';
  pageListState.current = pageListDouble({ pages: new Set([servedPath]) });
  renderWithI18n(<LinksPanel documentPath={servedPath} />);

  expect(await screen.findByRole('button', { name: 'Outgoing 1' })).toBeVisible();
  expect(await screen.findByRole('button', { name: 'Backlinks 0' })).toBeVisible();
});

test('while the link index is building, Backlinks says so and asks again after the wait the server names', async () => {
  const retryAfterSeconds = 45;
  let asked = 0;
  backlinksAnswer = () => {
    asked += 1;
    return asked < 3
      ? Response.json(
          {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Link index is building',
            data: { reason: 'index_building', retryAfterSeconds },
          },
          { status: 503, headers: { 'Retry-After': String(retryAfterSeconds) } },
        )
      : backlinksOf([
          {
            id: '00000000-0000-4000-8000-0000000000e1',
            path: 'elsewhere.md',
            title: 'Elsewhere',
            anchor: null,
          },
        ]);
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  renderWithI18n(<LinksPanel documentPath="notes.md" />);

  const status = await vi.waitFor(() => screen.getByText('Preparing links'));
  expect(status.getAttribute('role')).toBe('status');
  expect(screen.queryByText('Link index is building')).toBeNull();
  await vi.waitFor(() => screen.getByRole('button', { name: 'Outgoing 1' }));
  await act(() => vi.advanceTimersByTimeAsync((retryAfterSeconds * 1000) / 2));
  expect(asked).toBe(1);

  await act(() => vi.advanceTimersByTimeAsync(retryAfterSeconds * 1000));
  await vi.waitFor(() => expect(asked).toBe(2));
  expect(await vi.waitFor(() => screen.getByText('Preparing links'))).toBeVisible();

  await act(() => vi.advanceTimersByTimeAsync(retryAfterSeconds * 1000));
  await vi.waitFor(() => screen.getByText('Elsewhere'));
  expect(asked).toBe(3);
  expect(screen.queryByText('Preparing links')).toBeNull();
});

test('a failed file listing shows in every section with a retry, whether or not the page was known', async () => {
  const refetch = vi.fn(async () => 'failed' as const);
  pageListState.current = pageListDouble({
    pages: new Set(['draft']),
    documentIndex: documentIndexOf(new Set(), false),
    listed: false,
    error: LISTING_ERROR,
    refetch,
  });
  const { container, rerender } = renderWithI18n(<LinksPanel documentPath="draft" />);

  for (const documentPath of ['draft', 'notes/plan']) {
    rerender(<LinksPanel documentPath={documentPath} />);
    expect(screen.getAllByText(LISTING_ERROR), documentPath).toHaveLength(3);
    expect(
      [...container.querySelectorAll('[aria-busy]')].map((part) => part.getAttribute('aria-busy')),
      documentPath,
    ).toEqual(['false', 'false', 'false']);
    refetch.mockClear();
    fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]);
    expect(refetch, documentPath).toHaveBeenCalledTimes(1);
  }
});

expectPageListDoublesToConform('usePageList');

test('Show more brings in the links past the first five', async () => {
  forwardItems = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'].map((title) =>
    external(`https://example.com/${title}`, title),
  );
  renderWithI18n(<LinksPanel documentPath="notes.md" />);
  const more = await screen.findByRole('button', { name: 'Show 2 more' });
  expect(screen.queryByRole('link', { name: /^six/ })).toBeNull();

  await userEvent.click(more);

  expect(await screen.findByRole('link', { name: /^six/ })).toBeVisible();
  expect(screen.getByRole('link', { name: /^seven/ })).toBeVisible();
});

test('a backlink opens its source page without the section it points to', async () => {
  backlinksAnswer = () =>
    backlinksOf([
      {
        id: '00000000-0000-4000-8000-0000000000e1',
        path: 'field/review.md',
        title: 'Review',
        anchor: 'Findings',
      },
    ]);
  renderWithI18n(<LinksPanel documentPath="notes.md" />);

  expect(await screen.findByRole('link', { name: 'Review' })).toHaveAttribute(
    'href',
    '#/field/review.md',
  );
});
