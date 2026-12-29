import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { isPageTakingTyping } from '@/editor/page-taking-typing';
import { consumePendingSourceNavigation } from '@/editor/source-editor-navigation';
import { pushRoute } from '@/lib/app-route';
import { claimArrivalEditorFocus, withdrawArrivalEditorFocus } from '@/lib/arrival-editor-focus';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import type { CreatePageResult } from '@/lib/create-page-request';
import { queryClient } from '@/lib/data/query-client';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { deepActiveElement } from '@/lib/focus-return';
import { attachToastHost, type PresentedNotice } from '@/lib/toast';
import { openPageOnScreen } from '@/test-utils/page-on-screen.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { LinksPanel } from './LinksPanel';

const { request, addPage, navigate, readLinks } = vi.hoisted(() => ({
  request: vi.fn<typeof import('@/lib/create-page-request').createPageRequest>(),
  addPage: vi.fn(),
  navigate: vi.fn(),
  readLinks: vi.fn<() => Promise<void>>(),
}));

vi.mock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: new Set(['notes.md', 'other.md']),
      links: new Map([['linked', { target: 'real', targetKind: 'folder', broken: false }]]),
      addPage,
    }),
}));
vi.mock('@/lib/create-page-request', async (load) => ({
  ...(await load<typeof import('@/lib/create-page-request')>()),
  createPageRequest: request,
}));
vi.mock('@/lib/link-graph-client', async (load) => ({
  ...(await load<typeof import('@/lib/link-graph-client')>()),
  listForwardLinks: async () => {
    await readLinks();
    return {
      items: [
        { kind: 'missing_document', target: 'alpha', anchor: null },
        { kind: 'missing_document', target: 'beta', anchor: null },
        { kind: 'missing_document', target: './Alpha.md', anchor: 'section' },
        { kind: 'missing_document', target: 'linked/page', anchor: null },
        { kind: 'missing_document', target: 'real/page.md', anchor: null },
        { kind: 'folder', path: 'real', target: 'real' },
      ],
      assets: [
        {
          kind: 'untracked',
          target: 'logo.png',
          path: 'logo.png',
          references: [{ role: 'image', line: 4, column: 0 }],
        },
      ],
    };
  },
  listBacklinks: async () => ({ items: [], unindexedDocuments: [], unindexedDocumentCount: 0 }),
}));

expectPageListDoublesToConform('usePageList');

const originalHref = location.href;
const originalState = history.state;
const source = '#/notes.md';
const alpha = storedDocumentPath('chosen/first.md');
const beta = storedDocumentPath('chosen/second.md');
const notice = vi.fn<(value: PresentedNotice) => void>();

beforeEach(() => {
  onTestFinished(
    attachToastHost({
      add: ({ data, id }) => {
        if (data) notice(data);
        return id ?? '';
      },
      close: () => {},
    }),
  );
  history.replaceState(null, '', source);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  withdrawArrivalEditorFocus(getBrainScope().brainPath);
  switchBrainScope({ brainPath: null });
  history.replaceState(originalState, '', originalHref);
  vi.resetAllMocks();
});

function panel(documentPath = 'notes.md', onScreen = true) {
  return (
    <LinksPanel documentPath={documentPath} onScreen={onScreen} onDestinationRequested={navigate} />
  );
}

function busy(target: string) {
  return screen.getByRole('button', { name: `Creating page: ${target}.`, busy: true });
}

async function begin(target = 'alpha') {
  const first = Promise.withResolvers<CreatePageResult>();
  const second = Promise.withResolvers<CreatePageResult>();
  request.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const view = renderWithI18n(panel());
  const start = await screen.findByRole('button', {
    name: `Missing page: ${target}. Click to create.`,
  });
  const next = screen.getByRole('button', { name: 'Missing page: beta. Click to create.' });
  fireEvent.click(start);
  return { first, second, view, next };
}

test('a linked folder shares the pending destination without rewriting the request', async () => {
  const { first } = await begin('linked/page');
  expect(busy('real/page.md')).toBeDisabled();
  fireEvent.click(busy('real/page.md'));
  expect(request.mock.calls.map(([input]) => input.path)).toEqual(['linked/page.md']);
  await act(async () => first.resolve({ ok: true, path: alpha }));
  expect(addPage).toHaveBeenCalledExactlyOnceWith(alpha, '.md');
});

test('opening a reference in another tab leaves the current destination alone', async () => {
  const { first } = await begin();
  const link = screen.getByRole('link', { name: /Folder target/ });
  document.addEventListener('click', (event) => event.preventDefault(), { once: true });
  fireEvent.click(link, { ctrlKey: true });
  expect(navigate).not.toHaveBeenCalled();
  await act(async () => first.resolve({ ok: true, path: alpha }));
  expect(navigate).toHaveBeenCalledExactlyOnceWith(alpha);
  expect(
    claimArrivalEditorFocus(getBrainScope().brainPath, alpha),
    'the new page gets the keyboard',
  ).not.toBeNull();
});

test.each<{
  outcome: string;
  answer: CreatePageResult;
  page: string;
  waits: boolean;
  expected: string;
}>([
  {
    outcome: 'made',
    answer: { ok: true, path: alpha },
    page: alpha,
    waits: true,
    expected: '150 rolls',
  },
  {
    outcome: 'perhaps made',
    answer: { ok: false, error: { kind: 'unconfirmed' } },
    page: 'alpha.md',
    waits: true,
    expected: '150 rolls',
  },
  {
    outcome: 'refused',
    answer: { ok: false, error: { kind: 'http', status: 403 } },
    page: 'alpha.md',
    waits: false,
    expected: '',
  },
  {
    outcome: 'never asked for, being offline',
    answer: { ok: false, error: { kind: 'network', notSent: true } },
    page: 'alpha.md',
    waits: false,
    expected: '',
  },
  {
    outcome: 'asked for and the connection broke',
    answer: { ok: false, error: { kind: 'network' } },
    page: 'alpha.md',
    waits: true,
    expected: '150 rolls',
  },
])(
  'of words typed while a page is being made, the page has "$expected" once it is $outcome',
  async ({ answer, page: path, waits, expected }) => {
    const made = Promise.withResolvers<CreatePageResult>();
    request.mockReturnValueOnce(made.promise);
    renderWithI18n(panel());

    await page.getByRole('button', { name: 'Missing page: alpha. Click to create.' }).click();
    await userEvent.keyboard('150 rolls');
    await act(async () => made.resolve(answer));

    expect(isPageTakingTyping()).toBe(waits);
    expect(openPageOnScreen(path).getText()).toBe(expected);
  },
);

function boxesBesideThePanel() {
  const askAi = document.createElement('div');
  askAi.contentEditable = 'true';
  askAi.role = 'textbox';
  askAi.ariaLabel = 'Ask AI';
  askAi.style.minHeight = '1em';
  const files = document.createElement('file-tree-container');
  const search = document.createElement('input');
  search.ariaLabel = 'Search files';
  files.attachShadow({ mode: 'open' }).append(search);
  const info = document.createElement('button');
  info.textContent = 'Page info';
  document.body.append(askAi, files, info);
  onTestFinished(() => {
    for (const box of [askAi, files, info]) box.remove();
  });
}

test.each([
  ['a click into Ask AI', () => page.getByRole('textbox', { name: 'Ask AI' }).click()],
  [
    'a click into the search in Files',
    () => page.getByRole('textbox', { name: 'Search files' }).click(),
  ],
  [
    'a click on a button beside the page',
    () => page.getByRole('button', { name: 'Page info' }).click(),
  ],
])('a page that is made after %s opens without taking the keyboard', async (_way, leave) => {
  const made = Promise.withResolvers<CreatePageResult>();
  request.mockReturnValueOnce(made.promise);
  renderWithI18n(panel());
  boxesBesideThePanel();
  await page.getByRole('button', { name: 'Missing page: alpha. Click to create.' }).click();
  await leave();
  const focused = deepActiveElement();

  await act(async () => made.resolve({ ok: true, path: alpha }));

  expect(navigate).toHaveBeenCalledExactlyOnceWith(alpha);
  expect(claimArrivalEditorFocus(getBrainScope().brainPath, alpha)).toBeNull();
  openPageOnScreen(alpha);
  expect(deepActiveElement()).toBe(focused);
});

test.each([true, false])(
  'only the last choice opens, second answer first: %s',
  async (secondFirst) => {
    const { first, second, next } = await begin();
    expect(next).toBeEnabled();
    expect(next).not.toHaveAttribute('aria-busy', 'true');
    expect(busy('alpha')).toBeDisabled();
    expect(busy('./Alpha.md')).toBeDisabled();
    fireEvent.click(busy('./Alpha.md'));
    next.focus();
    await userEvent.keyboard('{Enter}');
    expect(busy('beta')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(request.mock.calls.map(([input]) => input.path)).toEqual(['alpha.md', 'beta.md']);
    expect(busy('beta')).toBeDisabled();
    expect(addPage).not.toHaveBeenCalled();
    const [early, late] = secondFirst ? [second, first] : [first, second];
    const [earlyPath, latePath] = secondFirst ? [beta, alpha] : [alpha, beta];
    await act(async () => early.resolve({ ok: true, path: earlyPath, documentId: 'early' }));
    expect(navigate).toHaveBeenCalledTimes(secondFirst ? 1 : 0);
    expect(location.hash).toBe(secondFirst ? `#/${beta}` : source);
    expect(busy(secondFirst ? 'alpha' : 'beta')).toBeDisabled();
    await act(async () => late.resolve({ ok: true, path: latePath, documentId: 'late' }));
    expect(addPage.mock.calls).toEqual([
      [earlyPath, '.md'],
      [latePath, '.md'],
    ]);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(beta);
    expect(location.hash).toBe(`#/${beta}`);
  },
);

test('a slow outgoing read cannot let an alias resend or steal the next destination', async () => {
  const { first, second, next } = await begin();
  const refresh = Promise.withResolvers<void>();
  readLinks.mockReturnValueOnce(refresh.promise);
  let reloading: Promise<void> | undefined;
  onTestFinished(
    subscribeToDocumentsChanged(() => {
      reloading = queryClient.invalidateQueries();
    }),
  );
  fireEvent.click(next);
  await act(async () => first.resolve({ ok: true, path: alpha }));
  expect(readLinks).toHaveBeenCalledTimes(2);
  expect(busy('alpha')).toBeDisabled();
  fireEvent.click(busy('./Alpha.md'));
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => {
    refresh.resolve();
    await reloading;
  });
  expect(
    await screen.findByRole('button', { name: 'Missing page: alpha. Click to create.' }),
  ).toBeEnabled();
  await act(async () => second.resolve({ ok: true, path: beta }));
  expect(navigate).toHaveBeenCalledExactlyOnceWith(beta);
});

test.each([true, false])(
  'overlapping refusals keep their paths, second first: %s',
  async (secondFirst) => {
    const { first, second, next } = await begin('./Alpha.md');
    fireEvent.click(next);
    const [early, late] = secondFirst ? [second, first] : [first, second];
    const refusal = {
      ok: false,
      error: { kind: 'http', status: 409, title: 'Already exists' },
    } as const;
    await act(async () => early.resolve(refusal));
    await act(async () => late.resolve(refusal));
    const [single, group] = notice.mock.calls.map(([value]) => value);
    expect(group?.id).toBe(single?.id);
    expect(group?.lines).toHaveLength(2);
    expect(group?.lines?.map((line) => line.title)).toEqual(['Already exists', 'Already exists']);
    renderWithI18n(
      <>
        {group?.lines?.map((line) => (
          <div key={line.key}>{line.description}</div>
        ))}
      </>,
    );
    expect(screen.getAllByRole('code').map((line) => line.textContent)).toEqual(
      secondFirst ? ['Alpha.md', 'beta.md'] : ['beta.md', 'Alpha.md'],
    );
    expect(addPage).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  },
);

test('a late refusal does not show the previous brain’s path', async () => {
  const { first } = await begin();
  act(() => switchBrainScope({ brainPath: null }));
  await act(async () => first.resolve({ ok: false, error: { kind: 'unconfirmed' } }));
  expect(notice).not.toHaveBeenCalled();
});

test.each([
  [{ kind: 'http', status: 409, title: 'Already exists' }, 'Already exists'],
  [{ kind: 'unconfirmed' }, 'Your page may already be created. Check Files before trying again.'],
] as const)('a newer $kind failure never revives an earlier destination', async (error, title) => {
  const { first, second, next } = await begin();
  fireEvent.click(next);
  await act(async () => second.resolve({ ok: false, error }));
  expect(notice).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', title }));
  expect(next).toBeEnabled();
  expect(busy('alpha')).toBeDisabled();
  await act(async () => first.resolve({ ok: true, path: alpha }));
  expect(request).toHaveBeenCalledTimes(2);
  expect(addPage).toHaveBeenCalledExactlyOnceWith(alpha, '.md');
  expect(navigate).not.toHaveBeenCalled();
  expect(location.hash).toBe(source);
});

test.each(['route', 'source', 'collapse', 'unmount', 'reference'])(
  'an intervening %s change cancels navigation even after returning',
  async (leave) => {
    const { first, view } = await begin();
    if (leave === 'route') {
      act(() => {
        pushRoute('#/other.md');
        pushRoute(source);
      });
    } else if (leave === 'unmount') {
      view.unmount();
      renderWithI18n(panel());
      expect(await screen.findByRole('button', { name: 'Creating page: alpha.' })).toBeDisabled();
    } else if (leave === 'reference') {
      fireEvent.click(
        screen.getByRole('button', { name: 'Image logo.png, line 5. Go to reference.' }),
      );
      expect(consumePendingSourceNavigation('notes.md')).toMatchObject({ kind: 'lint' });
    } else {
      view.rerender(leave === 'source' ? panel('other.md') : panel('notes.md', false));
      view.rerender(panel());
    }
    await act(async () => first.resolve({ ok: true, path: alpha }));
    expect(addPage).toHaveBeenCalledExactlyOnceWith(alpha, '.md');
    expect(navigate).not.toHaveBeenCalled();
    expect(location.hash).toBe(source);
  },
);

test('a response from a previous brain cannot register or release the same target here', async () => {
  const { first, second } = await begin();
  act(() => switchBrainScope({ brainPath: null }));
  fireEvent.click(
    await screen.findByRole('button', { name: 'Missing page: alpha. Click to create.' }),
  );
  await userEvent.keyboard('150 rolls');
  await act(async () => first.resolve({ ok: true, path: alpha }));
  expect(addPage).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  expect(location.hash).toBe(source);
  expect(busy('alpha')).toBeDisabled();
  await act(async () => second.resolve({ ok: true, path: beta }));
  expect(addPage).toHaveBeenCalledExactlyOnceWith(beta, '.md');
  expect(navigate).toHaveBeenCalledExactlyOnceWith(beta);
  expect(openPageOnScreen(beta).getText()).toBe('150 rolls');
});
