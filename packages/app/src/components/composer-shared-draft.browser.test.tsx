import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import {
  __resetComposerDraftForTests,
  getComposerDraft,
  promptIsOnItsWay,
  setComposerDraftAgent,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { PageListProvider } from '@/components/PageListContext';
import { publishSelectionContext } from '@/editor/selection-context';
import { createChatLaunches } from '@/lib/acp/chat-launch';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { createThreadLaunchQueue } from '@/lib/acp/thread-launch-queue';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { rememberHomeAsk } from '@/lib/home-ask';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import {
  IN_APP_THREAD_ID,
  saveStickyAgent,
  terminalCliId,
  threadAgentId,
} from '@/lib/unified-agent-store';
import { useBrain } from '@/lib/use-brain';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const conflicted = vi.hoisted(() => {
  const at = (documentPath: string) => ({
    file: `${documentPath}.md`,
    detectedAt: '2026-08-25T00:00:00.000Z',
    documentPath,
  });
  return { conflicts: [at('notes/roadmap'), at('notes/budget')], loading: false };
});
vi.mock('@/hooks/use-conflicts', async (load) => ({
  ...(await load<typeof import('@/hooks/use-conflicts')>()),
  useConflicts: () => conflicted,
}));

const LOCAL_BRAIN = {
  kind: 'local',
  id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
  name: 'Repo',
  alias: 'repo',
  description: '',
  folder: '/repo',
};

const OTHER_BRAIN = {
  host: 'device',
  brainId: parseDeviceBrainId('brn_01jcx3r7m8e9fq2v5w6yz0abce') ?? raise(),
} as const;

function raise(): never {
  throw new Error('the fixture brain id was refused');
}

const bar = page.getByRole('textbox', { name: 'Ask AI' });
const newTab = page.getByRole('textbox', { name: 'Ask an agent' });
const written = (box: typeof bar) => box.element().textContent?.trim();

let accept: (() => void)[] = [];
let decline: (() => void)[] = [];

beforeEach(() => {
  accept = [];
  decline = [];
  localStorage.clear();
  sessionStorage.clear();
  __resetComposerDraftForTests();
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude' }, { makeDefault: true });
  onTestFinished(
    subscribeToAgentThreadLaunchRequests((launch) => {
      accept.push(() => launch.onSettled?.(true));
      decline.push(() => launch.onSettled?.(false));
    }),
  );
  const { fetch } = globalThis;
  const answered = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    switch (new URL(input instanceof Request ? input.url : input, location.href).pathname) {
      case '/v1/local/agents/installed':
        return Promise.resolve(Response.json({ claude: false, codex: false, cursor: true }));
      case '/v1/brains/local':
        return Promise.resolve(Response.json(LOCAL_BRAIN));
      case '/v1/local/agents/apply-integrations':
        return Promise.resolve(new Response(null, { status: 404 }));
      case '/v1/local/agents/hand-off':
        return new Promise((resolve) => {
          accept.push(() => resolve(Response.json({})));
          decline.push(() => resolve(Response.json({}, { status: 500 })));
        });
      default:
        return fetch(input, init);
    }
  });
  onTestFinished(() => {
    answered.mockRestore();
    localStorage.clear();
    sessionStorage.clear();
    __resetComposerDraftForTests();
    __resetServerCapabilitiesStoreForTests();
    reloadRegisteredAgentsFromStorage();
  });
});

function BrainFolder() {
  return <output>{useBrain()?.contentDir}</output>;
}

function inWindow(composer: ReactNode) {
  return (
    <PageListProvider enabled={false}>
      <ExternalHandoffGateProvider>
        <TerminalLaunchProvider
          value={{
            installedClis: { claude: true },
            launchInTerminal: (_input, _cli, onSettled) => {
              accept.push(() => onSettled?.(true));
              decline.push(() => onSettled?.(false));
            },
          }}
        >
          {composer}
          <BrainFolder />
        </TerminalLaunchProvider>
      </ExternalHandoffGateProvider>
    </PageListProvider>
  );
}

function show(composer: ReactNode) {
  return renderWithI18n(inWindow(composer));
}

test('an unsent prompt follows from the bar to a new tab and back, its page mention included, and is still there after a reload', async () => {
  setComposerDraftDoc({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'composerMention', attrs: { path: 'ideas/foo.md', label: 'Foo' } },
          { type: 'text', text: ' in short' },
        ],
      },
    ],
  });
  const mention = page.getByRole('button', { name: 'Remove Foo from context' });

  const first = show(<BottomComposer documentPath="notes.md" />);
  await bar.click();
  await userEvent.keyboard('{End}, by Friday');
  await expect.element(bar).toMatchTextContent('in short, by Friday');
  first.unmount();

  const second = show(<CreatePromptComposer scenario="new-project" />);
  await expect.element(newTab).toMatchTextContent('in short, by Friday');
  await expect.element(mention).toBeInTheDocument();
  await newTab.click();
  await userEvent.keyboard('{End} noon');
  await expect.element(newTab).toMatchTextContent('in short, by Friday noon');
  second.unmount();
  __resetComposerDraftForTests();

  show(<BottomComposer documentPath="other.md" />);
  await expect.element(bar).toMatchTextContent('in short, by Friday noon');
  await expect.element(mention).toBeInTheDocument();
});

test('a prompt whose chat starts after its bar closed is gone from the bar opened since', async () => {
  const first = show(<BottomComposer documentPath="notes.md" />);
  await bar.click();
  await userEvent.keyboard('draft a spec{Enter}');
  await expect.poll(() => accept).toHaveLength(1);
  first.unmount();
  show(<BottomComposer documentPath="other.md" />);
  await expect.element(bar).toMatchTextContent('draft a spec');

  act(() => accept[0]?.());

  await expect.poll(() => written(bar)).toBe('');
});

function realLaunches() {
  const launches = createChatLaunches({ queue: createThreadLaunchQueue(() => undefined) });
  onTestFinished(subscribeToAgentThreadLaunchRequests((detail) => launches.request(detail)));
  const started: {
    prompt: string | null | undefined;
    filesLost: (() => boolean) | undefined;
    settle: () => void;
  }[] = [];
  const serve = () => {
    onTestFinished(
      launches.serve({
        launch: ({ prompt, filesLost }, onSettled) =>
          started.push({ prompt, filesLost, settle: () => onSettled('started') }),
        openAgentSettings: () => {},
      }),
    );
  };
  return { serve, started, launches };
}

const newTabSend = page.getByTestId('create-with-agent');
const barSend = page.getByTestId('ask-ai-send');

test.for([
  { agent: 'a terminal agent', id: terminalCliId('claude') },
  { agent: 'an in-app agent', id: IN_APP_THREAD_ID },
  { agent: 'an outside app', id: 'cursor' },
])(
  'a prompt on its way to $agent is shown as being sent in every box opened since, and Send there sends nothing',
  async ({ id }) => {
    const folderIsKnown = readBrainFolder();
    saveStickyAgent(id);
    const first = show(<BottomComposer documentPath="notes.md" />);
    await folderIsKnown();
    await bar.click();
    await userEvent.keyboard('draft a spec{Enter}');
    await expect.poll(() => accept).toHaveLength(1);
    first.unmount();

    const second = show(<CreatePromptComposer scenario="new-project" />);
    await folderIsKnown();
    await expect.element(newTab).toMatchTextContent('draft a spec');
    await newTab.click();
    await userEvent.keyboard('{Enter}');
    expect(accept).toHaveLength(1);
    await expect.element(newTabSend).toHaveAttribute('aria-busy', 'true');
    second.unmount();

    show(<BottomComposer documentPath="other.md" />);
    await folderIsKnown();
    await expect.element(bar).toMatchTextContent('draft a spec');
    await bar.click();
    await userEvent.keyboard('{Enter}');
    expect(accept).toHaveLength(1);
    await expect.element(barSend).toHaveAttribute('aria-busy', 'true');

    act(() => accept[0]?.());
    await expect.poll(() => written(bar)).toBe('');
    await expect.element(barSend).not.toHaveAttribute('aria-busy');
    expect(accept).toHaveLength(1);
  },
);

describe('a prompt that waits for its chat to begin', () => {
  test.for(
    [
      { wait: 'is left alone', act: async () => {}, left: '' },
      {
        wait: 'is changed',
        act: () => userEvent.keyboard('{End} today'),
        left: 'draft a spec today',
      },
      {
        wait: 'is deleted',
        act: () => userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Delete}'),
        left: '',
      },
    ].flatMap((row) => [
      { ...row, box: 'the box it was sent from', leaves: false },
      { ...row, box: 'the box opened since', leaves: true },
    ]),
  )(
    'goes out once, as it was sent, if it $wait in $box, which then holds "$left"',
    async ({ act: change, left, leaves }) => {
      const { serve, started } = realLaunches();
      const first = show(<CreatePromptComposer scenario="new-project" />);
      await newTab.click();
      await userEvent.keyboard('draft a spec{Enter}');
      await expect.element(newTabSend).toHaveAttribute('aria-busy', 'true');
      if (leaves) {
        first.unmount();
        show(<BottomComposer documentPath="notes.md" />);
        await expect.element(bar).toMatchTextContent('draft a spec');
        await bar.click();
      }

      await change();
      act(serve);

      expect(started.map(({ prompt }) => prompt)).toEqual(['draft a spec']);
      act(() => started[0]?.settle());
      await expect.poll(() => written(leaves ? bar : newTab)).toBe(left);
      expect(getComposerDraft().doc === null).toBe(left === '');
    },
  );

  test('leaves a page that was picked in place of its typed name since', async () => {
    const paragraph = (...content: JSONContent[]) => ({
      type: 'doc',
      content: [{ type: 'paragraph', content }],
    });
    setComposerDraftDoc(paragraph({ type: 'text', text: 'review @plan.md today' }));
    const { serve, started } = realLaunches();
    const first = show(<CreatePromptComposer scenario="new-project" />);
    await newTab.click();
    await userEvent.keyboard('{Enter}');
    await expect.element(newTabSend).toHaveAttribute('aria-busy', 'true');
    first.unmount();
    const picked = paragraph(
      { type: 'text', text: 'review ' },
      { type: 'composerMention', attrs: { path: 'plan.md', label: 'The plan' } },
      { type: 'text', text: ' today' },
    );
    setComposerDraftDoc(picked);
    show(<BottomComposer documentPath="notes.md" />);
    await expect.element(bar).toMatchTextContent('The plan');

    act(serve);
    act(() => started[0]?.settle());

    await expect.element(barSend).not.toHaveAttribute('aria-busy');
    await expect.element(bar).toMatchTextContent('The plan');
    expect(getComposerDraft().doc).toEqual(picked);
  });

  test('goes out once though Send is pressed in another box with another agent picked', async () => {
    const folderIsKnown = readBrainFolder();
    const { serve, started } = realLaunches();
    const first = show(<CreatePromptComposer scenario="new-project" />);
    await folderIsKnown();
    await newTab.click();
    await userEvent.keyboard('draft a spec{Enter}');
    await expect.element(newTabSend).toHaveAttribute('aria-busy', 'true');
    first.unmount();
    show(<BottomComposer documentPath="notes.md" />);
    await folderIsKnown();
    await expect.element(barSend).toHaveAttribute('aria-busy', 'true');
    act(() => setComposerDraftAgent(terminalCliId('claude')));
    await bar.click();
    accept = [];

    await userEvent.keyboard('{Enter}');
    act(serve);

    expect(accept).toEqual([]);
    expect(started.map(({ prompt }) => prompt)).toEqual(['draft a spec']);
    act(() => started[0]?.settle());
    await expect.poll(() => written(bar)).toBe('');
  });

  test.for([
    { next: 'a page without a conflict', path: 'notes/team', left: '' },
    { next: 'another conflicted page', path: 'notes/budget', left: 'notes/budget.md' },
  ])(
    'goes out once when it is the prefilled conflict question behind another chat and $next is opened meanwhile',
    async ({ path, left }) => {
      const { serve, started, launches } = realLaunches();
      serve();
      launches.request({
        agent: { source: 'registry', id: 'claude-acp' },
        prompt: 'the chat before it',
        documentPath: null,
        titleHint: null,
        attachments: null,
      });
      const at = (documentPath: string) => inWindow(<BottomComposer documentPath={documentPath} />);
      const view = renderWithI18n(at('notes/roadmap'));
      await expect.element(bar).toMatchTextContent('the conflict in notes/roadmap.md');
      await bar.click();
      await userEvent.keyboard('{Enter}');
      await expect.element(barSend).toHaveAttribute('aria-busy', 'true');
      expect(started.map(({ prompt }) => prompt)).toEqual(['the chat before it']);

      view.rerender(at(path));
      await expect.element(bar).not.toMatchTextContent('notes/roadmap.md');
      act(() => started[0]?.settle());

      expect(started).toHaveLength(2);
      expect(started[1]?.prompt).toContain('the conflict in notes/roadmap.md');
      act(() => started[1]?.settle());
      expect(launches.waiting()).toBeNull();
      expect(started).toHaveLength(2);
      if (left === '') expect(written(bar)).toBe('');
      else await expect.element(bar).toMatchTextContent(left);
    },
  );
});

describe('a prompt that could not be sent', () => {
  const clearBox = '{ControlOrMeta>}a{/ControlOrMeta}{Delete}';
  const lines = (box: typeof bar) =>
    [...box.element().querySelectorAll('p')].map((line) => line.textContent);

  test.for(
    [
      { since: 'nothing was typed', keys: '', holds: ['draft a spec'] },
      {
        since: 'more was typed',
        keys: '{End} today',
        holds: ['draft a spec', 'draft a spec today'],
      },
      { since: 'it was deleted', keys: clearBox, holds: ['draft a spec'] },
      {
        since: 'it was deleted and waits on Home too',
        keys: clearBox,
        holds: ['draft a spec'],
        onHomeFor: '/acme/other/',
      },
      {
        since: 'another prompt took its place',
        keys: `${clearBox}list open questions`,
        holds: ['draft a spec', 'list open questions'],
      },
    ].flatMap((row) => [
      { ...row, where: 'its own box', leaves: false },
      { ...row, where: 'a box opened since', leaves: true },
    ]),
  )(
    'is back in $where, above what was typed there, when $since',
    async ({ keys, holds, leaves, onHomeFor }) => {
      const folderIsKnown = readBrainFolder();
      const agent = terminalCliId('claude');
      saveStickyAgent(agent);
      if (onHomeFor !== undefined)
        rememberHomeAsk({
          brainPath: onHomeFor,
          prompt: 'draft a spec',
          agent,
          agentName: 'Claude',
        });
      const first = show(<CreatePromptComposer scenario="new-project" />);
      await folderIsKnown();
      await newTab.click();
      await userEvent.keyboard('draft a spec{Enter}');
      await expect.poll(() => decline).toHaveLength(1);
      if (leaves) {
        first.unmount();
        show(<BottomComposer documentPath="notes.md" />);
        await expect.element(bar).toMatchTextContent('draft a spec');
        await bar.click();
      }
      const box = leaves ? bar : newTab;
      if (keys !== '') await userEvent.keyboard(keys);

      act(() => decline[0]?.());

      await expect.poll(() => lines(box)).toEqual(holds);
      __resetComposerDraftForTests();
      expect(getComposerDraft().doc?.content?.map((line) => line.content?.[0]?.text)).toEqual(
        holds,
      );
    },
  );

  test.for(
    [
      { box: 'the bar', composer: <BottomComposer documentPath="notes.md" />, field: bar },
      {
        box: 'a new tab',
        composer: <CreatePromptComposer scenario="new-project" />,
        field: newTab,
      },
    ].flatMap((row) => [
      { ...row, since: 'nothing else was typed', keys: '', left: [''] },
      {
        ...row,
        since: 'another prompt was typed',
        keys: `${clearBox}list open questions`,
        left: ['list open questions'],
      },
    ]),
  )(
    'is gone from $box once a second try has started its chat, when $since',
    async ({ composer, field, keys, left }) => {
      show(composer);
      await field.click();
      await userEvent.keyboard('draft a spec{Enter}');
      await expect.poll(() => decline).toHaveLength(1);
      if (keys !== '') await userEvent.keyboard(keys);
      act(() => decline[0]?.());
      const problem = page.getByRole('alert').filter({ hasText: 'Message not sent.' });
      await expect.element(problem).toBeVisible();
      await expect.element(field).toMatchTextContent('draft a spec');

      act(() => accept[0]?.());

      await expect.poll(() => lines(field)).toEqual(left);
      await expect.element(problem).not.toBeInTheDocument();
      __resetComposerDraftForTests();
      expect(
        getComposerDraft().doc?.content?.map((line) => line.content?.[0]?.text) ?? [''],
      ).toEqual(left);
    },
  );

  test.for([
    { newer: 'is sent', settle: () => accept[1]?.(), holds: ['draft a spec'] },
    {
      newer: 'could not be sent either',
      settle: () => decline[1]?.(),
      holds: ['draft a spec', 'list open questions'],
    },
  ])(
    'leaves a newer prompt on its way alone, and is back once that one $newer',
    async ({ settle, holds }) => {
      const folderIsKnown = readBrainFolder();
      saveStickyAgent(terminalCliId('claude'));
      const first = show(<CreatePromptComposer scenario="new-project" />);
      await folderIsKnown();
      await newTab.click();
      await userEvent.keyboard('draft a spec{Enter}');
      await expect.poll(() => decline).toHaveLength(1);
      first.unmount();
      show(<BottomComposer documentPath="notes.md" />);
      await folderIsKnown();
      await bar.click();
      await userEvent.keyboard(`${clearBox}list open questions{Enter}`);
      await expect.poll(() => decline).toHaveLength(2);

      act(() => decline[0]?.());
      expect(lines(bar)).toEqual(['list open questions']);
      await expect.element(barSend).toHaveAttribute('aria-busy', 'true');

      act(() => settle());
      await expect.poll(() => lines(bar)).toEqual(holds);
      await expect.element(barSend).not.toHaveAttribute('aria-busy');
    },
  );

  test.for(
    [
      { route: 'a terminal agent', id: terminalCliId('claude') },
      { route: 'an in-app agent', id: IN_APP_THREAD_ID },
      { route: 'an outside app', id: 'cursor' },
    ].flatMap((row) => [
      { ...row, from: 'an open new tab', leaves: false },
      { ...row, from: 'a new tab closed since', leaves: true },
    ]),
  )(
    'is alone when it comes back after a newer one went to $route from $from',
    async ({ id, leaves }) => {
      const folderIsKnown = readBrainFolder();
      saveStickyAgent(terminalCliId('claude'));
      const first = show(<BottomComposer documentPath="notes.md" />);
      await folderIsKnown();
      await bar.click();
      await userEvent.keyboard('draft a spec{Enter}');
      await expect.poll(() => decline).toHaveLength(1);
      first.unmount();
      saveStickyAgent(id);
      const second = show(<CreatePromptComposer scenario="new-project" />);
      await folderIsKnown();
      await newTab.click();
      await userEvent.keyboard(`${clearBox}list open questions{Enter}`);
      await expect.poll(() => accept).toHaveLength(2);
      if (leaves) second.unmount();
      await act(async () => decline[0]?.());

      act(() => accept[1]?.());

      await expect
        .poll(() => getComposerDraft().doc?.content?.map((line) => line.content?.[0]?.text))
        .toEqual(['draft a spec']);
      if (!leaves) expect(lines(newTab)).toEqual(['draft a spec']);
    },
  );

  test.for([
    { route: 'an in-app agent', id: IN_APP_THREAD_ID },
    { route: 'an outside app', id: 'cursor' },
  ])('is back above what took its place when $route refuses it', async ({ id }) => {
    const folderIsKnown = readBrainFolder();
    saveStickyAgent(id);
    show(<CreatePromptComposer scenario="new-project" />);
    await folderIsKnown();
    await newTab.click();
    await userEvent.keyboard('draft a spec{Enter}');
    await expect.poll(() => decline).toHaveLength(1);
    await userEvent.keyboard(`${clearBox}list open questions`);

    act(() => decline[0]?.());

    await expect.poll(() => lines(newTab)).toEqual(['draft a spec', 'list open questions']);
  });

  test('is back where it was written after another brain was opened, above what was left there', async () => {
    const folderIsKnown = readBrainFolder();
    saveStickyAgent(terminalCliId('claude'));
    const first = show(<CreatePromptComposer scenario="new-project" />);
    await folderIsKnown();
    await newTab.click();
    await userEvent.keyboard(`draft a spec{Enter}${clearBox}list open questions`);
    await expect.poll(() => decline).toHaveLength(1);
    first.unmount();
    enterBrain({ brain: OTHER_BRAIN, server: 'http://127.0.0.1:4999' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    expect(getComposerDraft().doc).toBeNull();
    expect(promptIsOnItsWay('draft a spec')).toBe(false);

    decline[0]?.();

    expect(getComposerDraft().doc).toBeNull();
    switchBrainScope({ brainPath: null });
    expect(getComposerDraft().doc?.content?.map((line) => line.content?.[0]?.text)).toEqual([
      'draft a spec',
      'list open questions',
    ]);
  });
});

const notesFile = page.getByRole('button', { name: 'Remove notes.md' });

function dropNotesOn(box: typeof bar) {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['# Notes'], 'notes.md', { type: 'text/markdown' }));
  act(() => {
    for (const type of ['dragenter', 'dragover', 'drop'])
      box
        .element()
        .dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
  });
}

describe('a prompt that waits with a file', () => {
  async function sendWithFile() {
    const launches = realLaunches();
    const askAi = (dismissed: boolean) =>
      inWindow(<BottomComposer documentPath="notes.md" dismissed={dismissed} />);
    const view = renderWithI18n(askAi(false));
    await bar.click();
    dropNotesOn(bar);
    await expect.element(notesFile).toBeVisible();
    await userEvent.keyboard('draft a spec{Enter}');
    await expect.element(barSend).toHaveAttribute('aria-busy', 'true');
    return { ...launches, view, askAi };
  }

  test('still has the file while Ask AI is collapsed and once its box has closed, since the question keeps it', async () => {
    const { serve, started, view, askAi } = await sendWithFile();
    act(serve);
    const filesLost = () => started[0]?.filesLost?.();
    expect(filesLost()).toBe(false);
    view.rerender(askAi(true));
    expect(filesLost()).toBe(false);
    view.unmount();
    expect(filesLost()).toBe(false);
  });
});

function readBrainFolder() {
  setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } });
  return () => expect.element(page.getByText(LOCAL_BRAIN.folder)).toBeVisible();
}

test('a prompt a terminal agent takes after its new tab closed is not kept as a draft', async () => {
  const folderIsKnown = readBrainFolder();
  saveStickyAgent(terminalCliId('claude'));
  const tab = show(<CreatePromptComposer scenario="new-project" />);
  await folderIsKnown();
  await newTab.click();
  await userEvent.keyboard('draft a spec{Enter}');
  await expect.poll(() => accept).toHaveLength(1);
  tab.unmount();
  expect(getComposerDraft().doc).not.toBeNull();

  act(() => accept[0]?.());

  expect(getComposerDraft().doc).toBeNull();
});

test.for([
  { route: 'a terminal agent', id: terminalCliId('claude') },
  { route: 'an outside app', id: 'cursor' },
])('a file added while $route takes a prompt stays, and so does the text', async ({ id }) => {
  const folderIsKnown = readBrainFolder();
  saveStickyAgent(id);
  show(<CreatePromptComposer scenario="new-project" />);
  await folderIsKnown();
  await newTab.click();
  await userEvent.keyboard('draft a spec{Enter}');
  await expect.poll(() => accept).toHaveLength(1);
  act(() => setComposerDraftAgent(threadAgentId({ source: 'registry', id: 'claude-acp' })));
  dropNotesOn(newTab);
  await expect.element(notesFile).toBeVisible();

  await act(async () => accept[0]?.());

  await expect.element(newTabSend).not.toHaveAttribute('aria-busy');
  await expect.element(notesFile).toBeVisible();
  expect(written(newTab)).toBe('draft a spec');
});

describe('a question about a quoted passage', () => {
  const quote = page.getByRole('button', { name: 'Remove selection' });

  function select(markdown: string) {
    publishSelectionContext('notes.md', 'wysiwyg', {
      surface: 'wysiwyg',
      documentPath: 'notes.md',
      markdown,
      charLen: markdown.length,
      lineCount: 1,
    });
  }

  function recordLaunches() {
    const launches: AgentThreadLaunchDetail[] = [];
    onTestFinished(subscribeToAgentThreadLaunchRequests((launch) => launches.push(launch)));
    return launches;
  }

  function passageFromNotes(data: string) {
    return expect.objectContaining({
      kind: 'blob',
      textPayload: true,
      data,
      source: expect.objectContaining({ docName: 'notes.md' }),
    });
  }

  test.for([
    {
      surface: 'wysiwyg',
      passage: 'Blossoms open in April.',
      label: 'selection',
      where: 'on another page',
      place: { documentPath: 'calendar.md' },
    },
    {
      surface: 'source',
      passage: 'Blossoms open in April.\nFruit ripens in August.',
      label: '2 lines',
      where: 'in a folder',
      place: { folderPath: 'plans' },
    },
  ] as const)(
    'reload $where attaches the original $surface passage, with the pages gathered for it',
    async ({ surface, passage, label, place }) => {
      saveStickyAgent(IN_APP_THREAD_ID);
      publishSelectionContext('notes.md', surface, {
        surface,
        documentPath: 'notes.md',
        markdown: passage,
        charLen: passage.length,
        lineCount: passage.split('\n').length,
        ...(surface === 'source' ? { sourceLineStart: 12, sourceLineEnd: 13 } : {}),
      });
      const view = show(<BottomComposer documentPath="notes.md" surface={surface} />);
      await expect.element(quote).toBeVisible();
      await bar.click();
      await userEvent.keyboard('Check the date');
      view.rerender(inWindow(<BottomComposer documentPath="calendar.md" />));
      const calendar = page.getByRole('button', { name: 'Remove calendar.md from context' });
      await expect.element(calendar).toBeVisible();
      view.unmount();
      publishSelectionContext('notes.md', surface, null);
      __resetComposerDraftForTests();

      const restored = show(<BottomComposer {...place} />);
      await expect.element(bar).toMatchTextContent('Check the date');
      await expect.element(calendar).toBeVisible();
      const peek = page.getByRole('button', { name: `notes.md (${label}) Show selection preview` });
      await expect.element(peek).toHaveTextContent(`notes.md (${label})`);
      await peek.click();
      await expect
        .element(page.getByTestId('composer-selection-preview'))
        .toMatchTextContent(passage.split('\n').join(' '));
      const launches = recordLaunches();
      await bar.click();
      await userEvent.keyboard('{Enter}');
      await expect.poll(() => launches).toHaveLength(1);
      expect(launches[0]?.attachments).toEqual([passageFromNotes(passage)]);
      expect(launches[0]?.prompt).toContain('@notes.md');
      expect(launches[0]?.prompt).toContain('@calendar.md');
      act(() => accept[0]?.());
      await expect.poll(() => written(bar)).toBe('');
      restored.unmount();
      __resetComposerDraftForTests();
      show(<BottomComposer {...place} />);
      expect(quote.elements()).toEqual([]);
      expect(calendar.elements()).toEqual([]);
    },
  );

  test('a passage marked just before one opens a folder is shown there when one goes on with the question', async () => {
    select('Blossoms open in April.');
    onTestFinished(() => publishSelectionContext('notes.md', 'wysiwyg', null));
    const view = show(<BottomComposer documentPath="notes.md" surface="wysiwyg" />);
    await expect.element(quote).toBeVisible();
    await bar.click();
    await userEvent.keyboard('Check the date');
    const text = document.body.appendChild(document.createElement('p'));
    onTestFinished(() => text.remove());
    text.textContent = 'Fruit ripens in August.';
    await userEvent.click(text);
    act(() => select('Fruit ripens in August.'));
    view.unmount();

    show(<BottomComposer folderPath="plans" />);
    await expect.element(bar).toMatchTextContent('Check the date');
    const preview = page.getByTestId('composer-selection-preview');
    expect(preview.elements()).toEqual([]);
    await bar.click();
    await expect.element(preview).toMatchTextContent('Fruit ripens in August.');
  });

  test('erasing the words keeps the passage and page choices for the rewrite, also after a reload', async () => {
    saveStickyAgent(IN_APP_THREAD_ID);
    select('The gate closes at dusk.');
    onTestFinished(() => publishSelectionContext('notes.md', 'wysiwyg', null));
    const view = show(<BottomComposer documentPath="notes.md" />);
    await bar.click();
    await userEvent.keyboard('Summarize');
    view.rerender(inWindow(<BottomComposer documentPath="map.md" />));
    await page.getByRole('button', { name: 'Remove map.md from context' }).click();
    await bar.click();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
    await expect.element(quote).toBeVisible();
    const notes = page.getByRole('button', { name: 'Remove notes.md from context' });
    await expect.element(notes).toBeVisible();
    await userEvent.keyboard('Translate');
    view.unmount();
    publishSelectionContext('notes.md', 'wysiwyg', null);
    __resetComposerDraftForTests();

    show(<BottomComposer documentPath="map.md" />);
    await expect.element(bar).toMatchTextContent('Translate');
    const launches = recordLaunches();
    await bar.click();
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => launches).toHaveLength(1);
    expect(launches[0]?.attachments).toEqual([passageFromNotes('The gate closes at dusk.')]);
    expect(launches[0]?.prompt).toContain('@notes.md');
    expect(launches[0]?.prompt).not.toContain('map.md');
    act(() => accept[0]?.());
    await expect.element(quote).not.toBeInTheDocument();
    expect(notes.elements()).toEqual([]);
  });

  test('replacing the words in a new tab keeps the page draft but emptying it starts over', async () => {
    select('The gate closes at dusk.');
    const first = show(<BottomComposer documentPath="notes.md" />);
    await bar.click();
    await userEvent.keyboard('Summarize');
    first.unmount();
    publishSelectionContext('notes.md', 'wysiwyg', null);

    const tab = show(<CreatePromptComposer scenario="existing-repo" />);
    await newTab.click();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Translate');
    expect(getComposerDraft()).toMatchObject({
      selection: { markdown: 'The gate closes at dusk.' },
      touchedFiles: ['notes.md'],
    });
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
    expect(getComposerDraft()).toMatchObject({ doc: null, selection: null, touchedFiles: [] });
    tab.unmount();
    __resetComposerDraftForTests();
    expect(getComposerDraft()).toMatchObject({ doc: null, selection: null, touchedFiles: [] });
  });

  test('a new tab sends only its words, and a page question refused meanwhile comes back with its passage and pages', async () => {
    saveStickyAgent(IN_APP_THREAD_ID);
    select('The gate closes at dusk.');
    const first = show(<BottomComposer documentPath="notes.md" />);
    await expect.element(quote).toBeVisible();
    await bar.click();
    await userEvent.keyboard('Summarize{Enter}');
    await expect.poll(() => decline).toHaveLength(1);
    first.unmount();
    publishSelectionContext('notes.md', 'wysiwyg', null);

    const launches = recordLaunches();
    show(<CreatePromptComposer scenario="existing-repo" />);
    await newTab.click();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Translate{Enter}');
    await expect.poll(() => launches).toHaveLength(1);
    expect(launches[0]?.prompt).toContain('Translate');
    expect(launches[0]?.prompt).not.toContain('The gate closes at dusk.');
    expect(launches[0]?.attachments ?? []).toEqual([]);
    expect(launches[0]?.prompt).not.toContain('notes.md');

    act(() => decline[0]?.());
    act(() => accept[1]?.());
    await expect.poll(() => written(newTab)).toBe('Summarize');
    __resetComposerDraftForTests();
    expect(getComposerDraft()).toMatchObject({
      selection: { markdown: 'The gate closes at dusk.' },
      touchedFiles: ['notes.md'],
    });
  });

  test('a question refused while its open box was emptied comes back beside its passage', async () => {
    saveStickyAgent(IN_APP_THREAD_ID);
    select('The gate closes at dusk.');
    onTestFinished(() => publishSelectionContext('notes.md', 'wysiwyg', null));
    show(<BottomComposer documentPath="notes.md" />);
    await expect.element(quote).toBeVisible();
    await bar.click();
    await userEvent.keyboard('Summarize{Enter}');
    await expect.poll(() => decline).toHaveLength(1);
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
    await expect.poll(() => written(bar)).toBe('');
    await expect.element(quote).toBeVisible();

    act(() => decline[0]?.());

    await expect.poll(() => written(bar)).toBe('Summarize');
    await expect.element(quote).toBeVisible();
  });

  test('a sent passage stays away when its brain was left and opened again meanwhile', async () => {
    const open = () => enterBrain({ brain: OTHER_BRAIN, server: 'http://127.0.0.1:4999' });
    open();
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    saveStickyAgent(IN_APP_THREAD_ID);
    select('The gate closes at dusk.');
    const first = show(<BottomComposer documentPath="notes.md" />);
    await expect.element(quote).toBeVisible();
    await bar.click();
    await userEvent.keyboard('Summarize{Enter}');
    await expect.poll(() => accept).toHaveLength(1);
    first.unmount();
    publishSelectionContext('notes.md', 'wysiwyg', null);
    switchBrainScope({ brainPath: null });
    expect(getComposerDraft().selection).toBeNull();
    open();
    expect(getComposerDraft().selection?.markdown).toBe('The gate closes at dusk.');

    accept[0]?.();

    expect(getComposerDraft()).toMatchObject({ doc: null, selection: null });
  });

  test('a folder taken out of a box without a question is back when the box opens again', async () => {
    const chip = page.getByRole('button', { name: 'Remove plans from context' });
    const first = show(<BottomComposer folderPath="plans" />);
    await chip.click();
    await expect.element(chip).not.toBeInTheDocument();
    first.unmount();
    show(<BottomComposer folderPath="plans" />);
    await expect.element(chip).toBeVisible();
  });

  test('a reopened box keeps the passage selected while the old question was sending', async () => {
    const first = show(<BottomComposer documentPath="garden.md" />);
    await bar.click();
    await userEvent.keyboard('Check the dates{Enter}');
    await expect.poll(() => accept).toHaveLength(1);
    first.unmount();
    show(<BottomComposer documentPath="notes.md" surface="wysiwyg" />);
    act(() => select('Spring bloom'));
    onTestFinished(() => publishSelectionContext('notes.md', 'wysiwyg', null));
    await expect.element(quote).toBeVisible();
    act(() => accept[0]?.());
    await expect.poll(() => written(bar)).toBe('');
    await expect.element(quote).toBeVisible();
  });

  async function askAbout(passage: string, agent: string) {
    const folderIsKnown = readBrainFolder();
    saveStickyAgent(agent);
    select(passage);
    onTestFinished(() => publishSelectionContext('notes.md', 'wysiwyg', null));
    const askAi = (dismissed: boolean) =>
      inWindow(<BottomComposer documentPath="notes.md" surface="wysiwyg" dismissed={dismissed} />);
    const view = renderWithI18n(askAi(false));
    await folderIsKnown();
    await expect.element(quote).toBeVisible();
    await bar.click();
    await userEvent.keyboard('when is this{Enter}');
    await expect.poll(() => accept).toHaveLength(1);
    return {
      collapse: () => {
        view.rerender(askAi(true));
        expect(bar.elements()).toEqual([]);
      },
      open: () => view.rerender(askAi(false)),
    };
  }

  test.for([
    { agent: 'a terminal agent', id: terminalCliId('claude') },
    { agent: 'an in-app agent', id: IN_APP_THREAD_ID },
    { agent: 'an outside app', id: 'cursor' },
  ])(
    'is gone with its quote when Ask AI opens again, once $agent took it while collapsed',
    async ({ id }) => {
      const askAi = await askAbout('Harvest starts in May.', id);
      askAi.collapse();
      accept[0]?.();
      await expect.poll(() => getComposerDraft().doc).toBeNull();
      askAi.open();
      expect(written(bar)).toBe('');
      expect(quote.elements()).toEqual([]);
    },
  );

  test.for([{ box: 'open' }, { box: 'collapsed' }])(
    'leaves a passage quoted after the send in the $box box',
    async ({ box }) => {
      const askAi = await askAbout('Harvest starts in May.', terminalCliId('claude'));
      if (box === 'collapsed') askAi.collapse();
      act(() => select('Pruning starts in June.'));
      act(() => accept[0]?.());
      askAi.open();
      await expect.poll(() => written(bar)).toBe('');
      await page
        .getByRole('button', { name: 'notes.md (selection) Show selection preview' })
        .click();
      await expect.element(page.getByText('Pruning starts in June.')).toBeVisible();
    },
  );

  test('stays with its quote when it was changed after the send', async () => {
    const askAi = await askAbout('Harvest starts in May.', terminalCliId('claude'));
    await userEvent.keyboard(' and where');
    askAi.collapse();
    act(() => accept[0]?.());
    askAi.open();
    await expect.element(bar).toMatchTextContent('when is this and where');
    await expect.element(quote).toBeVisible();
  });
});
