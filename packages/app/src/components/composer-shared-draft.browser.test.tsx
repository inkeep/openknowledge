import { act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import {
  __resetComposerDraftForTests,
  getComposerDraft,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import { subscribeToAgentThreadLaunchRequests } from '@/components/handoff/thread-launch-events';
import { PageListProvider } from '@/components/PageListContext';
import { publishSelectionContext } from '@/editor/selection-context';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { IN_APP_THREAD_ID, saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';
import { useBrain } from '@/lib/use-brain';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const LOCAL_BRAIN = {
  kind: 'local',
  id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
  name: 'Repo',
  alias: 'repo',
  description: '',
  folder: '/repo',
};

const bar = page.getByRole('textbox', { name: 'Ask AI' });
const newTab = page.getByRole('textbox', { name: 'Ask an agent' });
const written = (box: typeof bar) => box.element().textContent?.trim();

let accept: (() => void)[] = [];

beforeEach(() => {
  accept = [];
  localStorage.clear();
  sessionStorage.clear();
  __resetComposerDraftForTests();
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude' }, { makeDefault: true });
  onTestFinished(
    subscribeToAgentThreadLaunchRequests((launch) => accept.push(() => launch.onSettled?.(true))),
  );
  const { fetch } = globalThis;
  const answered = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    switch (new URL(input instanceof Request ? input.url : input, location.href).pathname) {
      case '/v1/local/agents/installed':
        return Promise.resolve(Response.json({ claude: false, codex: false, cursor: true }));
      case '/v1/brains/local':
        return Promise.resolve(Response.json(LOCAL_BRAIN));
      case '/v1/local/agents/hand-off':
        return new Promise((resolve) => accept.push(() => resolve(Response.json({}))));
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
            launchInTerminal: (_input, _cli, onSettled) => accept.push(() => onSettled?.(true)),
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
      await page.getByRole('button', { name: 'Show selection preview' }).click();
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
