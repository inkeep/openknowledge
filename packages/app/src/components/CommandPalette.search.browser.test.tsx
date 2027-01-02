import { commentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { type ComponentType, useEffect, useState } from 'react';
import type { RootOptions } from 'react-dom/client';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { setCommentsAvailable } from '@/comments/provider';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { Button } from '@/components/ui/base-button';
import { CommandGroup, CommandItem } from '@/components/ui/command';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { setEditorDocument } from '@/editor/extensions/doc-context';
import { __resetMentionDirectoryForTests } from '@/editor/mentions/mention-discovery';
import {
  __resetPageListCacheForTests,
  beginPageListRefresh,
  setPageListCache,
} from '@/editor/page-list-cache';
import {
  buildSeededPatternDProvider,
  fakeClipboard,
} from '@/editor/pattern-d-provider.test-helper';
import { currentRoute } from '@/lib/app-route';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { queryClient } from '@/lib/data/query-client';
import { replaceHashWithoutNavigation } from '@/lib/doc-hash';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { schedulePagePoll } from '@/lib/page-polling';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { __resetViewMenuStateForTests, setViewMenuState } from '@/lib/view-menu-state-store';
import { skillsPage } from '@/test-utils/brain-stand-in.test-helper';
import { centerOf, tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { replaceRawBody } from '../../../server/src/bridge-intake.ts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { recordStatusMessages } from '../../tests/foundation/status-messages.test-helper';
import { loadOmnibarRecents, saveOmnibarRecents } from './command-palette-recents';
import { type PaletteBrainSwitch, PaletteBrainSwitchContext } from './palette-brain-switch';
import { PaletteSettingsContext, type PaletteSettingsProps } from './palette-settings';

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const EMPTY_FOOTER = /^No matches\./;
const COMMAND = 'Show hidden files';
const RETRY_AFTER_SECONDS = 1;
const SEARCH_FAILURE =
  /^(Try again later\.|Search is unavailable|Search is still being prepared|Not available offline|This brain's server is older|Available when setup finishes)/;
const originalUrl = window.location.href;
let listing = pageListDouble();
const openTargetTransition = vi.fn();

vi.mock(import('@/lib/page-polling'), { spy: true });
vi.mock(import('./command-palette-search'), { spy: true });

const searchConnections = vi.hoisted(() => ({
  held: undefined as PromiseWithResolvers<void>[] | undefined,
}));

vi.mock(import('@/lib/brain-api-support'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    connectBrainApi: async (...call: Parameters<typeof actual.connectBrainApi>) => {
      const [, options] = call;
      if (options?.observe !== undefined && searchConnections.held !== undefined) {
        const connection = Promise.withResolvers<void>();
        searchConnections.held.push(connection);
        await connection.promise;
      }
      return actual.connectBrainApi(...call);
    },
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => listing };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useOpenBlobRunner: () => null,
    useDocumentContext: () => ({
      openTargetTransition,
      isRenamedSinceListed: () => false,
      activePath: 'notes',
      activeTarget: { kind: 'doc', target: 'notes', documentPath: 'notes' },
    }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return { ...actual, useHandoffDispatch: () => ({ dispatch: async () => {} }) };
});

const { HIDDEN_FILES_PALETTE_ROW } = await import('@/lib/command-menu-parity.test-helper');
const { buildPatternDConstructorOptions } = await import('@/editor/TiptapEditor');
const { CommandPalette } = await import('./CommandPalette');
const {
  COMMAND_PALETTE_SEARCH_TIMEOUT_MS,
  COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS,
  fetchBrainSearchEntries,
} = await import('./command-palette-search');

beforeEach(() => {
  openTargetTransition.mockClear();
  listing = pageListDouble();
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  setBrowserBrainId(BRAIN_ID);
  setViewMenuState({ hiddenFilesOffered: true, canChangeShowHiddenFiles: true });
  resetBrainApiReportsForTests();
});

afterEach(() => {
  cleanup();
  __resetViewMenuStateForTests();
  __resetServerCapabilitiesStoreForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalUrl);
});

const SEARCH_UNAVAILABLE_CODES = {
  index_building: 'DERIVED_INDEX_BUILDING',
  transient: 'DERIVED_INDEX_UNAVAILABLE',
  index_paused: 'DERIVED_INDEX_PAUSED',
  disabled: 'FEATURE_DISABLED',
} as const;

const NAMES_A_WAIT: ReadonlySet<string> = new Set(['index_building', 'transient']);

const SERVER_DEFAULT_RETRY_AFTER_SECONDS = 2;

function indexBuilding(answer: {
  readonly reason: keyof typeof SEARCH_UNAVAILABLE_CODES;
  readonly retryAfterSeconds?: number;
}): Response {
  const retryAfterSeconds =
    answer.retryAfterSeconds ??
    (NAMES_A_WAIT.has(answer.reason) ? SERVER_DEFAULT_RETRY_AFTER_SECONDS : undefined);
  return Response.json(
    {
      code: SEARCH_UNAVAILABLE_CODES[answer.reason],
      message: 'Project search index is building',
      ...(retryAfterSeconds === undefined ? {} : { data: { retryAfterSeconds } }),
    },
    {
      status: 503,
      ...(retryAfterSeconds === undefined
        ? {}
        : { headers: { 'Retry-After': String(retryAfterSeconds) } }),
    },
  );
}

function stubBrainSearch(
  answer: (call: number, query: string) => Response | Promise<Response>,
  brainId = BRAIN_ID,
): () => number {
  let calls = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (!url.pathname.endsWith(`/brains/${brainId}/search`)) {
      return Response.json(skillsPage([]));
    }
    calls += 1;
    const call = calls;
    const { query } = (await new Request(input, init).json()) as { query: string };
    return answer(call, query);
  });
  return () => calls;
}

async function typeInPalette(query: string) {
  renderWithI18n(<CommandPalette open onOpenChange={() => {}} />);
  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await userEvent.fill(dialog.getByRole('combobox'), query);
  return dialog;
}

async function searchPalette(
  query: string,
  results: { kind: 'document'; path: string; title: string }[] = [],
  brainSwitch: PaletteBrainSwitch | null = null,
  settings: ComponentType<PaletteSettingsProps> | null = null,
  onRecoverableError?: RootOptions['onRecoverableError'],
) {
  const response = Response.json({ items: results });
  const search = vi
    .fn(async () => response)
    .mockResolvedValueOnce(
      indexBuilding({ reason: 'index_building', retryAfterSeconds: RETRY_AFTER_SECONDS }),
    );
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname.endsWith(`/brains/${BRAIN_ID}/search`)) {
      const request = new Request(input, init);
      expect(request.method).toBe('QUERY');
      expect(await request.json()).toMatchObject({ query });
      return search();
    }
    return Response.json({ items: [], truncated: false });
  });

  renderWithI18n(
    <PaletteBrainSwitchContext value={brainSwitch}>
      <PaletteSettingsContext value={settings}>
        <CommandPalette open onOpenChange={() => {}} />
      </PaletteSettingsContext>
    </PaletteBrainSwitchContext>,
    { onRecoverableError },
  );

  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const preparing = dialog.getByText('Preparing search', { exact: true });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await userEvent.fill(dialog.getByRole('combobox'), query);
  await expect.element(preparing).toBeVisible();
  expect(response.bodyUsed).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(RETRY_AFTER_SECONDS * 1000));
  await expect.element(preparing).not.toBeInTheDocument();
  expect(response.bodyUsed).toBe(true);
  expect(dialog.getByText(SEARCH_FAILURE).query()).toBeNull();
  return dialog;
}

const plan = {
  kind: 'document',
  id: 'doc_01m991fh9yev8bsxrk897n4e4q',
  path: 'Plan.md',
  title: 'Plan',
};

test.each(['search', 'file name', 'tag'])(
  'opens the same page when a %s result moves and its old name is reused',
  async (source) => {
    saveOmnibarRecents([]);
    if (source === 'file name') {
      listing = pageListDouble({
        pages: new Set([plan.path]),
        pageMeta: new Map([[plan.path, { docId: plan.id, modified: '2026-01-01', size: 42 }]]),
      });
    }
    if (source === 'tag') {
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
          window.location.href,
        );
        const items = pathname.endsWith('/tags/documents')
          ? [{ ...plan, matchingTags: ['topic'] }]
          : pathname.endsWith('/tags')
            ? [{ name: 'topic', count: 1, isLeaf: true }]
            : [];
        return Response.json({ items, nextCursor: null });
      });
    } else {
      stubBrainSearch(() =>
        source === 'search'
          ? Response.json({ items: [plan] })
          : indexBuilding({ reason: 'index_building' }),
      );
    }
    const dialog = await typeInPalette(source === 'tag' ? 'tag:topic' : 'Plan');
    const result = dialog.getByTestId(
      source === 'tag' ? 'command-palette-tag-doc-Plan.md' : 'command-palette-nav-file-Plan.md',
    );
    await expect.element(result).toBeVisible();
    onTestFinished(__resetPageListCacheForTests);
    setPageListCache({
      pages: new Set([plan.path, 'Archive/Draft.md']),
      pagesByDocId: new Map([
        [plan.id, 'Archive/Draft.md'],
        ['doc_01m991fh9yev8bsxrk897n4e4r', plan.path],
      ]),
      pagesBySlug: new Map(),
      folderPaths: new Set(['Archive']),
    });
    await result.click();
    expect(currentRoute()).toBe('#/Archive/Draft.md');
    expect(loadOmnibarRecents().map(({ path }) => path)).toEqual(['Archive/Draft.md']);
  },
);

test('while the page list is being read again, a search result still leads to the page it was found in', async () => {
  stubBrainSearch(() => Response.json({ items: [plan] }));
  const dialog = await typeInPalette('Plan');
  const result = dialog.getByTestId(`command-palette-nav-file-${plan.path}`);
  await expect.element(result).toBeVisible();
  onTestFinished(__resetPageListCacheForTests);
  setPageListCache({
    pages: new Set([plan.path]),
    pagesByDocId: new Map([[plan.id, plan.path]]),
    pagesBySlug: new Map(),
    folderPaths: new Set(),
  });
  beginPageListRefresh();
  await result.click();
  expect(currentRoute()).toBe('#/Plan.md');
  expect(openTargetTransition).toHaveBeenCalledWith(
    expect.objectContaining({ documentPath: plan.path }),
    expect.objectContaining({ itemId: plan.id, followsItem: true }),
  );
});

test('opens an unlisted search result by its document ID and marks the passage where the server sends it', async () => {
  const snippet = 'The spillway drops to the river.';
  stubBrainSearch(() => Response.json({ items: [{ ...plan, snippet }] }));
  const dialog = await typeInPalette('spillway');
  await dialog.getByTestId('command-palette-nav-file-Plan.md').click();
  expect(openTargetTransition).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'doc', documentPath: plan.path }),
    expect.objectContaining({ itemId: plan.id }),
  );
  expect(currentRoute()).toBe('#/Plan.md');

  const moved = 'Archive/Draft.md';
  const shared = buildSeededPatternDProvider('moved-result', (doc) => {
    replaceRawBody(doc, snippet);
    doc.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, plan.id);
  });
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider: shared.provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
    }),
  );
  const pane = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => {
    unregisterEditor(moved, editor);
    editor.destroy();
    shared.cleanup();
    pane.remove();
  });
  editor.mount(pane);
  setEditorDocument(editor, shared.ydoc);
  replaceHashWithoutNavigation(`#/${moved}`, 'permanent');
  registerEditor(moved, editor);
  await expect
    .poll(() => editor.view.dom.querySelector('.ok-find-match-active'))
    .toHaveTextContent('spillway');
});

test.each([
  { kind: 'file', brainId: 'local', route: '#/coral-note.md' },
  { kind: 'folder', brainId: BRAIN_ID, route: '#/coral-folder/' },
])('opens a listed $kind while content search is preparing', async ({ kind, brainId, route }) => {
  if (brainId === 'local') {
    window.history.replaceState(null, '', '/');
    setBrowserBrainId(null);
  }
  listing = pageListDouble({
    pages: new Set(['coral-note.md']),
    folderPaths: new Set(['coral-folder']),
  });
  const firstReply = Promise.withResolvers<void>();
  onTestFinished(() => firstReply.resolve());
  stubBrainSearch(async () => {
    await firstReply.promise;
    return indexBuilding({ reason: 'index_building', retryAfterSeconds: RETRY_AFTER_SECONDS });
  }, brainId);

  const dialog = await typeInPalette('coral');
  const file = dialog.getByTestId('command-palette-nav-file-coral-note.md');
  const folder = dialog.getByTestId('command-palette-nav-folder-coral-folder');
  await expect.element(file).toBeVisible();
  await expect.element(folder).toBeVisible();
  firstReply.resolve();
  await expect.element(dialog.getByText('Preparing search', { exact: true })).toBeVisible();
  expect(
    dialog.getByText(/^Search matches file names/).query(),
    'the settled file-name hint showed while content search was preparing',
  ).toBeNull();

  const target = kind === 'file' ? file : folder;
  expect(
    target.query(),
    `listed ${kind} disappeared while content search was preparing`,
  ).not.toBeNull();
  await target.click();
  expect(currentRoute()).toBe(route);
});

test('a page and a folder of one name each open at their own address, from Search and from Recently opened', async () => {
  listing = pageListDouble({ pages: new Set(['Atlas.md']), folderPaths: new Set(['Atlas']) });
  stubBrainSearch(() =>
    Response.json({
      items: [
        { kind: 'document', path: 'Atlas.md', title: 'Atlas' },
        { kind: 'folder', path: 'Atlas', title: 'Atlas' },
      ],
    }),
  );
  function Palette() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button type="button" onClick={() => setOpen(true)}>
          Search
        </Button>
        <CommandPalette open={open} onOpenChange={setOpen} />
      </>
    );
  }
  renderWithI18n(<Palette />);
  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  for (const query of ['Atlas', '']) {
    for (const [row, route] of [
      ['file-Atlas.md', '#/Atlas.md'],
      ['folder-Atlas', '#/Atlas/'],
    ] as const) {
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      await dialog.getByRole('combobox').fill(query);
      await dialog.getByTestId(`command-palette-nav-${row}`).click();
      expect(currentRoute(), query === '' ? 'Recently opened' : 'Search').toBe(route);
      await expect.element(dialog).not.toBeInTheDocument();
    }
  }
});

test('opens a listed non-Markdown file while content search is preparing', async () => {
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
  listing = pageListDouble({ filePaths: new Set(['scans/coral-receipt']) });
  const firstReply = Promise.withResolvers<void>();
  onTestFinished(() => firstReply.resolve());
  stubBrainSearch(async () => {
    await firstReply.promise;
    return indexBuilding({ reason: 'index_building', retryAfterSeconds: RETRY_AFTER_SECONDS });
  }, 'local');

  const dialog = await typeInPalette('coral-receipt');
  const row = dialog.getByRole('option', { name: /coral-receipt/ });
  await expect.element(row).toBeVisible();
  firstReply.resolve();
  await expect.element(dialog.getByText('Preparing search', { exact: true })).toBeVisible();
  expect(row.query(), 'listed non-Markdown file disappeared during preparation').not.toBeNull();
  await expect.element(dialog.getByRole('combobox')).toHaveFocus();
  await expect.element(row).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Enter}');
  expect(currentRoute()).toBe('#/__asset__/scans/coral-receipt');
});

test('a refined query keeps its listed path and the preparing notice until an empty answer clears both', async () => {
  listing = pageListDouble({ pages: new Set(['qzxv-note.md', 'qzxv-ledger.md']) });
  const queries: string[] = [];
  const refinedReply = Promise.withResolvers<Response>();
  onTestFinished(() => refinedReply.resolve(Response.json({ items: [] })));
  stubBrainSearch((_call, query) => {
    queries.push(query);
    if (query === 'qzxv-note') return refinedReply.promise;
    return indexBuilding({ reason: 'index_building', retryAfterSeconds: RETRY_AFTER_SECONDS });
  });

  const dialog = await typeInPalette('qzxv');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  const row = dialog.getByTestId('command-palette-nav-file-qzxv-note.md');
  const broadOnlyRow = dialog.getByTestId('command-palette-nav-file-qzxv-ledger.md');
  await expect.element(preparing).toBeVisible();
  await expect.element(row).toBeVisible();
  await expect.element(broadOnlyRow).toBeVisible();

  await userEvent.fill(dialog.getByRole('combobox'), 'qzxv-note');
  await expect.poll(() => queries.includes('qzxv-note')).toBe(true);
  await act(() => Promise.resolve());
  expect(broadOnlyRow.query(), 'the listing kept a path only the earlier query matched').toBeNull();
  expect(preparing.query(), 'the preparing notice left when the query changed').not.toBeNull();
  expect(row.query(), 'the listed path left when the query changed').not.toBeNull();

  refinedReply.resolve(Response.json({ items: [] }));
  await expect.element(dialog.getByText(EMPTY_FOOTER)).toBeVisible();
  expect(preparing.query()).toBeNull();
  expect(row.query()).toBeNull();
});

test('typing on keeps the found rows until the new answer replaces them, and a match by name alone says search covers page contents', async () => {
  listing = pageListDouble({ pages: new Set(['quarry.md']) });
  const queue = { kind: 'document', path: 'aa.md', title: 'aa' };
  const quartz = { kind: 'document', path: 'bb.md', title: 'bb', snippet: 'The quartz crystal.' };
  const queries: string[] = [];
  const nextAnswer = Promise.withResolvers<Response>();
  onTestFinished(() => nextAnswer.resolve(Response.json({ items: [] })));
  stubBrainSearch((_call, query) => {
    queries.push(query);
    return query === 'q'
      ? Response.json({ items: [{ ...queue, snippet: 'The queue manager.' }, quartz] })
      : nextAnswer.promise;
  });
  const route = currentRoute();
  const dialog = await typeInPalette('q');
  const rows = dialog.getByRole('group', { name: 'Search' }).getByRole('option');
  await expect.element(rows).toHaveLength(2);
  await expect.element(rows.first()).toMatchTextContent('The queue manager.');
  const contentsHint = dialog.getByText(/^Search matches file names, .*page contents\./);
  expect(contentsHint.query()).toBeNull();

  const list = dialog.getByRole('listbox').element();
  const shown: string[] = [];
  const record = () => {
    const found = [...list.querySelectorAll('[data-testid^="command-palette-nav-"]')]
      .map((row) => row.getAttribute('data-testid')?.replace('command-palette-nav-file-', ''))
      .join(' ');
    if (shown.at(-1) !== found) shown.push(found);
  };
  record();
  const observer = new MutationObserver(record);
  observer.observe(list, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());

  await userEvent.fill(dialog.getByRole('combobox'), 'qu');
  await expect.poll(() => queries).toEqual(['q', 'qu']);
  await act(() => Promise.resolve());
  nextAnswer.resolve(Response.json({ items: [queue] }));
  await expect.element(rows).toHaveLength(1);

  expect(shown).toEqual(['aa.md bb.md', 'aa.md']);
  await expect.element(rows).not.toMatchTextContent('The queue manager.');
  await expect.element(contentsHint).toBeVisible();
  expect(currentRoute()).toBe(route);
});

async function typeTideWhileUnanswered(brainId: string = BRAIN_ID) {
  if (brainId === 'local') {
    window.history.replaceState(null, '', '/');
    setBrowserBrainId(null);
  }
  listing = pageListDouble({ pages: new Set(['Tidewater.md']) });
  const answers = new Map<string, PromiseWithResolvers<Response>>();
  const asked = () => [...answers.keys()];
  onTestFinished(() => {
    for (const answer of answers.values()) answer.resolve(Response.json({ items: [] }));
  });
  stubBrainSearch((_call, query) => {
    const answer = Promise.withResolvers<Response>();
    answers.set(query, answer);
    return answer.promise;
  }, brainId);
  const dialog = await typeInPalette('t');
  await expect.poll(asked).toEqual(['t']);
  const marked = () =>
    dialog.getByTestId('command-palette-nav-file-Tidewater.md').element().querySelector('mark');
  let typed = 't';
  for (const letter of 'ide') {
    await userEvent.keyboard(letter);
    typed += letter;
    await expect.poll(() => marked()?.textContent?.toLowerCase()).toBe(typed);
    if (typed === 'ti' && brainId !== 'local') await expect.poll(asked).toEqual(['t', 'ti']);
  }
  return { dialog, asked, answers };
}

const inlet = { kind: 'document', path: 'Inlet.md', title: 'Inlet', snippet: 'Tide tables.' };
const tern = { kind: 'document', path: 'Tern.md', title: 'Tern', snippet: 'Terns nest here.' };

test.each([
  { brain: 'on this computer', brainId: 'local', sent: ['t', 'tide'] },
  { brain: 'in Cloud', brainId: BRAIN_ID, sent: ['t', 'ti', 'tide'] },
])(
  'typing on while a brain $brain is slow to answer sends the whole word next, and the late answer for the first letter is not shown',
  async ({ brainId, sent }) => {
    const { dialog, asked, answers } = await typeTideWhileUnanswered(brainId);

    answers.get('t')?.resolve(Response.json({ items: [tern] }));
    await expect.poll(asked).toEqual(sent);
    await act(() => Promise.resolve());
    expect(dialog.getByTestId('command-palette-nav-file-Tern.md').query()).toBeNull();
    answers.get('tide')?.resolve(Response.json({ items: [inlet] }));
    await expect.element(dialog.getByTestId('command-palette-nav-file-Inlet.md')).toBeVisible();
  },
);

test.each([
  { dropped: 'was typed over', closes: false },
  { dropped: 'belongs to a window that was closed', closes: true },
])('a search that $dropped while it still connects is not sent', async ({ closes }) => {
  const connections: PromiseWithResolvers<void>[] = [];
  searchConnections.held = connections;
  onTestFinished(() => {
    searchConnections.held = undefined;
    for (const connection of connections) connection.resolve();
  });
  const asked: string[] = [];
  stubBrainSearch((_call, query) => {
    asked.push(query);
    return Response.json({ items: [inlet] });
  });
  const { rerender } = renderWithI18n(<CommandPalette open onOpenChange={() => {}} />);
  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await userEvent.fill(dialog.getByRole('combobox'), 't');
  await expect.poll(() => connections.length).toBe(1);
  if (closes) {
    rerender(<CommandPalette open={false} onOpenChange={() => {}} />);
    await expect.element(dialog).not.toBeInTheDocument();
    rerender(<CommandPalette open onOpenChange={() => {}} />);
  }
  await userEvent.fill(dialog.getByRole('combobox'), 'tide');
  await expect.poll(() => connections.length).toBe(2);

  for (const connection of connections) connection.resolve();

  await expect.element(dialog.getByTestId('command-palette-nav-file-Inlet.md')).toBeVisible();
  expect(asked).toEqual(['tide']);
});

test('searches that are never answered hold the next one back no longer than their time limit', async () => {
  const { dialog, asked, answers } = await typeTideWhileUnanswered();
  await expect.poll(asked).toEqual(['t', 'ti']);

  await act(() => vi.advanceTimersByTimeAsync(COMMAND_PALETTE_SEARCH_TIMEOUT_MS));
  await expect.poll(asked).toEqual(['t', 'ti', 'tide']);
  answers.get('tide')?.resolve(Response.json({ items: [inlet] }));
  await expect.element(dialog.getByTestId('command-palette-nav-file-Inlet.md')).toBeVisible();
  expect(dialog.getByText(SEARCH_FAILURE).query()).toBeNull();
});

test.each([
  { keys: 'l{Enter}', movesPointer: false, marked: 'Orchard.md', opens: true },
  { keys: 'l{Enter}', movesPointer: true, marked: 'Orchard.md', opens: true },
  { keys: 'l{Enter}{ArrowDown}', movesPointer: false, marked: 'Walk.md', opens: false },
  { keys: 'l{Enter}s', movesPointer: false, marked: 'Orchard.md', opens: false },
])(
  'pressing $keys while search catches up, pointer moving: $movesPointer, opens the first new match: $opens',
  async ({ keys, movesPointer, marked, opens }) => {
    const later = Promise.withResolvers<void>();
    onTestFinished(() => later.resolve());
    const hit = (path: string) => ({ kind: 'document', path, snippet: 'Bluebells' });
    stubBrainSearch(async (_call, query) => {
      if (query === 'bluebel') return Response.json({ items: [hit('Garden.md'), hit('Walk.md')] });
      await later.promise;
      return Response.json({ items: [hit('Orchard.md'), hit('Walk.md')] });
    });
    const dialog = await typeInPalette('bluebel');
    const row = (path: string) => dialog.getByTestId(`command-palette-nav-file-${path}`);
    await expect.element(row('Garden.md')).toHaveAttribute('aria-selected', 'true');
    await expect.element(dialog.getByRole('combobox')).toHaveFocus();
    const start = currentRoute();

    await userEvent.keyboard(keys);
    if (movesPointer) await row('Walk.md').hover();
    expect(currentRoute()).toBe(start);
    if (opens) {
      const searching = dialog.getByRole('status').filter({ hasText: 'Searching' });
      await expect.element(searching).toBeVisible();
    }
    later.resolve();

    if (opens) await expect.poll(currentRoute).toContain(marked);
    else {
      await expect
        .element(dialog.getByRole('listbox'))
        .toHaveAttribute('data-search-pending', 'false');
      await expect.element(row(marked)).toHaveAttribute('aria-selected', 'true');
      expect(currentRoute()).toBe(start);
    }
  },
);

test('a failed search does not open a file that only appears offline', async () => {
  const skill = '.claude/skills/estuary/SKILL.md';
  listing = pageListDouble({ pages: new Set([skill]) });
  const later = Promise.withResolvers<void>();
  onTestFinished(() => later.resolve());
  stubBrainSearch(async () => {
    await later.promise;
    throw new TypeError('Failed to fetch');
  });
  const dialog = await typeInPalette('estuary');
  const start = currentRoute();
  await expect.element(dialog.getByRole('combobox')).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  later.resolve();

  await expect
    .element(dialog.getByTestId(`command-palette-nav-file-${skill}`))
    .toHaveAttribute('aria-selected', 'true');
  expect(currentRoute()).toBe(start);
});

test('Enter right behind another name opens the page of that name, not the row found for the name before', async () => {
  listing = pageListDouble({ pages: new Set(['Payroll.md', 'Bank fees.md']) });
  const payroll = {
    kind: 'document',
    path: 'Payroll.md',
    title: 'Payroll',
    snippet: 'Due monthly',
  };
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  stubBrainSearch((_call, query) =>
    query === 'Payroll' ? Response.json({ items: [payroll] }) : later.promise,
  );
  const dialog = await typeInPalette('Payroll');
  const row = (path: string) => dialog.getByTestId(`command-palette-nav-file-${path}`);
  await expect.element(row('Payroll.md')).toMatchTextContent('Due monthly');
  await expect.element(row('Payroll.md')).toHaveAttribute('aria-selected', 'true');

  await userEvent.fill(dialog.getByRole('combobox'), 'Bank fees');
  await userEvent.keyboard('{Enter}');

  await expect.poll(currentRoute).toMatch(/Bank%20fees|Bank fees/);
});

test('the palette says that there are more matches only while it lists an answer that the server cut', async () => {
  listing = pageListDouble({ pages: new Set(['Bank fees.md']) });
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  const row = (path: string) => ({ kind: 'document', path, title: path });
  const answers: Record<string, object> = {
    cut: { items: [row('cut.md')], truncated: true },
    whole: { items: [row('whole.md')], truncated: false },
    earlier: { items: [row('earlier.md')] },
  };
  stubBrainSearch((_call, query) =>
    query in answers ? Response.json(answers[query]) : later.promise,
  );
  const dialog = await typeInPalette('cut');
  const listed = (path: string) => dialog.getByTestId(`command-palette-nav-file-${path}`);
  const notice = dialog.getByText(
    'There are more matches than this list shows. Use more specific words.',
    { exact: true },
  );

  await expect.element(listed('cut.md')).toBeVisible();
  await expect.element(notice).toBeVisible();
  await userEvent.fill(dialog.getByRole('combobox'), 'whole');
  await expect.element(listed('whole.md')).toBeVisible();
  expect(notice.query()).toBeNull();
  await userEvent.fill(dialog.getByRole('combobox'), 'cut');
  await expect.element(notice).toBeVisible();
  await userEvent.fill(dialog.getByRole('combobox'), 'earlier');
  await expect.element(listed('earlier.md')).toBeVisible();
  expect(notice.query()).toBeNull();
  await userEvent.fill(dialog.getByRole('combobox'), 'cut');
  await expect.element(notice).toBeVisible();
  await userEvent.fill(dialog.getByRole('combobox'), 'Bank fees');
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(listed('Bank fees.md')).toBeVisible();
  expect(notice.query()).toBeNull();
});

test('a file with a long extension keeps its whole row inside the palette', async () => {
  const path = 'boards/sync-plan.excalidraw';
  stubBrainSearch(() => Response.json({ items: [{ kind: 'asset', path, title: path }] }));
  const dialog = await typeInPalette('sync-plan');
  const row = dialog.getByTestId(`command-palette-nav-file-${path}`);
  await expect.element(row).toBeVisible();

  const list = dialog.getByRole('listbox').element().getBoundingClientRect();
  const parts = [...row.element().querySelectorAll('*')].map((part) =>
    part.getBoundingClientRect(),
  );
  expect(parts.length).toBeGreaterThan(0);
  expect(Math.min(...parts.map((part) => part.left))).toBeGreaterThanOrEqual(list.left);
});

test('a matching command has no empty footer when file search settles', async () => {
  const dialog = await searchPalette('hidden files');

  await expect.element(dialog.getByRole('option', { name: COMMAND })).toBeVisible();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
});

test('an empty search still shows its footer when nothing matches', async () => {
  const dialog = await searchPalette('qzxvnoresult');

  expect(dialog.getByRole('option').elements()).toHaveLength(0);
  await expect.element(dialog.getByText(EMPTY_FOOTER)).toBeVisible();
});

test('a matching file keeps its row and file-name hint beside a matching command', async () => {
  const dialog = await searchPalette('hidden files', [
    { kind: 'document', path: 'hidden files.md', title: 'hidden files' },
  ]);

  await expect.element(dialog.getByRole('option', { name: COMMAND })).toBeVisible();
  await expect
    .element(dialog.getByRole('group', { name: 'Search' }).getByRole('option'))
    .toBeVisible();
  await expect.element(dialog.getByText(/^Search matches file names/)).toBeVisible();
});

test('a matching brain still has no empty footer', async () => {
  const dialog = await searchPalette('Orchard Manual', [], {
    brains: [{ key: 'orchard-manual', name: 'Orchard Manual', icon: null, switchTo: () => {} }],
  });

  await expect.element(dialog.getByRole('option', { name: 'Orchard Manual' })).toBeVisible();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
});

function ThemeSetting({ query, onCount }: PaletteSettingsProps) {
  const shown = query.includes('theme');
  useEffect(() => onCount(shown ? 1 : 0), [onCount, shown]);
  if (!shown) return null;
  return (
    <CommandGroup heading="Settings">
      <CommandItem value="settings:theme" onSelect={() => {}}>
        Theme
      </CommandItem>
    </CommandGroup>
  );
}

test('a matching setting has no empty footer when file search settles', async () => {
  const dialog = await searchPalette('theme', [], null, ThemeSetting);

  await expect.element(dialog.getByRole('option', { name: 'Theme' })).toBeVisible();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
});

const settingsChunkError = new TypeError(
  'Failed to fetch dynamically imported module: /assets/palette-settings.js',
);
const SettingsChunkThatFails = lazyWithPreload<ComponentType<PaletteSettingsProps>>(() =>
  Promise.reject(settingsChunkError),
);

test('a Settings chunk that fails to load leaves file search and commands working', async () => {
  const dialog = await searchPalette('hidden files', [], null, SettingsChunkThatFails, (error) => {
    if (!(error instanceof Error) || error.cause !== settingsChunkError) throw error;
  });

  await expect.element(dialog.getByRole('option', { name: COMMAND })).toBeVisible();
  expect(dialog.getByRole('group', { name: 'Settings' }).query()).toBeNull();
});

test('turning the tag filter on and off reads no settings, and a typed query then does', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [], skills: [], truncated: false }));
  const engaged: string[] = [];
  function RecordedSettings({ query }: PaletteSettingsProps) {
    useEffect(() => {
      engaged.push(query);
    }, [query]);
    return null;
  }
  renderWithI18n(
    <PaletteSettingsContext value={RecordedSettings}>
      <CommandPalette open onOpenChange={() => {}} />
    </PaletteSettingsContext>,
  );
  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const tagFilter = dialog.getByTestId('command-palette-filter-tag');

  const tagBadge = dialog.getByTestId('command-palette-badge-tag');

  await tagFilter.click();
  await expect.element(tagBadge).toBeVisible();
  await expect.element(dialog.getByRole('combobox')).toHaveValue('');
  await tagFilter.click();
  await expect.poll(() => tagBadge.query()).toBeNull();
  await userEvent.fill(dialog.getByRole('combobox'), 'theme');

  await expect.poll(() => engaged.at(-1)).toBe('theme');
  expect(engaged.filter((query) => query !== 'theme')).toEqual([]);
});

function typeThenPressBeforeTheRowsCatchUp(text: string, key: 'Enter' | 'ArrowDown'): string[] {
  const field = page.getByRole('combobox').element();
  const marked = field.getAttribute('aria-activedescendant');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, text);
  field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  const rows = page.getByRole('option').elements();
  const rowNames = rows.map((row) => row.textContent ?? '');
  expect(field.getAttribute('aria-activedescendant')).toBe(marked);
  if (rows.length > 0) expect(rows.find((row) => row.ariaSelected === 'true')?.id).toBe(marked);
  field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  return rowNames;
}

test.each([
  { behind: 'the full list', typedBefore: '' },
  { behind: 'an empty list', typedBefore: 'qzxv' },
])(
  'Enter runs the row for the whole text while the palette still shows $behind',
  async ({ typedBefore }) => {
    stubBrainSearch(() => Response.json({ items: [] }));
    const onToggle = vi.fn();
    onTestFinished(subscribeLocalMenuAction(['toggle-show-hidden-files'], onToggle));
    renderWithI18n(<CommandPalette open onOpenChange={() => {}} />);
    const rows = page.getByRole('option');
    await expect.element(page.getByRole('combobox')).toHaveFocus();
    await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');
    if (typedBefore !== '') {
      await userEvent.fill(page.getByRole('combobox'), typedBefore);
      await expect.poll(() => rows.elements().length).toBe(0);
    }

    const rowsAtEnter = typeThenPressBeforeTheRowsCatchUp('hidden files', 'Enter');

    expect(rowsAtEnter.filter((name) => name.includes(COMMAND))).toEqual([]);
    expect(rowsAtEnter.length > 0).toBe(typedBefore === '');
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledOnce());
  },
);

test('Enter in the same moment as a name opens its page after a search that found nothing', async () => {
  listing = pageListDouble({ pages: new Set(['Bank fees.md']) });
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  stubBrainSearch((_call, query) =>
    query === 'qzxv' ? Response.json({ items: [] }) : later.promise,
  );
  const dialog = await typeInPalette('qzxv');
  await expect.element(dialog.getByText(EMPTY_FOOTER)).toBeVisible();

  expect(typeThenPressBeforeTheRowsCatchUp('Bank fees', 'Enter')).toEqual([]);

  await expect.poll(currentRoute).toMatch(/Bank%20fees|Bank fees/);
});

test.each([
  {
    before: 'a search that found nothing',
    answer: () => Response.json({ items: [] }),
    shown: EMPTY_FOOTER,
  },
  {
    before: 'a search that failed',
    answer: () => indexBuilding({ reason: 'index_paused' }),
    shown: SEARCH_FAILURE,
  },
])(
  'Enter in the same moment as the last letter opens the match after $before',
  async ({ answer, shown }) => {
    stubBrainSearch((_call, query) =>
      query === 'bluebel'
        ? answer()
        : Response.json({ items: [{ kind: 'document', path: 'Walk.md', snippet: 'Bluebells' }] }),
    );
    const dialog = await typeInPalette('bluebel');
    await expect.element(dialog.getByText(shown)).toBeVisible();

    typeThenPressBeforeTheRowsCatchUp('bluebell', 'Enter');

    await expect.poll(currentRoute).toContain('Walk.md');
  },
);

test('Enter while search is still preparing opens the first match once the brain has loaded', async () => {
  listing = pageListDouble({ loading: true });
  stubBrainSearch(() =>
    Response.json({ items: [{ kind: 'document', path: 'Walk.md', snippet: 'Bluebells' }] }),
  );
  const { rerender } = renderWithI18n(<CommandPalette open onOpenChange={() => {}} />);
  const field = page.getByRole('combobox');
  await expect.element(field).toHaveFocus();
  await userEvent.fill(field, 'bluebell');
  await expect.element(page.getByText('Preparing search', { exact: true })).toBeVisible();
  await userEvent.keyboard('{Enter}');

  listing = pageListDouble();
  rerender(<CommandPalette open onOpenChange={() => {}} />);

  await expect.poll(currentRoute).toContain('Walk.md');
});

test('a page renamed while search is open is listed under its new name only', async () => {
  listing = pageListDouble({ pages: new Set(['qzxv-note.md']) });
  stubBrainSearch(() =>
    indexBuilding({ reason: 'index_building', retryAfterSeconds: RETRY_AFTER_SECONDS }),
  );
  const { rerender } = renderWithI18n(<CommandPalette open onOpenChange={() => {}} />);
  await userEvent.fill(page.getByRole('combobox'), 'qzxv');
  const earlier = page.getByTestId('command-palette-nav-file-qzxv-note.md');
  await expect.element(earlier).toBeVisible();

  listing = pageListDouble({ pages: new Set(['qzxv-ledger.md']) });
  rerender(<CommandPalette open onOpenChange={() => {}} />);

  await expect.element(page.getByTestId('command-palette-nav-file-qzxv-ledger.md')).toBeVisible();
  await expect.element(earlier).not.toBeInTheDocument();
});

test('Down right behind the last letter reaches the second row for the whole text', async () => {
  setAdvertisedServerCapabilities({ linkGraph: true });
  stubBrainSearch(() => Response.json({ items: [] }));
  renderWithI18n(<CommandPalette open onOpenChange={() => {}} />);
  const rows = page.getByRole('option');
  await expect.element(page.getByRole('combobox')).toHaveFocus();
  await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');

  const rowsAtDown = typeThenPressBeforeTheRowsCatchUp('show', 'ArrowDown');

  await expect.element(page.getByText(COMMAND)).toBeVisible();
  expect(rowsAtDown.some((name) => name.includes(COMMAND))).toBe(false);
  await expect.element(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
});

test('removing the brain filter sends the highlight back to the first row', async () => {
  stubBrainSearch(() => Response.json({ items: [] }));
  const orchard = { key: 'orchard', name: 'Orchard Manual' };
  renderWithI18n(
    <PaletteBrainSwitchContext
      value={{
        brains: [],
        brainSearch: {
          current: orchard,
          brains: [{ ...orchard, icon: null }],
          queryKey: (brainKey, query) => ['orchard search', brainKey, query],
          search: () => Promise.reject(new Error('nothing was typed')),
          open: () => {},
        },
      }}
    >
      <CommandPalette open onOpenChange={() => {}} />
    </PaletteBrainSwitchContext>,
  );
  const rows = page.getByRole('option');
  await expect.element(page.getByTestId('command-palette-badge-brain')).toBeVisible();
  await expect.element(page.getByRole('combobox')).toHaveFocus();
  await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(rows.nth(1)).toHaveAttribute('aria-selected', 'true');

  await userEvent.keyboard('{Backspace}');

  await expect.element(page.getByTestId('command-palette-badge-brain')).not.toBeInTheDocument();
  await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');
});

test('a person picked with @ lists the pages that mention them, not a namesake, under a badge that Backspace removes and undo restores', async () => {
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
  setCommentsAvailable(true);
  onTestFinished(() => {
    cleanup();
    setCommentsAvailable(false);
    __resetMentionDirectoryForTests();
    queryClient.clear();
  });
  const people = ['usr_alex00000001', 'usr_alex00000002'].map((userId) => ({
    userId,
    displayName: 'Alex Rivera',
    email: null,
    mentionToken: commentMentionToken(userId),
  }));
  const mentioning: Record<string, { kind: 'document'; path: string; title: string }[]> = {
    usr_alex00000001: [
      { kind: 'document', path: 'launch.md', title: 'Launch plan' },
      { kind: 'document', path: 'week.md', title: 'Weekly notes' },
    ],
    usr_alex00000002: [{ kind: 'document', path: 'other.md', title: 'Other plan' }],
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname === '/v1/local/comments/mention-candidates') {
      return Response.json({
        items: people,
        nextCursor: null,
        people: people.map(({ userId, displayName }) => ({ userId, displayName, removed: false })),
        peopleComplete: true,
      });
    }
    if (!url.pathname.endsWith('/search')) return Response.json({ items: [], truncated: false });
    const { query } = (await new Request(input, init).json()) as { query: string };
    return Response.json({ items: mentioning[query] ?? [] });
  });
  renderWithI18n(<CommandPalette open onOpenChange={() => {}} />);
  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const input = dialog.getByRole('combobox');
  const chip = dialog.getByRole('button', { name: 'By mention' });
  const badge = dialog.getByTestId('command-palette-badge-mention');
  const docs = dialog.getByTestId(/^command-palette-mention-doc-/);
  const docPaths = () =>
    docs
      .elements()
      .map((row) => row.getAttribute('data-testid')?.replace('command-palette-mention-doc-', ''));

  await chip.click();
  await expect.element(badge).toHaveTextContent('@');
  await expect.element(input).toHaveValue('');
  await expect.element(chip).toHaveAttribute('aria-pressed', 'true');
  await chip.click();
  await expect.element(badge).not.toBeInTheDocument();
  await expect.element(chip).toHaveAttribute('aria-pressed', 'false');
  await chip.click();
  await expect.element(badge).toBeVisible();
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard('{Backspace}');
  await expect.element(badge).not.toBeInTheDocument();
  await expect.element(chip).toHaveAttribute('aria-pressed', 'false');

  await userEvent.fill(input, '\uff20Alex');
  await expect.element(chip).toHaveAttribute('aria-pressed', 'true');
  await expect
    .element(dialog.getByTestId('command-palette-mention-usr_alex00000002'))
    .toBeVisible();
  await dialog.getByTestId('command-palette-mention-usr_alex00000001').click();
  await expect.element(badge).toMatchTextContent('Alex Rivera');
  await expect.element(input).toHaveValue('');
  await expect.poll(docPaths).toEqual(['launch.md', 'week.md']);

  await expect.element(input).toHaveFocus();
  await userEvent.keyboard('{Backspace}');
  await expect.element(badge).not.toBeInTheDocument();
  await expect.poll(docPaths).toEqual([]);
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await expect.element(badge).toMatchTextContent('Alex Rivera');
  await expect.poll(docPaths).toEqual(['launch.md', 'week.md']);

  await userEvent.fill(input, 'weekly');
  await expect.poll(docPaths).toEqual(['week.md']);
  await userEvent.fill(input, 'launch.md');
  await expect.poll(docPaths).toEqual(['launch.md']);
  await userEvent.fill(input, 'no-such-page');
  await expect.element(dialog.getByText('No matches.', { exact: true })).toBeVisible();
  expect(docPaths()).toEqual([]);
  await expect.element(badge).toMatchTextContent('Alex Rivera');
  await userEvent.fill(input, '');
  await expect.poll(docPaths).toEqual(['launch.md', 'week.md']);
  await dialog.getByTestId('command-palette-mention-doc-launch.md').click();
  expect(currentRoute()).toBe('#/launch.md');
});

test('a label match in View leads a keyword-only match in an earlier group, and the highlight moves up to it', async () => {
  setAdvertisedServerCapabilities({ linkGraph: true });
  stubBrainSearch(() => Response.json({ items: [] }));
  const dialog = await typeInPalette('graph');
  const input = dialog.getByRole('combobox');
  const rows = dialog.getByRole('option');
  const hidden = dialog.getByTestId(HIDDEN_FILES_PALETTE_ROW.testid);
  const graph = dialog.getByTestId('command-palette-open-graph');
  await expect.element(graph).toHaveAttribute('aria-selected', 'true');

  await userEvent.fill(input, 'show');

  await expect.element(hidden).toHaveAttribute('aria-selected', 'true');
  expect(rows.elements().indexOf(hidden.element())).toBe(0);
  await expect.element(graph).toHaveAttribute('aria-selected', 'false');
  await expect.element(input).toHaveAttribute('aria-activedescendant', hidden.element().id);
});

test.each([
  { typed: 'surve', path: 'River survey.md', first: 'the page' },
  { typed: 'end', path: 'Endings.md', first: 'the page' },
  { typed: 'survey s', path: 'Survey summary.md', first: 'the page' },
  { typed: 'surve', path: 'Walk.md', first: 'the command' },
  { typed: 'feedba', path: 'Feedback.md', first: 'the command' },
  { typed: 'send idea', path: 'Send ideas to Ann.md', first: 'the command' },
])(
  'for "$typed", with "Send feedback" and the page $path found, Enter goes to $first',
  async ({ typed, path, first }) => {
    listing = pageListDouble({ pages: new Set([path]) });
    stubBrainSearch(() =>
      Response.json({
        items: [{ kind: 'document', path, title: path.slice(0, -3), snippet: `A ${typed}.` }],
      }),
    );
    const dialog = await typeInPalette(typed);
    const row = dialog.getByTestId(`command-palette-nav-file-${path}`);
    const command = dialog.getByRole('option', { name: 'Send feedback' });
    await expect.element(row).toBeVisible();
    await expect.element(command).toBeVisible();
    const leads = first === 'the page' ? row : command;
    await expect.element(leads).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => dialog.getByRole('option').elements().indexOf(leads.element())).toBe(0);
  },
);

test('pages found only by their text come in below a command that a hidden word found', async () => {
  listing = pageListDouble({ pages: new Set(['River survey.md']) });
  const answer = Promise.withResolvers<Response>();
  onTestFinished(() => answer.resolve(Response.json({ items: [] })));
  stubBrainSearch(() => answer.promise);
  const dialog = await typeInPalette('surve');
  const pages = dialog.getByTestId(/^command-palette-nav-file-/);
  const command = dialog.getByRole('option', { name: 'Send feedback' });
  const placeOf = (row: typeof command) =>
    dialog.getByRole('option').elements().indexOf(row.element());
  await expect.element(pages).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => placeOf(command)).toBe(1);

  answer.resolve(
    Response.json({
      items: ['River survey', 'Memo', 'Diary'].map((title) => ({
        kind: 'document',
        path: `${title}.md`,
        title,
        snippet: 'The survey went out.',
      })),
    }),
  );
  await expect.element(pages).toHaveLength(3);
  expect(placeOf(pages.first())).toBe(0);
  expect(placeOf(command)).toBe(1);
});

test('a command keeps its place when a page of that name is found only after the rows stand, until the next letter', async () => {
  const answer = Promise.withResolvers<Response>();
  onTestFinished(() => answer.resolve(Response.json({ items: [] })));
  const found = () =>
    Response.json({
      items: [{ kind: 'document', path: 'River survey.md', title: 'River survey' }],
    });
  stubBrainSearch((_call, query) => (query === 'surve' ? answer.promise : found()));
  const dialog = await typeInPalette('surve');
  const command = dialog.getByRole('option', { name: 'Send feedback' });
  await expect.element(command).toHaveAttribute('aria-selected', 'true');

  answer.resolve(found());
  const row = dialog.getByTestId('command-palette-nav-file-River survey.md');
  await expect.element(row).toBeVisible();
  expect(dialog.getByRole('option').elements().indexOf(command.element())).toBe(0);
  await expect.element(command).toHaveAttribute('aria-selected', 'true');

  await userEvent.type(dialog.getByRole('combobox'), 'y');
  await expect.element(row).toHaveAttribute('aria-selected', 'true');
  expect(dialog.getByRole('option').elements().indexOf(row.element())).toBe(0);
});

test('running Show hidden files dispatches its command, and it and Escape return focus to the file row', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [], skills: [], truncated: false }));
  const ran = vi.fn();
  const unsubscribe = subscribeLocalMenuAction([HIDDEN_FILES_PALETTE_ROW.id], ran);
  function Editor() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <div role="tree" aria-label="Files">
          <Button type="button" role="treeitem" aria-selected="true" onClick={() => setOpen(true)}>
            notes.md
          </Button>
        </div>
        <CommandPalette open={open} onOpenChange={setOpen} />
      </>
    );
  }
  try {
    renderWithI18n(<Editor />);
    const row = page.getByRole('treeitem', { name: 'notes.md' });
    await userEvent.click(row);
    await userEvent.fill(page.getByRole('combobox'), HIDDEN_FILES_PALETTE_ROW.query);
    await expect.element(page.getByRole('option', { name: COMMAND })).toBeVisible();
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => ran.mock.calls.length).toBe(1);
    await expect.element(row).toHaveFocus();

    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('combobox')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('combobox')).not.toBeInTheDocument();
    await expect.element(row).toHaveFocus();
    expect(ran).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
  }
});

test('a search index still building at the wait the server names shows the preparing state and polls until the index is ready', async () => {
  const searches = stubBrainSearch((call) =>
    call === 1
      ? indexBuilding({ reason: 'index_building' })
      : Response.json({ items: [{ kind: 'document', path: 'arch.md', title: 'Arch' }] }),
  );
  const dialog = await typeInPalette('arch');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  await expect.element(preparing).toBeVisible();
  expect(dialog.getByText(SEARCH_FAILURE).query()).toBeNull();

  await act(() => vi.advanceTimersByTimeAsync(3000));
  await expect
    .element(dialog.getByRole('group', { name: 'Search' }).getByRole('option', { name: /Arch/ }))
    .toBeVisible();
  expect(searches()).toBe(2);
  await expect.element(preparing).not.toBeInTheDocument();
});

async function advanceWarmingClock() {
  await act(async () => {
    await vi.advanceTimersToNextTimerAsync();
    const searches = vi.mocked(fetchBrainSearchEntries).mock.results;
    await Promise.allSettled(searches.map(({ value }) => value));
  });
}

test('a search index still building at every wait it names stops asking at the warming budget and says search is still being prepared', async () => {
  const waitSeconds = 30;
  const searches = stubBrainSearch(() =>
    indexBuilding({ reason: 'index_building', retryAfterSeconds: waitSeconds }),
  );
  const dialog = await typeInPalette('arch');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  await expect.element(preparing).toBeVisible();

  const stillPreparing = dialog.getByText(
    'Search is still being prepared. Try again in a few minutes.',
    { exact: true },
  );
  await expect
    .poll(
      async () => {
        await advanceWarmingClock();
        return stillPreparing.query() !== null;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  await expect.element(stillPreparing).toBeVisible();
  await expect.element(preparing).not.toBeInTheDocument();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
  expect(dialog.getByText(/^No matching commands\./).query()).toBeNull();
  const callsAtLimit = searches();
  expect(callsAtLimit).toBeLessThanOrEqual(
    COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS / (waitSeconds * 1000) + 1,
  );
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(searches()).toBe(callsAtLimit);
});

function brainDidNotOpenAfterBuilding(call: number): Response {
  return call === 1
    ? Response.json(
        {
          code: 'DERIVED_INDEX_BUILDING',
          message: 'Project search index is building',
          data: { retryAfterSeconds: 2 },
        },
        { status: 503, headers: { 'Retry-After': '2' } },
      )
    : Response.json(
        {
          code: 'SERVICE_UNAVAILABLE',
          message: 'The brain did not finish opening.',
        },
        { status: 503 },
      );
}

test('a refusal naming no wait after the index was building stops asking and says search is unavailable, not to try again later', async () => {
  const searches = stubBrainSearch(brainDidNotOpenAfterBuilding);
  const dialog = await typeInPalette('arch');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  await expect.element(preparing).toBeVisible();

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  await expect
    .element(dialog.getByText('Search is unavailable for this brain.', { exact: true }))
    .toBeVisible();
  expect(dialog.getByText('Try again later.', { exact: true }).query()).toBeNull();
  expect(searches()).toBe(2);
  await expect.element(preparing).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(searches()).toBe(2);
});

test('a refusal naming no wait while the brain failed to open points to Import again and stops asking', async () => {
  setBrainOpenState({
    phase: 'failed',
    failures: [{ file: 'arch.md', mismatch: 'stored-copy' }],
    failureCount: 1,
  });
  onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
  const searches = stubBrainSearch(brainDidNotOpenAfterBuilding);
  const dialog = await typeInPalette('arch');
  await expect.element(dialog.getByText('Preparing search', { exact: true })).toBeVisible();

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  await expect
    .element(
      dialog.getByText(
        'Search is unavailable because this brain did not finish opening. Use Import again in the editor to open it.',
        { exact: true },
      ),
    )
    .toBeVisible();
  expect(dialog.getByText('Try again later.', { exact: true }).query()).toBeNull();
  expect(searches()).toBe(2);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(searches()).toBe(2);
});

test('a bare 503 from the relay while the index builds keeps polling and reaches results', async () => {
  const searches = stubBrainSearch((call) => {
    if (call === 1) return indexBuilding({ reason: 'index_building', retryAfterSeconds: 2 });
    if (call === 2) return new Response(null, { status: 503 });
    return Response.json({ items: [{ kind: 'document', path: 'arch.md', title: 'Arch' }] });
  });
  const dialog = await typeInPalette('arch');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  await expect.element(preparing).toBeVisible();

  const result = dialog
    .getByRole('group', { name: 'Search' })
    .getByRole('option', { name: /Arch/ });
  const tryAgainLater = dialog.getByText('Try again later.', { exact: true });
  let showedTryAgainLater = false;
  await expect
    .poll(
      async () => {
        await advanceWarmingClock();
        showedTryAgainLater ||= tryAgainLater.query() !== null;
        return result.query() !== null;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  expect(showedTryAgainLater).toBe(false);
  expect(searches()).toBe(3);
  await expect.element(preparing).not.toBeInTheDocument();
});

test('a search answer without an items list shows "Try again later.", not an empty result', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  stubBrainSearch(() => Response.json({}));
  const dialog = await typeInPalette('qzxv');

  await expect.element(dialog.getByText('Try again later.', { exact: true })).toBeVisible();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
  expect(dialog.getByText(/^No matching commands\./).query()).toBeNull();
});

const EMPTY_SEARCH_WAITS = [6_000, 6_000, 18_000, 30_000];

async function expectLooksArmed(count: number) {
  await expect.poll(() => vi.mocked(schedulePagePoll).mock.calls.length).toBe(count);
}

test('an open search finds newly indexed text after a lost look and one told to wait, and stops at the match with a look left', async () => {
  const match = { kind: 'document', path: 'Fieldwork.md', title: 'Fieldwork' };
  const calls = stubBrainSearch((call) => {
    if (call === 1) return Response.json({ items: [] });
    if (call === 2) throw new TypeError('Failed to fetch');
    if (call === 3) return indexBuilding({ reason: 'transient', retryAfterSeconds: 40 });
    return Response.json({ items: [match] });
  });
  const dialog = await typeInPalette('glaciology');
  await expect.element(dialog.getByText(EMPTY_FOOTER)).toBeVisible();

  for (const look of [1, 2]) {
    await expectLooksArmed(look);
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    await expect.poll(calls).toBe(look + 1);
  }
  await expectLooksArmed(3);
  expect(dialog.getByText(EMPTY_FOOTER).query()).not.toBeNull();
  expect(dialog.getByText(SEARCH_FAILURE).query()).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(18_000));
  await vi.dynamicImportSettled();
  expect(calls()).toBe(3);
  await act(() => vi.advanceTimersByTimeAsync(22_000));
  await expect.element(dialog.getByTestId('command-palette-nav-file-Fieldwork.md')).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  await vi.dynamicImportSettled();
  expect(dialog.getByTestId('command-palette-nav-file-Fieldwork.md').query()).not.toBeNull();
  expect(calls()).toBe(4);
});

test('a search that finds nothing this app can show stops asking after about a minute', async () => {
  const unknown = { kind: 'whiteboard', id: crypto.randomUUID(), path: 'Glaciology' };
  const calls = stubBrainSearch((call) => Response.json({ items: call === 1 ? [unknown] : [] }));
  const dialog = await typeInPalette('glaciology');
  await expect.element(dialog.getByText(EMPTY_FOOTER)).toBeVisible();

  for (const [index, wait] of EMPTY_SEARCH_WAITS.entries()) {
    await expectLooksArmed(index + 1);
    await act(() => vi.advanceTimersByTimeAsync(wait));
    await expect.poll(calls).toBe(index + 2);
  }
  await act(() => vi.advanceTimersByTimeAsync(600_000));
  expect(calls()).toBe(5);
  expect(dialog.getByText(EMPTY_FOOTER).query()).not.toBeNull();
});

test.each([
  { refusal: 'paused', answer: () => indexBuilding({ reason: 'index_paused' }) },
  { refusal: 'switched off', answer: () => indexBuilding({ reason: 'disabled' }) },
  {
    refusal: 'refused',
    answer: () =>
      Response.json(
        {
          code: 'BAD_REQUEST',
          message: 'The query is too broad',
          data: { reason: 'work_cap', retryable: false },
        },
        { status: 400 },
      ),
  },
])(
  'a later look that finds search $refusal is the last one and leaves the empty answer',
  async ({ answer }) => {
    const log = vi.spyOn(console, 'debug').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const calls = stubBrainSearch((call) => (call === 1 ? Response.json({ items: [] }) : answer()));
    const dialog = await typeInPalette('glaciology');
    await expectLooksArmed(1);
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    await expect
      .poll(() => log.mock.calls.map(([line]) => line))
      .toContain('[command-palette-search] search failed');
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    expect(calls()).toBe(2);
    expect(dialog.getByText(EMPTY_FOOTER).query()).not.toBeNull();
    expect(dialog.getByText(SEARCH_FAILURE).query()).toBeNull();
  },
);

test('an empty search looks again on return to a hidden page once the look is due, and not before a wait the server named is over', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  onTestFinished(() => visibility.mockRestore());
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  };
  const leaveAndReturn = async () => {
    show('hidden');
    show('visible');
    await vi.dynamicImportSettled();
  };
  const log = vi.spyOn(console, 'debug').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const calls = stubBrainSearch((call) =>
    call === 2
      ? indexBuilding({ reason: 'transient', retryAfterSeconds: 60 })
      : Response.json({ items: [] }),
  );
  await typeInPalette('glaciology');
  await expectLooksArmed(1);
  for (let visit = 0; visit < 4; visit += 1) await leaveAndReturn();
  expect(calls()).toBe(1);
  show('hidden');
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(calls()).toBe(1);
  show('visible');
  await expect.poll(calls).toBe(2);

  await expect
    .poll(() => log.mock.calls.map(([line]) => line))
    .toContain('[command-palette-search] search failed');
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  await leaveAndReturn();
  expect(calls()).toBe(2);
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  await expect.poll(calls).toBe(3);
});

test('a new query replaces the pending refresh and closing cancels the next one', async () => {
  const calls = stubBrainSearch(() =>
    Response.json({ items: [] }, { headers: { 'Retry-After': '20' } }),
  );
  const dialog = await typeInPalette('tundra');
  await expectLooksArmed(1);
  await dialog.getByRole('combobox').fill('boreal');
  await expectLooksArmed(2);
  expect(calls()).toBe(2);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(dialog.getByText(EMPTY_FOOTER).query()).not.toBeNull();
  expect(calls()).toBe(2);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  await expectLooksArmed(3);
  expect(calls()).toBe(3);
  cleanup();
  await vi.advanceTimersByTimeAsync(20_000);
  await vi.dynamicImportSettled();
  expect(calls()).toBe(3);
});

test('a skill main file stays out of pending search while its reference remains available', async () => {
  const skill = '.openknowledge/skills/estuary/SKILL.md';
  const reference = '.openknowledge/skills/estuary/references/tides.md';
  listing = pageListDouble({ pages: new Set([skill, reference]) });
  const reply = Promise.withResolvers<Response>();
  onTestFinished(() => reply.resolve(Response.json({ items: [] })));
  const calls = stubBrainSearch(() => reply.promise);
  const dialog = await typeInPalette('estuary');
  await expect.poll(calls).toBe(1);
  const main = dialog.getByTestId(`command-palette-nav-file-${skill}`);
  await expect.element(dialog.getByTestId(`command-palette-nav-file-${reference}`)).toBeVisible();
  expect.soft(main.query()).toBeNull();

  reply.resolve(
    Response.json({ items: [{ kind: 'document', path: reference, snippet: 'Tidal range' }] }),
  );
  await expect.element(dialog.getByText('Tidal range')).toBeVisible();
  expect(main.query()).toBeNull();
});

test.each(['offline', 'disabled'])(
  'a skill main file stays available when search is %s',
  async (mode) => {
    const skill = '.claude/skills/estuary/SKILL.md';
    listing = pageListDouble({ pages: new Set([skill]) });
    if (mode === 'disabled') setAdvertisedServerCapabilities({ search: { query: false } });
    stubBrainSearch(() => {
      throw new TypeError('Failed to fetch');
    });

    const dialog = await typeInPalette('estuary');
    if (mode === 'offline')
      await expect.element(dialog.getByText(/^Not available offline/)).toBeVisible();
    await expect.element(dialog.getByTestId(`command-palette-nav-file-${skill}`)).toBeVisible();
  },
);

test('a search with no matches says so once it is answered, and extending it does not repeat the announcements', async () => {
  const answers = new Map(
    ['🔴', 'qzxv', 'qzxvz'].map((query) => [query, Promise.withResolvers<Response>()]),
  );
  const answerEmpty = (query: string) => answers.get(query)?.resolve(Response.json({ items: [] }));
  onTestFinished(() => [...answers.keys()].forEach(answerEmpty));
  stubBrainSearch((_call, query) => answers.get(query)?.promise ?? Response.json({ items: [] }));
  const messages = recordStatusMessages(document.body);
  const dialog = await typeInPalette('🔴');
  const searching = dialog.getByText('Searching', { exact: true });
  await expect.element(searching).toBeVisible();
  expect(messages).not.toContainEqual(expect.stringMatching(/^No match/));
  answerEmpty('🔴');
  const empty = dialog.getByText(EMPTY_FOOTER);
  await expect.element(empty).toBeVisible();
  expect(messages).toContainEqual(expect.stringMatching(/^No match/));

  const changed = vi.fn();
  const observer = new MutationObserver(changed);
  onTestFinished(() => observer.disconnect());
  const regions = [
    ...dialog.element().querySelectorAll('[role="status"], [aria-live="polite"]'),
  ].filter((region) => region.textContent?.startsWith('No match'));
  for (const region of regions)
    observer.observe(region, { childList: true, characterData: true, subtree: true });
  await dialog.getByRole('combobox').fill('qzxv');
  await expect.element(searching).toBeVisible();
  expect(changed).not.toHaveBeenCalled();
  answerEmpty('qzxv');
  await expect.element(dialog.getByText(/^No matches\. Some files/)).toBeVisible();
  expect(changed).toHaveBeenCalled();
  changed.mockClear();

  await dialog.getByRole('combobox').fill('qzxvz');
  await expect.element(searching).toBeVisible();
  answerEmpty('qzxvz');
  await expect.element(searching).not.toBeInTheDocument();
  await expect.element(empty).toBeVisible();
  expect(changed).not.toHaveBeenCalled();
  expect(regions.map(({ isConnected }) => isConnected)).toEqual([true, true]);
  await dialog.getByRole('combobox').fill('');
  await expect.element(empty).not.toBeInTheDocument();
  expect(changed).toHaveBeenCalled();
});

test('opening a passage announces no empty result while the search closes', async () => {
  stubBrainSearch((_call, query) =>
    Response.json({
      items:
        query === 'harbor'
          ? [{ kind: 'document', path: 'Trip.md', title: 'Trip', snippet: 'harbor' }]
          : [],
    }),
  );
  function Palette() {
    const [open, setOpen] = useState(true);
    return <CommandPalette open={open} onOpenChange={setOpen} />;
  }
  renderWithI18n(<Palette />);
  const dialog = page.getByRole('dialog');
  await expect.element(dialog).toBeVisible();
  const popup = dialog.element();
  const messages = recordStatusMessages(popup);
  await dialog.getByRole('combobox').fill('zebra');
  await expect.poll(() => messages).toContainEqual(expect.stringMatching(/^No match/));
  await dialog.getByRole('combobox').fill('harbor');
  await expect.element(dialog.getByRole('option', { name: /Trip/ })).toBeVisible();
  messages.length = 0;
  await userEvent.keyboard('{Enter}');
  await expect.element(popup).not.toBeInTheDocument();
  expect(window.location.hash).toMatch(/^#\/Trip/);
  expect(messages).toEqual([]);
});

function sharedInitials() {
  const pages = [
    ['crew.md', 'Daily standup notes', 'doc_crew'],
    ['lab.md', 'December survey numbers', 'doc_lab'],
  ] as const;
  return pageListDouble({
    pages: new Set(pages.map(([path]) => path)),
    pageTitles: new Map(pages.map(([path, title]) => [path, title])),
    pageMeta: new Map(
      pages.map(([path, , docId]) => [path, { docId, size: 1, modified: '2026-01-01' }]),
    ),
  });
}

const glossary = {
  kind: 'document',
  path: 'glossary.md',
  title: 'Glossary',
  snippet: 'DS and DSN',
};

test('clicking a result from the last answer opens it while the next answer is pending', async () => {
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  const calls = stubBrainSearch((_call, query) =>
    query === 'ds' ? Response.json({ items: [glossary], truncated: true }) : later.promise,
  );
  const dialog = await typeInPalette('ds');
  const row = dialog.getByTestId('command-palette-nav-file-glossary.md');
  await expect.element(row).toHaveAttribute('aria-selected', 'true');
  const notice = dialog.getByTestId('command-palette-brains-cap');
  await expect.element(notice).toMatchTextContent('There are more matches');
  await userEvent.fill(dialog.getByRole('combobox'), 'dsn');
  await expect.poll(calls).toBe(2);
  expect(notice.element()).toMatchTextContent('There are more matches');
  expect(row.element()).toBeEnabled();
  await row.click();
  await expect.poll(currentRoute).toContain('glossary.md');
});

test.each(['before', 'after'])(
  'Enter %s the new answer opens the name marked as typing continues',
  async (when) => {
    listing = sharedInitials();
    const later = Promise.withResolvers<Response>();
    onTestFinished(() => later.resolve(Response.json({ items: [] })));
    const calls = stubBrainSearch((_call, query) =>
      query === 'ds' ? Response.json({ items: [glossary] }) : later.promise,
    );
    const dialog = await typeInPalette('ds');
    const rows = dialog.getByRole('group', { name: 'Search' }).getByRole('option');
    await expect.element(rows.first()).toMatchTextContent('Glossary');
    await userEvent.keyboard('n');
    await expect.poll(calls).toBe(2);
    expect(dialog.getByRole('listbox').element()).toHaveAttribute('data-search-pending', 'true');
    expect(rows.first().element()).toMatchTextContent('Daily standup notes');
    if (when === 'after') {
      later.resolve(Response.json({ items: [glossary] }));
      await expect
        .element(dialog.getByRole('listbox'))
        .toHaveAttribute('data-search-pending', 'false');
    }
    await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');
    await expect.poll(currentRoute).toContain('crew.md');
  },
);
test('Enter behind a whole name opens that page, also when the shorter word found a newer page first', async () => {
  const [minutes, old] = ['Minutes 12.md', 'Minutes 12 (old).md'];
  listing = pageListDouble({ pages: new Set([minutes, old]) });
  const answered = (...paths: string[]) =>
    Response.json({ items: paths.map((path) => ({ kind: 'document', path, title: path })) });
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(answered()));
  stubBrainSearch((_call, query) => (query === 'Minutes' ? answered(old, minutes) : later.promise));
  const dialog = await typeInPalette('Minutes');
  const row = (path: string) => dialog.getByTestId(`command-palette-nav-file-${path}`);
  const rows = dialog.getByRole('group', { name: 'Search' }).getByRole('option');
  await expect.element(rows.first()).toMatchTextContent(old);

  await userEvent.fill(dialog.getByRole('combobox'), 'Minutes 12');
  await expect.element(row(minutes)).toHaveAttribute('aria-selected', 'true');
  later.resolve(answered(minutes, old));
  await expect
    .poll(() => dialog.element().querySelector('[data-search-pending="true"]'))
    .toBeNull();
  await expect.element(row(minutes)).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Enter}');

  expect(decodeURIComponent(currentRoute())).toBe(`#/${minutes}`);
});

test.each(['arrow', 'pointer'])(
  'a second name chosen by %s keeps its place when excerpts arrive',
  async (mode) => {
    listing = sharedInitials();
    const later = Promise.withResolvers<Response>();
    onTestFinished(() => later.resolve(Response.json({ items: [] })));
    const calls = stubBrainSearch(() => later.promise);
    const dialog = await typeInPalette('dsn');
    await expect.poll(calls).toBe(1);
    const rows = dialog.getByRole('group', { name: 'Search' }).getByRole('option');
    const second = dialog.getByTestId('command-palette-nav-file-lab.md');
    expect(rows.nth(1).element()).toMatchTextContent('December survey numbers');
    if (mode === 'arrow') await userEvent.keyboard('{ArrowDown}');
    else await second.hover();
    await expect.element(second).toHaveAttribute('aria-selected', 'true');
    later.resolve(Response.json({ items: [glossary] }));
    await expect
      .element(dialog.getByRole('listbox'))
      .toHaveAttribute('data-search-pending', 'false');
    expect(rows.nth(1).element()).toMatchTextContent('December survey numbers');
    await expect.element(second).toHaveAttribute('aria-selected', 'true');
    await expect.element(rows.nth(2)).toMatchTextContent('DS and DSN');
    await userEvent.keyboard('{Enter}');
    await expect.poll(currentRoute).toContain('lab.md');
  },
);

test.each([
  { query: 'filed', guess: 'Field', enter: 'before' },
  { query: 'filed', guess: 'Field', enter: 'after' },
  { query: 'wam', guess: 'Swamp', enter: 'before' },
])(
  'Enter $enter the answer to $query opens the passage with that word, not the guess $guess',
  async ({ query, guess, enter }) => {
    listing = pageListDouble({
      pages: new Set([`${guess}.md`]),
      pageMeta: new Map([[`${guess}.md`, { docId: 'doc_guess', modified: '2026-01-01', size: 1 }]]),
    });
    const later = Promise.withResolvers<Response>();
    onTestFinished(() => later.resolve(Response.json({ items: [] })));
    const calls = stubBrainSearch(() => later.promise);
    const dialog = await typeInPalette(query);
    await expect.poll(calls).toBe(1);
    const rows = dialog.getByRole('group', { name: 'Search' }).getByRole('option');
    await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');
    expect(rows.first().element()).toMatchTextContent(guess);
    const start = currentRoute();
    if (enter === 'before') await userEvent.keyboard('{Enter}');
    expect(currentRoute()).toBe(start);
    later.resolve(Response.json({ items: [{ ...glossary, snippet: `Expenses ${query}` }] }));
    if (enter === 'after') {
      await expect.element(rows.first()).toMatchTextContent(`Expenses ${query}`);
      expect(rows.first().element()).toHaveAttribute('aria-selected', 'true');
      await userEvent.keyboard('{Enter}');
    }
    await expect.poll(currentRoute).toContain('glossary.md');
  },
);

test('a second name chosen in the same moment as the last letter keeps its place when excerpts arrive', async () => {
  listing = sharedInitials();
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  stubBrainSearch((_call, query) =>
    query === 'ds' ? Response.json({ items: [glossary] }) : later.promise,
  );
  const dialog = await typeInPalette('ds');
  const rows = dialog.getByRole('group', { name: 'Search' }).getByRole('option');
  await expect.element(rows.first()).toMatchTextContent('Glossary');
  await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');

  typeThenPressBeforeTheRowsCatchUp('dsn', 'ArrowDown');
  await expect.element(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
  expect(rows.nth(1).element()).toMatchTextContent('December survey numbers');
  later.resolve(Response.json({ items: [glossary] }));

  await expect.element(dialog.getByRole('listbox')).toHaveAttribute('data-search-pending', 'false');
  expect(rows.nth(1).element()).toMatchTextContent('December survey numbers');
  expect(rows.nth(1).element()).toHaveAttribute('aria-selected', 'true');
});

test('initials open a listed picture even when content search has no hits', async () => {
  listing = pageListDouble({ assetPaths: new Set(['photos/lake-in-winter.png']) });
  const calls = stubBrainSearch(() => Response.json({ items: [] }));
  const dialog = await typeInPalette('liw');
  await expect.poll(calls).toBe(1);
  await expect.element(dialog.getByRole('listbox')).toHaveAttribute('data-search-pending', 'false');
  const row = dialog.getByTestId('command-palette-nav-file-photos/lake-in-winter.png');
  expect(row.element()).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Enter}');
  expect(currentRoute()).toBe('#/__asset__/photos/lake-in-winter.png');
});

test('two Down presses stay among current names when the last answer contains unrelated pages', async () => {
  const paths = ['Design A.md', 'Design B.md', 'Design C.md'];
  listing = pageListDouble({
    pages: new Set(paths),
    pageMeta: new Map(
      paths.map((path, i) => [path, { docId: `design${i}`, size: 1, modified: '2026-01-01' }]),
    ),
  });
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  const answer = (paths: string[]) =>
    Response.json({ items: paths.map((path) => ({ kind: 'document', path })) });
  const calls = stubBrainSearch((_call, query) =>
    query === 'launch' ? answer(['Launch A.md', 'Launch B.md', 'Launch C.md']) : later.promise,
  );
  const dialog = await typeInPalette('launch');
  const rows = dialog.getByRole('group', { name: 'Search' }).getByRole('option');
  await expect.element(rows.first()).toMatchTextContent('Launch A');
  await userEvent.fill(dialog.getByRole('combobox'), 'Design');
  await expect.poll(calls).toBe(2);
  await expect.element(rows.nth(2)).toMatchTextContent('Design C');
  await userEvent.keyboard('{ArrowDown}{ArrowDown}');
  later.resolve(answer(paths));
  await expect.element(dialog.getByRole('listbox')).toHaveAttribute('data-search-pending', 'false');
  expect(rows.elements().map((row) => row.getAttribute('data-value'))).toEqual(
    paths.map((path) => `file ${path}`),
  );
  expect(rows.nth(2).element()).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{ArrowUp}{Enter}');
  expect(decodeURIComponent(currentRoute())).toBe('#/Design B.md');
});

test.each([
  { answer: 'finds a passage', opens: 'glossary.md' },
  { answer: 'fails', opens: 'Envelopes.md' },
])('Enter waits while the only name matches just one word, then search $answer', async (row) => {
  listing = pageListDouble({
    pages: new Set(['Envelopes.md']),
    pageMeta: new Map([
      ['Envelopes.md', { docId: 'doc_envelopes', modified: '2026-01-01', size: 1 }],
    ]),
  });
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  const calls = stubBrainSearch(() => later.promise);
  const query = 'envelopes on Tuesday';
  const dialog = await typeInPalette(query);
  await expect.poll(calls).toBe(1);
  const partial = dialog.getByTestId('command-palette-nav-file-Envelopes.md');
  await expect.element(partial).toHaveAttribute('aria-selected', 'true');
  const start = currentRoute();
  await userEvent.keyboard('{Enter}');
  expect(currentRoute()).toBe(start);
  if (row.answer === 'fails') {
    later.resolve(
      Response.json({ code: 'INTERNAL_SERVER_ERROR', message: 'Boom' }, { status: 500 }),
    );
    await expect.element(dialog.getByText('Try again later.', { exact: true })).toBeVisible();
    expect(currentRoute()).toBe(start);
    await expect.element(partial).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');
  } else {
    later.resolve(Response.json({ items: [{ ...glossary, snippet: query }] }));
  }
  await expect.poll(currentRoute).toContain(row.opens);
});

test('Enter waits on a passage from the last answer after a page with the typed name joins the list', async () => {
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  const passage = { kind: 'document', path: 'Minerals.md', snippet: 'Quartz crystals' };
  const calls = stubBrainSearch((_call, query) =>
    query === 'quart' ? Response.json({ items: [passage] }) : later.promise,
  );
  const { rerender } = renderWithI18n(<CommandPalette open onOpenChange={() => {}} />);
  const row = (path: string) => page.getByTestId(`command-palette-nav-file-${path}`);
  await userEvent.fill(page.getByRole('combobox'), 'quart');
  await expect.element(row('Minerals.md')).toBeVisible();
  await userEvent.keyboard('z');
  await expect.poll(calls).toBe(2);
  listing = pageListDouble({
    pages: new Set(['Quartz.md']),
    pageMeta: new Map([['Quartz.md', { docId: 'doc_quartz', modified: '2026-01-01', size: 1 }]]),
  });
  rerender(<CommandPalette open onOpenChange={() => {}} />);
  await expect.element(row('Quartz.md')).toBeVisible();
  await expect.element(row('Minerals.md')).toHaveAttribute('aria-selected', 'true');
  const start = currentRoute();

  await userEvent.keyboard('{Enter}');
  expect(currentRoute()).toBe(start);
  later.resolve(Response.json({ items: [passage, { kind: 'document', path: 'Quartz.md' }] }));

  await expect.poll(currentRoute).toContain('Quartz.md');
});

test('a name chosen by arrow stays in sight when excerpts arrive above it', async () => {
  const paths = ['A', 'B', 'C', 'D', 'E', 'F'].map((letter) => `Design ${letter}.md`);
  listing = pageListDouble({ pages: new Set(paths) });
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  const calls = stubBrainSearch(() => later.promise);
  const dialog = await typeInPalette('Design');
  await expect.poll(calls).toBe(1);
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
  const chosen = dialog.getByRole('option', { selected: true });
  await expect.element(chosen).toMatchTextContent('Design D');
  await expect.element(chosen).toBeInViewport({ ratio: 1 });

  later.resolve(
    Response.json({
      items: paths.map((path) => ({
        kind: 'document',
        path,
        snippet: 'Design notes. '.repeat(20),
      })),
    }),
  );

  await expect.element(chosen).toMatchTextContent('Design notes.');
  await expect.element(chosen).toMatchTextContent('Design D');
  await expect.element(chosen).toBeInViewport({ ratio: 1 });
});

test('a finger that moves over the results chooses nothing, and a tap opens its row', async () => {
  listing = sharedInitials();
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  const calls = stubBrainSearch(() => later.promise);
  const dialog = await typeInPalette('dsn');
  await expect.poll(calls).toBe(1);
  const rows = dialog.getByRole('group', { name: 'Search' }).getByRole('option');
  await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');
  const second = dialog.getByTestId('command-palette-nav-file-lab.md');
  const { x, y } = centerOf(second.element());
  const start = currentRoute();
  const touch = (type: 'touchStart' | 'touchMove', at: number) =>
    cdp().send('Input.dispatchTouchEvent', { type, touchPoints: [{ x, y: at }] });

  await touch('touchStart', y);
  await touch('touchMove', y - 5);
  await touch('touchMove', y - 40);
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  later.resolve(Response.json({ items: [glossary] }));
  await expect.element(dialog.getByRole('listbox')).toHaveAttribute('data-search-pending', 'false');
  expect(rows.first().element()).toHaveAttribute('aria-selected', 'true');
  expect(rows.nth(1).element()).toMatchTextContent('DS and DSN');
  expect(currentRoute()).toBe(start);

  await tapElementCenter(second.element());
  await expect.poll(currentRoute).toContain('lab.md');
});

test.each([
  { pressed: 'moves down', listing: sharedInitials(), opens: '#/lab.md' },
  { pressed: 'is gone', listing: { ...sharedInitials(), pageMeta: new Map() }, opens: null },
])('a tap opens the row it came down on or nothing when that row $pressed', async (row) => {
  listing = row.listing;
  const later = Promise.withResolvers<Response>();
  onTestFinished(() => later.resolve(Response.json({ items: [] })));
  const calls = stubBrainSearch(() => later.promise);
  const dialog = await typeInPalette('dsn');
  await expect.poll(calls).toBe(1);
  const list = dialog.getByRole('listbox');
  const pressed = dialog.getByTestId('command-palette-nav-file-lab.md');
  await expect.element(pressed).toBeVisible();
  const start = currentRoute();
  const clicked = new Promise((resolve) => {
    window.addEventListener('click', () => requestAnimationFrame(resolve), {
      capture: true,
      once: true,
    });
  });

  await tapElementCenter(pressed.element(), async () => {
    later.resolve(Response.json({ items: [glossary, { ...glossary, path: 'index.md' }] }));
    await expect.element(list).toHaveAttribute('data-search-pending', 'false');
    await expect.element(list).toMatchTextContent('DS and DSN');
    expect(pressed.query() !== null).toBe(row.opens !== null);
  });

  await clicked;
  await expect.poll(currentRoute).toBe(row.opens ?? start);
});
