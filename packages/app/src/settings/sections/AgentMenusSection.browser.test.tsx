import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import type { HandoffTarget, InstallState, TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { createSettingsService, DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { notifyManager, onlineManager } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import { OpenInAgentContextSubmenu } from '@/components/handoff/OpenInAgentContextSubmenu';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import {
  getDefaultRegisteredAgent,
  getRegisteredAgentOptions,
  registerAgent,
  reloadRegisteredAgentsFromStorage,
} from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import {
  deviceSettingsRequestMethods,
  unreadableDeviceSettingsResponse,
} from '@/settings/root/device-settings-response.test-helper';
import { textWithoutIcons } from '@/test-utils/exact-text.test-helper';
import { memorySettingsStore } from '../../../../server/src/public-api/settings-store-contract.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { AgentMenusSection } from './AgentMenusSection';

reduceMotionInThisFile();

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
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => ({ pageMeta: new Map() }),
  useOptionalPageList: () => null,
}));
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
}));

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const installedClis: Partial<Record<TerminalCli, boolean>> = {
  claude: false,
  codex: true,
  cursor: false,
  copilot: false,
  opencode: false,
  pi: false,
};

type AgentsBridge = NonNullable<OkDesktopBridge['agents']>;
type AgentCatalog = Awaited<ReturnType<AgentsBridge['catalog']>>;

const CATALOG: AgentCatalog = {
  agents: [
    {
      source: 'registry',
      id: 'claude-acp',
      name: 'Claude',
      version: '1.0.0',
      description: null,
      license: null,
      iconUrl: null,
      website: null,
      supported: true,
      featured: true,
      harness: { cli: 'claude', availability: 'present', credentials: 'present' },
      heldBackByNpm: null,
    },
    {
      source: 'registry',
      id: 'goose',
      name: 'Goose',
      version: '1.0.0',
      description: null,
      license: null,
      iconUrl: null,
      website: null,
      supported: true,
      featured: false,
      harness: { cli: 'codex', availability: 'not_found', credentials: 'unknown' },
      heldBackByNpm: null,
    },
    {
      source: 'registry',
      id: 'cline',
      name: 'Cline',
      version: '3.0.61',
      description: 'Autonomous coding agent',
      license: null,
      iconUrl: null,
      website: null,
      supported: true,
      featured: false,
      harness: null,
      heldBackByNpm: null,
    },
  ],
  stale: false,
  registryUnreachable: false,
  maxThreads: 8,
};

let readCatalog: () => Promise<AgentCatalog>;

function notInstalled(): Record<HandoffTarget, InstallState> {
  return {
    'claude-code': { installed: false, lastChecked: 1 },
    codex: { installed: false, lastChecked: 1 },
    cursor: { installed: false, lastChecked: 1 },
    copilot: { installed: false, lastChecked: 1 },
    opencode: { installed: false, lastChecked: 1 },
    pi: { installed: false, lastChecked: 1 },
    antigravity: { installed: false, lastChecked: 1 },
    openclaw: { installed: false, lastChecked: 1 },
    hermes: { installed: false, lastChecked: 1 },
  };
}

beforeEach(() => {
  readCatalog = async () => CATALOG;
  localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  window.okDesktop = {
    platform: 'linux',
    windowKind: 'main',
    getPathForFile: (file: File) => `/home/qa/Downloads/${file.name}`,
    config: { mcpLauncher: 'cloud' },
    shell: { detectProtocol: async () => ({ installed: false }) },
    checkTargetExists: async () => true,
    agents: {
      endpoint: async () => ({ brainId: null, endpoint: null }),
      catalog: () => readCatalog(),
    },
  } as unknown as OkDesktopBridge;
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://cloud.example')), accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'project',
  });
});

afterEach(() => {
  cleanup();
  delete window.okDesktop;
  switchBrainScope({ brainPath: null });
  setComposerDraftDoc(null);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

function renderMenusBesideTheirReaders(
  device = createDeviceSettingsFixture(),
  apps: Partial<Record<HandoffTarget, InstallState>> = {},
) {
  render(
    <I18nProvider i18n={i18n}>
      <SettingsPageOpenerContext value={async () => {}}>
        <device.Wrapper>
          <TerminalLaunchProvider value={{ launchInTerminal: () => {}, installedClis }}>
            <AgentMenusSection
              installed={{ apps, appsComplete: true, clis: installedClis }}
              location="Agent connections"
              open={() => {}}
            />
            <BottomComposer documentPath="field-guide" surface="wysiwyg" />
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger>File actions</DropdownMenuTrigger>
              <DropdownMenuContent>
                <OpenInAgentContextSubmenu
                  dispatch={async () => ({ ok: true })}
                  input={{
                    docContext: { relativePath: 'notes/today.md' },
                    docPath: '/project/notes/today.md',
                    projectDir: '/project',
                  }}
                  installStates={notInstalled()}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          </TerminalLaunchProvider>
        </device.Wrapper>
      </SettingsPageOpenerContext>
    </I18nProvider>,
  );
  return device;
}

async function openWithAiItems(): Promise<string[]> {
  await page.getByRole('button', { name: 'File actions' }).click();
  await page.getByRole('menuitem', { name: 'Open with AI' }).hover();
  const sub = page.getByRole('menu').last();
  await expect.element(sub.getByRole('menuitem', { name: 'Configure agents' })).toBeVisible();
  const items = sub
    .getByRole('menuitem')
    .elements()
    .map((item) => item.getAttribute('aria-label') ?? textWithoutIcons(item));
  await userEvent.keyboard('{Escape}{Escape}');
  await expect.poll(() => page.getByRole('menu').query()).toBeNull();
  return items;
}

async function composerItems(): Promise<string[]> {
  await page.getByRole('button', { name: 'Choose agent' }).click();
  const menu = page.getByRole('menu').last();
  await expect.element(menu.getByRole('menuitem', { name: 'Configure agents' })).toBeVisible();
  const items = menu
    .getByRole('menuitemradio')
    .elements()
    .concat(menu.getByRole('menuitem').elements())
    .map((item) => item.getAttribute('aria-label') ?? textWithoutIcons(item));
  await page.getByRole('button', { name: 'Choose agent' }).click();
  await expect.poll(() => page.getByRole('menu').query()).toBeNull();
  return items;
}

test('agents found outside OpenKnowledge sit under their own heading, badged with where picking one opens, and answer to that name in search', async () => {
  renderMenusBesideTheirReaders(undefined, { cursor: { installed: true, lastChecked: 1 } });
  const found = page.getByRole('group', { name: 'Also found on this computer' });
  const codex = found.getByRole('switch', { name: 'Codex Terminal' });
  const cursor = found.getByRole('switch', { name: 'Cursor External app' });
  await expect.element(codex).toBeVisible();
  await expect.element(cursor).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Search agents' });
  await search.fill('Cursor Desktop');
  await expect.element(codex).not.toBeInTheDocument();
  await expect.element(cursor).toBeVisible();
  for (const name of ['Codex CLI', 'Codex Terminal', 'terminal']) {
    await search.fill(name);
    await expect.element(cursor).not.toBeInTheDocument();
    await expect.element(codex).toBeVisible();
  }
});

test('turning a terminal CLI off on the page removes it from the composer agent menu and from Open with AI', async () => {
  const device = renderMenusBesideTheirReaders();
  const codex = page.getByRole('switch', { name: 'Codex Terminal' });
  await expect.element(codex).toBeChecked();
  expect(await openWithAiItems()).toContain('Codex CLI');
  expect(await composerItems()).toContain('Codex CLI');

  await codex.click();

  await expect.element(codex).not.toBeChecked();
  await vi.waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toEqual({
      'terminal:codex': false,
    }),
  );
  expect(await composerItems()).not.toContain('Codex CLI');
  expect(await openWithAiItems()).not.toContain('Codex CLI');
});

test('an agent that was turned on and then uninstalled keeps its switch, so it can be turned off', async () => {
  switchBrainScope({ brainPath: null });
  const device = createDeviceSettingsFixture();
  await device.settings.update({
    set: {
      'agents.inMenus': {
        'terminal:claude': true,
        'desktop:cursor': true,
        'terminal:copilot': false,
        'terminal:opencode': true,
      },
    },
  });
  const { opencode: _notAnswered, ...answered } = installedClis;
  const { claude: _noLongerAnswered, ...answeredLater } = answered;
  const section = (appsComplete: boolean, clis = answered) => (
    <I18nProvider i18n={i18n}>
      <SettingsPageOpenerContext value={async () => {}}>
        <device.Wrapper>
          <AgentMenusSection
            installed={{ apps: notInstalled(), appsComplete, clis }}
            location="Agent connections"
            open={() => {}}
          />
        </device.Wrapper>
      </SettingsPageOpenerContext>
    </I18nProvider>
  );
  const { rerender } = render(section(false));
  const found = page.getByRole('group', { name: 'Also found on this computer' });
  const claude = found.getByRole('switch', { name: 'Claude Terminal' });
  await expect.element(claude).toBeChecked();
  await expect.element(claude).toHaveAccessibleDescription('Not installed.');
  expect(found.getByRole('switch').elements()).toHaveLength(2);
  rerender(section(true));
  await expect
    .element(found.getByRole('switch', { name: 'Cursor External app' }))
    .toHaveAccessibleDescription('Not installed.');
  expect(found.getByRole('switch').elements()).toHaveLength(3);
  expect(found.getByText(/Not installed/).elements()).toHaveLength(2);

  await claude.click();

  await vi.waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toMatchObject({
      'terminal:claude': false,
      'desktop:cursor': true,
    }),
  );
  await expect.element(claude).not.toBeChecked();
  rerender(section(false, answeredLater));
  expect(found.getByRole('switch').elements()).toHaveLength(3);
  await expect.element(claude).toHaveAccessibleDescription('Not installed.');
  cleanup();
  render(section(true));
  await expect.element(found.getByRole('switch', { name: 'Cursor External app' })).toBeChecked();
  expect(claude.query()).toBeNull();
});

test('turning an agent off keeps what another window saved for another agent after this one last read them', async () => {
  const device = renderMenusBesideTheirReaders();
  const codex = page.getByRole('switch', { name: 'Codex Terminal' });
  await expect.element(codex).toBeChecked();
  await device.settings.update({ set: { 'agents.inMenus': { 'in-app:registry:cline': true } } });

  await codex.click();

  await vi.waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toEqual({
      'in-app:registry:cline': true,
      'terminal:codex': false,
    }),
  );
});

test('with no brain shown, only agents found on this device get a switch until Show more brings the rest, turned off', async () => {
  switchBrainScope({ brainPath: null });
  renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In OpenKnowledge' });
  await expect.element(inApp.getByRole('switch', { name: 'Claude' })).toBeChecked();
  await expect.element(page.getByRole('switch', { name: 'Codex Terminal' })).toBeVisible();
  expect(page.getByRole('switch').elements()).toHaveLength(2);
  expect(inApp.getByText(/Couldn't reach the agent registry/).query()).toBeNull();

  await inApp.getByRole('button', { name: 'Show 2 more' }).click();

  await expect.element(inApp.getByRole('switch', { name: 'Cline' })).not.toBeChecked();
  await expect.element(inApp.getByRole('switch', { name: 'Goose' })).not.toBeChecked();
  await expect.element(inApp.getByText(/Autonomous coding agent/)).toBeVisible();
  await inApp.getByRole('button', { name: 'Show less' }).click();
  await expect.element(inApp.getByRole('switch', { name: 'Cline' })).not.toBeInTheDocument();
});

test('searching the registry finds an agent not on this device, and turning it on adds it to the chat agent menu', async () => {
  const device = renderMenusBesideTheirReaders();
  expect(await composerItems()).not.toContain('Cline');

  await page.getByRole('searchbox', { name: 'Search agents' }).fill('cli');

  const inApp = page.getByRole('group', { name: 'In OpenKnowledge' });
  const cline = inApp.getByRole('switch', { name: 'Cline' });
  await expect.element(cline).not.toBeChecked();
  expect(inApp.getByRole('switch', { name: 'Claude' }).query()).toBeNull();
  await expect
    .element(
      page
        .getByRole('group', { name: 'Also found on this computer' })
        .getByRole('switch', { name: 'Codex Terminal' }),
    )
    .toBeVisible();

  await page.getByRole('searchbox', { name: 'Search agents' }).fill('cline');
  await expect
    .element(page.getByRole('group', { name: 'Also found on this computer' }))
    .not.toBeInTheDocument();

  await cline.click();

  await vi.waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toEqual({
      'in-app:registry:cline': true,
    }),
  );
  await vi.waitFor(() =>
    expect(getRegisteredAgentOptions().map((agent) => agent.id)).toContain('cline'),
  );
  expect(await composerItems()).toContain('Cline');
});

test('a window that has lost its connection lists the agents saved on this computer and says so, and a search that matches nothing says that too', async () => {
  onTestFinished(() => onlineManager.setOnline(true));
  onlineManager.setOnline(false);
  readCatalog = async () => ({ ...CATALOG, stale: true });
  renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In OpenKnowledge' });
  await expect.element(inApp.getByRole('switch', { name: 'Claude' })).toBeChecked();
  await expect
    .element(
      inApp.getByText(
        "Couldn't reach the agent registry. Showing the agents saved on this computer.",
      ),
    )
    .toBeVisible();

  await page.getByRole('searchbox', { name: 'Search agents' }).fill('zzz');

  await expect
    .element(page.getByRole('status').getByText('No agents match your search.'))
    .toBeInTheDocument();
  expect(page.getByRole('switch').query()).toBeNull();
});

test('a registry that could not be reached at all says only your own agents are listed', async () => {
  readCatalog = async () => ({ ...CATALOG, agents: [], registryUnreachable: true });
  renderMenusBesideTheirReaders();
  await expect
    .element(
      page
        .getByRole('group', { name: 'In OpenKnowledge' })
        .getByText("Couldn't reach the agent registry. Only your own agents are listed."),
    )
    .toBeVisible();
});

function registerClaudeAsDefaultBesideGoose() {
  registerAgent({ source: 'registry', id: 'goose', name: 'Goose', supported: true });
  registerAgent({
    source: 'registry',
    id: 'claude-acp',
    name: 'Claude',
    supported: true,
    featured: true,
  });
}

test('turning the default in-app agent off passes the launch default to the next shown agent once saved', async () => {
  registerClaudeAsDefaultBesideGoose();
  const device = renderMenusBesideTheirReaders();
  const claude = page.getByRole('group', { name: 'In OpenKnowledge' }).getByRole('switch', {
    name: 'Claude',
  });
  await expect.element(claude).toBeChecked();

  await claude.click();

  await vi.waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toEqual({
      'in-app:registry:claude-acp': false,
    }),
  );
  await vi.waitFor(() => expect(getDefaultRegisteredAgent()?.id).toBe('goose'));
});

const CATALOG_KEY = [DEVICE_ROOT, 'agent-catalog'];

function renderedQueryUpdates(): Promise<void> {
  return new Promise((resolve) => notifyManager.schedule(resolve));
}

test('the In app group shows a busy placeholder while the agents are first read', async () => {
  const answer = Promise.withResolvers<AgentCatalog>();
  readCatalog = () => answer.promise;
  renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In OpenKnowledge' });

  await expect.element(inApp.getByText('Loading')).toBeInTheDocument();
  expect(inApp.element().querySelector('[aria-busy="true"]')).not.toBeNull();
  answer.resolve(CATALOG);

  await expect.element(inApp.getByRole('switch', { name: 'Claude' })).toBeChecked();
  expect(inApp.element().querySelector('[aria-busy="true"]')).toBeNull();
});

test('a failed in-app agent read says so instead of an empty group, and Try again keeps keyboard focus while it reads again', async () => {
  let reads = 0;
  const answer = Promise.withResolvers<AgentCatalog>();
  readCatalog = () => {
    reads += 1;
    return reads === 1
      ? Promise.reject(new Error('The agent host did not answer in time.'))
      : answer.promise;
  };
  const device = renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In OpenKnowledge' });
  const retry = inApp.getByRole('button', { name: 'Try again' });
  await expect.element(inApp.getByText("Couldn't load your agents.")).toBeVisible();
  expect(inApp.getByRole('switch').query()).toBeNull();
  retry.element().focus();

  await userEvent.keyboard('{Enter}');
  await vi.waitFor(() => {
    expect(reads).toBe(2);
    expect(device.client.getQueryState(CATALOG_KEY)?.fetchStatus).toBe('fetching');
  });
  await renderedQueryUpdates();

  expect(document.activeElement).toBe(retry.query());
  answer.resolve(CATALOG);
  await expect.element(inApp.getByRole('switch', { name: 'Claude' })).toBeChecked();
  expect(inApp.getByText("Couldn't load your agents.").query()).toBeNull();
});

test('a failed re-read with agents already listed keeps the rows and raises no alert', async () => {
  let reads = 0;
  readCatalog = async () => {
    reads += 1;
    if (reads > 1) throw new Error('The agent host did not answer in time.');
    return CATALOG;
  };
  const device = renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In OpenKnowledge' });
  const claude = inApp.getByRole('switch', { name: 'Claude' });
  await expect.element(claude).toBeChecked();

  await device.client.refetchQueries({ queryKey: CATALOG_KEY });
  expect(device.client.getQueryState(CATALOG_KEY)).toMatchObject({
    status: 'error',
    errorUpdateCount: 1,
  });
  await renderedQueryUpdates();

  expect(inApp.getByText("Couldn't load your agents.").query()).toBeNull();
  expect(inApp.getByRole('alert').query()).toBeNull();
  await expect.element(claude).toBeChecked();
});

test.each([
  {
    fault: 'one part of it is malformed',
    answer: {
      settings: {
        'agents.inMenus': {
          value: {},
          source: 'unusable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: { file: '/test/settings.yml', line: 4, column: 3, message: 'agents' },
        },
      },
    },
    says: "The saved value can't be used, so the default is in effect. To change this setting, fix line 4, column 3 of /test/settings.yml.",
  },
  {
    fault: 'it is not valid YAML',
    answer: {
      settings: {
        'agents.inMenus': {
          value: {},
          source: 'unreadable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        },
      },
      unreadable: { file: '/test/settings.yml', line: 7, column: 2, message: 'invalid YAML' },
    },
    says: 'The defaults are in effect. Fix line 7, column 2 of /test/settings.yml, or delete the file.',
  },
])(
  'a settings file that blocks the switches because $fault is named once above them',
  async ({ answer, says }) => {
    const device = createDeviceSettingsFixture();
    device.endpoint.answerLocal('device.settings.get', () => Response.json(answer));
    renderMenusBesideTheirReaders(device);
    const section = page.getByRole('region', { name: 'Chat in OpenKnowledge' });
    await expect.element(section).toMatchTextContent(says);
    await expect.element(section.getByText('On', { exact: true }).first()).toBeVisible();
    expect(section.getByRole('switch').elements()).toEqual([]);
    expect(section.element().textContent?.split('/test/settings.yml')).toHaveLength(2);
  },
);

test('settings that could not be read say so in place of the switches, and Try again reads them again', async () => {
  const device = createDeviceSettingsFixture();
  let answer = () => Response.json({ message: 'unavailable' }, { status: 400 });
  device.endpoint.answerLocal('device.settings.get', () => answer());
  renderMenusBesideTheirReaders(device);
  const section = page.getByRole('region', { name: 'Chat in OpenKnowledge' });

  await expect.element(section.getByText("This section couldn't be loaded.")).toBeVisible();
  expect(section.getByRole('textbox', { name: 'Search agents' }).query()).toBeNull();
  expect(section.getByText('On', { exact: true }).query()).toBeNull();

  answer = () =>
    Response.json({
      settings: {
        'agents.inMenus': {
          value: {},
          source: 'default',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    });
  await section.getByRole('button', { name: 'Try again' }).click();

  await expect.element(section.getByRole('switch', { name: 'Claude' })).toBeVisible();
  expect(section.getByText("This section couldn't be loaded.").query()).toBeNull();
});

function holdDeviceSettingsWrites(device: ReturnType<typeof createDeviceSettingsFixture>) {
  const stored = createSettingsService({
    settings: DEVICE_SETTINGS,
    store: memorySettingsStore({}),
  });
  const held: Array<(answer: 'save' | 'refuse') => void> = [];
  device.endpoint.answerLocal('device.settings.get', () => stored.read());
  device.endpoint.answerLocal('device.settings.update', async (request) => {
    const change: unknown = await request.json();
    const answer = await new Promise<'save' | 'refuse'>((resolve) => held.push(resolve));
    if (answer === 'refuse')
      return unreadableDeviceSettingsResponse('The agents group is not a mapping.');
    await stored.change(change);
    return stored.read();
  });
  return {
    held: () => held.length,
    answerNext: (answer: 'save' | 'refuse') => held.shift()?.(answer),
    answerAll: (answer: 'save' | 'refuse') => {
      for (const resolve of held.splice(0)) resolve(answer);
    },
    menus: async () => (await stored.read()).settings['agents.inMenus']?.value,
  };
}

test('a refused save says Not saved and changes no agent, and a switch flipped meanwhile never carries it into storage', async () => {
  registerClaudeAsDefaultBesideGoose();
  const device = renderMenusBesideTheirReaders();
  const writes = holdDeviceSettingsWrites(device);
  const claude = page.getByRole('group', { name: 'In OpenKnowledge' }).getByRole('switch', {
    name: 'Claude',
  });
  const codex = page.getByRole('switch', { name: 'Codex Terminal' });
  await expect.element(claude).toBeChecked();
  const beforeWrite = deviceSettingsRequestMethods(device.endpoint).length;

  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  await expect.element(codex).toHaveAttribute('aria-readonly', 'true');
  await codex.click();
  writes.answerNext('refuse');
  await vi.waitFor(() => {
    writes.answerAll('save');
    expect(device.client.isMutating()).toBe(0);
  });

  const menus = (await writes.menus()) ?? {};
  expect(menus['in-app:registry:claude-acp']).toBeUndefined();
  await expect.element(claude).toBeChecked();
  await expect
    .element(page.getByRole('group', { name: 'In OpenKnowledge' }).getByText('Not saved'))
    .toBeVisible();
  expect(codex.element().getAttribute('aria-checked')).toBe(
    String(menus['terminal:codex'] !== false),
  );
  expect(getDefaultRegisteredAgent()?.id).toBe('claude-acp');
  expect(deviceSettingsRequestMethods(device.endpoint).slice(beforeWrite)).toEqual([
    'GET',
    'PATCH',
    'GET',
  ]);
});

test('the launch default moves off a turned-off agent even when the page closed before the save answered', async () => {
  registerClaudeAsDefaultBesideGoose();
  const device = renderMenusBesideTheirReaders();
  const writes = holdDeviceSettingsWrites(device);
  const claude = page.getByRole('group', { name: 'In OpenKnowledge' }).getByRole('switch', {
    name: 'Claude',
  });
  await expect.element(claude).toBeChecked();

  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  cleanup();
  writes.answerNext('save');
  await vi.waitFor(async () =>
    expect(await writes.menus()).toEqual({ 'in-app:registry:claude-acp': false }),
  );
  await vi.waitFor(() => expect(device.client.isMutating()).toBe(0));
  renderMenusBesideTheirReaders(device);

  await expect
    .element(
      page.getByRole('group', { name: 'In OpenKnowledge' }).getByRole('switch', { name: 'Claude' }),
    )
    .not.toBeChecked();
  await vi.waitFor(() => expect(getDefaultRegisteredAgent()?.id).toBe('goose'));
});

test('turning an in-app agent back on registers it only once the device saves the change', async () => {
  const device = renderMenusBesideTheirReaders();
  const writes = holdDeviceSettingsWrites(device);
  const claude = page.getByRole('group', { name: 'In OpenKnowledge' }).getByRole('switch', {
    name: 'Claude',
  });
  const registeredIds = () => getRegisteredAgentOptions().map((agent) => agent.id);
  const settled = () => vi.waitFor(() => expect(device.client.isMutating()).toBe(0));
  await expect.element(claude).toBeChecked();
  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  writes.answerNext('save');
  await settled();
  await expect.element(claude).not.toBeChecked();

  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  expect(registeredIds()).not.toContain('claude-acp');
  writes.answerNext('refuse');
  await settled();
  await expect.element(claude).not.toBeChecked();
  expect(registeredIds()).not.toContain('claude-acp');
  expect(deviceSettingsRequestMethods(device.endpoint).slice(-2)).toEqual(['PATCH', 'GET']);

  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  writes.answerNext('save');
  await vi.waitFor(() => expect(registeredIds()).toContain('claude-acp'));
});
