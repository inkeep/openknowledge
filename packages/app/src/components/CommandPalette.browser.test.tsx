import type { HandoffHostPlatform } from '@inkeep/openknowledge-core/agent-registry';
import type { OkBugReportScreenshot } from '@inkeep/openknowledge-core/logger-types';
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Command, CommandList } from '@/components/ui/command';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { type BugReportCapture, createBugReportController } from '@/lib/bug-report-capture';
import { duplicateUnavailableHint, duplicateUnavailableMessage } from '@/lib/file-op-gating';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import {
  __resetLocalMenuActionBusForTests,
  subscribeLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { OK_MENU_ACTIONS } from '@/lib/ok-menu-actions.test-helper';
import { __resetPaneVisibilityStoreForTests } from '@/lib/pane-visibility-store';
import { installPointerPositionTracker } from '@/lib/pointer-position';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { moveChatHistory } from '@/lib/sidebar-side-store';
import { updateCheckAnswered, updateNoticeToastHosts } from '@/lib/update-check';
import { __resetViewMenuStateForTests, setViewMenuState } from '@/lib/view-menu-state-store';
import {
  restrictHandoffTargetPlatforms,
  withRestrictableHandoffPlatforms,
} from '@/test-utils/handoff-platforms.test-helper';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS,
  COMMAND_PALETTE_SEARCH_TIMEOUT_MS,
  fetchBrainSearchEntries,
} from './command-palette-search';

function jsonResponse(body: string, init?: ResponseInit): Response {
  return new Response(body, { ...init, headers: { 'content-type': 'application/json' } });
}

function isBrainSearch(input: unknown): boolean {
  return String(input).endsWith('/v1/brains/local/search');
}

function setDesktopWindow(okDesktop: unknown): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: okDesktop,
  });
}

let activePath: string | null = 'docs/active';
let activeTarget: { kind: string; [key: string]: unknown } | null = {
  kind: 'doc',
  documentPath: 'docs/active',
};
let requestDocPanelTabCalls: string[] = [];
let newItemDialogProps: Array<{ open: boolean; kind: string; initialDir: string }> = [];
let createBrainDialogProps: Array<{ open: boolean; bridge: unknown }> = [];
let reportBugDialogProps: Array<{ capture: BugReportCapture | null }> = [];
let feedbackDialogProps: Array<{ open: boolean; source?: string }> = [];
const refreshInstallStates = () => {};
const installedAgentStates = {
  codex: { installed: false },
  'claude-code': { installed: false },
  cursor: { installed: false },
};
const workspaceValue = { rootPath: '/workspace' };
let pageListLoading = false;
let pageListPages = new Set<string>();
let pageListFilePaths = new Set<string>();
const COMMAND_PALETTE_POLL_GRACE_MS = 1400;

import * as actualLinguiMacro from '@lingui/react/macro';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) => (
    <>{(value === 1 ? one : other).replace('#', String(value))}</>
  ),
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

vi.doMock('@/components/doc-panel-events', () => ({
  requestDocPanelTab: (tab: string) => {
    requestDocPanelTabCalls.push(tab);
  },
}));

vi.doMock('@/components/NewItemDialog', () => ({
  NewItemDialog: (props: { open: boolean; kind: string; initialDir: string }) => {
    newItemDialogProps.push(props);
    return (
      <div data-kind={props.kind} data-open={String(props.open)} data-testid="new-item-dialog" />
    );
  },
}));

vi.doMock('@/components/CreateBrainDialog', () => ({
  CreateBrainDialog: (props: { open: boolean; bridge: unknown }) => {
    createBrainDialogProps.push(props);
    return (
      <div
        data-open={String(props.open)}
        data-has-bridge={String(props.bridge !== null)}
        data-testid="create-project-dialog"
      />
    );
  },
}));

vi.doMock('@/components/ReportBugDialog', () => ({
  ReportBugDialog: (props: { capture: BugReportCapture | null }) => {
    reportBugDialogProps.push(props);
    return <div data-open={String(props.capture !== null)} data-testid="report-bug-dialog" />;
  },
}));

vi.doMock('@/components/BugReportHistoryDialog', () => ({
  default: (props: { open: boolean; onReportABug: () => void }) =>
    props.open ? (
      <button data-testid="history-report-cta" onClick={props.onReportABug} type="button">
        history-cta
      </button>
    ) : null,
}));

vi.doMock('@/components/FeedbackFormDialog', () => ({
  FeedbackFormDialog: (props: { open: boolean; source?: string }) => {
    feedbackDialogProps.push(props);
    return (
      <div
        data-open={String(props.open)}
        data-source={props.source}
        data-testid="feedback-form-dialog"
      />
    );
  },
}));

vi.doMock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: pageListPages,
      filePaths: pageListFilePaths,
      loading: pageListLoading,
    }),
}));

vi.doMock('@/editor/DocumentContext', () => ({
  useOpenBlobRunner: () => null,
  useDocumentContext: () => ({
    activePath,
    activeTarget,
  }),
}));

vi.doMock('@/lib/use-brain', () => ({
  useBrain: () => workspaceValue,
}));

vi.doMock('@inkeep/openknowledge-core/agent-registry', async (importOriginal) =>
  withRestrictableHandoffPlatforms(
    await importOriginal<typeof import('@inkeep/openknowledge-core/agent-registry')>(),
  ),
);

vi.doMock('./handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({
    states: installedAgentStates,
    refresh: refreshInstallStates,
  }),
}));

vi.doMock('./handoff/useHandoffDispatch', () => ({
  buildHandoffInput: ({
    documentPath,
    workspace,
  }: {
    documentPath: string | null;
    workspace: unknown;
  }) => (documentPath && workspace ? { documentPath, workspace } : null),
  useHandoffDispatch: () => ({
    dispatch: vi.fn(() => Promise.resolve()),
  }),
}));

vi.mock(import('./command-palette-search'), { spy: true });

vi.doMock('@/components/command-palette-tag-search', () => ({
  TAG_QUERY_PREFIX: 'tag:',
  parseTagPaletteQuery: () => ({ kind: 'normal' }),
  filterTagList: () => [],
  fetchTagsList: vi.fn(() => Promise.resolve([])),
  fetchDocsForTag: vi.fn(() => Promise.resolve([])),
}));

function recent(name: string, path = `/projects/${name.toLowerCase()}`) {
  return { name, path: path.replaceAll(' ', '-') };
}

function createBridge({
  ptyAvailable = true,
  terminalAvailable = true,
}: {
  ptyAvailable?: boolean;
  terminalAvailable?: boolean;
} = {}) {
  return {
    config: {
      projectName: 'Current Project',
      projectPath: '/projects/current',
      ptyAvailable,
      projectKind: 'local',
      capabilities: { localFs: true },
    },
    terminal: terminalAvailable ? {} : undefined,
    project: {
      listRecent: vi.fn(() =>
        Promise.resolve([
          recent('Current', '/projects/current'),
          recent('Alpha', '/projects/alpha'),
          recent('Omega', '/archive/proj-7'),
        ]),
      ),
      open: vi.fn(() => Promise.resolve()),
      openFile: vi.fn(() => Promise.resolve()),
      removeRecent: vi.fn(() => Promise.resolve()),
    },
    dialog: {
      openFolder: vi.fn(() => Promise.resolve('/chosen/folder')),
    },
    navigator: {
      open: vi.fn(() => Promise.resolve()),
    },
    update: {
      checkNow: vi.fn(() => Promise.resolve()),
    },
    mcpWiring: {
      reconfigure: vi.fn(() => Promise.resolve(true)),
    },
    spellcheck: {
      toggle: vi.fn(() => Promise.resolve(true)),
    },
    shell: {
      openExternal: vi.fn(() => Promise.resolve()),
    },
  };
}

async function renderPalette({
  bridge = createBridge(),
  documentPath = 'docs/active',
  withSingleFileModeProvider = false,
}: {
  bridge?: (ReturnType<typeof createBridge> & { platform?: HandoffHostPlatform }) | null;
  documentPath?: string | null;
  withSingleFileModeProvider?: boolean;
} = {}) {
  activePath = documentPath;
  activeTarget = documentPath ? { kind: 'doc', documentPath } : null;
  const onOpenChange = vi.fn(() => {});
  const { CommandPalette } = await import('./CommandPalette');
  const palette = (
    <CommandPalette bridge={bridge as never} open={true} onOpenChange={onOpenChange} />
  );
  if (withSingleFileModeProvider) {
    const { SingleFileModeProvider } = await import('@/lib/single-file-mode');
    render(<SingleFileModeProvider>{palette}</SingleFileModeProvider>);
  } else {
    render(palette);
  }
  await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());
  return { bridge, onOpenChange };
}

function useFakePollClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
}

function useFakeWarmingClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const firstSearch = vi.mocked(fetchBrainSearchEntries).mock.calls.length;
  const unfinishedSearches = () => {
    const searches = vi.mocked(fetchBrainSearchEntries).mock.settledResults.slice(firstSearch);
    expect(searches.length).toBeGreaterThan(0);
    return searches.filter(({ type }) => type === 'incomplete');
  };
  const searchesFinish = async () => {
    if (unfinishedSearches().length === 0) return;
    await waitFor(() => expect(unfinishedSearches()).toEqual([]), {
      timeout: COMMAND_PALETTE_SEARCH_TIMEOUT_MS,
    });
  };
  return async (ms: number) => {
    const until = Date.now() + ms;
    const deadline = setTimeout(() => {}, ms);
    while (Date.now() < until) {
      await searchesFinish();
      await act(() => vi.advanceTimersToNextTimerAsync());
    }
    clearTimeout(deadline);
    await searchesFinish();
  };
}

const SEARCH_UNAVAILABLE_CODES = {
  index_building: 'DERIVED_INDEX_BUILDING',
  transient: 'DERIVED_INDEX_UNAVAILABLE',
  index_paused: 'DERIVED_INDEX_PAUSED',
  disabled: 'FEATURE_DISABLED',
} as const;

const NAMES_A_WAIT: ReadonlySet<string> = new Set(['index_building', 'transient']);

const SERVER_DEFAULT_RETRY_AFTER_SECONDS = 2;

function searchUnavailableResponse(answer: {
  readonly reason: string;
  readonly retryAfterSeconds?: number;
}): Response {
  const retryAfterSeconds =
    answer.retryAfterSeconds ??
    (NAMES_A_WAIT.has(answer.reason) ? SERVER_DEFAULT_RETRY_AFTER_SECONDS : undefined);
  return new Response(
    JSON.stringify({
      code: SEARCH_UNAVAILABLE_CODES[answer.reason as keyof typeof SEARCH_UNAVAILABLE_CODES],
      message: 'Project search unavailable',
      ...(retryAfterSeconds === undefined ? {} : { data: { retryAfterSeconds } }),
    }),
    {
      status: 503,
      headers: {
        'content-type': 'application/json',
        ...(retryAfterSeconds === undefined ? {} : { 'retry-after': String(retryAfterSeconds) }),
      },
    },
  );
}

const ARCH_RESULT = { items: [{ kind: 'document', path: 'arch', title: 'Arch' }] };

const SEARCH_STILL_PREPARING = 'Search is still being prepared. Try again in a few minutes.';

function stubBrainSearch(answer: (call: number) => Response): () => number {
  let calls = 0;
  globalThis.fetch = vi.fn((input: unknown) => {
    if (isBrainSearch(input)) {
      calls += 1;
      return Promise.resolve(answer(calls));
    }
    return Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 }));
  }) as never;
  return () => calls;
}

async function setQuery(value: string) {
  fireEvent.change(screen.getByRole('combobox'), { target: { value } });
  await waitFor(() => {
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe(value);
  });
}

const SCREENSHOT: OkBugReportScreenshot = {
  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  width: 1200,
  height: 800,
};

function installCaptureBridge(onCapture: () => void): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: { ...createBridge().config, mode: 'editor' },
      bugReport: {
        captureScreenshot: () => {
          onCapture();
          return Promise.resolve(SCREENSHOT);
        },
      },
    },
  });
}

function clearCaptureBridge(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

describe('CommandPalette DOM behavior', () => {
  beforeEach(() => {
    cleanup();
    __resetFileOpsCapabilityStoreForTests();
    __resetPaneVisibilityStoreForTests();
    activePath = 'docs/active';
    activeTarget = { kind: 'doc', documentPath: 'docs/active' };
    pageListLoading = false;
    pageListPages = new Set<string>();
    pageListFilePaths = new Set<string>();
    window.localStorage.clear();
    requestDocPanelTabCalls = [];
    newItemDialogProps = [];
    createBrainDialogProps = [];
    reportBugDialogProps = [];
    clearCaptureBridge();
    feedbackDialogProps = [];
    setDesktopWindow(undefined);
    resetBrainApiReportsForTests();

    window.location.hash = '';
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 })),
    ) as never;
  });

  afterEach(() => {
    setDesktopWindow(undefined);
  });

  test.each([
    { failure: 'cannot reach its local server', cloud: false },
    { failure: 'is turned away by its Cloud server', cloud: true },
  ])(
    'a search that $failure says to try again later, not that it is offline',
    async ({ cloud }) => {
      if (cloud) {
        window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
        setBrowserBrainId('0195ca00-0000-7000-8000-000000000001');
        onTestFinished(() => {
          window.history.replaceState(null, '', '/');
          setBrowserBrainId(null);
        });
      }
      globalThis.fetch = vi.fn(async () => {
        throw cloud ? new Error('Permission denied') : new TypeError('Failed to fetch');
      });
      await renderPalette({ bridge: null });
      await setQuery('needle');
      expect(await screen.findByText('Try again later.')).toBeTruthy();
      expect(
        screen.queryByText('Not available offline. This will load when you reconnect.'),
      ).toBeNull();
    },
  );

  test('hides active-document commands without an active doc and opens the graph panel when one exists', async () => {
    await renderPalette({ bridge: null, documentPath: null });

    expect(document.body.textContent).not.toContain('No active doc');
    expect(screen.queryByTestId('command-palette-open-graph')).toBeNull();
    expect(screen.queryByText('Open with AI ChatGPT Desktop')).toBeNull();

    cleanup();
    await renderPalette({ bridge: null, documentPath: 'docs/active' });

    fireEvent.click(screen.getByTestId('command-palette-open-graph'));

    expect(requestDocPanelTabCalls).toEqual(['graph']);
  });

  test('report-bug row shows its chord on the desktop host', async () => {
    await renderPalette({ bridge: createBridge() });

    expect(screen.getByTestId('command-palette-report-bug').textContent).toMatch(
      /⇧⌘ D|Ctrl Shift D/,
    );
  });

  test('new-file command closes the palette and opens the New Item dialog with kind file', async () => {
    const { onOpenChange } = await renderPalette({ bridge: null });

    fireEvent.click(screen.getByTestId('command-palette-new-file'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    const dialogKind = (kind: 'file' | 'folder') =>
      screen.getAllByTestId('new-item-dialog').find((el) => el.getAttribute('data-kind') === kind);
    await waitFor(() => expect(dialogKind('file')?.getAttribute('data-open')).toBe('true'));
    expect(dialogKind('folder')?.getAttribute('data-open')).toBe('false');
  });

  test('new-folder command closes the palette and opens the New Item dialog with kind folder', async () => {
    const { onOpenChange } = await renderPalette({ bridge: null });

    fireEvent.click(screen.getByTestId('command-palette-new-folder'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    const dialogKind = (kind: 'file' | 'folder') =>
      screen.getAllByTestId('new-item-dialog').find((el) => el.getAttribute('data-kind') === kind);
    await waitFor(() => expect(dialogKind('folder')?.getAttribute('data-open')).toBe('true'));
    expect(dialogKind('file')?.getAttribute('data-open')).toBe('false');
  });

  test('settings command is searchable by preferences/config, closes the palette, and routes through the canonical hash', async () => {
    const { onOpenChange } = await renderPalette({ bridge: null });

    await setQuery('preferences');
    const settingsByPreference = screen.getByTestId('command-palette-settings');
    expect(settingsByPreference.textContent).toContain('Settings');
    expect(settingsByPreference.textContent).toMatch(/⌘\s*,|Ctrl ,/);
    expect(settingsByPreference.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

    const { useBrainSettingsPanel, closeBrainSettingsPanel } = await import(
      '@/settings/today/brain-settings-panel-store'
    );
    closeBrainSettingsPanel();
    const panel = renderHook(useBrainSettingsPanel);
    await setQuery('config');
    expect(screen.getByTestId('command-palette-settings')).not.toBeNull();

    fireEvent.click(screen.getByTestId('command-palette-settings'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(panel.result.current.open).toBe(true);
  });

  test('report-a-bug command is desktop-only, searchable by issue tokens, leaves the palette out of the shot, then closes it', async () => {
    await renderPalette({ bridge: null });

    await setQuery('bug');
    expect(screen.queryByTestId('command-palette-report-bug')).toBeNull();
    expect(screen.queryByTestId('report-bug-dialog')).toBeNull();

    cleanup();
    const bridge = createBridge();
    const { onOpenChange } = await renderPalette({ bridge });

    await setQuery('issue');
    const reportBug = screen.getByTestId('command-palette-report-bug');
    expect(reportBug.textContent).toContain('Report a bug');

    const stopPointerTracking = installPointerPositionTracker();
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 40, clientY: 50 }));
    const palette = screen.getByRole('dialog', { name: 'Workspace Command Palette' });
    let paletteAtCapture: {
      inDocument: boolean;
      leftOutOfTheShot: boolean;
      closeRequested: boolean;
    } | null = null;
    installCaptureBridge(() => {
      paletteAtCapture = {
        inDocument: palette.isConnected,
        leftOutOfTheShot: getComputedStyle(palette).visibility === 'hidden',
        closeRequested: onOpenChange.mock.calls.length > 0,
      };
    });
    try {
      fireEvent.click(reportBug);

      await waitFor(() => {
        expect(screen.getByTestId('report-bug-dialog').getAttribute('data-open')).toBe('true');
      });
    } finally {
      stopPointerTracking();
    }
    const competing = createBugReportController(() => {});
    onTestFinished(competing.close);
    expect(competing.start({ launcherBorne: false })).toBe(false);
    expect(paletteAtCapture).toEqual({
      inDocument: true,
      leftOutOfTheShot: true,
      closeRequested: false,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(reportBugDialogProps.at(-1)?.capture).toEqual({
      screenshot: SCREENSHOT,
      pointerMarked: false,
    });
  });

  test('the bug-report-history CTA captures with the history still up, pointer marked, then opens', async () => {
    const bridge = createBridge();
    await renderPalette({ bridge });

    await setQuery('bug report history');
    fireEvent.click(screen.getByTestId('command-palette-bug-report-history'));

    const cta = await screen.findByTestId('history-report-cta');
    const stopPointerTracking = installPointerPositionTracker();
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 40, clientY: 50 }));
    let historyAtCapture: boolean | null = null;
    installCaptureBridge(() => {
      historyAtCapture = screen.queryByTestId('history-report-cta') !== null;
    });
    try {
      fireEvent.click(cta);

      await waitFor(() => {
        expect(screen.getByTestId('report-bug-dialog').getAttribute('data-open')).toBe('true');
      });
    } finally {
      stopPointerTracking();
    }
    expect(historyAtCapture).toBe(true);
    expect(screen.queryByTestId('history-report-cta')).toBeNull();
    expect(reportBugDialogProps.at(-1)?.capture).toEqual({
      screenshot: SCREENSHOT,
      pointerMarked: true,
    });
  });

  test('send-feedback command renders on both hosts and opens FeedbackFormDialog', async () => {
    const web = await renderPalette({ bridge: null });

    await setQuery('feedback');
    const webRow = screen.getByTestId('command-palette-send-feedback');
    expect(webRow.textContent).toContain('Send feedback');

    fireEvent.click(webRow);

    expect(web.onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => {
      expect(screen.getByTestId('feedback-form-dialog').getAttribute('data-open')).toBe('true');
    });
    expect(feedbackDialogProps.at(-1)?.source).toBe('command_palette');

    cleanup();
    await renderPalette({ bridge: createBridge() });
    await setQuery('suggestion');
    expect(screen.getByTestId('command-palette-send-feedback')).not.toBeNull();
  });

  test('a query typed during cold load auto-fires the body search once the page list loads', async () => {
    pageListLoading = true;
    const { CommandPalette } = await import('./CommandPalette');
    const onOpenChange = vi.fn(() => {});
    const { rerender } = render(
      <CommandPalette bridge={null} open={true} onOpenChange={onOpenChange} />,
    );
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());

    await setQuery('settings');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );
    expect(screen.getByTestId('command-palette-settings')).not.toBeNull();
    expect(screen.queryByText('Try again later.')).toBeNull();
    expect(screen.queryByText(/^No matching commands\./)).toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-empty')).toBeNull();
    expect(fetchBrainSearchEntries).not.toHaveBeenCalledWith('settings', expect.anything());
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
    expect(fetchMock.mock.calls.some((call) => isBrainSearch(call[0]))).toBe(false);

    pageListLoading = false;
    rerender(<CommandPalette bridge={null} open={true} onOpenChange={onOpenChange} />);

    await waitFor(() =>
      expect(fetchMock.mock.calls.some((call) => isBrainSearch(call[0]))).toBe(true),
    );
    expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
  });

  test('closing the palette mid-warming stops the poll (no further search calls)', async () => {
    const advance = useFakePollClock();
    globalThis.fetch = vi.fn((input: unknown) => {
      if (isBrainSearch(input)) {
        return Promise.resolve(searchUnavailableResponse({ reason: 'index_building' }));
      }
      return Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 }));
    }) as never;

    const { CommandPalette } = await import('./CommandPalette');
    const onOpenChange = vi.fn(() => {});
    const { rerender } = render(
      <CommandPalette bridge={null} open={true} onOpenChange={onOpenChange} />,
    );
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
    const searchCalls = () => fetchMock.mock.calls.filter((call) => isBrainSearch(call[0])).length;

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'arch' } });
    await vi.waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );
    const callsAtClose = searchCalls();
    expect(callsAtClose).toBeGreaterThanOrEqual(1);

    rerender(<CommandPalette bridge={null} open={false} onOpenChange={onOpenChange} />);

    await advance(COMMAND_PALETTE_POLL_GRACE_MS * 5);
    expect(searchCalls()).toBe(callsAtClose);
  });

  test.each([
    {
      reason: 'transient',
      data: { reason: 'transient', retryAfterSeconds: 2 },
      hint: 'failed',
      says: 'Try again later.',
    },
    {
      reason: 'disabled',
      data: { reason: 'disabled' },
      hint: 'disabled',
      says: 'Search is turned off in this brain.',
    },
    {
      reason: 'index_paused',
      data: { reason: 'index_paused' },
      hint: 'paused',
      says: 'Try again later.',
    },
  ])(
    'a $reason search 503 reports a failed search, not the preparing state',
    async ({ data, hint, says }) => {
      const advance = useFakeWarmingClock();
      const searchCalls = stubBrainSearch(() => searchUnavailableResponse(data));

      await renderPalette({ bridge: null });
      await setQuery('arch');

      const shown = await screen.findByTestId(`command-palette-search-hint-${hint}`);
      expect(shown.textContent).toBe(says);
      expect(screen.getAllByText(says)).toHaveLength(1);
      expect(screen.queryByTestId('command-palette-search-hint-empty')).toBeNull();
      expect(document.body.textContent).not.toContain('No matches.');
      expect(screen.queryByText(/^No matching commands\./)).toBeNull();
      expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
      await advance(5000);
      expect(searchCalls()).toBe(1);
    },
  );

  test.each([
    {
      reason: 'work_cap',
      hint: 'refused-too-broad',
      text: 'This search matches too much of the brain to check. Search for whole words, or use fewer word fragments or fewer excluded terms.',
    },
    {
      reason: 'terms',
      hint: 'refused-too-long',
      text: 'This search is too long or too complex to check. Use fewer or more specific words.',
    },
    {
      reason: 'sql_size',
      hint: 'refused-too-long',
      text: 'This search is too long or too complex to check. Use fewer or more specific words.',
    },
  ])(
    'a query search refuses as $reason keeps name matches, names its remedy and does not ask again',
    async ({ reason, hint: mode, text }) => {
      const advance = useFakeWarmingClock();
      pageListPages = new Set(['arch-notes']);
      const searchCalls = stubBrainSearch(() =>
        jsonResponse(
          JSON.stringify({
            code: 'BAD_REQUEST',
            message: 'Search query refused.',
            data: { reason, retryable: false },
          }),
          { status: 400 },
        ),
      );

      await renderPalette({ bridge: null });
      await setQuery('arch');

      const hint = await screen.findByTestId(`command-palette-search-hint-${mode}`);
      expect(hint.textContent).toBe(text);
      expect(screen.getByTestId('command-palette-nav-file-arch-notes')).not.toBeNull();
      expect(screen.queryByText('Try again later.')).toBeNull();
      await advance(5000);
      expect(searchCalls()).toBe(1);
    },
  );

  test('a refused search announces its hint through a live region that was already mounted', async () => {
    stubBrainSearch(() =>
      jsonResponse(
        JSON.stringify({
          code: 'BAD_REQUEST',
          message: 'Search query refused.',
          data: { reason: 'work_cap', retryable: false },
        }),
        { status: 400 },
      ),
    );

    await renderPalette({ bridge: null });
    const regionsBeforeSearch = Array.from(document.querySelectorAll('[aria-live="polite"]'));
    await setQuery('arch');

    const hint = await screen.findByTestId('command-palette-search-hint-refused-too-broad');
    expect(hint.getAttribute('aria-live')).toBe('polite');
    expect(regionsBeforeSearch).toContain(hint);
  });

  test('a search that matches only file names says search covers names, not that it failed', async () => {
    stubBrainSearch(() => jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 }));

    await renderPalette({ bridge: null });
    await setQuery('arch');

    const hint = await screen.findByTestId('command-palette-search-hint-name-only');
    expect(hint.textContent).toContain(
      'Search matches file names, paths, folders, and page contents.',
    );
    expect(screen.getByTestId('command-palette-nav-file-arch')).not.toBeNull();
    expect(screen.queryByText('Try again later.')).toBeNull();
  });

  test('a search that matches nothing says there are no matches', async () => {
    stubBrainSearch(() => jsonResponse(JSON.stringify({ items: [] }), { status: 200 }));

    await renderPalette({ bridge: null });
    const waiting = screen.getAllByRole('status');
    await setQuery('qzxv');

    const hint = await screen.findByTestId('command-palette-search-hint-empty');
    expect(hint.textContent).toBe(
      'No matches. Some files are excluded from search (hidden or ignored files).',
    );
    const message = screen.getByText(/^No matching commands\./);
    expect(waiting).toContain(message.closest('[role="status"]'));
  });

  test('a search index still building after the warming budget says search is still being prepared', async () => {
    const advance = useFakeWarmingClock();
    const searchCalls = stubBrainSearch(() =>
      searchUnavailableResponse({ reason: 'index_building', retryAfterSeconds: 2 }),
    );

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(60_000);
    expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-not-ready')).toBeNull();

    await advance(62_000);
    const hint = await screen.findByTestId('command-palette-search-hint-not-ready');
    expect(hint.textContent).toBe(SEARCH_STILL_PREPARING);
    expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
    expect(screen.queryByTestId('command-palette-search-hint-empty')).toBeNull();
    expect(document.body.textContent).not.toContain('No matches.');
    expect(screen.queryByText(/^No matching commands\./)).toBeNull();
    expect(screen.queryByText('Try again later.')).toBeNull();
    const callsAtExhaustion = searchCalls();
    expect(callsAtExhaustion).toBeGreaterThan(50);
    expect(callsAtExhaustion).toBeLessThanOrEqual(61);
    await advance(10_000);
    expect(searchCalls()).toBe(callsAtExhaustion);
  });

  test.each([
    {
      answer: 'a sign-in page 401',
      respond: () =>
        new Response('<!doctype html><p>Sign in</p>', {
          status: 401,
          headers: { 'content-type': 'text/html' },
        }),
    },
    {
      answer: 'a busy 429 from in front of the API',
      respond: () =>
        new Response(
          JSON.stringify({
            type: 'urn:openknowledge:error:brain-busy',
            title: 'This brain is busy with other requests. Nothing was done.',
            status: 429,
            reason: 'request_limit',
            retryAfterSeconds: 1,
          }),
          {
            status: 429,
            headers: { 'content-type': 'application/problem+json', 'retry-after': '1' },
          },
        ),
    },
  ])(
    '$answer while search warms reports a failed search without asking again',
    async ({ respond }) => {
      const advance = useFakeWarmingClock();
      const searchCalls = stubBrainSearch((call) =>
        call === 1 ? searchUnavailableResponse({ reason: 'index_building' }) : respond(),
      );

      await renderPalette({ bridge: null });
      await setQuery('arch');
      await waitFor(() =>
        expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
      );

      await advance(SERVER_DEFAULT_RETRY_AFTER_SECONDS * 1000);
      await waitFor(() => expect(searchCalls()).toBe(2));
      expect(await screen.findByText('Try again later.')).not.toBeNull();
      await advance(10_000);
      expect(searchCalls()).toBe(2);
    },
  );

  test.each([
    {
      kind: 'timeout',
      respond: () =>
        jsonResponse(
          JSON.stringify({
            code: 'GATEWAY_TIMEOUT',
            message: 'Project search timed out',
          }),
          { status: 504 },
        ),
    },
    {
      kind: 'unavailable',
      respond: () =>
        new Response(
          JSON.stringify({
            code: 'SERVICE_UNAVAILABLE',
            message: 'Service unavailable',
          }),
          { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '2' } },
        ),
    },
    {
      kind: 'internal',
      respond: () =>
        jsonResponse(
          JSON.stringify({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Internal server error',
          }),
          { status: 500 },
        ),
    },
    {
      kind: 'malformed-response',
      respond: () => jsonResponse('{"items": [', { status: 200 }),
    },
    {
      kind: 'network',
      respond: (): Response => {
        throw new TypeError('Failed to fetch');
      },
    },
  ])(
    'a $kind failure while search warms keeps polling and reaches results',
    async ({ respond }) => {
      const advance = useFakeWarmingClock();
      stubBrainSearch((call) => {
        if (call === 1) return searchUnavailableResponse({ reason: 'index_building' });
        if (call === 2) return respond();
        return jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 });
      });

      await renderPalette({ bridge: null });
      await setQuery('arch');
      await waitFor(() =>
        expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
      );

      await advance(3 * SERVER_DEFAULT_RETRY_AFTER_SECONDS * 1000);
      await waitFor(() =>
        expect(screen.getByTestId('command-palette-nav-file-arch')).not.toBeNull(),
      );
      expect(screen.queryByText('Try again later.')).toBeNull();
      expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
    },
  );

  test('a 503 that names no wait while search warms is asked again no sooner than the poll interval and stops at the poll limit', async () => {
    const advance = useFakeWarmingClock();
    const callTimes: number[] = [];
    stubBrainSearch((call) => {
      callTimes.push(Date.now());
      if (call === 1) return searchUnavailableResponse({ reason: 'index_building' });
      if (call < 25)
        return new Response('Project is temporarily unavailable', {
          status: 503,
          headers: { 'retry-after': '0' },
        });
      return jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 });
    });

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(15_000);
    expect(await screen.findByText('Try again later.')).not.toBeNull();
    expect(callTimes.length).toBeLessThanOrEqual(COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS + 2);
    const gaps = callTimes.slice(1).map((at, index) => at - (callTimes[index] ?? at));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(600);
    const callsAtLimit = callTimes.length;
    await advance(10_000);
    expect(callTimes).toHaveLength(callsAtLimit);
  });

  test('a 503 with Retry-After from in front of the API while search warms asks again no sooner than that wait', async () => {
    const advance = useFakeWarmingClock();
    const callTimes: number[] = [];
    stubBrainSearch((call) => {
      callTimes.push(Date.now());
      if (call === 1) return searchUnavailableResponse({ reason: 'index_building' });
      if (call === 2)
        return new Response('Project is temporarily unavailable', {
          status: 503,
          headers: { 'retry-after': '3' },
        });
      return jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 });
    });

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(SERVER_DEFAULT_RETRY_AFTER_SECONDS * 1000 + 100);
    await waitFor(() => expect(callTimes).toHaveLength(2));
    await advance(3100);
    await waitFor(() => expect(screen.getByTestId('command-palette-nav-file-arch')).not.toBeNull());
    expect(callTimes).toHaveLength(3);
    const [, refusedCall = 0, retryCall = 0] = callTimes;
    expect(retryCall - refusedCall).toBeGreaterThanOrEqual(3000);
  });

  test('a transient refusal while the index builds asks again after the wait it names', async () => {
    const advance = useFakeWarmingClock();
    const callTimes: number[] = [];
    stubBrainSearch((call) => {
      callTimes.push(Date.now());
      if (call === 1)
        return searchUnavailableResponse({ reason: 'index_building', retryAfterSeconds: 2 });
      if (call === 2)
        return searchUnavailableResponse({ reason: 'transient', retryAfterSeconds: 3 });
      return jsonResponse(JSON.stringify(ARCH_RESULT), { status: 200 });
    });

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );

    await advance(2100);
    await waitFor(() => expect(callTimes).toHaveLength(2));
    await advance(3100);
    await waitFor(() => expect(screen.getByTestId('command-palette-nav-file-arch')).not.toBeNull());
    expect(callTimes).toHaveLength(3);
    const [, transientCall = 0, retryCall = 0] = callTimes;
    expect(retryCall - transientCall).toBeGreaterThanOrEqual(3000);
  });

  test('an answer that lands as its time limit passes, while the index builds, does not start a second round of searches', async () => {
    const advance = useFakeWarmingClock();
    const searches = vi.mocked(fetchBrainSearchEntries).mock;
    const firstSearch = searches.calls.length;
    const callTimes: number[] = [];
    stubBrainSearch((call) => {
      callTimes.push(Date.now());
      const building = searchUnavailableResponse({ reason: 'index_building' });
      if (call !== 2) return building;
      return Object.assign(building, {
        text: async () => {
          const text = await Response.prototype.text.call(building);
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = () => {
            port1.close();
            vi.advanceTimersByTime(COMMAND_PALETTE_SEARCH_TIMEOUT_MS);
          };
          port2.postMessage(null);
          return text;
        },
      });
    });

    await renderPalette({ bridge: null });
    await setQuery('arch');
    await waitFor(() =>
      expect(screen.getByTestId('command-palette-search-preparing')).not.toBeNull(),
    );
    await act(() => vi.advanceTimersByTimeAsync(SERVER_DEFAULT_RETRY_AFTER_SECONDS * 1000));
    await expect(searches.results[firstSearch + 1]?.value).rejects.toMatchObject({
      code: SEARCH_UNAVAILABLE_CODES.index_building,
    });
    expect(searches.calls[firstSearch + 1]?.[1]?.signal?.aborted).toBe(true);

    await advance(2 * SERVER_DEFAULT_RETRY_AFTER_SECONDS * 1000);
    expect(callTimes.length).toBeGreaterThan(3);
    const [, , thirdCall = 0, fourthCall = 0] = callTimes;
    expect(fourthCall - thirdCall).toBeGreaterThanOrEqual(
      SERVER_DEFAULT_RETRY_AFTER_SECONDS * 1000,
    );
  });

  describe('without a project id', () => {
    const brainIdUnavailableLog = JSON.stringify({
      event: 'brain-api-unavailable',
      reason: 'no-project-id',
    });

    beforeEach(() => {
      window.history.pushState({}, '', '/projects/acme/notes');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.useRealTimers();
      window.history.pushState({}, '', '/');
      setBrowserBrainId(null);
      vi.restoreAllMocks();
    });

    function brainSearchCalls(): number {
      const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
      return fetchMock.mock.calls.filter((call) => String(call[0]).includes('/v1/brains/')).length;
    }

    function typeQueryWithFakeTimers(value: string): void {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      fireEvent.change(screen.getByRole('combobox'), { target: { value } });
    }

    async function advance(ms: number): Promise<void> {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    test('a project id that arrives during the bounded wait runs the search', async () => {
      globalThis.fetch = vi.fn((input: unknown) =>
        Promise.resolve(
          jsonResponse(
            JSON.stringify(
              String(input).endsWith('/v1/brains/acme-id/search')
                ? { items: [{ kind: 'document', path: 'zebra', title: 'Zebra page' }] }
                : { items: [] },
            ),
            { status: 200 },
          ),
        ),
      ) as never;
      await renderPalette({ bridge: null });
      typeQueryWithFakeTimers('zebra');

      await advance(0);
      expect(console.warn).toHaveBeenCalledWith(brainIdUnavailableLog);
      expect(brainSearchCalls()).toBe(0);
      setBrowserBrainId('acme-id');
      await advance(1000);
      vi.useRealTimers();

      await screen.findByTestId('command-palette-nav-file-zebra');
      expect(screen.queryByText('Try again later.')).toBeNull();
    });

    test('search keeps the name matches, waits a bounded time for the id, then says it failed', async () => {
      pageListPages = new Set(['arch-notes']);
      await renderPalette({ bridge: null });
      typeQueryWithFakeTimers('arch');

      await advance(0);
      expect(screen.getByTestId('command-palette-nav-file-arch-notes')).not.toBeNull();
      expect(screen.queryByText('Try again later.')).toBeNull();
      await advance(10_000);

      expect(screen.getByTestId('command-palette-nav-file-arch-notes')).not.toBeNull();
      expect(screen.queryByText('Try again later.')).not.toBeNull();
      expect(screen.queryByTestId('command-palette-search-preparing')).toBeNull();
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(brainIdUnavailableLog);
      expect(brainSearchCalls()).toBe(0);
    });
  });

  test('fixed command rows match multi-word queries whose terms are not adjacent, best match first', async () => {
    await renderPalette({ bridge: createBridge() });

    await setQuery('report bug');
    expect(screen.getByTestId('command-palette-report-bug').textContent).toContain('Report a bug');

    await setQuery('bug report');
    expect(screen.queryByTestId('command-palette-report-bug')).not.toBeNull();

    await setQuery('report zzzznomatch');
    expect(screen.queryByTestId('command-palette-report-bug')).toBeNull();

    await setQuery('copy');
    expect(screen.getAllByRole('option').map((row) => row.getAttribute('data-testid'))).toEqual([
      'command-palette-copy-full-path',
      'command-palette-copy-relative-path',
      'command-palette-duplicate',
    ]);
  });

  test('open-with-AI rows match multi-word queries spanning the label and its keywords', async () => {
    await renderPalette({ bridge: createBridge() });

    await setQuery('open cursor');
    expect(screen.queryByTestId('command-palette-open-in-cursor')).not.toBeNull();
    expect(screen.queryByTestId('command-palette-open-in-claude-code')).toBeNull();
  });

  test('selecting a name-only media row opens the asset preview route', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          JSON.stringify({
            items: [{ kind: 'asset', path: 'assets/photo.png', title: 'photo.png' }],
          }),
          { status: 200 },
        ),
      ),
    ) as never;
    await renderPalette({ bridge: null });
    await setQuery('photo');

    fireEvent.click(await screen.findByTestId('command-palette-nav-file-assets/photo.png'));

    expect(window.location.hash).toBe('#/__asset__/assets/photo.png');
  });

  test.each([
    { hit: 'an .mdx page', path: 'guides/setup.mdx' },
    { hit: 'a page the page list has not caught up with', path: 'notes/fresh' },
  ])('selecting $hit opens that page', async ({ path }) => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(JSON.stringify({ items: [{ kind: 'document', path, title: 'Found' }] }), {
          status: 200,
        }),
      ),
    ) as never;
    await renderPalette({ bridge: null });
    await setQuery('found');

    fireEvent.click(await screen.findByTestId(`command-palette-nav-file-${path}`));

    expect(window.location.hash).toBe(`#/${path}`);
  });
});

function renderRows(rows: ReactNode) {
  render(
    <Command label="Search" query="" onQueryChange={() => {}} resetHighlightKey="">
      <CommandList>{rows}</CommandList>
    </Command>,
  );
}

describe('NavigationItem path subtitle', () => {
  beforeEach(() => {
    cleanup();
  });

  test('a file result row renders its path so same-named siblings are distinguishable', async () => {
    const { NavigationItem } = await import('./CommandPalette');
    const fileA = {
      kind: 'file' as const,
      path: 'reports/q3/data.csv',
      name: 'data.csv',
      title: 'data.csv',
    };
    const fileB = {
      kind: 'file' as const,
      path: 'exports/legacy/data.csv',
      name: 'data.csv',
      title: 'data.csv',
    };
    renderRows(
      <>
        <NavigationItem entry={fileA as never} query="data.csv" onSelect={() => {}} />
        <NavigationItem entry={fileB as never} query="data.csv" onSelect={() => {}} />
      </>,
    );

    const rowA = screen.getByTestId('command-palette-nav-file-reports/q3/data.csv');
    const rowB = screen.getByTestId('command-palette-nav-file-exports/legacy/data.csv');
    expect(rowA.textContent).toContain('reports/q3/data.csv');
    expect(rowB.textContent).toContain('exports/legacy/data.csv');
  });

  test('a file name with a bidi override shows escaped in its title and path', async () => {
    const { NavigationItem } = await import('./CommandPalette');
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    const path = `bills/inv${rlo}fdp.exe`;
    renderRows(
      <>
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path,
            name: `inv${rlo}fdp.exe`,
            title: `inv${rlo}fdp.exe`,
          }}
          query="inv"
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{ kind: 'folder' as const, path: `dir${rlo}x`, name: `dir${rlo}x` }}
          onSelect={() => {}}
        />
      </>,
    );

    const row = screen.getByTestId(`command-palette-nav-file-${path}`);
    expect(row.textContent).toContain(`inv${shown}fdp.exe`);
    expect(row.textContent).toContain(`bills/inv${shown}fdp.exe`);
    expect(screen.getByTestId(`command-palette-nav-folder-dir${rlo}x`).textContent).toContain(
      `dir${shown}x`,
    );
    expect(document.body.textContent).not.toContain(rlo);
  });

  test('file and folder rows render sidebar-aligned icons and extension badges', async () => {
    const { NavigationItem } = await import('./CommandPalette');
    renderRows(
      <>
        <NavigationItem
          entry={{ kind: 'file' as const, path: 'notes/readme.md', name: 'readme.md' }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'docs/component.mdx',
            name: 'component.mdx',
            docExt: '.mdx',
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'assets/photo.png',
            name: 'photo.png',
            bodyIndexed: false,
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'media/demo.mp4',
            name: 'demo.mp4',
            bodyIndexed: false,
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'audio/theme.mp3',
            name: 'theme.mp3',
            bodyIndexed: false,
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'src/index.ts',
            name: 'index.ts',
            bodyIndexed: false,
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{
            kind: 'file' as const,
            path: 'recents/screenshot.png',
            name: 'screenshot.png',
          }}
          onSelect={() => {}}
        />
        <NavigationItem
          entry={{ kind: 'folder' as const, path: 'docs', name: 'docs' }}
          onSelect={() => {}}
        />
      </>,
    );

    const markdownRow = screen.getByTestId('command-palette-nav-file-notes/readme.md');
    expect(markdownRow.querySelector('[data-testid="file-entry-icon-markdown"]')).not.toBeNull();
    expect(markdownRow.querySelector('[data-testid="file-entry-extension-badge"]')).toBeNull();

    const mdxRow = screen.getByTestId('command-palette-nav-file-docs/component.mdx');
    expect(mdxRow.querySelector('[data-testid="file-entry-icon-markdown"]')).not.toBeNull();
    expect(mdxRow.textContent).toContain('MDX');

    const pngRow = screen.getByTestId('command-palette-nav-file-assets/photo.png');
    expect(pngRow.querySelector('[data-testid="file-entry-icon-image"]')).not.toBeNull();
    expect(pngRow.textContent).toContain('PNG');

    const videoRow = screen.getByTestId('command-palette-nav-file-media/demo.mp4');
    expect(videoRow.querySelector('[data-testid="file-entry-icon-video"]')).not.toBeNull();
    expect(videoRow.textContent).toContain('MP4');

    const audioRow = screen.getByTestId('command-palette-nav-file-audio/theme.mp3');
    expect(audioRow.querySelector('[data-testid="file-entry-icon-audio"]')).not.toBeNull();
    expect(audioRow.textContent).toContain('MP3');

    const genericFileRow = screen.getByTestId('command-palette-nav-file-src/index.ts');
    expect(genericFileRow.querySelector('[data-testid="file-entry-icon-file"]')).not.toBeNull();
    expect(genericFileRow.querySelector('[data-testid="file-entry-icon-image"]')).toBeNull();
    expect(genericFileRow.textContent).toContain('TS');

    const recentPngRow = screen.getByTestId('command-palette-nav-file-recents/screenshot.png');
    expect(recentPngRow.querySelector('[data-testid="file-entry-icon-image"]')).not.toBeNull();
    expect(recentPngRow.querySelector('[data-testid="file-entry-icon-markdown"]')).toBeNull();

    const folderRow = screen.getByTestId('command-palette-nav-folder-docs');
    expect(folderRow.querySelector('[data-file-entry-icon="folder"]')).not.toBeNull();
    expect(folderRow.querySelector('[data-testid="file-entry-extension-badge"]')).toBeNull();
  });
});

describe('Cmd+K menu-parity backfill', () => {
  let busActions: string[];
  let unsubscribeBus: (() => void) | null = null;

  beforeEach(() => {
    cleanup();
    __resetLocalMenuActionBusForTests();
    __resetViewMenuStateForTests();
    activePath = 'docs/active';
    activeTarget = { kind: 'doc', documentPath: 'docs/active' };
    pageListLoading = false;
    window.location.hash = '';
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse(JSON.stringify({ items: [] }), { status: 200 })),
    ) as never;
    setViewMenuState({
      sidebarVisible: true,
      docPanelVisible: true,
      terminalVisible: true,
      terminalPlacement: 'bottom',
      terminalLive: true,
    });
    busActions = [];
    unsubscribeBus = subscribeLocalMenuAction(OK_MENU_ACTIONS, (action) => busActions.push(action));
  });

  afterEach(() => {
    unsubscribeBus?.();
    unsubscribeBus = null;
    __resetLocalMenuActionBusForTests();
    __resetViewMenuStateForTests();
    __resetFileOpsCapabilityStoreForTests();
  });

  test('chat history on the left is offered only the move to the right', async () => {
    setAdvertisedServerCapabilities({ agentThreads: true });
    onTestFinished(__resetServerCapabilitiesStoreForTests);
    moveChatHistory('left');
    onTestFinished(() => moveChatHistory('right'));
    await renderPalette({ bridge: null });

    await setQuery('move chat history');

    expect(await screen.findByTestId('command-palette-move-chat-history-right')).toBeDefined();
    expect(screen.queryByTestId('command-palette-move-chat-history-left')).toBeNull();
  });

  test('Duplicate greys with its reason when the server does not offer it', async () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false });
    await renderPalette();
    await setQuery('duplicate');

    const row = (await screen.findByTestId('command-palette-duplicate')) as HTMLButtonElement;
    expect(row).toHaveAttribute('aria-disabled', 'true');
    expect(row.getAttribute('aria-label')).toBe(duplicateUnavailableMessage());
    expect(row.textContent).toContain(duplicateUnavailableHint());

    fireEvent.click(row);
    expect(busActions).not.toContain('duplicate');
  });

  test('AC1: check-for-updates asks for its answer in the window, not in a dialog', async () => {
    onTestFinished(updateNoticeToastHosts.host(null));
    onTestFinished(updateCheckAnswered);
    const { bridge } = await renderPalette({ bridge: createBridge() });
    await setQuery('check for updates');
    fireEvent.click(screen.getByTestId('command-palette-check-for-updates'));
    await waitFor(() =>
      expect(vi.mocked(bridge?.update.checkNow)?.mock.calls).toEqual([
        [{ from: 'command-palette', report: 'page' }],
      ]),
    );
  });

  test('AC1: set-up-integrations invokes bridge.mcpWiring.reconfigure', async () => {
    const { bridge } = await renderPalette({ bridge: createBridge() });
    await setQuery('set up openknowledge integrations');
    fireEvent.click(screen.getByTestId('command-palette-set-up-integrations'));
    await waitFor(() => expect(bridge?.mcpWiring.reconfigure).toHaveBeenCalledTimes(1));
  });

  test('Documentation opens the OpenKnowledge docs', async () => {
    const bridge = createBridge();
    await renderPalette({ bridge });
    await setQuery('documentation');
    fireEvent.click(screen.getByTestId('command-palette-open-docs'));
    expect(bridge.shell.openExternal).toHaveBeenCalledWith('https://openknowledge.com/docs');
  });

  test('AC1: with no prop bridge, GitHub takes the web fallback and never the ambient window.okDesktop', async () => {
    const openSpy = vi.fn(() => null);
    const ambientOpenExternal = vi.fn(() => Promise.resolve());
    const originalOpen = window.open;
    window.open = openSpy as unknown as typeof window.open;
    (window as { okDesktop?: unknown }).okDesktop = {
      config: { ...createBridge().config, mode: 'editor' },
      shell: { openExternal: ambientOpenExternal },
    };
    try {
      await renderPalette({ bridge: null });
      await setQuery('github');
      fireEvent.click(screen.getByTestId('command-palette-open-github'));
      expect(openSpy).toHaveBeenCalledWith(
        'https://github.com/inkeep/openknowledge',
        '_blank',
        'noopener,noreferrer',
      );
      expect(ambientOpenExternal).not.toHaveBeenCalled();
    } finally {
      window.open = originalOpen;
      delete (window as { okDesktop?: unknown }).okDesktop;
    }
  });

  test('AC3: web host shows host-agnostic toggles but hides desktop-only commands', async () => {
    await renderPalette({ bridge: null });

    await setQuery('sidebar');
    expect(screen.queryByTestId('command-palette-toggle-sidebar')).not.toBeNull();
    await setQuery('expand all');
    expect(screen.queryByTestId('command-palette-expand-all-tree')).not.toBeNull();

    await setQuery('new terminal');
    expect(screen.queryByTestId('command-palette-new-terminal')).toBeNull();
    await setQuery('check for updates');
    expect(screen.queryByTestId('command-palette-check-for-updates')).toBeNull();
    await setQuery('rename');
    expect(screen.queryByTestId('command-palette-rename')).toBeNull();
    await setQuery('duplicate');
    expect(screen.queryByTestId('command-palette-duplicate')).toBeNull();
    await setQuery('back');
    expect(screen.queryByTestId('command-palette-navigate-back')).toBeNull();
    await setQuery('forward');
    expect(screen.queryByTestId('command-palette-navigate-forward')).toBeNull();
  });

  test('AC5: doc-panel and terminal toggle labels reflect view-menu-state', async () => {
    setViewMenuState({ docPanelVisible: true, terminalVisible: true });
    await renderPalette({ bridge: createBridge() });
    await setQuery('document panel');
    expect(screen.getByTestId('command-palette-toggle-doc-panel').textContent).toContain(
      'Hide document panel',
    );
    await setQuery('hide terminal');
    expect(screen.getByTestId('command-palette-toggle-terminal').textContent).toContain(
      'Hide Terminal',
    );

    cleanup();
    setViewMenuState({ docPanelVisible: false, terminalVisible: false });
    await renderPalette({ bridge: createBridge() });
    await setQuery('document panel');
    expect(screen.getByTestId('command-palette-toggle-doc-panel').textContent).toContain(
      'Show document panel',
    );
    await setQuery('show terminal');
    expect(screen.getByTestId('command-palette-toggle-terminal').textContent).toContain(
      'Show Terminal',
    );
  });

  test('terminal placement label and action invert with the current home', async () => {
    setViewMenuState({ terminalPlacement: 'bottom' });
    await renderPalette({ bridge: createBridge() });
    await setQuery('move terminal');
    const moveRight = screen.getByTestId('command-palette-move-terminal');
    expect(moveRight.textContent).toContain('Move Terminal to right');
    fireEvent.click(moveRight);
    expect(busActions).toContain('move-terminal');

    cleanup();
    setViewMenuState({ terminalPlacement: 'right' });
    await renderPalette({ bridge: createBridge() });
    await setQuery('move terminal');
    expect(screen.getByTestId('command-palette-move-terminal').textContent).toContain(
      'Move Terminal to bottom',
    );
  });

  test('AC7: contextual commands gate on the active editor target', async () => {
    await renderPalette({ bridge: createBridge(), documentPath: null });
    await setQuery('rename');
    expect(screen.queryByTestId('command-palette-rename')).toBeNull();
    await setQuery('duplicate');
    expect(screen.queryByTestId('command-palette-duplicate')).toBeNull();

    cleanup();
    await renderPalette({ bridge: createBridge(), documentPath: 'docs/thing' });
    await setQuery('rename');
    expect(screen.queryByTestId('command-palette-rename')).not.toBeNull();
    await setQuery('duplicate');
    expect(screen.queryByTestId('command-palette-duplicate')).not.toBeNull();

    activeTarget = { kind: 'asset', assetPath: 'img.png' };
    await setQuery('');
    await setQuery('duplicate');
    expect(screen.queryByTestId('command-palette-duplicate')).not.toBeNull();
    await setQuery('rename');
    expect(screen.queryByTestId('command-palette-rename')).not.toBeNull();

    for (const target of [
      { kind: 'skill-file', scope: 'project', name: 'demo', path: 'scripts/run.py' },
      { kind: 'large-file', documentPath: 'notes/huge', size: 20_000_000, limit: 10_000_000 },
    ]) {
      activeTarget = target;
      await setQuery('');
      await setQuery('duplicate');
      expect({
        kind: target.kind,
        duplicate: screen.queryByTestId('command-palette-duplicate'),
      }).toEqual({
        kind: target.kind,
        duplicate: null,
      });
      await setQuery('rename');
      expect(screen.queryByTestId('command-palette-rename')).not.toBeNull();
    }

    activeTarget = { kind: 'folder', folderPath: 'docs/notes' };
    await setQuery('');
    await setQuery('duplicate');
    expect(screen.queryByTestId('command-palette-duplicate')).not.toBeNull();
  });

  test('AC8: backfilled rows do not render on empty open', async () => {
    await renderPalette({ bridge: createBridge() });
    expect(screen.queryByTestId('command-palette-rename')).toBeNull();
    expect(screen.queryByTestId('command-palette-toggle-sidebar')).toBeNull();
    expect(screen.queryByTestId('command-palette-check-for-updates')).toBeNull();
    expect(screen.queryByTestId('command-palette-new-terminal')).toBeNull();
  });
});

describe('CommandPalette ⌘K — overlay gate', () => {
  beforeEach(() => {
    cleanup();
    activePath = 'docs/active';
    activeTarget = { kind: 'doc', documentPath: 'docs/active' };
    pageListLoading = false;
  });

  function pressChord(key: 'k' | 'p'): boolean {
    const presses = [{ metaKey: true }, { ctrlKey: true }].map(
      (modifier) =>
        new KeyboardEvent('keydown', { key, ...modifier, bubbles: true, cancelable: true }),
    );
    for (const press of presses) fireEvent(document.body, press);
    return presses.some((press) => press.defaultPrevented);
  }

  test('the palette chords are kept from the browser but open nothing over another dialog, open the palette once it is gone, and close it', async () => {
    const { Dialog, DialogContent, DialogDescription, DialogTitle } = await import(
      '@/components/ui/base-dialog'
    );
    const { CommandPalette } = await import('./CommandPalette');
    const onOpenChange = vi.fn(() => {});
    const bridge = createBridge() as never;
    const paletteWhile = (open: boolean) => (
      <CommandPalette bridge={bridge} open={open} onOpenChange={onOpenChange} />
    );
    const { rerender } = render(
      <>
        {paletteWhile(false)}
        <Dialog open>
          <DialogContent>
            <DialogTitle>Settings</DialogTitle>
            <DialogDescription>Settings body</DialogDescription>
          </DialogContent>
        </Dialog>
      </>,
    );
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());

    expect([pressChord('k'), pressChord('p')]).toEqual([true, true]);
    expect(onOpenChange).not.toHaveBeenCalled();

    rerender(paletteWhile(false));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    pressChord('k');
    pressChord('p');
    expect(onOpenChange.mock.calls).toEqual([[true], [true]]);

    onOpenChange.mockClear();
    rerender(paletteWhile(true));
    await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());
    pressChord('k');
    pressChord('p');
    expect(onOpenChange.mock.calls).toEqual([[false], [false]]);
  });
});

describe('CommandPalette Open with AI on the host OS', () => {
  beforeEach(() => {
    cleanup();
    restrictHandoffTargetPlatforms({ codex: ['darwin', 'win32'] });
  });

  afterEach(() => {
    restrictHandoffTargetPlatforms({});
  });

  test('leaves out an app the host OS has no build for', async () => {
    await renderPalette({ bridge: { ...createBridge(), platform: 'linux' } });
    expect(screen.getByTestId('command-palette-open-in-cursor')).toBeTruthy();
    expect(screen.queryByTestId('command-palette-open-in-codex')).toBeNull();
  });

  test('keeps an app detected on the host listed and enabled even without an official build', async () => {
    installedAgentStates.codex = { installed: true };
    try {
      await renderPalette({ bridge: { ...createBridge(), platform: 'linux' } });
      const item = screen.getByTestId('command-palette-open-in-codex') as HTMLButtonElement;
      expect(item).not.toHaveAttribute('aria-disabled');
    } finally {
      installedAgentStates.codex = { installed: false };
    }
  });

  test('shows the Open with AI heading over the apps when the host OS has a build of them', async () => {
    restrictHandoffTargetPlatforms({
      'claude-code': ['darwin', 'win32'],
      codex: ['darwin', 'win32'],
      cursor: ['darwin', 'win32'],
    });
    await renderPalette({ bridge: { ...createBridge(), platform: 'darwin' } });
    const agentGroup = screen.getByRole('group', { name: 'Open with AI' });
    expect(within(agentGroup).getByTestId('command-palette-open-in-codex')).toBeTruthy();
  });

  test('shows no Open with AI heading when the host OS has a build of none of the apps', async () => {
    restrictHandoffTargetPlatforms({
      'claude-code': ['darwin', 'win32'],
      codex: ['darwin', 'win32'],
      cursor: ['darwin', 'win32'],
    });
    await renderPalette({ bridge: { ...createBridge(), platform: 'linux' } });
    expect(screen.queryByRole('group', { name: 'Open with AI' })).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');
