import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { DocumentListing } from '@/lib/documents-fetch';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@/components/empty-state/CreatePromptComposer', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/empty-state/CreatePromptComposer')>();
  return {
    ...actual,
    CreatePromptComposer: ({
      actions,
      scenario,
      prompts,
    }: {
      actions?: ReactNode;
      scenario?: string;
      prompts?: string;
    }) => (
      <div data-testid="create-prompt-composer" data-scenario={scenario} data-prompts={prompts}>
        {actions}
      </div>
    ),
  };
});
vi.doMock('@/components/empty-state/CopyablePromptList', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/empty-state/CopyablePromptList')>();
  return {
    ...actual,
    CopyablePromptList: ({ scenario }: { scenario: string }) => (
      <div data-testid="copyable-prompt-list">{scenario}</div>
    ),
  };
});
let embedded = false;
vi.doMock('@/hooks/use-is-embedded', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-is-embedded')>();
  return { ...actual, useIsEmbedded: () => embedded };
});
const fetchDocumentListShared = vi.fn<() => Promise<DocumentListing>>();
vi.doMock('@/lib/documents-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/documents-fetch')>();
  return { ...actual, fetchDocumentListShared };
});

function documentListResult(documentPaths: readonly string[], request = 1): DocumentListing {
  const folders = new Set(
    documentPaths.filter((path) => path.includes('/')).map((path) => path.split('/', 1)[0] ?? ''),
  );
  return {
    entries: [
      ...Array.from(folders, (path) => ({
        kind: 'folder' as const,
        path,
        docExt: '' as const,
        size: 0,
        modified: '2026-01-01T00:00:00.000Z',
        isSymlink: false as const,
        targetPath: null,
        hasChildren: true,
      })),
      ...documentPaths.map((documentPath) => ({
        kind: 'document' as const,
        documentPath,
        docExt: '.md',
        path: `${documentPath}.md`,
        size: 12,
        modified: '2026-01-01T00:00:00.000Z',
        isSymlink: false,
        targetPath: null,
      })),
    ],
    request,
    listed: null,
  };
}

beforeEach(() => {
  fetchDocumentListShared.mockResolvedValue(documentListResult(['welcome']));
});

const { __resetServerCapabilitiesStoreForTests, setAdvertisedServerCapabilities } = await import(
  '@/lib/server-capabilities-store'
);
const { setBrainRuntime } = await import('@/lib/runtime-profile');

afterEach(() => {
  cleanup();
  __resetServerCapabilitiesStoreForTests();
  setBrainRuntime(false);
  embedded = false;
});

const { EmptyEditorState: EmptyEditor } = await import('./EmptyEditorState');
const { PageListProvider, usePageList } = await import('./PageListContext');

function EmptyEditorState({ agentsOpen }: { agentsOpen?: boolean }) {
  return (
    <PageListProvider>
      <EmptyEditor agentsOpen={agentsOpen} />
    </PageListProvider>
  );
}

const { subscribeToCreateTopLevelFile } = await import('@/lib/create-file-events');

describe('EmptyEditorState file creation with session panels', () => {
  test('closed panels on a non-empty brain show the composer and create-file action', async () => {
    const onCreate = vi.fn();
    const unsubscribe = subscribeToCreateTopLevelFile(onCreate);
    try {
      render(<EmptyEditorState />);
      expect(await screen.findByTestId('create-prompt-composer')).toBeTruthy();
      expect(screen.getByRole('heading', { name: "Let's build knowledge." })).toBeTruthy();
      expect(screen.getByRole('link', { name: /^welcome/ })).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /or create a new file/ }));
      expect(onCreate).toHaveBeenLastCalledWith({});
    } finally {
      unsubscribe();
    }
  });

  test('an older file list that arrives late does not replace a newer one', async () => {
    function Refresh() {
      const { refetch } = usePageList();
      return (
        <button type="button" onClick={() => void refetch()}>
          Refresh
        </button>
      );
    }
    render(
      <PageListProvider>
        <Refresh />
        <EmptyEditor />
      </PageListProvider>,
    );
    expect(await screen.findByRole('link', { name: /^welcome/ })).toBeTruthy();
    const older = Promise.withResolvers<DocumentListing>();
    const newer = Promise.withResolvers<DocumentListing>();
    fetchDocumentListShared.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    fireEvent.click(refresh);
    fireEvent.click(refresh);

    newer.resolve(documentListResult(['renamed'], 3));
    expect(await screen.findByRole('link', { name: /^renamed/ })).toBeTruthy();
    await act(async () => older.resolve(documentListResult(['welcome'], 2)));

    expect(screen.getByRole('link', { name: /^renamed/ })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^welcome/ })).toBeNull();
  });

  test('an empty brain shows the composer and create-file action, with the Agents panel closed or open', async () => {
    fetchDocumentListShared.mockResolvedValue(documentListResult([]));
    const onCreate = vi.fn();
    const unsubscribe = subscribeToCreateTopLevelFile(onCreate);
    try {
      const { rerender } = render(<EmptyEditorState />);
      expect(await screen.findByTestId('create-prompt-composer')).toBeTruthy();
      expect(screen.getByRole('heading', { name: "Let's build knowledge." })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /or create a new file/ }));
      expect(onCreate).toHaveBeenLastCalledWith({});
      rerender(<EmptyEditorState agentsOpen />);
      expect(screen.getByTestId('create-prompt-composer')).toBeTruthy();
    } finally {
      unsubscribe();
    }
  });

  test.each([
    {
      pages: 'two pages',
      documentPaths: ['welcome', 'plan'],
      scenario: 'existing-repo',
      prompts: 'existing-repo',
    },
    {
      pages: 'one page, in a folder',
      documentPaths: ['guides/welcome'],
      scenario: 'existing-repo',
      prompts: 'new-project',
    },
    { pages: 'no pages', documentPaths: [], scenario: 'new-project', prompts: 'new-project' },
  ])(
    'a brain with $pages is the $scenario scenario with the $prompts prompts',
    async ({ documentPaths, scenario, prompts }) => {
      fetchDocumentListShared.mockResolvedValue(documentListResult(documentPaths));
      render(<EmptyEditorState />);
      const composer = await screen.findByTestId('create-prompt-composer');
      expect(composer.dataset).toMatchObject({ scenario, prompts });
    },
  );

  test('a brain whose pages could not be listed is not taken for one without pages', async () => {
    fetchDocumentListShared.mockRejectedValue(new Error('unreachable'));
    render(<EmptyEditorState />);
    expect((await screen.findByTestId('create-prompt-composer')).dataset.prompts).toBe(
      'existing-repo',
    );
  });

  test('toggling the Agents panel keeps the same composer and the create-file action', async () => {
    const { rerender } = render(<EmptyEditorState />);
    const composer = await screen.findByTestId('create-prompt-composer');
    for (const agentsOpen of [true, false, true]) {
      rerender(<EmptyEditorState agentsOpen={agentsOpen} />);
      expect(screen.getByTestId('create-prompt-composer'), `Agents panel open: ${agentsOpen}`).toBe(
        composer,
      );
      expect(screen.getByRole('button', { name: /or create a new file/ })).toBeTruthy();
    }
  });
});

describe('EmptyEditorState in an embedded host', () => {
  beforeEach(() => {
    embedded = true;
  });

  test('with the Agents panel open offers a new file without prompts', async () => {
    const onCreate = vi.fn();
    onTestFinished(subscribeToCreateTopLevelFile(onCreate));
    render(<EmptyEditorState agentsOpen />);
    const createFile = await screen.findByRole('button', { name: 'Create a new file' });
    expect(screen.getByRole('heading', { name: "Let's build knowledge." })).toBeTruthy();
    expect(screen.queryByTestId('copyable-prompt-list')).toBeNull();
    expect(screen.queryByTestId('create-prompt-composer')).toBeNull();
    expect(screen.queryByText('Jump back in')).toBeNull();
    fireEvent.click(createFile);
    expect(onCreate).toHaveBeenLastCalledWith({});
  });

  test.each([
    { brain: 'with two pages', documentPaths: ['welcome', 'plan'], scenario: 'existing-repo' },
    { brain: 'with one page', documentPaths: ['welcome'], scenario: 'new-project' },
    { brain: 'with no files', documentPaths: [], scenario: 'new-project' },
  ])(
    'with both panels closed shows the prompts for a brain $brain and no composer',
    async ({ documentPaths, scenario }) => {
      fetchDocumentListShared.mockResolvedValue(documentListResult(documentPaths));
      const onCreate = vi.fn();
      onTestFinished(subscribeToCreateTopLevelFile(onCreate));
      render(<EmptyEditorState />);
      expect((await screen.findByTestId('copyable-prompt-list')).textContent).toBe(scenario);
      expect(screen.getByText('Copy a prompt and paste it into your agent.')).toBeTruthy();
      expect(screen.queryByText('Jump back in')).toBeNull();
      expect(screen.getByRole('heading', { name: "Let's build knowledge." })).toBeTruthy();
      expect(screen.queryByTestId('create-prompt-composer')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /or create a new file/ }));
      expect(onCreate).toHaveBeenLastCalledWith({});
    },
  );
});

function serveHost(localFs: boolean): void {
  setBrainRuntime(true);
  setAdvertisedServerCapabilities({
    brainCapabilities: { localFs },
    agentThreads: false,
  });
}

describe('EmptyEditorState by what the host serves', () => {
  test('a store-backed folder host shows the onboarding composer on an empty brain', async () => {
    serveHost(true);
    fetchDocumentListShared.mockResolvedValue(documentListResult([]));
    render(<EmptyEditorState />);
    expect(await screen.findByTestId('create-prompt-composer')).toBeTruthy();
    expect(screen.getByTestId('empty-editor-state')).toBeTruthy();
    expect(screen.getByTestId('create-view')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New file' })).toBeNull();
  });

  test('a store-backed host without local files offers only a new file, even in an empty brain', async () => {
    serveHost(false);
    fetchDocumentListShared.mockResolvedValue(documentListResult([]));
    const onCreate = vi.fn();
    onTestFinished(subscribeToCreateTopLevelFile(onCreate));
    render(<EmptyEditorState />);
    fireEvent.click(await screen.findByRole('button', { name: 'New file' }));
    expect(onCreate).toHaveBeenCalledTimes(1);
    await act(async () => {
      await fetchDocumentListShared.mock.results.at(-1)?.value;
    });
    expect(screen.queryByTestId('empty-editor-state')).toBeNull();
    expect(screen.queryByTestId('create-view')).toBeNull();
    expect(screen.queryByTestId('create-prompt-composer')).toBeNull();
  });

  test('a host without local files that runs agent chats shows the composer', async () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({
      brainCapabilities: { localFs: false },
      agentThreads: true,
    });
    render(<EmptyEditorState />);
    expect(await screen.findByTestId('create-view')).toBeTruthy();
    expect(screen.getByTestId('create-prompt-composer')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New file' })).toBeNull();
  });

  test('server-info that answers no local files after mount switches to the minimal affordance', async () => {
    render(<EmptyEditorState />);
    expect(await screen.findByTestId('create-view')).toBeTruthy();
    act(() => serveHost(false));
    expect(screen.getByRole('button', { name: 'New file' })).toBeTruthy();
    expect(screen.queryByTestId('create-view')).toBeNull();
  });
});

const { peekHomeAsk, queueHomeArrival, rememberHomeAsk, settleHomeAsk, takeArrivalPrompt } =
  await import('@/lib/home-ask');
const { switchBrainScope } = await import('@/lib/brain-scope');

describe('EmptyEditorState in an embedded host while a Home ask arrives', () => {
  beforeEach(() => {
    embedded = true;
  });

  function arriveFromHome() {
    rememberHomeAsk({
      brainPath: window.location.pathname,
      prompt: 'Summarize this week',
      agent: 'in-app-thread:registry:codex-acp',
      agentName: 'Codex',
    });
    queueHomeArrival();
  }

  afterEach(() => {
    vi.useRealTimers();
    const kept = peekHomeAsk();
    if (kept !== null) settleHomeAsk(kept.id);
    takeArrivalPrompt(window.location.pathname);
    switchBrainScope({ brainPath: null });
    sessionStorage.clear();
  });

  test('shows the embedded prompts until the ask settles, then the panel view', async () => {
    arriveFromHome();
    render(<EmptyEditorState agentsOpen />);
    expect(await screen.findByTestId('copyable-prompt-list')).toBeTruthy();

    const taken = takeArrivalPrompt(window.location.pathname);
    expect(screen.getByTestId('copyable-prompt-list')).toBeTruthy();

    act(() => settleHomeAsk(taken?.id ?? ''));
    expect(screen.queryByTestId('copyable-prompt-list')).toBeNull();
    expect(screen.getByRole('button', { name: 'Create a new file' })).toBeTruthy();
  });

  test('returns to the panel view when nothing takes the ask within the arrival window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    arriveFromHome();
    render(<EmptyEditorState agentsOpen />);
    await vi.waitFor(() => expect(screen.getByTestId('copyable-prompt-list')).toBeTruthy());

    act(() => vi.advanceTimersByTime(30_001));

    expect(screen.queryByTestId('copyable-prompt-list')).toBeNull();
  });

  test('keeps the panel view in a brain the ask was not armed for', async () => {
    switchBrainScope({ brainPath: '/acme/field-notes' });
    arriveFromHome();
    switchBrainScope({ brainPath: '/acme/launch-plan' });

    render(<EmptyEditorState agentsOpen />);

    expect(await screen.findByRole('button', { name: 'Create a new file' })).toBeTruthy();
    expect(screen.queryByTestId('copyable-prompt-list')).toBeNull();
  });
});
