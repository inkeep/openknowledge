import {
  type AttachmentPart,
  parseThreadClientFrame,
  type ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRequest,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { commands, page } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { COPIED_FILE_CASES, stagedPathOf, stagingBridge } from '@/editor/composer-drop.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { resetStagedThreadDrafts, stageThreadDraftContent } from '@/lib/acp/thread-draft-staging';
import { saveStickyAgent, threadAgentId } from '@/lib/unified-agent-store';
import { ThreadView } from './ThreadView';
import { shiftTabTo } from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));
vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
}));
vi.mock('@/hooks/use-selection-context', () => ({
  useSelectionContext: () => null,
  usePublishFrontmatterSelection: () => {},
}));
vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  usePageList: () => ({ pageMeta: new Map() }),
  useOptionalPageList: () => null,
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {}, refresh: async () => {} }),
}));
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({
    dispatch: async () => ({ ok: true }),
  }),
}));

class Socket {
  static OPEN = 1;
  static sent: string[] = [];
  readyState = 1;
  send(raw: string): void {
    Socket.sent.push(raw);
  }
  close(): void {
    this.readyState = 3;
  }
}

const stylesheet = document.createElement('style');
let query: QueryClient;
let stagingRequests: ChatAttachmentRequest[] = [];

beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});
afterAll(() => stylesheet.remove());

beforeEach(() => {
  localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  vi.stubGlobal('WebSocket', Socket);
  Socket.sent = [];
  stagingRequests = [];
  window.okDesktop = {
    platform: 'darwin',
    getPathForFile: (file: File) => `/Users/qa/Downloads/${file.name}`,
    chatAttachments: stagingBridge(stagingRequests),
    config: { projectPath: '/tmp/project', cloudProject: null },
    checkTargetExists: async () => true,
  } as unknown as OkDesktopBridge;
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  cleanup();
  query.clear();
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
  delete window.okDesktop;
  resetStagedThreadDrafts();
  setComposerDraftDoc(null);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

const surfaces = [
  { name: 'in-thread', sendId: 'agent-thread-send' },
  { name: 'Ask AI', sendId: 'ask-ai-send' },
  { name: 'empty-state', sendId: 'create-with-agent' },
] as const;

const LONG_NAME =
  'Quarterly strategy résumé and unusually long attachment reference 2026 with spaces #50% (final approved version).pdf';

const READ_THESE = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Read these files' }] }],
};

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.x < b.right && a.right > b.x && a.y < b.bottom && a.bottom > b.y;
}

function renderSurface(surface: (typeof surfaces)[number]): ThreadInfo {
  const agent = { id: 'filename-test', source: 'custom' as const, name: 'Echo' };
  registerAgent(agent);
  saveStickyAgent(threadAgentId(agent));
  const info: ThreadInfo = {
    threadId: `filename-${surface.name}`,
    agent,
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    modes: null,
    configOptions: null,
    promptCapabilities: { image: true },
  };
  const client = getAgentThreadClient();
  client.setUrl('ws://ready-filenames/collab/thread');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [info],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1048576 },
    }),
  );
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TerminalLaunchProvider value={{ launchInTerminal: () => {}, installedClis: {} }}>
          <main className="relative flex min-h-[700px] w-[1000px] flex-col bg-background p-6 text-foreground">
            {surface.name === 'in-thread' ? (
              <ThreadView info={info} />
            ) : surface.name === 'Ask AI' ? (
              <BottomComposer documentPath="notes" surface="wysiwyg" />
            ) : (
              <CreatePromptComposer scenario="new-project" />
            )}
          </main>
        </TerminalLaunchProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
  return info;
}

test.for(surfaces)(
  '$name shows pasted and dropped files by name beside the prompt, and sends their staged copies',
  async (surface) => {
    const launches: AgentThreadLaunchDetail[] = [];
    onTestFinished(
      subscribeToAgentThreadLaunchRequests((detail) => {
        launches.push(detail);
        queueMicrotask(() => detail.onSettled?.(true));
      }),
    );
    setComposerDraftDoc(READ_THESE);
    const info = renderSurface(surface);
    if (surface.name === 'in-thread')
      act(() => stageThreadDraftContent(info.threadId, { doc: READ_THESE, attachments: [] }));
    const input = await screen.findByRole('textbox');
    await waitFor(() => expect(input.textContent).toContain('Read these files'));
    const instruction = input.textContent;

    window.getSelection()?.selectAllChildren(input);
    const pasted = new DataTransfer();
    for (const { name, type, bytes } of COPIED_FILE_CASES) {
      pasted.items.add(new File([new Uint8Array(bytes)], name, { type }));
    }
    const paste = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: pasted,
    });
    act(() => {
      input.dispatchEvent(paste);
    });
    expect(paste.defaultPrevented).toBe(true);
    const dropped = new DataTransfer();
    for (const name of ['receipt.pdf', LONG_NAME]) {
      dropped.items.add(new File([new Uint8Array([0, 255])], name, { type: 'application/pdf' }));
    }
    act(() => {
      for (const type of ['dragenter', 'dragover', 'drop']) {
        input.dispatchEvent(
          new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dropped }),
        );
      }
    });
    const sentNames = [...COPIED_FILE_CASES.map(({ name }) => name), 'receipt.pdf'];
    for (const name of [...sentNames, LONG_NAME])
      await screen.findByRole('button', { name: `Remove ${name}` });
    expect(input.textContent).toBe(instruction);

    const remove = screen.getByRole('button', { name: `Remove ${LONG_NAME}` });
    const tile = remove.parentElement?.getBoundingClientRect() ?? expect.unreachable('a tile');
    const label = screen.getByText(LONG_NAME, { exact: true });
    await waitFor(() =>
      expect(label.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })).toBe(true),
    );
    expect(label.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(overlaps(tile, input.getBoundingClientRect())).toBe(false);
    expect(overlaps(tile, screen.getByTestId(surface.sendId).getBoundingClientRect())).toBe(false);
    screen.getByTestId(surface.sendId).focus();
    await shiftTabTo(remove);
    await waitFor(() => expect(getComputedStyle(remove).opacity).toBe('1'));
    await page.getByRole('button', { name: `Remove ${LONG_NAME}`, exact: true }).click();
    await waitFor(() => expect(remove).not.toBeInTheDocument());

    await page.getByTestId(surface.sendId).click();
    let delivered: readonly AttachmentPart[] | null | undefined;
    await waitFor(() => {
      delivered =
        surface.name === 'in-thread'
          ? Socket.sent
              .map(parseThreadClientFrame)
              .flatMap((frame) =>
                frame?.op === 'prompt' && frame.threadId === info.threadId
                  ? [frame.attachments]
                  : [],
              )[0]
          : launches[0]?.attachments;
      expect(delivered).toBeDefined();
    });
    expect(delivered).toHaveLength(sentNames.length);
    expect(delivered).toEqual(
      expect.arrayContaining([
        ...COPIED_FILE_CASES.map(({ name, kind }) =>
          expect.objectContaining({ kind, name, path: stagedPathOf(name) }),
        ),
        expect.objectContaining({
          kind: 'path',
          name: 'receipt.pdf',
          path: stagedPathOf('receipt.pdf'),
        }),
      ]),
    );
    if (surface.name !== 'in-thread') expect(launches[0]?.prompt).toContain('Read these files');
    expect(
      stagingRequests.flatMap((request) => (request.kind === 'stage-path' ? [request.path] : [])),
    ).toEqual(expect.arrayContaining(sentNames.map((name) => `/Users/qa/Downloads/${name}`)));
    expect(stagingRequests.map((request) => request.kind)).not.toContain('stage');
  },
);
