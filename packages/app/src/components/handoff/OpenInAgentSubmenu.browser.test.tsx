import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/base-context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { schemeStatesToTargetStates } from '@/lib/handoff/install-detect';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { OpenInAgentContextSubmenu } from './OpenInAgentContextSubmenu';
import { OpenInAgentEmptySpaceSubmenu } from './OpenInAgentEmptySpaceSubmenu';
import { TerminalLaunchProvider } from './TerminalLaunchContext';
import { subscribeToAgentThreadLaunchRequests } from './thread-launch-events';
import type { HandoffDispatchInput } from './useHandoffDispatch';

const PAGE: HandoffDispatchInput = {
  docContext: { relativePath: 'docs/guide.md' },
  docPath: '/project/docs/guide.md',
  projectDir: '/project',
};
const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;

const checked = (installed: boolean): InstallState => ({ installed, lastChecked: 1 });
const ONLY_CHATGPT = {
  ...schemeStatesToTargetStates({}),
  'claude-code': checked(false),
  codex: checked(true),
};
const NO_APPS = { ...ONLY_CHATGPT, codex: checked(false) };

beforeEach(() => {
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

function renderMenu({
  menu = 'file row',
  input = PAGE,
  apps = ONLY_CHATGPT,
  terminal = true,
  settings = true,
}: {
  menu?: 'file row' | 'empty space';
  input?: HandoffDispatchInput | null;
  apps?: Record<HandoffTarget, InstallState>;
  terminal?: boolean;
  settings?: boolean;
} = {}) {
  const happened: unknown[] = [];
  onTestFinished(
    subscribeToAgentThreadLaunchRequests(({ agent, documentPath }) =>
      happened.push(['chat', agent, documentPath]),
    ),
  );
  const dispatch = vi.fn(async (target: HandoffTarget, sent: HandoffDispatchInput) => {
    happened.push(['app', target, sent]);
    return { ok: true as const };
  });
  const submenu = { input, installStates: apps, dispatch };
  const { unmount } = renderWithI18n(
    <SettingsPageOpenerContext
      value={settings ? async (section) => void happened.push(['settings', section]) : null}
    >
      <TerminalLaunchProvider
        value={
          terminal
            ? {
                installedClis: { codex: true, cursor: false },
                launchInTerminal: (sent, cli) => happened.push(['terminal', cli, sent]),
              }
            : null
        }
      >
        {menu === 'file row' ? (
          <DropdownMenu>
            <DropdownMenuTrigger>Files</DropdownMenuTrigger>
            <DropdownMenuContent>
              <OpenInAgentContextSubmenu
                {...submenu}
                onBeforeLaunch={() => happened.push('menu closed')}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <ContextMenu>
            <ContextMenuTrigger>Files</ContextMenuTrigger>
            <ContextMenuContent>
              <OpenInAgentEmptySpaceSubmenu {...submenu} />
            </ContextMenuContent>
          </ContextMenu>
        )}
      </TerminalLaunchProvider>
    </SettingsPageOpenerContext>,
  );
  return { happened, unmount, open: () => openMenu(menu === 'file row' ? 'left' : 'right') };
}

const openWithAi = page.getByRole('menuitem', { name: 'Open with AI', exact: true });

async function openMenu(button: 'left' | 'right') {
  await page.getByText('Files').click({ button });
  await expect.element(openWithAi).toBeVisible();
  openWithAi.element().focus();
  await userEvent.keyboard('{ArrowRight}');
  const submenu = page.getByRole('menu', { name: 'Open with AI' });
  await expect.element(submenu).toBeVisible();
  return submenu;
}

describe('Open with AI', () => {
  test.each([
    ['Ask Claude Agent', ['chat', { source: CLAUDE.source, id: CLAUDE.id }, 'docs/guide.md']],
    ['Codex CLI', ['terminal', 'codex', PAGE]],
    ['Open with AI ChatGPT Desktop', ['app', 'codex', PAGE]],
  ])('on a file, %s closes the menu, then opens that file there', async (name, opened) => {
    registerAgent(CLAUDE);
    const { happened, open } = renderMenu();
    const submenu = await open();

    await submenu.getByRole('menuitem', { name, exact: true }).click();

    expect(happened).toEqual(['menu closed', opened]);
  });

  test('lists chats, then terminals, then the apps found on this computer, then Configure agents', async () => {
    registerAgent(CLAUDE);
    const { happened, open } = renderMenu({ menu: 'empty space' });
    const submenu = await open();

    const names = submenu
      .getByRole('menuitem')
      .elements()
      .map((item) => item.getAttribute('aria-label') ?? item.textContent);
    expect(names[0]).toBe('Ask Claude Agent');
    expect(names).toContain('Codex CLI');
    expect(names).not.toContain('Cursor CLI');
    expect(names.slice(-2)).toEqual(['Open with AI ChatGPT Desktop', 'Configure agents']);
    expect(
      submenu
        .getByRole('group')
        .elements()
        .map((group) => group.ariaLabel),
    ).toEqual(['In app', 'Terminal', 'External apps']);

    await submenu.getByRole('menuitem', { name: 'Configure agents' }).click();
    expect(happened).toEqual([['settings', 'agent-connections']]);
  });

  test('every way to open says No workspace and does nothing until the brain’s folder is known', async () => {
    registerAgent(CLAUDE);
    const { happened, open } = renderMenu({ input: null });
    const submenu = await open();

    for (const name of ['Ask Claude Agent', 'Codex CLI', 'Open with AI ChatGPT Desktop']) {
      const row = submenu.getByRole('menuitem', { name: `${name}, No workspace`, exact: true });
      await expect.element(row).toHaveAttribute('aria-disabled', 'true');
      await row.click({ force: true });
    }
    expect(happened).toEqual([]);
  });

  test('with no agent at all it offers Configure agents alone', async () => {
    const { open } = renderMenu({ apps: NO_APPS, terminal: false });
    const submenu = await open();
    expect(
      submenu
        .getByRole('menuitem')
        .elements()
        .map((item) => item.textContent),
    ).toEqual(['Configure agents']);
  });

  test('where agents cannot be configured, it lists what there is without Configure agents, and is absent with nothing to list', async () => {
    const { open, unmount } = renderMenu({ terminal: false, settings: false });
    const submenu = await open();
    expect(
      submenu
        .getByRole('menuitem')
        .elements()
        .map((item) => item.ariaLabel),
    ).toEqual(['Open with AI ChatGPT Desktop']);
    unmount();

    renderMenu({ apps: NO_APPS, terminal: false, settings: false });
    await page.getByText('Files').click();
    await expect.element(page.getByRole('menu')).toBeInTheDocument();
    expect(openWithAi.query()).toBeNull();
  });
});
