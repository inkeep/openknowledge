import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import type { HandoffOutcome } from '@inkeep/openknowledge-core/handoff';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import {
  __resetComposerDraftForTests,
  getComposerDraft,
  setComposerDraftAgent,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { FileTargetMenuActionHandler } from '@/components/FileTargetMenuActionHandler';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { subscribeToAgentThreadLaunchRequests } from '@/components/handoff/thread-launch-events';
import { useHandoffDispatch } from '@/components/handoff/useHandoffDispatch';
import { type DocNavigationTarget, docNavigationTarget } from '@/components/navigation-targets';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { composerDocOf } from '@/editor/composer-mention/composer-doc';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import type { Brain } from '@/lib/brain-paths';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { peekHomeAsk, queueHomeArrival, rememberHomeAsk, settleHomeAsk } from '@/lib/home-ask';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { toast } from '@/lib/toast';
import { IN_APP_THREAD_ID, saveStickyAgent } from '@/lib/unified-agent-store';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    systemProvider: null,
    activePath: null,
    activeTarget: shownPage.target,
  }),
  useOptionalDocumentContext: () => null,
}));
const { folder, readFolder, shownPage } = vi.hoisted(() => {
  const known: Brain = { contentDir: '/tmp/field-notes', pathSeparator: '/' };
  return {
    shownPage: { target: null as DocNavigationTarget | null },
    folder: { known, listed: true },
    readFolder: vi.fn<() => Promise<Brain | undefined>>(),
  };
});
vi.mock('@/lib/use-brain', async (importOriginal) => {
  const { useBrain } = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    useBrain: (options?: Parameters<typeof useBrain>[0]) => {
      const read = useBrain(options);
      return folder.listed ? folder.known : read;
    },
  };
});
vi.mock('@/lib/local-brain-folder', async () => ({
  ...(await vi.importActual('@/lib/local-brain-folder')),
  readShownLocalBrainFolder: readFolder,
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => ({ pageMeta: new Map() }),
  useOptionalPageList: () => null,
}));
const { openApp } = vi.hoisted(() => ({
  openApp: vi.fn(
    async (_payload: { target: string; projectDir: string }): Promise<HandoffOutcome> => ({
      ok: true,
    }),
  ),
}));
vi.mock('@/lib/handoff/dispatch', () => ({ dispatchHandoff: openApp }));

const PROMPT: JSONContent = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Draft the launch post' }] }],
};

const BOXES = [
  { box: 'Ask AI', composer: <BottomComposer documentPath="field-guide" surface="wysiwyg" /> },
  { box: 'Ask an agent', composer: <CreatePromptComposer scenario="existing-repo" /> },
];

const openedApps = () => openApp.mock.calls.map(([{ target }]) => target);
const openExternal = vi.fn(async (_url: string) => {});
const showItemInFolder = vi.fn(async (_path: string) => {});
const writeText = vi.fn(async (_text: string) => {});
let answerCheck: (installed: boolean) => void = () => {};
let failCheck: () => void = () => {};
let query: QueryClient;

function openOnDesktop(id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301') {
  const answer = Promise.withResolvers<{ installed: boolean }>();
  answerCheck = (installed) => answer.resolve({ installed });
  failCheck = () => answer.reject(new Error('the check timed out'));
  window.okDesktop = {
    platform: 'linux',
    windowKind: 'main',
    config: {},
    shell: { detectProtocol: () => answer.promise, openExternal, showItemInFolder },
    clipboard: { writeText },
  } as unknown as OkDesktopBridge;
  const brainId = parseDeviceBrainId(id);
  if (brainId === undefined) throw new Error('the brain id was refused');
  enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:4100' });
}

function openInLocalBrowserEditor() {
  const answer = Promise.withResolvers<Response>();
  answer.promise.catch(() => {});
  answerCheck = (installed) =>
    answer.resolve(Response.json({ 'claude-cli': installed, codex: installed, cursor: installed }));
  failCheck = () => answer.reject(new TypeError('Failed to fetch'));
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
    return pathname === '/v1/local/agents/installed' ? answer.promise : beneath(input, init);
  });
}

function OpenChatGpt() {
  const { dispatch } = useHandoffDispatch();
  return (
    <Button
      onClick={() =>
        void dispatch(
          'codex',
          { docContext: null, projectDir: '/tmp/field-notes', docPath: '' },
          { installState: { installed: true } },
        )
      }
    >
      Open ChatGPT from a menu
    </Button>
  );
}

function editor(content: ReactNode) {
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <ExternalHandoffGateProvider
          applyConnections={async () => ({
            ok: false,
            unavailable: true,
            report: { actions: [], conflicts: [], withheld: [] },
            snapshot: null,
          })}
        >
          <OpenChatGpt />
          {content}
        </ExternalHandoffGateProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

async function pressSend(box: string) {
  await page.getByRole('textbox', { name: box }).click();
  await userEvent.keyboard('{Enter}');
}

const sendingStatus = () => page.getByTestId('composer-submission-status');

beforeEach(() => {
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude' });
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  openApp.mockReset();
  openExternal.mockClear();
  showItemInFolder.mockClear();
  writeText.mockClear();
  folder.listed = true;
  shownPage.target = null;
  readFolder.mockReset();
  readFolder.mockResolvedValue(folder.known);
});

afterEach(() => {
  answerCheck(false);
  toast.clearAll();
  cleanup();
  queryClient.clear();
  query.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.okDesktop;
  switchBrainScope({ brainPath: null });
  setComposerDraftDoc(null);
  __resetComposerDraftForTests();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe.each(BOXES)('a prompt sent from "$box" while installed apps are checked', (sender) => {
  const { box, composer } = sender;

  test.each([
    { host: 'the desktop app', open: openOnDesktop },
    { host: 'the local browser editor', open: openInLocalBrowserEditor },
  ])('shows as sending in $host, then opens the app once', async ({ open }) => {
    open();
    saveStickyAgent('cursor');
    setComposerDraftDoc(PROMPT);
    render(editor(composer));

    await pressSend(box);
    await userEvent.keyboard('{Enter}');
    await expect.element(sendingStatus()).toHaveTextContent('Sending');
    expect(openedApps()).toEqual([]);
    answerCheck(true);

    await expect.element(sendingStatus()).not.toHaveTextContent('Sending');
    expect(openedApps()).toEqual(['cursor']);
    await expect.element(page.getByRole('textbox', { name: box })).toHaveTextContent('');
  });

  test('marks the same prompt as sending while Try again opens an outside app', async () => {
    openOnDesktop();
    saveStickyAgent('cursor');
    setComposerDraftDoc(PROMPT);
    const opening = Promise.withResolvers<HandoffOutcome>();
    openApp
      .mockResolvedValueOnce({ ok: false, reason: 'dispatch-error' })
      .mockReturnValueOnce(opening.promise);
    render(
      editor(
        <>
          {composer}
          <BaseToaster />
        </>,
      ),
    );
    answerCheck(true);
    await pressSend(box);
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect.poll(openedApps).toEqual(['cursor', 'cursor']);
    await expect.element(sendingStatus()).toHaveTextContent('Sending');
    await pressSend(box);
    expect(openedApps()).toEqual(['cursor', 'cursor']);
    await act(async () => opening.resolve({ ok: false, reason: 'dispatch-error' }));
    expect(page.getByRole('textbox', { name: box }).element().textContent).toBe(
      'Draft the launch post',
    );
    await page.getByRole('button', { name: 'Try one more time' }).click();
    await expect.element(page.getByRole('textbox', { name: box })).toHaveTextContent('');
    await expect.element(sendingStatus()).toHaveTextContent('');
    expect(openedApps()).toEqual(['cursor', 'cursor', 'cursor']);
  });

  test('sends a prompt that is back above newer words only once while Try again opens an outside app, and leaves the newer words', async () => {
    openOnDesktop();
    saveStickyAgent('cursor');
    setComposerDraftDoc(composerDocOf('Draft the launch post '));
    const first = Promise.withResolvers<HandoffOutcome>();
    const second = Promise.withResolvers<HandoffOutcome>();
    openApp.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(
      editor(
        <>
          {composer}
          <BaseToaster />
        </>,
      ),
    );
    answerCheck(true);
    await pressSend(box);
    await expect.poll(openedApps).toEqual(['cursor']);
    const input = page.getByRole('textbox', { name: box });
    const lines = () => [...input.element().querySelectorAll('p')].map((line) => line.textContent);
    await input.fill('Plan the party');
    await act(async () => first.resolve({ ok: false, reason: 'dispatch-error' }));
    expect(lines()).toEqual(['Draft the launch post ', 'Plan the party']);

    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect.poll(openedApps).toEqual(['cursor', 'cursor']);
    await expect.element(sendingStatus()).toHaveTextContent('Sending');
    await pressSend(box);
    expect(openedApps()).toEqual(['cursor', 'cursor']);
    await act(async () => second.resolve({ ok: true }));

    await expect.poll(lines).toEqual(['Plan the party']);
    await expect.element(sendingStatus()).toHaveTextContent('');
  });

  test('stays in the box and opens the download page when the app is not there', async () => {
    openOnDesktop();
    saveStickyAgent('cursor');
    setComposerDraftDoc(PROMPT);
    render(editor(composer));

    await pressSend(box);
    await expect.element(sendingStatus()).toHaveTextContent('Sending');
    answerCheck(false);

    await expect.element(sendingStatus()).not.toHaveTextContent('Sending');
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openedApps()).toEqual([]);
    await expect
      .element(page.getByRole('textbox', { name: box }))
      .toHaveTextContent('Draft the launch post');
  });

  test.each([
    { host: 'the desktop app', open: openOnDesktop },
    { host: 'the local browser editor', open: openInLocalBrowserEditor },
  ])('opens the app in $host when the check fails, and no download page', async ({ open }) => {
    open();
    const downloadPage = vi.spyOn(window, 'open').mockReturnValue(null);
    saveStickyAgent('cursor');
    setComposerDraftDoc(PROMPT);
    render(editor(composer));

    await pressSend(box);
    await expect.element(sendingStatus()).toHaveTextContent('Sending');
    failCheck();

    await expect.element(sendingStatus()).not.toHaveTextContent('Sending');
    expect(openedApps()).toEqual(['cursor']);
    expect(openExternal).not.toHaveBeenCalled();
    expect(downloadPage).not.toHaveBeenCalled();
  });

  test('keeps the keyboard on the send button while the app is checked and after', async () => {
    openOnDesktop();
    saveStickyAgent('cursor');
    setComposerDraftDoc(PROMPT);
    render(editor(composer));
    const labelled = page.getByRole('button', { name: 'Open Cursor Desktop' });
    await expect.element(labelled).toBeEnabled();
    const send = page.elementLocator(labelled.element());
    labelled.element().focus();

    await userEvent.keyboard('{Enter}');
    await expect.element(sendingStatus()).toHaveTextContent('Sending');
    await expect.element(send).toHaveFocus();
    answerCheck(false);

    await expect.element(sendingStatus()).not.toHaveTextContent('Sending');
    await expect.element(send).toHaveFocus();
  });

  test.each([
    { gone: 'the box', left: () => editor(null) },
    { gone: 'the brain', left: () => <div /> },
  ])('is not sent and stays a draft when $gone goes away first', async ({ left }) => {
    openOnDesktop();
    saveStickyAgent('cursor');
    setComposerDraftDoc(PROMPT);
    const view = render(editor(composer));
    await pressSend(box);
    await expect.element(sendingStatus()).toHaveTextContent('Sending');

    view.rerender(left());
    answerCheck(true);
    await new Promise((settled) => setTimeout(settled, 0));

    expect(openedApps()).toEqual([]);
    expect(openExternal).not.toHaveBeenCalled();
    expect(getComposerDraft().doc).toEqual(PROMPT);
  });

  test('never replaces an app opened after it', async () => {
    openOnDesktop();
    saveStickyAgent('cursor');
    setComposerDraftDoc(PROMPT);
    render(editor(composer));
    await pressSend(box);
    await expect.element(sendingStatus()).toHaveTextContent('Sending');

    await page.getByRole('button', { name: 'Open ChatGPT from a menu' }).click();
    await expect.element(sendingStatus()).not.toHaveTextContent('Sending');
    answerCheck(true);
    await expect.poll(openedApps).toEqual(['codex']);
    await new Promise((settled) => setTimeout(settled, 0));

    expect(openedApps()).toEqual(['codex']);
    await expect
      .element(page.getByRole('textbox', { name: box }))
      .toHaveTextContent('Draft the launch post');
  });
});

const HOSTS = [
  { host: 'the desktop app', open: openOnDesktop },
  { host: 'the local browser editor', open: openInLocalBrowserEditor },
];

describe('an app that was chosen and whose check has failed', () => {
  let chats: unknown[] = [];

  beforeEach(() => {
    chats = [];
    onTestFinished(subscribeToAgentThreadLaunchRequests(({ prompt }) => chats.push(prompt)));
    onTestFinished(() => {
      sessionStorage.clear();
      __resetComposerDraftForTests();
    });
  });

  async function checkHasFailed() {
    failCheck();
    await expect
      .poll(() => queryClient.getQueryState([DEVICE_ROOT, 'installed-apps']))
      .toMatchObject({ status: 'success', fetchStatus: 'idle', data: { complete: false } });
  }

  const CHOICES = [
    { choice: 'as the default', choose: () => saveStickyAgent('cursor') },
    { choice: 'for this prompt', choose: () => setComposerDraftAgent('cursor') },
  ];

  for (const { box, composer } of BOXES)
    for (const { host, open } of HOSTS)
      test.each(CHOICES)(
        `still gets the prompt from "${box}" in ${host}, chosen $choice`,
        async ({ choose }) => {
          open();
          setComposerDraftDoc(PROMPT);
          choose();
          render(editor(composer));
          await checkHasFailed();

          await expect
            .element(page.getByRole('button', { name: 'Open Cursor Desktop' }))
            .toBeVisible();
          await pressSend(box);

          await expect.poll(openedApps).toEqual(['cursor']);
          expect(chats).toEqual([]);
          expect(openExternal).not.toHaveBeenCalled();
        },
      );

  test.each(BOXES)(
    'still gets the prompt from "$box" when no other agent is there',
    async ({ box, composer }) => {
      localStorage.clear();
      reloadRegisteredAgentsFromStorage();
      openOnDesktop();
      saveStickyAgent('cursor');
      setComposerDraftDoc(PROMPT);
      render(editor(composer));
      await checkHasFailed();

      await expect.element(page.getByRole('button', { name: 'Open Cursor Desktop' })).toBeVisible();
      await pressSend(box);

      await expect.poll(openedApps).toEqual(['cursor']);
    },
  );

  test.each(BOXES)('is not listed among the agents to choose in "$box"', async ({ composer }) => {
    openOnDesktop();
    saveStickyAgent('cursor');
    setComposerDraftDoc(PROMPT);
    render(editor(composer));
    await checkHasFailed();

    await page.getByRole('button', { name: 'Choose agent' }).click();
    await expect.element(page.getByRole('menuitem', { name: 'Claude' })).toBeVisible();
    expect(page.getByRole('menuitem', { name: 'Cursor Desktop' }).query()).toBeNull();
  });

  test('says the Home prompt was not sent when Cursor is installed but its command is missing', async () => {
    openOnDesktop();
    saveStickyAgent('cursor');
    openApp.mockResolvedValueOnce({ ok: false, reason: 'not-installed' });
    answerCheck(true);
    onTestFinished(() => {
      const kept = peekHomeAsk();
      if (kept !== null) settleHomeAsk(kept.id);
    });
    rememberHomeAsk({
      brainPath: window.location.pathname,
      prompt: 'List the open questions',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    queueHomeArrival();
    render(editor(<CreatePromptComposer scenario="existing-repo" />));
    await expect.poll(openedApps).toEqual(['cursor']);
    await expect.element(sendingStatus()).not.toHaveTextContent('Sending');
    expect(peekHomeAsk()?.prompt).toBe('List the open questions');
    expect(openExternal).not.toHaveBeenCalled();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent("Not sent: Cursor didn't open. Send again when you're ready.");
  });

  test.each([
    { now: 'the default', sticky: 'cursor' },
    { now: 'not the default', sticky: IN_APP_THREAD_ID },
  ])('still gets the prompt sent to it from Home when it is $now', async ({ sticky }) => {
    openOnDesktop();
    saveStickyAgent(sticky);
    render(editor(<CreatePromptComposer scenario="existing-repo" />));
    await checkHasFailed();
    onTestFinished(() => {
      const kept = peekHomeAsk();
      if (kept !== null) settleHomeAsk(kept.id);
    });

    act(() => {
      rememberHomeAsk({
        brainPath: window.location.pathname,
        prompt: 'List the open questions',
        agent: 'cursor',
        agentName: 'Cursor Desktop',
      });
      queueHomeArrival();
    });

    await expect.poll(openedApps).toEqual(['cursor']);
    expect(page.getByRole('alert').query()).toBeNull();
  });

  test('still gets the page from the file menu', async () => {
    openOnDesktop();
    saveStickyAgent('cursor');
    render(editor(<FileTargetMenuActionHandler />));
    await checkHasFailed();

    emitLocalMenuAction('send-to-ai');

    await expect.poll(openedApps).toEqual(['cursor']);
    expect(chats).toEqual([]);
  });
});

describe.each(BOXES)(
  'a prompt sent from "$box" when the brain\'s folder could not be read',
  (sender) => {
    const { box, composer } = sender;

    beforeEach(() => {
      folder.listed = false;
    });

    test('stays in the box while the folder stays unreadable, and is sent once it can be read', async () => {
      openOnDesktop();
      answerCheck(true);
      saveStickyAgent('cursor');
      setComposerDraftDoc(PROMPT);
      readFolder.mockRejectedValue(new Error('the server is away'));
      render(editor(composer));
      await expect.poll(() => readFolder.mock.calls.length).toBe(1);

      await pressSend(box);
      await expect.poll(() => readFolder.mock.calls.length).toBe(2);
      await expect.element(sendingStatus()).not.toHaveTextContent('Sending');
      expect(openedApps()).toEqual([]);
      await expect
        .element(page.getByRole('textbox', { name: box }))
        .toHaveTextContent('Draft the launch post');

      readFolder.mockResolvedValue(folder.known);
      await pressSend(box);
      await expect.poll(openedApps).toEqual(['cursor']);
      expect(openApp.mock.calls[0]?.[0].projectDir).toBe(folder.known.contentDir);
      await expect.element(page.getByRole('textbox', { name: box })).toHaveTextContent('');
    });

    test('is sent when the folder is still being read for the first time', async () => {
      openOnDesktop();
      answerCheck(true);
      saveStickyAgent('cursor');
      setComposerDraftDoc(PROMPT);
      readFolder.mockReturnValueOnce(new Promise(() => {}));
      render(editor(composer));
      await expect.poll(() => readFolder.mock.calls.length).toBe(1);

      await pressSend(box);
      await expect.poll(openedApps).toEqual(['cursor']);
      expect(openApp.mock.calls[0]?.[0].projectDir).toBe(folder.known.contentDir);
    });

    test('never takes along words typed after Send, and keeps them in the box', async () => {
      openOnDesktop();
      answerCheck(true);
      saveStickyAgent('cursor');
      setComposerDraftDoc(PROMPT);
      const read = Promise.withResolvers<Brain>();
      readFolder.mockReturnValue(read.promise);
      render(editor(composer));

      await pressSend(box);
      await expect.element(sendingStatus()).toHaveTextContent('Sending');
      await userEvent.keyboard('{End} for Mon');
      read.resolve(folder.known);

      await expect.element(sendingStatus()).not.toHaveTextContent('Sending');
      expect(JSON.stringify(openApp.mock.calls)).not.toContain('for Mon');
      await expect
        .element(page.getByRole('textbox', { name: box }))
        .toHaveTextContent('Draft the launch post for Mon');
    });

    test('is not sent once another brain is shown', async () => {
      openOnDesktop();
      answerCheck(true);
      saveStickyAgent('cursor');
      setComposerDraftDoc(PROMPT);
      readFolder.mockRejectedValueOnce(new Error('the server is away'));
      render(editor(composer));
      await expect.poll(() => readFolder.mock.calls.length).toBe(1);
      const again = Promise.withResolvers<Brain>();
      readFolder.mockReturnValue(again.promise);

      await pressSend(box);
      await expect.element(sendingStatus()).toHaveTextContent('Sending');
      switchBrainScope({ brainPath: null });
      openOnDesktop('8a4e3b11-3ad2-4c1e-9b0a-52d9f0a7c6e1');
      again.resolve(folder.known);

      await expect.element(sendingStatus()).not.toHaveTextContent('Sending');
      expect(openedApps()).toEqual([]);
    });
  },
);

test.each([
  { installed: true, outcome: 'opens the app', apps: ['cursor'], pages: 0 },
  { installed: false, outcome: 'opens its download page', apps: [], pages: 1 },
])(
  'the file menu waits for the same check: installed $installed $outcome',
  async ({ installed, apps, pages }) => {
    openOnDesktop();
    saveStickyAgent('cursor');
    render(editor(<FileTargetMenuActionHandler />));

    emitLocalMenuAction('send-to-ai');
    await expect.element(page.getByText('Checking connection to Cursor…')).toBeVisible();
    expect(openExternal).not.toHaveBeenCalled();
    answerCheck(installed);

    await expect.poll(() => openedApps().length + openExternal.mock.calls.length).toBe(1);
    expect(openedApps()).toEqual(apps);
    expect(openExternal).toHaveBeenCalledTimes(pages);
  },
);

describe("the file menu when the brain's folder could not be read", () => {
  const fileMenu = () =>
    editor(
      <>
        <FileTargetMenuActionHandler />
        <BaseToaster />
      </>,
    );

  beforeEach(() => {
    folder.listed = false;
    openOnDesktop();
    answerCheck(true);
    saveStickyAgent('cursor');
  });

  test.each([
    {
      action: 'send-to-ai',
      says: "Couldn't open this with AI. Try again.",
      done: () => openApp.mock.calls.map(([{ projectDir }]) => projectDir),
    },
    {
      action: 'copy-full-path',
      says: "Couldn't copy the full path",
      done: () => writeText.mock.calls.map(([text]) => text),
    },
    {
      action: 'reveal-in-finder',
      says: "Couldn't show this in its folder. Try again.",
      done: () => showItemInFolder.mock.calls.map(([path]) => path),
    },
  ] as const)(
    '$action says that it could not, and works once the folder can be read',
    async ({ action, says, done }) => {
      readFolder.mockRejectedValue(new Error('the server is away'));
      render(fileMenu());
      await expect.poll(() => readFolder.mock.calls.length).toBe(1);

      emitLocalMenuAction(action);
      await expect.element(page.getByText(says)).toBeVisible();
      expect(done()).toEqual([]);

      readFolder.mockResolvedValue(folder.known);
      emitLocalMenuAction(action);
      await expect.poll(done).toEqual([folder.known.contentDir]);
    },
  );

  async function chooseDuringLookup(...actions: Parameters<typeof emitLocalMenuAction>[0][]) {
    readFolder.mockRejectedValueOnce(new Error('the server is away'));
    const { rerender } = render(fileMenu());
    await expect.poll(() => readFolder.mock.calls.length).toBe(1);
    const lookup = Promise.withResolvers<Brain>();
    readFolder.mockReturnValue(lookup.promise);
    for (const action of actions) emitLocalMenuAction(action);
    await expect.poll(() => readFolder.mock.calls.length).toBe(1 + new Set(actions).size);
    const showPage = (path: string) => {
      shownPage.target = docNavigationTarget(path, 'plain');
      rerender(fileMenu());
    };
    return { ...lookup, showPage };
  }

  test('choosing Open with AI again while the folder is looked up opens the app once', async () => {
    const lookup = await chooseDuringLookup('send-to-ai', 'send-to-ai');

    lookup.resolve(folder.known);
    await expect.poll(openedApps).toEqual(['cursor']);
    await new Promise((settled) => setTimeout(settled, 0));

    expect(openedApps()).toEqual(['cursor']);
  });

  test('a command chosen again on another page meanwhile acts on that page, beside another command', async () => {
    const lookup = await chooseDuringLookup('copy-full-path', 'send-to-ai');
    lookup.showPage('plan.md');
    emitLocalMenuAction('copy-full-path');

    lookup.resolve(folder.known);

    await expect.poll(openedApps).toEqual(['cursor']);
    await expect.poll(() => writeText.mock.calls).toEqual([['/tmp/field-notes/plan.md']]);
  });

  test("a command chosen in another brain while the first one's folder is looked up works there", async () => {
    await chooseDuringLookup('copy-full-path');
    switchBrainScope({ brainPath: null });
    openOnDesktop('8a4e3b11-3ad2-4c1e-9b0a-52d9f0a7c6e1');
    readFolder.mockResolvedValue({ contentDir: '/tmp/recipes', pathSeparator: '/' });

    emitLocalMenuAction('copy-full-path');

    await expect.poll(() => writeText.mock.calls).toEqual([['/tmp/recipes']]);
  });

  test.each([
    {
      lookup: 'finds the folder',
      settle: ({ resolve }: PromiseWithResolvers<Brain>) => resolve(folder.known),
    },
    {
      lookup: 'fails',
      settle: ({ reject }: PromiseWithResolvers<Brain>) => reject(new Error('still away')),
    },
  ])('once another brain is shown, a lookup that $lookup does and says nothing', async (late) => {
    const lookup = await chooseDuringLookup('copy-full-path');
    switchBrainScope({ brainPath: null });
    openOnDesktop('8a4e3b11-3ad2-4c1e-9b0a-52d9f0a7c6e1');

    late.settle(lookup);
    await new Promise((settled) => setTimeout(settled, 0));

    expect(writeText).not.toHaveBeenCalled();
    expect(shownNotices()).toEqual([]);
  });
});
