import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  __resetComposerDraftForTests,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import type { CreateScenario } from '@/components/empty-state/use-create-suggestions';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import { subscribeToAgentThreadLaunchRequests } from '@/components/handoff/thread-launch-events';
import { HOME_BLOB_SIZE } from '@/components/home/blob/home-blob-size';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { subscribeToCreateTopLevelFile } from '@/lib/create-file-events';
import { queryClient } from '@/lib/data/query-client';
import { clearSavedOnboardingWhileShown } from '@/lib/onboarding-card-store.test-helper';
import { recordOnboardingUsedAgents } from '@/lib/onboarding-signals';
import { clickWithPointer } from '../../../tests/foundation/native-pointer.test-helper';

vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/field-notes', pathSeparator: '/' }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch: vi.fn(async () => ({ ok: true })) }),
}));

const { CreatePromptComposer } = await import('./CreatePromptComposer');
const { CreateView, NewFileLink } = await import('./CreateView');

let query: QueryClient;

function registerCodex() {
  window.okDesktop = {
    platform: 'darwin',
    windowKind: 'main',
    config: {},
    shell: { detectProtocol: async () => ({ installed: true }) },
  } as unknown as OkDesktopBridge;
  localStorage.setItem(
    'ok-acp-registered-agents-v1',
    JSON.stringify({
      agents: [{ source: 'registry', id: 'codex-acp', name: 'Codex' }],
      defaultKey: 'registry:codex-acp',
    }),
  );
  reloadRegisteredAgentsFromStorage();
}

function renderInApp(ui: ReactNode) {
  return render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TerminalLaunchProvider value={null}>{ui}</TerminalLaunchProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function renderComposer(scenario: CreateScenario, prompts?: CreateScenario) {
  renderInApp(
    <CreatePromptComposer scenario={scenario} prompts={prompts} actions={<NewFileLink />} />,
  );
}

function answerNoAgentsInstalled() {
  const fetch = globalThis.fetch;
  const listed = {
    source: 'registry',
    version: '1.0.0',
    description: null,
    license: null,
    iconUrl: null,
    website: null,
    featured: false,
    heldBackByNpm: null,
    supported: true,
  };
  const installedAgents = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin === location.origin && url.pathname === '/v1/local/agents/installed') {
      return Promise.resolve(Response.json({ claude: false, codex: false, cursor: false }));
    }
    if (url.origin === location.origin && url.pathname === '/v1/local/agents/catalog') {
      return Promise.resolve(
        Response.json({
          agents: [
            { ...listed, id: 'undetectable', name: 'Undetectable agent', harness: null },
            {
              ...listed,
              id: 'codex-acp',
              name: 'Codex',
              harness: { cli: 'codex', availability: 'not_found', credentials: 'unknown' },
            },
          ],
          stale: false,
          registryUnreachable: false,
          maxThreads: 8,
        }),
      );
    }
    return fetch(input, init);
  });
  onTestFinished(() => installedAgents.mockRestore());
}

beforeEach(() => {
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(clearSavedOnboardingWhileShown);
  cleanup();
  queryClient.clear();
  __resetComposerDraftForTests();
  query.clear();
  delete window.okDesktop;
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe('the create composer offers a new file beside it', () => {
  test.each(['new-project', 'existing-repo'] as const)(
    'with an agent installed (%s)',
    async (scenario) => {
      registerCodex();
      const started = vi.fn();
      onTestFinished(subscribeToCreateTopLevelFile(started));
      renderComposer(scenario);

      expect(await screen.findByTestId('create-with-agent')).toBeTruthy();
      await userEvent.click(screen.getByRole('button', { name: /or create a new file/ }));

      expect(started).toHaveBeenCalledTimes(1);
    },
  );

  test('with no agent installed, under the no-agents notice', async () => {
    answerNoAgentsInstalled();

    const started = vi.fn();
    onTestFinished(subscribeToCreateTopLevelFile(started));
    renderComposer('new-project');

    const notice = page.getByTestId('create-no-agents');
    await expect.element(notice).toBeVisible();
    await expect
      .element(notice)
      .toHaveTextContent(
        'To use AI here, install Codex or another supported agent. Then wait a minute and reload this page.',
      );
    await userEvent.click(screen.getByRole('button', { name: /or create a new file/ }));

    expect(started).toHaveBeenCalledTimes(1);
  });
});

describe('what the create composer asks for', () => {
  test.each([
    { scenario: 'existing-repo', brain: 'a brain with files' },
    { scenario: 'new-project', brain: 'an empty brain' },
  ] as const)('in $brain', async ({ scenario }) => {
    registerCodex();
    renderComposer(scenario);

    const box = await screen.findByRole('textbox', { name: 'Ask an agent' });
    await expect
      .poll(() => box.querySelector('[data-placeholder]')?.getAttribute('data-placeholder'))
      .toBe('Ask anything, or describe what you want to make');

    await userEvent.click(await screen.findByTestId('create-with-agent'));
    expect((await screen.findByTestId('create-input-required')).textContent).toBe(
      'Type a question or request to continue',
    );
  });
});

describe('the starter prompts under the composer', () => {
  const promptLabels = () =>
    screen
      .queryAllByRole('button')
      .filter((button) => button.dataset.testid?.startsWith('create-suggestion-'))
      .map((button) => button.textContent);
  const askBox = () => page.getByRole('textbox', { name: 'Ask an agent' });
  const START_SOMETHING = ['Build a wiki', 'Compare tools', 'Write a handbook'];
  const WORK_ON_THESE_PAGES = ['Write an overview', "Find what's missing", 'Link related pages'];

  test.each([
    { place: 'Home', scenario: 'home', prompts: 'home', before: START_SOMETHING, after: [] },
    {
      place: 'a brain with files',
      scenario: 'existing-repo',
      prompts: 'existing-repo',
      before: WORK_ON_THESE_PAGES,
      after: [],
    },
    {
      place: 'a brain with one page',
      scenario: 'existing-repo',
      prompts: 'new-project',
      before: START_SOMETHING,
      after: [],
    },
    {
      place: 'an empty brain',
      scenario: 'new-project',
      prompts: 'new-project',
      before: START_SOMETHING,
      after: START_SOMETHING,
    },
  ] as const)(
    '$place offers its own, and only an empty brain keeps them once an agent has been used',
    async ({ scenario, prompts, before, after }) => {
      registerCodex();
      renderComposer(scenario, prompts);
      await expect.poll(promptLabels).toEqual(before);

      act(() => recordOnboardingUsedAgents());

      expect(promptLabels()).toEqual(after);
      expect(screen.getByRole('button', { name: /or create a new file/ })).toBeVisible();
    },
  );

  test('a click fills the box and sends nothing, and another click swaps the prompt', async () => {
    registerCodex();
    const launched = vi.fn();
    onTestFinished(subscribeToAgentThreadLaunchRequests(launched));
    renderComposer('new-project');

    await page.getByRole('button', { name: 'Build a wiki' }).click();
    await expect.element(askBox()).toMatchTextContent(/^Build a wiki about flightless birds/);
    await expect.element(askBox()).toHaveFocus();

    await page.getByRole('button', { name: 'Write a handbook' }).click();
    await expect.element(askBox()).toMatchTextContent(/^Write a starter handbook/);
    expect(launched).not.toHaveBeenCalled();
  });

  test("a person's own words hide them without moving what is beside them, until the box is empty again", async () => {
    registerCodex();
    renderComposer('new-project');
    await expect.poll(promptLabels).toEqual(START_SOMETHING);
    const newFile = screen.getByRole('button', { name: /or create a new file/ });
    const place = newFile.getBoundingClientRect().toJSON();

    await askBox().fill('Plan my week');
    await expect.poll(promptLabels).toEqual([]);
    expect(newFile.getBoundingClientRect().toJSON()).toEqual(place);

    await askBox().clear();
    await expect.poll(promptLabels).toEqual(START_SOMETHING);
  });

  test('a draft saved earlier is not offered up to be replaced', async () => {
    registerCodex();
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Plan my week' }] }],
    });
    renderComposer('new-project');

    await expect.element(askBox()).toHaveTextContent('Plan my week');
    await screen.findByTestId('create-with-agent');
    expect(promptLabels()).toEqual([]);

    await askBox().clear();
    await expect.poll(promptLabels).toEqual(START_SOMETHING);
  });
});

describe('the blob at the composer of a new tab', () => {
  function findBlob() {
    return document.querySelector('.ok-blob-3d-wrapper svg');
  }

  function blobSvg() {
    const svg = findBlob();
    if (svg === null) throw new Error('the new tab drew no blob');
    return svg;
  }

  async function openNewTab() {
    registerCodex();
    renderInApp(<CreateView />);
    const card = await screen.findByTestId('create-prompt-card');
    await screen.findByTestId('create-with-agent');
    return { card, blob: blobSvg() };
  }

  test('releases the blob when the part above the composer is clicked', async () => {
    const { card, blob } = await openNewTab();
    const above = card.getBoundingClientRect().top - blob.getBoundingClientRect().top;
    expect(above).toBeGreaterThan(HOME_BLOB_SIZE / 2);
    expect(above).toBeLessThan(HOME_BLOB_SIZE);

    await clickWithPointer(blob, { x: HOME_BLOB_SIZE / 2, y: above / 2 });
    await expect.element(page.getByTestId('home-blob-out')).toBeVisible();
    expect(blob.isConnected).toBe(false);
  });

  test('animates while idle and watches the pointer above the composer', async () => {
    const { card, blob } = await openNewTab();
    expect(
      blob
        .getAnimations({ subtree: true })
        .some(
          (animation) =>
            animation.playState === 'running' &&
            animation.effect?.getTiming().iterations === Infinity,
        ),
    ).toBe(true);

    const pose = blob.closest<HTMLElement>('.ok-blob-3d-wrapper');
    await userEvent.hover(page.elementLocator(card));
    await expect.poll(() => pose?.style.transform).toContain('rotate');
  });

  test('stays away when no agent is turned on, since there is no composer to peek over', async () => {
    answerNoAgentsInstalled();
    renderInApp(<CreateView />);

    expect(await screen.findByTestId('create-no-agents')).toBeTruthy();
    expect(screen.queryByTestId('create-prompt-card')).toBeNull();
    expect(findBlob()).toBeNull();
  });
});
