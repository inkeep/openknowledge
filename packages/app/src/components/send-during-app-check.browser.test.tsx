import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { getComposerDraft, setComposerDraftDoc } from '@/components/composer-draft-store';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { FileTargetMenuActionHandler } from '@/components/FileTargetMenuActionHandler';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { useHandoffDispatch } from '@/components/handoff/useHandoffDispatch';
import { Button } from '@/components/ui/base-button';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { saveStickyAgent } from '@/lib/unified-agent-store';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null, activeTarget: null }),
  useOptionalDocumentContext: () => null,
}));
vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/field-notes', pathSeparator: '/' }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => ({ pageMeta: new Map() }),
  useOptionalPageList: () => null,
}));
const { openApp } = vi.hoisted(() => ({
  openApp: vi.fn(async (_payload: { target: string }) => ({ ok: true })),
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
let answerCheck: (installed: boolean) => void = () => {};
let query: QueryClient;

function openOnDesktop() {
  const answer = Promise.withResolvers<{ installed: boolean }>();
  answerCheck = (installed) => answer.resolve({ installed });
  window.okDesktop = {
    platform: 'linux',
    windowKind: 'main',
    config: {},
    shell: { detectProtocol: () => answer.promise, openExternal },
  } as unknown as OkDesktopBridge;
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (brainId === undefined) throw new Error('the brain id was refused');
  enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:4100' });
}

function openInLocalBrowserEditor() {
  const answer = Promise.withResolvers<Response>();
  answerCheck = (installed) =>
    answer.resolve(Response.json({ 'claude-cli': installed, codex: installed, cursor: installed }));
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
  openApp.mockClear();
  openExternal.mockClear();
});

afterEach(() => {
  answerCheck(false);
  cleanup();
  queryClient.clear();
  query.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.okDesktop;
  switchBrainScope({ brainPath: null });
  setComposerDraftDoc(null);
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
