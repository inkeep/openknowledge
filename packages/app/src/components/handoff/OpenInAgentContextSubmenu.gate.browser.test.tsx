import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core';
import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/base-context-menu';
import type { ApplyAgentConnectionsResult } from '@/lib/agent-connections';
import { queryClient } from '@/lib/data/query-client';
import { schemeStatesToTargetStates } from '@/lib/handoff/install-detect';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FileTreeRowMenu } from '../file-tree-row-menu';
import { terminalAgentSnapshot } from '../terminal-agent-connections.test-helper';

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return {
    ...actual,
    useTheme: () => ({ resolvedTheme: 'light' }),
  };
});

const openExternal = vi.fn(async () => ({ ok: true as const }));
const dispatchHandoff = vi.fn(async () => ({ ok: true as const }));
vi.doMock('@/lib/handoff/open-external', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/open-external')>();
  return {
    ...actual,
    openExternal,
  };
});
const menuOverrides: { current: Readonly<Record<string, boolean>> } = { current: {} };
vi.doMock('@/lib/acp/enabled-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/enabled-agents')>();
  return {
    ...actual,
    useEnabledOverrides: () => menuOverrides.current,
    getEnabledOverrides: () => menuOverrides.current,
  };
});
vi.doMock('@/lib/handoff/dispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/dispatch')>();
  return {
    ...actual,
    dispatchHandoff,
  };
});
vi.doMock('@/lib/handoff/telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/telemetry')>();
  return {
    ...actual,
    recordHandoff: vi.fn(async () => undefined),
  };
});

const { desktopEnabledKey } = await import('@/lib/acp/enabled-agents');
const { ExternalHandoffGateProvider } = await import('./ExternalHandoffGate');
const { OpenInAgentContextSubmenu } = await import('./OpenInAgentContextSubmenu');
const { OpenInAgentEmptySpaceSubmenu } = await import('./OpenInAgentEmptySpaceSubmenu');
const { useHandoffDispatch } = await import('./useHandoffDispatch');

const input = {
  docContext: { relativePath: 'notes/today.md' },
  docPath: '/project/notes/today.md',
  projectDir: '/project',
};

function states(codexInstalled: boolean | null): Record<HandoffTarget, InstallState> {
  return {
    ...schemeStatesToTargetStates({}),
    'claude-code': { installed: false, lastChecked: 1 },
    codex: { installed: codexInstalled, lastChecked: 1 },
    cursor: { installed: false, lastChecked: 1 },
  };
}

function FileTreeMenu({ codexInstalled }: { codexInstalled: boolean | null }) {
  const [open, setOpen] = useState(true);
  const { dispatch } = useHandoffDispatch();
  const close = () => setOpen(false);
  return (
    <>
      <Button>File row</Button>
      {open ? (
        <FileTreeRowMenu onClose={close}>
          <OpenInAgentContextSubmenu
            input={input}
            installStates={states(codexInstalled)}
            dispatch={dispatch}
            onBeforeLaunch={close}
            restoreFocus={() =>
              screen.getByRole('button', { name: 'File row', hidden: true }).focus()
            }
          />
        </FileTreeRowMenu>
      ) : null}
    </>
  );
}

function EmptySpaceMenu({ codexInstalled }: { codexInstalled: boolean | null }) {
  const { dispatch } = useHandoffDispatch();
  return (
    <ContextMenu>
      <ContextMenuTrigger render={<span />}>Project files</ContextMenuTrigger>
      <ContextMenuContent>
        <OpenInAgentEmptySpaceSubmenu
          input={input}
          installStates={states(codexInstalled)}
          dispatch={dispatch}
        />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function renderFileTreeMenu(
  codexInstalled: boolean | null,
  applyConnections: () => Promise<ApplyAgentConnectionsResult>,
  Menu = FileTreeMenu,
) {
  return renderWithI18n(
    <ExternalHandoffGateProvider applyConnections={applyConnections}>
      <Menu codexInstalled={codexInstalled} />
    </ExternalHandoffGateProvider>,
  );
}

async function selectCodex() {
  await userEvent.hover(await screen.findByRole('menuitem', { name: 'Open with AI' }));
  await userEvent.click(
    await screen.findByRole('menuitem', { name: 'Open with AI ChatGPT Desktop' }),
  );
}

describe('FileTree external handoff', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    menuOverrides.current = {};
    queryClient.clear();
    delete window.okDesktop;
  });

  test.each([
    { menu: 'a file row', Menu: FileTreeMenu, open: async () => {} },
    {
      menu: 'the empty space',
      Menu: EmptySpaceMenu,
      open: () => page.getByText('Project files').click({ button: 'right' }),
    },
  ])(
    'an app picked from the menu of $menu while it is still checked opens once found, after the menu is gone',
    async ({ Menu, open }) => {
      menuOverrides.current = { [desktopEnabledKey('codex')]: true };
      const answer = Promise.withResolvers<{ installed: boolean }>();
      window.okDesktop = {
        platform: 'linux',
        shell: { detectProtocol: () => answer.promise },
      } as unknown as OkDesktopBridge;
      renderFileTreeMenu(
        null,
        async () => ({
          ok: true,
          report: { actions: [], conflicts: [], withheld: [] },
          snapshot: terminalAgentSnapshot(['codex']),
        }),
        Menu,
      );
      await open();

      await selectCodex();
      await expect.poll(() => page.getByRole('menu').query()).toBeNull();
      expect(dispatchHandoff).not.toHaveBeenCalled();
      answer.resolve({ installed: true });

      await expect.poll(() => dispatchHandoff.mock.calls.length).toBe(1);
      expect(openExternal).not.toHaveBeenCalled();
    },
  );

  test('an explicitly enabled app that is absent opens its installer without showing setup', async () => {
    menuOverrides.current = { [desktopEnabledKey('codex')]: true };
    window.okDesktop = {
      platform: 'linux',
      shell: { detectProtocol: async () => ({ installed: false }) },
    } as unknown as OkDesktopBridge;
    const applyConnections = vi.fn(async () => ({
      ok: true,
      report: { actions: [], conflicts: [], withheld: [] },
      snapshot: terminalAgentSnapshot(),
    }));
    renderFileTreeMenu(false, applyConnections);

    await selectCodex();

    await waitFor(() => {
      expect(openExternal).toHaveBeenCalledWith('https://developers.openai.com/codex/app');
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(applyConnections).not.toHaveBeenCalled();
    expect(dispatchHandoff).not.toHaveBeenCalled();
  });

  test('canceling setup after the live submenu closes returns focus to the file row', async () => {
    const applyConnections = vi.fn(async () => ({
      ok: true,
      report: { actions: [], conflicts: [], withheld: [] },
      snapshot: terminalAgentSnapshot(),
    }));
    renderFileTreeMenu(true, applyConnections);

    await selectCodex();
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'File row', hidden: true }),
    );
    expect(dispatchHandoff).not.toHaveBeenCalled();
  });
});
