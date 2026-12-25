import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { __resetComposerDraftForTests } from '@/components/composer-draft-store';
import { HomeComposer, type HomeComposerBrain } from '@/components/home/composer/HomeComposer';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import type { PageItem } from '@/editor/extensions/wiki-link-suggestion';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { peekHomeAsk } from '@/lib/home-ask';
import { renderWithI18n } from '../../../../tests/foundation/render-with-i18n.test-helper';

const PAGE_OF_A: PageItem = { documentPath: 'alpha-only.md', title: 'Alpha only' };
const PAGE_OF_B: PageItem = { documentPath: 'beta-only.md', title: 'Beta only' };

const listA = vi.fn<(signal: AbortSignal) => Promise<PageItem[]>>();
const listB = vi.fn<(signal: AbortSignal) => Promise<PageItem[]>>();
const opened = vi.fn<(brain: HomeComposerBrain) => void>();
const BRAINS: readonly HomeComposerBrain[] = [
  { id: 'a', name: 'Field notes', path: '/acme/field-notes/', listPages: listA },
  { id: 'b', name: 'Launch plan', path: '/acme/launch-plan/', listPages: listB },
];

const ask = () => page.getByRole('textbox', { name: 'Ask an agent' });
const chipOfA = () => page.getByRole('button', { name: 'Remove Alpha only from context' });
const pageOfA = () => page.getByRole('option', { name: /alpha only/i });

function turnAgentOn() {
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
}

beforeEach(() => {
  turnAgentOn();
  listA.mockResolvedValue([PAGE_OF_A]);
  listB.mockResolvedValue([PAGE_OF_B]);
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    windowKind: 'main',
    config: { ptyAvailable: false },
    agents: { endpoint: () => new Promise(() => {}) },
    shell: { detectProtocol: async () => ({ installed: false }) },
    terminal: { cliInstalledMap: async () => ({}) },
  } as unknown as OkDesktopBridge);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __resetComposerDraftForTests();
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

function openHome() {
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(() => query.clear());
  return renderWithI18n(
    <QueryClientProvider client={query}>
      <SettingsPageOpenerContext value={async () => {}}>
        <HomeComposer brains={BRAINS} onOpen={opened} />
      </SettingsPageOpenerContext>
    </QueryClientProvider>,
  );
}

async function chooseBrain(name: string) {
  const picker = page.getByRole('button', { name: /^(Choose a brain$|Brain: )/ });
  (picker.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  await page.getByRole('menuitemradio', { name, exact: true }).click();
  await expect.element(page.getByRole('button', { name: `Brain: ${name}` })).toBeVisible();
}

async function openPageList() {
  await page.getByRole('button', { name: 'Add to prompt' }).click();
  await page.getByRole('menuitem', { name: 'Mention a page' }).click();
}

async function mentionPageOfA() {
  await openPageList();
  await pageOfA().click();
  await expect.element(chipOfA()).toBeVisible();
}

async function undo() {
  await ask().click();
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
}

async function redo() {
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
}

function startTheNextUndoStep() {
  vi.setSystemTime(Date.now() + 60_000);
}

test('choosing a brain keeps what was typed undoable while no page is mentioned', async () => {
  openHome();
  await ask().fill('A draft with no page');
  await chooseBrain('Field notes');
  await undo();
  await expect.element(ask()).toHaveTextContent('');

  await mentionPageOfA();
  await undo();
  await undo();
  await expect.element(chipOfA()).not.toBeInTheDocument();
  await ask().fill('Typed after the page left');
  await chooseBrain('Launch plan');
  await undo();
  await expect.element(ask()).not.toHaveTextContent('Typed after the page left');
});

test('a mentioned page turns into text when another brain is chosen, and undo does not bring the link back', async () => {
  openHome();
  await chooseBrain('Field notes');
  await mentionPageOfA();

  await chooseBrain('Launch plan');

  await expect.element(ask()).toMatchTextContent(/Alpha only/);
  await expect.element(chipOfA()).not.toBeInTheDocument();
  await undo();
  await expect.element(chipOfA()).not.toBeInTheDocument();
});

test('a page taken out before another brain is chosen stays out through undo and redo, which bring it back while its brain is still chosen', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  openHome();
  await chooseBrain('Field notes');
  await mentionPageOfA();
  startTheNextUndoStep();
  await chipOfA().click();
  await expect.element(chipOfA()).not.toBeInTheDocument();
  await undo();
  await expect.element(chipOfA()).toBeVisible();
  await redo();
  await expect.element(chipOfA()).not.toBeInTheDocument();

  await chooseBrain('Launch plan');

  await undo();
  await expect.element(chipOfA()).not.toBeInTheDocument();
  await redo();
  await expect.element(chipOfA()).not.toBeInTheDocument();
});

test('choosing another brain closes the open page list, stops reading the first brain and lists the pages of the second', async () => {
  let readOfA: AbortSignal | undefined;
  openHome();
  await chooseBrain('Field notes');
  await openPageList();
  await expect.element(pageOfA()).toBeVisible();
  await chooseBrain('Launch plan');
  await expect.element(page.getByRole('listbox')).not.toBeInTheDocument();
  await ask().click();
  await userEvent.keyboard('{End}');
  await expect.element(page.getByRole('listbox')).not.toBeInTheDocument();
  expect(listB).not.toHaveBeenCalled();

  await ask().fill('');
  await chooseBrain('Field notes');
  listA.mockImplementationOnce((signal) => {
    readOfA = signal;
    return new Promise(() => {});
  });
  await openPageList();
  await expect.poll(() => readOfA?.aborted).toBe(false);
  await chooseBrain('Launch plan');
  expect(readOfA?.aborted).toBe(true);
  await expect.element(page.getByText('Searching docs')).not.toBeInTheDocument();

  await ask().fill('');
  await openPageList();
  await expect.element(page.getByRole('option', { name: /beta only/i })).toBeVisible();
  await expect.element(pageOfA()).not.toBeInTheDocument();
});

test('a page mentioned in the chosen brain goes with the ask, comes back with one no brain took, and is text for another brain', async () => {
  const home = openHome();
  await chooseBrain('Field notes');
  await mentionPageOfA();
  await ask().click();
  await userEvent.keyboard('{Enter}');
  expect(opened).toHaveBeenCalledExactlyOnceWith(BRAINS[0]);
  expect(peekHomeAsk('/acme/field-notes/')?.prompt).toContain('@alpha-only.md');
  home.unmount();

  openHome();
  await expect.element(chipOfA()).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Brain: Field notes' })).toBeVisible();

  await chooseBrain('Launch plan');
  await expect.element(ask()).toMatchTextContent(/Alpha only/);
  await expect.element(chipOfA()).not.toBeInTheDocument();
  await ask().click();
  await userEvent.keyboard('{Enter}');
  expect(opened).toHaveBeenLastCalledWith(BRAINS[1]);
  const sent = peekHomeAsk('/acme/launch-plan/');
  expect(sent?.prompt).toContain('Alpha only');
  expect(JSON.stringify(sent)).not.toContain('alpha-only.md');
});

test('an ask no brain took comes back as text for another brain chosen while no agent is on', async () => {
  const home = openHome();
  await chooseBrain('Field notes');
  await mentionPageOfA();
  await ask().click();
  await userEvent.keyboard('{Enter}');
  expect(opened).toHaveBeenLastCalledWith(BRAINS[0]);
  home.unmount();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();

  openHome();
  await expect.element(page.getByRole('button', { name: 'Brain: Field notes' })).toBeVisible();
  await expect.element(ask()).not.toBeInTheDocument();
  await chooseBrain('Launch plan');
  act(turnAgentOn);

  await expect.element(ask()).toMatchTextContent(/alpha[ -]only/i);
  await expect.element(chipOfA()).not.toBeInTheDocument();
});
