import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { setBrowserBrainEntryAccess, VIEW_ONLY_ACCESS } from '@/lib/brain-capabilities';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { AppMenubar } from './AppMenubar';

const viewMenuSnapshot = {
  localFs: true,
  spellCheckEnabled: true,
  showDevToolsMenu: false,
  canCheckForUpdates: false,
  canReconfigureMcpWiring: false,
  activeTarget: { kind: null },
  viewMenuState: {
    showHiddenFiles: false,
    canExpandAll: true,
    canCollapseAll: true,
    sidebarVisible: true,
    docPanelVisible: true,
    terminalVisible: false,
  },
};

function installBridge(platform: 'win32' | 'linux', windowKind: OkDesktopWindowKind) {
  const dispatch = vi.fn((request: { kind: string }) =>
    Promise.resolve(request.kind === 'query' ? viewMenuSnapshot : undefined),
  );
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform,
      windowKind,
      config: { ptyAvailable: false },
      menu: { dispatch },
    },
  });
  return dispatch;
}

function renderMenubar() {
  return render(
    <SingleFileModeProvider>
      <AppMenubar />
    </SingleFileModeProvider>,
  );
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('the drawn app menu bar by desktop window kind', () => {
  test('a note window draws no app menu', () => {
    installBridge('linux', 'main');
    renderMenubar();
    expect(screen.getByTestId('app-menubar')).not.toBeNull();
    cleanup();

    installBridge('linux', 'note');
    const { container } = renderMenubar();
    expect(container.firstChild).toBeNull();
  });

  test('the lone-file View menu places separators only between nonempty sections', async () => {
    const dispatch = installBridge('win32', 'lone-file');
    dispatch.mockResolvedValue({
      ...viewMenuSnapshot,
      viewMenuState: {
        ...viewMenuSnapshot.viewMenuState,
        docPanelVisible: false,
        canExpandAll: false,
        canCollapseAll: false,
      },
    });
    renderMenubar();
    await userEvent.click(screen.getByRole('menuitem', { name: 'View' }));
    await screen.findByRole('menuitem', { name: /^Show document panel/ });
    const menu = screen.getByRole('menu', { name: 'View' });
    const roles = Array.from(
      menu.querySelectorAll('[role^="menuitem"], [role="separator"]'),
      (entry) => entry.getAttribute('role'),
    );

    expect(roles).toContain('separator');
    expect(roles.at(0)).toMatch(/^menuitem/);
    expect(roles.at(-1)).toMatch(/^menuitem/);
    expect(roles.join(' ')).not.toContain('separator separator');
  });

  test('disables sidebar and tree actions in a lone-file window', async () => {
    installBridge('linux', 'lone-file');
    renderMenubar();
    await userEvent.click(screen.getByRole('menuitem', { name: 'View' }));

    const documentPanel = await screen.findByRole('menuitem', { name: /document panel/ });
    expect(documentPanel).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('menuitemcheckbox', { name: /show hidden files/i })).toBeNull();
    const items = [
      screen.getByRole('menuitem', { name: /sidebar/ }),
      screen.getByRole('menuitem', { name: /expand all/i }),
      screen.getByRole('menuitem', { name: /collapse all/i }),
    ];
    expect(items.map((item) => item.getAttribute('aria-disabled'))).toEqual([
      'true',
      'true',
      'true',
    ]);
  });
});

test('the File menu of a lone-file window keeps Settings and offers no Move to Trash', async () => {
  const dispatch = installBridge('linux', 'lone-file');
  renderMenubar();
  await userEvent.click(screen.getByRole('menuitem', { name: 'File' }));
  const settings = await screen.findByRole('menuitem', { name: /Settings/ });

  expect(screen.queryByRole('menuitem', { name: /Move to/ })).toBeNull();
  await userEvent.click(settings);
  expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'open-settings' });
});

test('the File menu of a brain a person can only view offers New window with its key, and no New file', async () => {
  onTestFinished(() => setBrowserBrainEntryAccess(null));
  setBrowserBrainEntryAccess(VIEW_ONLY_ACCESS);
  const dispatch = installBridge('linux', 'main');
  renderMenubar();
  await userEvent.click(screen.getByRole('menuitem', { name: 'File' }));
  const newWindow = await screen.findByRole('menuitem', { name: /^New window/ });

  expect(screen.queryByRole('menuitem', { name: /^New file/ })).toBeNull();
  expect(newWindow.textContent).toContain('Ctrl+Shift+N');
  await userEvent.click(newWindow);
  expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'new-window' });
});

test('the Edit spelling checkbox shows held Off during an outage and becomes usable on a fresh native signal', async () => {
  const answer = Promise.withResolvers<void>();
  let available = true;
  const subscribed = Promise.withResolvers<() => void>();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: 'win32',
      windowKind: 'main',
      config: { ptyAvailable: false },
      menu: {
        dispatch: async () => {
          await answer.promise;
          return {
            ...viewMenuSnapshot,
            spellCheckEnabled: false,
            canChangeSpellCheck: available,
          };
        },
      },
      spellcheck: {
        onChanged: (listen: () => void) => {
          subscribed.resolve(listen);
          return () => {};
        },
      },
    },
  });
  renderMenubar();
  await userEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
  const notify = await subscribed.promise;
  const check = await screen.findByRole('menuitemcheckbox', {
    name: 'Check spelling while typing',
  });
  expect(check).toHaveAttribute('aria-checked', 'false');
  expect(check).toHaveAttribute('aria-disabled', 'true');
  answer.resolve();
  await expect.poll(() => check.getAttribute('aria-disabled')).not.toBe('true');
  available = false;
  notify();
  await expect.poll(() => check.getAttribute('aria-disabled')).toBe('true');
  expect(check).toHaveAttribute('aria-checked', 'false');
  available = true;
  notify();
  await expect.poll(() => check.getAttribute('aria-disabled')).not.toBe('true');
  expect(check).toHaveAttribute('aria-checked', 'false');
});
