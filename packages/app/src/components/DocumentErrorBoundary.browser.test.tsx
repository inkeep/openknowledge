import { HocuspocusProvider } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION, type OkBugReportCreateResult } from '@inkeep/openknowledge-core';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen } from '@testing-library/react';
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event';
import { Activity, type ReactNode, Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as driver, page } from 'vitest/browser';
import {
  ClientOutdatedError,
  DocumentNotFoundError,
  SyncNotTextError,
  SyncPageSizeError,
} from '@/editor/document-refusals';
import * as syncPromiseModule from '@/editor/sync-promise';
import { PreSyncDisconnectError, SyncAccessError, SyncTimeoutError } from '@/editor/sync-promise';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import {
  emitProviderEvent,
  UNCONNECTED_SOCKET,
} from '@/test-utils/hocuspocus-provider.test-helper';
import { ReportWindow } from '@/test-utils/report-window.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { DocumentBoundary } from './DocumentBoundary';
import { DocumentErrorBoundary, errorCopy } from './DocumentErrorBoundary';
import { LiveAnnouncement, useAnnouncement } from './LiveAnnouncement';
import { useOptionalPageList } from './PageListContext';
import { expectPageListDoublesToConform } from './page-list-contract.test-helper';
import { pageListDouble } from './page-list-double.test-helper';
import { requiredUpdateDesktop } from './required-update-desktop.test-helper';

vi.mock('./PageListContext', { spy: true });

const originalUrl = window.location.href;
const CLOUD_BRAIN_PATH = '/projects/0195ca00-0000-7000-8000-000000000001/';

function openBrowserCloudPage(): void {
  window.history.replaceState(null, '', CLOUD_BRAIN_PATH);
}

function enterCloudBrain(): void {
  const server = parseCloudServer('https://cloud.example');
  const brainId = parseCloudBrainId('0195ca00-0000-7000-8000-000000000001');
  if (server === undefined || brainId === undefined) throw new Error('a fixture value was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'w',
      brainId,
    },
    name: 'Cloud brain',
  });
}

function setDesktopBridge(value: unknown): void {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value });
}

function resetHost(): void {
  cleanup();
  window.history.replaceState(null, '', originalUrl);
  setDesktopBridge(undefined);
  switchBrainScope({ brainPath: null });
}

let shouldThrow = false;

function MaybeThrow({ label }: { label: string }) {
  if (shouldThrow) {
    throw new Error(`MaybeThrow boom: ${label}`);
  }
  return <span data-testid="payload">{label}</span>;
}

function ThrowSyncTimeout({ documentPath }: { documentPath: string }) {
  if (shouldThrow) {
    throw new SyncTimeoutError(documentPath, 10_000, 'none');
  }
  return <span data-testid="payload">{documentPath}</span>;
}

type CreateRequest = { level: 'standard' | 'full'; note?: string };

const restartServer = vi.fn(async () => ({ ok: true as const }));

function installBugReportBridge(): CreateRequest[] {
  const createCalls: CreateRequest[] = [];
  setDesktopBridge({
    config: { projectPath: '/tmp/ok', collabUrl: 'ws://127.0.0.1:5200/collab' },
    restartServer,
    bugReport: {
      create: (request: CreateRequest) => {
        createCalls.push(request);
        const result: OkBugReportCreateResult = {
          ok: true,
          zipPath: '/tmp/report.zip',
          zipSizeBytes: 1024,
          summary: {
            level: request.level,
            systemWide: false,
            projectSlug: 'demo',
            logSelection: 'matched',
            files: [],
            redactions: [],
            redactedLineCount: 0,
            generatedAt: '2026-07-10T00:00:00.000Z',
          },
        };
        return Promise.resolve(result);
      },
      send: () => Promise.resolve({ ok: true as const, reference: 'OK-TEST01' }),
    },
    shell: {
      showItemInFolder: () => Promise.resolve(),
      openExternal: () => Promise.resolve(),
    },
  });
  return createCalls;
}

describe('DocumentErrorBoundary', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    shouldThrow = false;
    restartServer.mockClear();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    resetHost();
    vi.useRealTimers();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  function capacityRefusedPage(documentPath: string, provider: HocuspocusProvider) {
    syncPromiseModule.trackSyncFailure(documentPath, provider);
    emitProviderEvent(provider, 'authenticationFailed', {
      reason: COLLABORATION_REJECTION.residentLimit,
    });
    onTestFinished(() => syncPromiseModule.__resetSyncPromiseCache());
    const recycle = vi.fn();
    const page = (
      <Suspense fallback={<span>Loading</span>}>
        <DocumentBoundary documentPath={documentPath} provider={provider}>
          <span data-testid="synced-document">Loaded</span>
        </DocumentBoundary>
      </Suspense>
    );
    return {
      recycle,
      page,
      ui: (
        <DocumentErrorBoundary activePath={documentPath} onRecycle={recycle}>
          {page}
        </DocumentErrorBoundary>
      ),
    };
  }

  test.each(['desktop', 'browser'])(
    '%s shows a page refused for capacity as waiting and opens it once a retry gets room, with no click',
    async (host) => {
      if (host === 'desktop') {
        installBugReportBridge();
        enterCloudBrain();
      } else {
        openBrowserCloudPage();
      }
      const provider = new HocuspocusProvider({
        ...UNCONNECTED_SOCKET,
        name: 'busy-project.md',
      });
      onTestFinished(() => provider.destroy());
      const { recycle, ui } = capacityRefusedPage('busy-project.md', provider);
      await act(async () => renderWithI18n(ui));

      const waiting = screen.getByRole('region', { name: 'Brain is at capacity' });
      expect(waiting.textContent).toContain('The document will reopen automatically.');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('button', { name: 'Report a bug' })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Restart server' })).toBeNull();

      await act(async () =>
        emitProviderEvent(provider, 'authenticationFailed', {
          reason: COLLABORATION_REJECTION.residentLimit,
        }),
      );
      expect(screen.getByRole('region', { name: 'Brain is at capacity' })).toBe(waiting);

      await act(async () => {
        emitProviderEvent(provider, 'authenticated', { scope: 'read-write' });
        provider.synced = true;
      });

      expect((await screen.findByTestId('synced-document')).textContent).toBe('Loaded');
      expect(screen.queryByRole('region', { name: 'Brain is at capacity' })).toBeNull();
      expect(recycle).not.toHaveBeenCalled();
    },
  );

  test('Retry now asks the refused page connection to retry at once without replacing it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    openBrowserCloudPage();
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
    const provider = session.createProvider({ name: 'busy-project.md' });
    onTestFinished(() => {
      provider.destroy();
      session.dispose();
    });
    await act(async () => {});
    const { recycle, ui } = capacityRefusedPage('busy-project.md', provider);
    await act(async () => renderWithI18n(ui));
    const refusedAddress = provider.effectiveName;

    const retry = screen.getByRole('button', { name: 'Retry now' });
    await act(async () => retry.click());

    expect(retry.textContent).toBe('Retrying');
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    expect(provider.effectiveName).not.toBe(refusedAddress);
    expect(provider.isAttached).toBe(true);
    expect(recycle).not.toHaveBeenCalled();
    expect(screen.getByRole('region', { name: 'Brain is at capacity' })).toBeTruthy();
  });

  test('Retry now follows the page connection: Retrying while a retry is under way, offered again when one is queued, even after the pane was hidden', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    openBrowserCloudPage();
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
    const provider = session.createProvider({ name: 'busy-project.md' });
    onTestFinished(() => {
      provider.destroy();
      session.dispose();
    });
    await act(async () => {});
    const { page } = capacityRefusedPage('busy-project.md', provider);
    function Pane({ mode, children }: { mode: 'visible' | 'hidden'; children: ReactNode }) {
      return (
        <Activity mode={mode}>
          <DocumentErrorBoundary activePath="busy-project.md" onRecycle={vi.fn()}>
            {children}
          </DocumentErrorBoundary>
        </Activity>
      );
    }
    const view = await act(async () => renderWithI18n(<Pane mode="visible">{page}</Pane>));
    const retry = screen.getByRole('button', { name: 'Retry now' });
    expect(retry.getAttribute('aria-disabled')).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(retry.textContent).toBe('Retrying');
    expect(retry.getAttribute('aria-disabled')).toBe('true');

    await act(async () => provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit));
    expect(retry.textContent).toBe('Retry now');
    expect(retry.getAttribute('aria-disabled')).toBeNull();

    await act(async () => retry.click());
    expect(retry.textContent).toBe('Retrying');
    await act(async () => view.rerender(<Pane mode="hidden">{page}</Pane>));
    await act(async () => provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit));
    await act(async () => view.rerender(<Pane mode="visible">{page}</Pane>));

    const shown = screen.getByRole('button', { name: 'Retry now' });
    expect(shown.getAttribute('aria-disabled')).toBeNull();
  });

  test('a pane shown again after a retry was queued while it was hidden offers Retry now as it takes focus', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    openBrowserCloudPage();
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
    const provider = session.createProvider({ name: 'busy-project.md' });
    onTestFinished(() => {
      provider.destroy();
      session.dispose();
    });
    await act(async () => {});
    const { page } = capacityRefusedPage('busy-project.md', provider);
    function Pane({ selected, children }: { selected: boolean; children: ReactNode }) {
      return (
        <Activity mode={selected ? 'visible' : 'hidden'}>
          <DocumentErrorBoundary
            activePath="busy-project.md"
            onRecycle={vi.fn()}
            canClaimFocus={selected}
          >
            {children}
          </DocumentErrorBoundary>
        </Activity>
      );
    }
    const view = await act(async () => renderWithI18n(<Pane selected>{page}</Pane>));
    const retry = screen.getByRole('button', { name: 'Retry now' });
    await act(async () => retry.click());
    expect(retry.textContent).toBe('Retrying');
    await act(async () => view.rerender(<Pane selected={false}>{page}</Pane>));
    await act(async () => retry.blur());
    expect(document.activeElement).toBe(document.body);
    await act(async () => provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit));
    const atFocus: { label: string | null; ariaDisabled: string | null }[] = [];
    retry.addEventListener('focus', () =>
      atFocus.push({ label: retry.textContent, ariaDisabled: retry.getAttribute('aria-disabled') }),
    );

    await act(async () => view.rerender(<Pane selected>{page}</Pane>));

    expect(document.activeElement).toBe(retry);
    expect(atFocus).toEqual([{ label: 'Retry now', ariaDisabled: null }]);
  });

  test('a page waiting for room is announced in the pane, announces its open, and hands focus on from Retry now', async () => {
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'notes/busy-project.md',
    });
    onTestFinished(() => provider.destroy());
    const { page } = capacityRefusedPage('notes/busy-project.md', provider);
    const leave = vi.fn();
    function Pane() {
      const [announcement, announce] = useAnnouncement();
      return (
        <>
          <LiveAnnouncement announcement={announcement} slot="test-pane-announcement" />
          <DocumentErrorBoundary
            activePath="notes/busy-project.md"
            onRecycle={vi.fn()}
            announce={announce}
            onFallbackLeave={leave}
          >
            {page}
          </DocumentErrorBoundary>
        </>
      );
    }
    await act(async () => renderWithI18n(<Pane />));
    const announcer = screen.getByRole('status');
    expect(announcer.getAttribute('data-slot')).toBe('test-pane-announcement');
    expect(announcer.textContent).toBe('The document will reopen automatically.');

    screen.getByRole('button', { name: 'Retry now' }).focus();
    await act(async () => {
      emitProviderEvent(provider, 'authenticated', { scope: 'read-write' });
      provider.synced = true;
    });

    expect((await screen.findByTestId('synced-document')).textContent).toBe('Loaded');
    expect(announcer.textContent).toBe('Opened busy-project');
    expect(leave).toHaveBeenLastCalledWith(true);
  });

  test('a page that opened while its pane was hidden announces the open, not the wait, when shown again', async () => {
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'notes/busy-project.md',
    });
    onTestFinished(() => provider.destroy());
    const { page } = capacityRefusedPage('notes/busy-project.md', provider);
    function Pane({ mode, children }: { mode: 'visible' | 'hidden'; children: ReactNode }) {
      const [announcement, announce] = useAnnouncement();
      return (
        <>
          <LiveAnnouncement announcement={announcement} slot="test-pane-announcement" />
          <Activity mode={mode}>
            <DocumentErrorBoundary
              activePath="notes/busy-project.md"
              onRecycle={vi.fn()}
              announce={announce}
            >
              {children}
            </DocumentErrorBoundary>
          </Activity>
        </>
      );
    }
    const view = await act(async () => renderWithI18n(<Pane mode="visible">{page}</Pane>));
    const announcer = screen.getByRole('status');
    expect(announcer.textContent).toBe('The document will reopen automatically.');

    await act(async () => view.rerender(<Pane mode="hidden">{page}</Pane>));
    await act(async () => {
      emitProviderEvent(provider, 'authenticated', { scope: 'read-write' });
      provider.synced = true;
    });
    expect(announcer.textContent).toBe('The document will reopen automatically.');
    await act(async () => view.rerender(<Pane mode="visible">{page}</Pane>));

    expect((await screen.findByTestId('synced-document')).textContent).toBe('Loaded');
    expect(announcer.textContent).toBe('Opened busy-project');
  });

  test('a page that opened while its pane was hidden but lost its connection before being shown does not announce an open', async () => {
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'notes/busy-project.md',
    });
    onTestFinished(() => provider.destroy());
    const { page } = capacityRefusedPage('notes/busy-project.md', provider);
    function Pane({ mode, children }: { mode: 'visible' | 'hidden'; children: ReactNode }) {
      const [announcement, announce] = useAnnouncement();
      return (
        <>
          <LiveAnnouncement announcement={announcement} slot="test-pane-announcement" />
          <Activity mode={mode}>
            <DocumentErrorBoundary
              activePath="notes/busy-project.md"
              onRecycle={vi.fn()}
              announce={announce}
            >
              {children}
            </DocumentErrorBoundary>
          </Activity>
        </>
      );
    }
    const view = await act(async () => renderWithI18n(<Pane mode="visible">{page}</Pane>));
    const announcer = screen.getByRole('status');

    await act(async () => view.rerender(<Pane mode="hidden">{page}</Pane>));
    await act(async () => {
      emitProviderEvent(provider, 'authenticated', { scope: 'read-write' });
      provider.synced = true;
    });
    await act(async () => {
      provider.synced = false;
    });
    await act(async () => view.rerender(<Pane mode="visible">{page}</Pane>));

    expect(await screen.findByText('Loading')).toBeTruthy();
    expect(screen.queryByTestId('synced-document')).toBeNull();
    expect(announcer.textContent).not.toBe('Opened busy-project');
  });

  test('a refusal in a pane the person is not using leaves their focus where it is', async () => {
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'busy-project.md',
    });
    onTestFinished(() => provider.destroy());
    const { page } = capacityRefusedPage('busy-project.md', provider);
    await act(async () =>
      renderWithI18n(
        <>
          <div
            data-testid="other-pane-editor"
            contentEditable
            suppressContentEditableWarning
            tabIndex={-1}
          />
          <DocumentErrorBoundary
            activePath="busy-project.md"
            onRecycle={vi.fn()}
            canClaimFocus={false}
          >
            {page}
          </DocumentErrorBoundary>
        </>,
      ),
    );
    expect(screen.getByRole('region', { name: 'Brain is at capacity' })).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    const otherEditor = screen.getByTestId('other-pane-editor');
    otherEditor.focus();

    await act(async () => {
      emitProviderEvent(provider, 'authenticated', { scope: 'read-write' });
      emitProviderEvent(provider, 'authenticationFailed', {
        reason: COLLABORATION_REJECTION.projectOpenFailed,
      });
    });

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Brain is at capacity' })).toBeNull();
    expect(document.activeElement).toBe(otherEditor);
  });

  function FilesAndPane({ selected, children }: { selected: boolean; children: ReactNode }) {
    return (
      <>
        <div data-testid="files-row" tabIndex={-1}>
          busy-project
        </div>
        <DocumentErrorBoundary
          activePath="busy-project.md"
          onRecycle={vi.fn()}
          canClaimFocus={selected}
        >
          {children}
        </DocumentErrorBoundary>
      </>
    );
  }

  test('a refusal in the selected pane leaves focus on the control the person moved to', async () => {
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'busy-project.md',
    });
    onTestFinished(() => provider.destroy());
    const view = await act(async () =>
      renderWithI18n(<FilesAndPane selected>{null}</FilesAndPane>),
    );
    const filesRow = screen.getByTestId('files-row');
    filesRow.focus();

    const { page } = capacityRefusedPage('busy-project.md', provider);
    await act(async () => view.rerender(<FilesAndPane selected>{page}</FilesAndPane>));

    expect(screen.getByRole('region', { name: 'Brain is at capacity' })).toBeTruthy();
    expect(document.activeElement).toBe(filesRow);
  });

  test('selecting a pane already waiting for room leaves focus on the control the person is on', async () => {
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'busy-project.md',
    });
    onTestFinished(() => provider.destroy());
    const { page } = capacityRefusedPage('busy-project.md', provider);
    const view = await act(async () =>
      renderWithI18n(<FilesAndPane selected={false}>{page}</FilesAndPane>),
    );
    const filesRow = screen.getByTestId('files-row');
    filesRow.focus();
    expect(screen.getByRole('region', { name: 'Brain is at capacity' })).toBeTruthy();

    await act(async () => view.rerender(<FilesAndPane selected>{page}</FilesAndPane>));

    expect(document.activeElement).toBe(filesRow);
  });

  test.each(['Try again', 'Retry now'])(
    '%s takes the keyboard that a tab shortcut has left on the page area',
    async (name) => {
      const provider = new HocuspocusProvider({
        ...UNCONNECTED_SOCKET,
        name: 'busy-project.md',
      });
      onTestFinished(() => provider.destroy());
      const { page } = capacityRefusedPage('busy-project.md', provider);
      shouldThrow = true;
      const pageArea = (children: ReactNode) => (
        <div data-editor-region="" data-testid="page-area" tabIndex={-1}>
          <DocumentErrorBoundary activePath="busy-project.md" onRecycle={vi.fn()} canClaimFocus>
            {children}
          </DocumentErrorBoundary>
        </div>
      );
      const view = await act(async () => renderWithI18n(pageArea(null)));
      screen.getByTestId('page-area').focus();

      const refused = name === 'Try again' ? <MaybeThrow label="busy-project" /> : page;
      await act(async () => view.rerender(pageArea(refused)));

      expect(document.activeElement).toBe(screen.getByRole('button', { name }));
    },
  );

  test('selecting a pane already showing an error leaves focus on the control the person is on', async () => {
    shouldThrow = true;
    const view = await act(async () =>
      renderWithI18n(
        <FilesAndPane selected={false}>
          <MaybeThrow label="busy-project" />
        </FilesAndPane>,
      ),
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    const filesRow = screen.getByTestId('files-row');
    filesRow.focus();

    await act(async () =>
      view.rerender(
        <FilesAndPane selected>
          <MaybeThrow label="busy-project" />
        </FilesAndPane>,
      ),
    );

    expect(document.activeElement).toBe(filesRow);
  });

  test('renders fallback UI with role=alert + heading + try-again button on child throw', () => {
    shouldThrow = true;
    const onRecycle = vi.fn(() => {});
    const error = new Error('MaybeThrow boom: alpha');
    const { title } = errorCopy(error);

    renderWithI18n(
      <DocumentErrorBoundary activePath="alpha.md" onRecycle={onRecycle}>
        <MaybeThrow label="alpha" />
      </DocumentErrorBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(alert.closest('[data-slot="document-error-boundary"]')).not.toBeNull();
    expect(alert.querySelector('button')).toBeNull();

    const heading = screen.getByRole('heading', { name: "Couldn't open this document" });
    expect(heading.id).not.toBe('');
    expect(alert.getAttribute('aria-labelledby')).toBe(heading.id);
    expect(screen.queryByText(error.message)).toBeNull();
    expect(screen.getByRole('button', { name: 'Show details' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(heading?.textContent).toBe(title);

    const tryAgain = screen.getByRole('button', { name: /try again/i });
    expect(tryAgain.tagName).toBe('BUTTON');

    expect(screen.queryByRole('button', { name: /go back/i })).toBeNull();
  });

  test('Go back click navigates with previousPath, invalidates sync promise, and does NOT call onRecycle', async () => {
    shouldThrow = true;
    const onRecycle = vi.fn((_documentPath: string) => {});
    const onNavigateBack = vi.fn((_previousPath: string) => {});
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'alpha.md',
    });
    onTestFinished(() => {
      provider.destroy();
      syncPromiseModule.__resetSyncPromiseCache();
    });
    syncPromiseModule.__test_armPendingRejection('alpha.md', 'predisconnect');
    void syncPromiseModule.syncPromise('alpha.md', provider);
    expect(syncPromiseModule.__syncPromiseSettled('alpha.md')).toBe(true);

    renderWithI18n(
      <DocumentErrorBoundary
        activePath="alpha.md"
        previousPath="beta.md"
        onNavigateBack={onNavigateBack}
        onRecycle={onRecycle}
      >
        <MaybeThrow label="alpha" />
      </DocumentErrorBoundary>,
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /go back/i }));

    expect(onNavigateBack).toHaveBeenCalledTimes(1);
    expect(onNavigateBack.mock.calls[0]?.[0]).toBe('beta.md');
    expect(onRecycle).not.toHaveBeenCalled();
    expect(syncPromiseModule.__syncPromiseSettled('alpha.md')).toBe(false);

    const sawBackNavWarn = consoleWarnSpy.mock.calls.some((call: unknown[]) => {
      const message = call[0];
      return typeof message === 'string' && message.includes('back-nav reset (no recycle)');
    });
    expect(sawBackNavWarn).toBe(true);
  });

  test('Report a bug opens the report dialog with full detail and the crash context in the note', async () => {
    shouldThrow = true;
    const createCalls = installBugReportBridge();
    renderWithI18n(
      <ReportWindow>
        <DocumentErrorBoundary activePath="synthetic/plan-39.md" onRecycle={vi.fn(() => {})}>
          <MaybeThrow label="synthetic/plan-39.md" />
        </DocumentErrorBoundary>
      </ReportWindow>,
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Report a bug' }));

    expect(await screen.findByRole('dialog')).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Report a bug' })).not.toBeNull();
    const checkbox = screen.getByRole('checkbox', { name: 'Detailed diagnostics' });
    expect(checkbox.getAttribute('aria-checked')).toBe('false');
    expect(checkbox.closest('[data-consent-item]')?.textContent).toContain('Recommended');
    await user.click(checkbox);
    expect(checkbox.getAttribute('aria-checked')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Create report' }));
    await screen.findByRole('heading', { name: 'Review your report' });

    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]?.level).toBe('full');
    const note = createCalls[0]?.note ?? '';
    expect(note).toContain('Crash source: document view');
    expect(note).toContain('Document: synthetic/plan-39.md');
    expect(note).toContain('Error: MaybeThrow boom: synthetic/plan-39.md');
    expect(note).toContain('Component stack:');
    expect(note).toContain('at MaybeThrow');
    expect(note).not.toContain('/Users/');
  });

  test('the report action is present without the desktop bridge', () => {
    shouldThrow = true;
    renderWithI18n(
      <DocumentErrorBoundary activePath="alpha.md" onRecycle={vi.fn(() => {})}>
        <MaybeThrow label="alpha" />
      </DocumentErrorBoundary>,
    );

    expect(screen.getByRole('button', { name: /try again/i })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Report a bug' })).toBeVisible();
  });

  describe('reporting from a failed document', () => {
    withAppStylesheet();
    const path = 'synthetic/plan-39.md';
    const report = page.getByRole('button', { name: /Report (a bug|this error)/ });
    const note = page.getByRole('textbox', { name: /what happened/i });

    test.each(['update', 'capacity', 'crash'] as const)(
      'standard reports for %s leave document paths out of the note',
      async (cause) => {
        shouldThrow = true;
        const calls = installBugReportBridge();
        if (cause === 'update') {
          const { bridge } = requiredUpdateDesktop('beta', 'available');
          setDesktopBridge({ ...bridge, bugReport: window.okDesktop?.bugReport });
        }
        const provider = new HocuspocusProvider({
          ...UNCONNECTED_SOCKET,
          name: path,
        });
        onTestFinished(() => provider.destroy());
        const failure =
          cause === 'capacity' ? (
            capacityRefusedPage(path, provider).ui
          ) : (
            <DocumentErrorBoundary activePath={path} onRecycle={vi.fn()}>
              {cause === 'update' ? (
                <ThrowRecoveryError error={new ClientOutdatedError(path)} />
              ) : (
                <MaybeThrow label={path} />
              )}
            </DocumentErrorBoundary>
          );
        await act(async () => renderWithI18n(<ReportWindow>{failure}</ReportWindow>));
        expect(report.element()).toBeVisible();
        if (cause !== 'crash')
          expect(screen.queryByRole('button', { name: 'Show details' })).toBeNull();
        await report.click();
        await note.fill('I tried to open my page');
        expect(screen.getByRole('checkbox', { name: 'Detailed diagnostics' })).toHaveAttribute(
          'aria-checked',
          'false',
        );
        await page.getByRole('button', { name: 'Create report' }).click();
        await expect
          .element(page.getByRole('heading', { name: 'Review your report' }))
          .toBeVisible();
        expect(calls).toHaveLength(1);
        expect(calls[0]?.level).toBe('standard');
        expect(calls[0]?.note).toContain('I tried to open my page');
        expect(calls[0]?.note).not.toContain(path);
        if (cause !== 'crash') expect(calls[0]?.note).toBe('I tried to open my page');
      },
    );

    test.each(['standard', 'full'] as const)(
      'a %s report of a local document that would not load names it only with detailed diagnostics',
      async (level) => {
        shouldThrow = true;
        const calls = installBugReportBridge();
        renderWithI18n(
          <ReportWindow>
            <DocumentErrorBoundary activePath={path} onRecycle={vi.fn()}>
              <ThrowSyncTimeout documentPath={path} />
            </DocumentErrorBoundary>
          </ReportWindow>,
        );
        await report.click();
        const detailed = page.getByRole('checkbox', { name: 'Detailed diagnostics' });
        await expect.element(detailed).toBeVisible();
        if (level === 'full') await detailed.click();
        await page.getByRole('button', { name: 'Create report' }).click();
        await expect
          .element(page.getByRole('heading', { name: 'Review your report' }))
          .toBeVisible();
        expect(calls).toHaveLength(1);
        expect(calls[0]?.level).toBe(level);
        const sent = calls[0]?.note?.split('\n') ?? [];
        expect(sent).toContain('Crash source: document view');
        const { message } = new SyncTimeoutError(path, 10_000, 'none');
        expect(sent.filter((line) => line.includes(path))).toEqual(
          level === 'full' ? [`Document: ${path}`, `Error: ${message}`] : [],
        );
      },
    );

    test('a third local remedy moves above the message and support stays below retry and restart', () => {
      shouldThrow = true;
      installBugReportBridge();
      renderWithI18n(
        <DocumentErrorBoundary
          activePath={path}
          previousPath="previous.md"
          onNavigateBack={vi.fn()}
          onRecycle={vi.fn()}
        >
          <ThrowSyncTimeout documentPath={path} />
        </DocumentErrorBoundary>,
      );
      const bounds = (name: string) => screen.getByRole('button', { name }).getBoundingClientRect();
      expect(bounds('Go back').bottom).toBeLessThanOrEqual(
        screen.getByRole('heading').getBoundingClientRect().top,
      );
      expect(bounds('Try again').top).toBe(bounds('Restart server').top);
      expect(report.element().getBoundingClientRect().top).toBeGreaterThan(
        bounds('Restart server').bottom,
      );
    });

    test('a reconnect keeps the reopened draft alive and returns focus to the visible document', async () => {
      installBugReportBridge();
      shouldThrow = true;
      const ready = Promise.withResolvers<void>();
      onTestFinished(() => ready.resolve());
      function Recovering() {
        if (shouldThrow) throw new PreSyncDisconnectError(path, 'none');
        return <h1 tabIndex={-1}>Recovered page</h1>;
      }
      renderWithI18n(
        <ReportWindow>
          <Activity mode="hidden">
            <h1 tabIndex={-1}>Parked page</h1>
          </Activity>
          <DocumentErrorBoundary activePath={path} onRecycle={() => ready.promise}>
            <Recovering />
          </DocumentErrorBoundary>
        </ReportWindow>,
      );
      expect(report.element()).toBeVisible();
      await report.click();
      await note.fill('Do not lose this draft');
      await driver.keyboard('{Escape}');
      await expect.element(report).toHaveFocus();
      await report.click();
      await expect.element(note).toHaveValue('Do not lose this draft');
      shouldThrow = false;
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        ready.resolve();
      });
      expect(screen.getByText('Recovered page')).toBeVisible();
      expect(note.element()).toHaveValue('Do not lose this draft');
      expect(screen.queryByText(/Opening the report/)).toBeNull();
      expect(screen.queryByText('support@openknowledge.com')).toBeNull();
      await driver.keyboard('{Escape}');
      await expect.element(page.getByRole('heading', { name: 'Recovered page' })).toHaveFocus();
    });

    test('an unrelated crash in the same brain cannot inherit a cancelled note', async () => {
      onTestFinished(enterCloudWebPage());
      shouldThrow = true;
      const tree = (name: string) => (
        <ReportWindow>
          <DocumentErrorBoundary activePath={name} onRecycle={vi.fn()}>
            <MaybeThrow label={name} />
          </DocumentErrorBoundary>
        </ReportWindow>
      );
      const view = renderWithI18n(tree(path));
      expect(report.element()).toBeVisible();
      await report.click();
      await note.fill('Only for the first page');
      await driver.keyboard('{Escape}');
      await expect.element(report).toHaveFocus();
      view.rerender(tree('different.md'));
      await report.click();
      await expect.element(note).toBeVisible();
      expect(note.element()).toHaveValue('');
    });
  });

  test('onError logs bracket-prefix console.error including the doc name and error title', () => {
    shouldThrow = true;
    const onRecycle = vi.fn(() => {});
    const error = new Error('MaybeThrow boom: alpha');
    const { title } = errorCopy(error);

    renderWithI18n(
      <DocumentErrorBoundary activePath="alpha.md" onRecycle={onRecycle}>
        <MaybeThrow label="alpha" />
      </DocumentErrorBoundary>,
    );

    const sawBoundaryError = consoleErrorSpy.mock.calls.some((call: unknown[]) => {
      const message = call[0];
      return (
        typeof message === 'string' &&
        message.includes('[DocumentErrorBoundary]') &&
        message.includes('alpha.md') &&
        message.includes(title)
      );
    });
    expect(sawBoundaryError).toBe(true);
  });

  test('the restart action is disabled while a restart is in flight', async () => {
    shouldThrow = true;
    installBugReportBridge();
    let releaseRestart!: (value: { ok: true }) => void;
    restartServer.mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<{ ok: true }>();
      releaseRestart = resolve;
      return promise;
    });

    renderWithI18n(
      <DocumentErrorBoundary activePath="alpha.md" onRecycle={vi.fn(() => {})}>
        <ThrowSyncTimeout documentPath="alpha.md" />
      </DocumentErrorBoundary>,
    );

    const restart = screen.getByRole('button', { name: /restart server/i });
    await userEvent.click(restart);
    expect((restart as HTMLButtonElement).disabled).toBe(true);

    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(restart);
    expect(restartServer).toHaveBeenCalledTimes(1);

    releaseRestart({ ok: true });
    await screen.findByRole('button', { name: /restart server/i });
    expect((restart as HTMLButtonElement).disabled).toBe(false);
  });

  test('a sync timeout on a document named like a chunk failure keeps its own copy and Try again', () => {
    shouldThrow = true;
    const documentPath = 'Failed to fetch dynamically imported module notes.md';
    const { title } = errorCopy(new SyncTimeoutError(documentPath, 10_000, 'none'));

    renderWithI18n(
      <DocumentErrorBoundary activePath={documentPath} onRecycle={vi.fn(() => {})}>
        <ThrowSyncTimeout documentPath={documentPath} />
      </DocumentErrorBoundary>,
    );

    expect(screen.getByRole('heading', { name: title })).toBeVisible();
    expect(screen.getByRole('button', { name: /try again/i })).not.toBeNull();
    expect(screen.queryByRole('button', { name: /reload/i })).toBeNull();
  });
});

function ThrowRecoveryError({ error }: { error: Error }) {
  if (shouldThrow) throw error;
  return <span data-testid="recovered-document">Loaded</span>;
}

describe('document connection recovery', () => {
  beforeEach(() => {
    shouldThrow = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    resetHost();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('invalidates the rejected sync promise before automatically re-entering DocumentBoundary', async () => {
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'cached-error',
    });
    syncPromiseModule.__test_armPendingRejection('cached-error', 'predisconnect');
    try {
      await act(async () =>
        renderWithI18n(
          <DocumentErrorBoundary
            activePath="cached-error"
            onRecycle={() => syncPromiseModule.invalidateSyncPromise('cached-error')}
          >
            <Suspense fallback={<span>Loading</span>}>
              <DocumentBoundary documentPath="cached-error" provider={provider}>
                <span data-testid="synced-document">Loaded</span>
              </DocumentBoundary>
            </Suspense>
          </DocumentErrorBoundary>,
        ),
      );
      expect(screen.getByRole('alert')).toBeTruthy();
      provider.synced = true;
      await act(async () => window.dispatchEvent(new Event('online')));
      expect(screen.getByTestId('synced-document').textContent).toBe('Loaded');
    } finally {
      provider.destroy();
      syncPromiseModule.__resetSyncPromiseCache();
    }
  });

  test.each(['online', 'openknowledge:connection-recovered'])(
    'loads without a click on %s',
    (signal) => {
      const recycle = vi.fn();
      renderWithI18n(
        <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
          <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
        </DocumentErrorBoundary>,
      );
      expect(screen.getByRole('alert')).toBeTruthy();
      shouldThrow = false;
      act(() => window.dispatchEvent(new Event(signal)));
      expect(screen.getByTestId('recovered-document').textContent).toBe('Loaded');
      expect(recycle).toHaveBeenCalledOnce();
    },
  );

  test('focus follows the fallback into Update required when a Desktop retry is refused as too old', async () => {
    setDesktopBridge({
      config: { projectPath: '', projectKind: 'cloud' },
      update: { checkNow: vi.fn(async () => {}) },
      state: { query: vi.fn(async () => ({ about: { updateChecks: 'unavailable' } })) },
      onUpdateManualCheck: () => () => {},
      onAboutChanged: () => () => {},
      bugReport: { create: vi.fn(), send: vi.fn() },
    });
    renderWithI18n(
      <DocumentErrorBoundary
        activePath="offline"
        onRecycle={() => Promise.reject(new ClientOutdatedError('offline'))}
      >
        <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
      </DocumentErrorBoundary>,
    );
    expect(document.activeElement?.textContent).toBe('Try again');

    await act(async () => window.dispatchEvent(new Event('online')));

    expect(screen.getByText('Update required')).toBeTruthy();
    expect(document.activeElement?.getAttribute('data-slot')).toBe('document-error-boundary');
  });

  test('a page refused for capacity on reconnect waits for room and opens once a retry gets it, with no second recycle', async () => {
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'busy-project.md',
    });
    onTestFinished(() => provider.destroy());
    onTestFinished(() => syncPromiseModule.__resetSyncPromiseCache());
    syncPromiseModule.trackSyncFailure('busy-project.md', provider);
    function ReconnectingDocument() {
      if (shouldThrow) throw new PreSyncDisconnectError('busy-project.md', 'none');
      return (
        <DocumentBoundary documentPath="busy-project.md" provider={provider}>
          <span data-testid="recovered-document">Loaded</span>
        </DocumentBoundary>
      );
    }
    const recycle = vi.fn(() => {
      const syncing = syncPromiseModule.syncPromise('busy-project.md', provider);
      emitProviderEvent(provider, 'authenticationFailed', {
        reason: COLLABORATION_REJECTION.residentLimit,
      });
      return syncing;
    });
    renderWithI18n(
      <DocumentErrorBoundary activePath="busy-project.md" onRecycle={recycle}>
        <Suspense fallback={<span>Loading</span>}>
          <ReconnectingDocument />
        </Suspense>
      </DocumentErrorBoundary>,
    );
    expect(document.activeElement?.textContent).toBe('Try again');
    shouldThrow = false;
    await act(async () => vi.advanceTimersByTime(2_000));

    expect(recycle).toHaveBeenCalledOnce();
    expect(screen.getByRole('region', { name: 'Brain is at capacity' })).toBeTruthy();
    expect(document.activeElement?.textContent).toBe('Retry now');
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => vi.advanceTimersByTime(120_000));
    expect(recycle).toHaveBeenCalledOnce();

    await act(async () => {
      emitProviderEvent(provider, 'authenticated', { scope: 'read-write' });
      provider.synced = true;
    });
    expect(screen.getByTestId('recovered-document').textContent).toBe('Loaded');
    expect(recycle).toHaveBeenCalledOnce();
  });

  test('loads by backoff when no browser connectivity event fires', () => {
    renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={vi.fn()}>
        <ThrowRecoveryError error={new SyncTimeoutError('offline', 30_000, 'none')} />
      </DocumentErrorBoundary>,
    );
    shouldThrow = false;
    act(() => vi.advanceTimersByTime(2_000));
    expect(screen.getByTestId('recovered-document')).toBeTruthy();
  });

  test('keeps the error actions visible and focused while an automatic retry awaits sync', async () => {
    const { promise: pendingSync, resolve: resolveSync } = Promise.withResolvers<void>();
    function RetryingDocument() {
      if (shouldThrow) throw new PreSyncDisconnectError('offline', 'none');
      return (
        <DocumentBoundary documentPath="retry-awaits-sync" provider={provider}>
          <span data-testid="recovered-document">Loaded</span>
        </DocumentBoundary>
      );
    }
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'retry-awaits-sync',
    });
    try {
      renderWithI18n(
        <DocumentErrorBoundary
          activePath="offline"
          previousPath="notes"
          onNavigateBack={vi.fn()}
          onRecycle={() => pendingSync}
        >
          <Suspense fallback={<span data-testid="retry-skeleton">Loading</span>}>
            <RetryingDocument />
          </Suspense>
        </DocumentErrorBoundary>,
      );
      const alert = screen.getByRole('alert');
      const retry = screen.getByRole('button', { name: 'Try again' });
      expect(document.activeElement).toBe(retry);
      shouldThrow = false;
      await act(async () => vi.advanceTimersByTime(2_000));
      expect(screen.getByRole('alert')).toBe(alert);
      expect(document.activeElement).toBe(retry);
      expect(screen.getByRole('button', { name: 'Go back' })).toBeTruthy();
      expect(screen.queryByTestId('retry-skeleton')).toBeNull();
      provider.synced = true;
      await act(async () => resolveSync());
      expect(screen.getByTestId('recovered-document')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      provider.destroy();
      syncPromiseModule.__resetSyncPromiseCache();
    }
  });

  test('repeated failures back off instead of restarting a two-second loop', () => {
    const recycle = vi.fn();
    renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
        <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
      </DocumentErrorBoundary>,
    );
    act(() => vi.advanceTimersByTime(2_000));
    expect(recycle).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(3_999));
    expect(recycle).toHaveBeenCalledTimes(1);
    shouldThrow = false;
    act(() => vi.advanceTimersByTime(1));
    expect(recycle).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('recovered-document')).toBeTruthy();
  });

  test('a parent render does not abandon an automatic retry already awaiting sync', async () => {
    const { promise: syncing, resolve: resolveSync } = Promise.withResolvers<void>();
    const recycle = vi.fn(() => syncing);
    const error = new PreSyncDisconnectError('offline', 'none');
    const { rerender } = renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
        <ThrowRecoveryError error={error} />
      </DocumentErrorBoundary>,
    );
    act(() => window.dispatchEvent(new Event('online')));
    expect(recycle).toHaveBeenCalledOnce();
    const nextRecycle = vi.fn(() => syncing);
    rerender(
      <DocumentErrorBoundary activePath="offline" onRecycle={nextRecycle}>
        <ThrowRecoveryError error={error} />
      </DocumentErrorBoundary>,
    );
    shouldThrow = false;
    await act(async () => resolveSync());
    expect(screen.getByTestId('recovered-document')).toBeTruthy();
    expect(nextRecycle).not.toHaveBeenCalled();
    expect(recycle).toHaveBeenCalledOnce();
  });

  test('failed automatic synchronization keeps the alert and keyboard focus through backoff', async () => {
    const recycle = vi.fn(async () => {
      throw new PreSyncDisconnectError('offline', 'none');
    });
    renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
        <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
      </DocumentErrorBoundary>,
    );
    const alert = screen.getByRole('alert');
    const retry = screen.getByRole('button', { name: 'Try again' });
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(recycle).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toBe(alert);
    expect(document.activeElement).toBe(retry);
    await act(async () => vi.advanceTimersByTime(3_999));
    expect(recycle).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTime(1));
    expect(recycle).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toBe(alert);
    expect(document.activeElement).toBe(retry);
  });

  test('a terminal access refusal during automatic retry stops connectivity recovery', async () => {
    const recycle = vi.fn(async () => {
      throw new SyncAccessError('offline');
    });
    renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
        <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
      </DocumentErrorBoundary>,
    );
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(screen.getByRole('alert').textContent).toContain('Access was refused');
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('openknowledge:connection-recovered'));
      vi.advanceTimersByTime(60_000);
    });
    expect(recycle).toHaveBeenCalledOnce();
  });

  test('successful synchronization resets the backoff for a later outage on the same document', async () => {
    const recycle = vi.fn(async () => {});
    const error = new PreSyncDisconnectError('offline', 'none');
    const { rerender } = renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
        <ThrowRecoveryError error={error} />
      </DocumentErrorBoundary>,
    );
    shouldThrow = false;
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(screen.getByTestId('recovered-document')).toBeTruthy();
    shouldThrow = true;
    rerender(
      <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
        <ThrowRecoveryError error={error} />
      </DocumentErrorBoundary>,
    );
    shouldThrow = false;
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(recycle).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('recovered-document')).toBeTruthy();
  });

  test('unmount ignores a successful in-flight retry instead of recycling again', async () => {
    const { promise: syncing, resolve: resolveSync } = Promise.withResolvers<void>();
    const recycle = vi.fn(() => syncing);
    const { unmount } = renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
        <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
      </DocumentErrorBoundary>,
    );
    act(() => window.dispatchEvent(new Event('online')));
    unmount();
    await act(async () => resolveSync());
    expect(recycle).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test.each([
    new Error('crash'),
    new DocumentNotFoundError('deleted'),
    new SyncAccessError('private'),
    new ClientOutdatedError('roadmap'),
  ])('never retries %s', (error) => {
    const recycle = vi.fn();
    renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
        <ThrowRecoveryError error={error} />
      </DocumentErrorBoundary>,
    );
    shouldThrow = false;
    act(() => {
      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(60_000);
    });
    expect(recycle).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  test('unmount removes connectivity listeners and cancels retries', () => {
    const recycle = vi.fn();
    const { unmount } = renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={recycle}>
        <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
      </DocumentErrorBoundary>,
    );
    unmount();
    act(() => {
      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(60_000);
    });
    expect(recycle).not.toHaveBeenCalled();
  });

  test.each(['browser'])('%s cloud shows offline copy without Restart server', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    openBrowserCloudPage();
    renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={vi.fn()}>
        <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
      </DocumentErrorBoundary>,
    );
    expect(screen.getByRole('heading').textContent).toBe("Can't open document while offline");
    expect(screen.getByRole('alert').textContent).toContain(
      "isn't saved on this device yet. It opens automatically when you reconnect",
    );
    expect(screen.queryByRole('button', { name: 'Restart server' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Report a bug' })).toBeVisible();
  });

  test('desktop local retains connection copy and Restart server', () => {
    installBugReportBridge();
    renderWithI18n(
      <DocumentErrorBoundary activePath="offline" onRecycle={vi.fn()}>
        <ThrowRecoveryError error={new PreSyncDisconnectError('offline', 'none')} />
      </DocumentErrorBoundary>,
    );
    expect(screen.getByRole('heading').textContent).toBe('Connection dropped');
    expect(screen.getByRole('button', { name: 'Report a bug' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restart server' })).toBeTruthy();
  });
});

describe('cloud reporting', () => {
  beforeEach(() => {
    shouldThrow = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installBugReportBridge();
    enterCloudBrain();
  });
  afterEach(() => {
    resetHost();
    vi.restoreAllMocks();
  });

  test('cloud non-connectivity errors still offer reporting', () => {
    renderWithI18n(
      <DocumentErrorBoundary activePath="notes" onRecycle={vi.fn()}>
        <MaybeThrow label="notes" />
      </DocumentErrorBoundary>,
    );
    expect(screen.getByRole('button', { name: 'Report a bug' })).toBeTruthy();
  });

  test('cloud programming TypeErrors retain reporting', () => {
    renderWithI18n(
      <DocumentErrorBoundary activePath="notes" onRecycle={vi.fn()}>
        <ThrowRecoveryError error={new TypeError('Cannot read properties of undefined')} />
      </DocumentErrorBoundary>,
    );
    expect(screen.getByRole('button', { name: 'Report a bug' })).toBeTruthy();
  });
});

describe('a document this editor is too old to open', () => {
  beforeEach(() => {
    shouldThrow = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    resetHost();
    vi.restoreAllMocks();
  });

  test('a browser tab is told to reload, and offered Reload instead of retry', () => {
    renderWithI18n(
      <DocumentErrorBoundary activePath="roadmap" onRecycle={vi.fn()}>
        <ThrowRecoveryError error={new ClientOutdatedError('roadmap')} />
      </DocumentErrorBoundary>,
    );
    expect(
      screen.getByText(
        "This page is out of date and can't open this document. Reload to update it.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  test('Desktop is offered an update, and a report action, never a retry the server will refuse', async () => {
    const { bridge } = requiredUpdateDesktop('beta', 'available');
    setDesktopBridge({
      ...bridge,
      bugReport: { create: vi.fn(), send: vi.fn() },
    });
    renderWithI18n(
      <DocumentErrorBoundary activePath="roadmap" onRecycle={vi.fn()}>
        <ThrowRecoveryError error={new ClientOutdatedError('roadmap')} />
      </DocumentErrorBoundary>,
    );
    expect(
      screen.getByText(
        "This version of OpenKnowledge Desktop can't open this document. Update the app to keep working.",
      ),
    ).toBeTruthy();
    expect(document.activeElement?.getAttribute('data-slot')).toBe('document-error-boundary');
    expect(await screen.findByRole('button', { name: 'Update' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Report a bug' })).toBeVisible();
  });
});

describe('a document whose bytes are not text', () => {
  beforeEach(() => {
    shouldThrow = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    resetHost();
    vi.restoreAllMocks();
  });

  test('a text file whose bytes are not text shows its file card with Download and no View as text', () => {
    renderWithI18n(
      <DocumentErrorBoundary activePath="notes/blob.txt" onRecycle={vi.fn()}>
        <ThrowRecoveryError error={new SyncNotTextError('notes/blob.txt')} />
      </DocumentErrorBoundary>,
    );
    const note = screen.getByRole('alert');
    expect(screen.getAllByText('blob.txt').filter((shown) => !note.contains(shown))).toHaveLength(
      1,
    );
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();
    expect(document.querySelector('[data-slot="document-error-boundary"]')).toBeNull();
    expect(screen.getByRole('alert').getAttribute('data-testid')).toBe('not-text-note');
  });

  test('a text document whose bytes are not text shows its file card under its own path', async () => {
    openBrowserCloudPage();
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(decodeURIComponent(this.href));
    });
    renderWithI18n(
      <DocumentErrorBoundary activePath="notes/blob.ts" onRecycle={vi.fn()}>
        <ThrowRecoveryError error={new SyncNotTextError('notes/blob.ts')} />
      </DocumentErrorBoundary>,
    );
    const note = screen.getByRole('alert');
    expect(screen.getAllByText('blob.ts').filter((shown) => !note.contains(shown))).toHaveLength(1);
    expect(screen.queryByTestId('asset-preview-open-as-text')).toBeNull();
    expect(document.querySelector('[data-slot="document-error-boundary"]')).toBeNull();
    expect(screen.getByRole('alert').getAttribute('data-testid')).toBe('not-text-note');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Download' }));
    expect(clicked).toHaveLength(1);
    expect(clicked[0]).toContain('path=notes/blob.ts');
  });
});

test('a cloud page-size refusal offers a manual recheck after content changes', async () => {
  openBrowserCloudPage();
  onTestFinished(resetHost);
  shouldThrow = true;
  const recycle = vi.fn();
  renderWithI18n(
    <DocumentErrorBoundary activePath="large-page" onRecycle={recycle}>
      <ThrowRecoveryError error={new SyncPageSizeError('large-page')} />
    </DocumentErrorBoundary>,
  );
  const recheck = screen.getByRole('button', { name: 'Check again' });
  expect(document.activeElement).toBe(recheck);
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(recycle).not.toHaveBeenCalled();
  await userEvent.setup().click(recheck);
  expect(recycle).toHaveBeenCalledExactlyOnceWith('large-page');
});

const TOO_LARGE = /^Page too large to sync/;
const NO_LONGER_OPENS =
  /^Couldn't open documentThis page can no longer be opened\. Contact support, or ask an agent to recover its text in a new page\.$/;

test.each([
  { page: 'a small page', listed: 2, later: 2, says: NO_LONGER_OPENS },
  { page: 'a page over the open limit', listed: 600, later: 600, says: TOO_LARGE },
  { page: 'a page trimmed while the card is shown', listed: 600, later: 400, says: TOO_LARGE },
  { page: 'a page whose listing lags behind its growth', listed: 400, later: 600, says: TOO_LARGE },
])(
  'the card of a refused cloud page names the size only for one listed too large: $page',
  async ({ listed, later, says }) => {
    openBrowserCloudPage();
    onTestFinished(resetHost);
    const pageList = vi.mocked(useOptionalPageList);
    onTestFinished(() => {
      pageList.mockReset();
    });
    const listAt = (kib: number) =>
      pageList.mockReturnValue(
        pageListDouble({ pageMeta: new Map([['plan', { size: kib * 1024, modified: '' }]]) }),
      );
    const boundary = (onRecycle: () => void) => (
      <DocumentErrorBoundary activePath="plan" onRecycle={onRecycle}>
        <ThrowRecoveryError error={new SyncPageSizeError('plan')} />
      </DocumentErrorBoundary>
    );
    shouldThrow = true;
    listAt(listed);
    const { rerender } = renderWithI18n(boundary(() => {}));

    listAt(later);
    rerender(boundary(() => {}));

    expect(screen.getByRole('alert').textContent).toMatch(says);
  },
);

expectPageListDoublesToConform('useOptionalPageList');
