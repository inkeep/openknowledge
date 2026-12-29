import type {
  OkMenuRendererSnapshot,
  OkMenuUiDispatchRequest,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { installDesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { subscribeSyncedFolderActive, syncedFolderActive } from '@/lib/synced-folder';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import {
  brainWindow,
  type Platform,
  rendererSnapshot,
} from '../../tests/foundation/native-menu-window.test-helper';
import { reduceMotionInThisFile } from '../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { AppMenubar } from './AppMenubar';
import { TextViewer } from './TextViewer';

function installBridge(
  platform: Platform | 'darwin',
  snapshot?: OkMenuRendererSnapshot,
  ptyAvailable = false,
) {
  const dispatch = vi.fn(async (request: OkMenuUiDispatchRequest) =>
    request.kind === 'query' ? snapshot : undefined,
  );
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...window.okDesktop,
      platform,
      windowKind: 'main',
      config: { ptyAvailable },
      terminal: {},
      menu: { dispatch },
    },
  });
  return dispatch;
}

function ReadOnlyText() {
  return (
    <TextViewer
      fileName="events.ics"
      extension="ics"
      loadText={async () => ({ ok: true, text: 'Client lunch' })}
    />
  );
}

function renderMenubar() {
  render(
    <SingleFileModeProvider>
      <AppMenubar />
    </SingleFileModeProvider>,
  );
}

async function openMenu(name: string) {
  const trigger = screen.getByRole('menuitem', { name });
  await userEvent.click(trigger);
  return waitFor(() => {
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    return screen.getByRole('menu', { name });
  });
}

reduceMotionInThisFile();

beforeEach(() => {
  serveLocalBrainBootstrap();
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'okDesktop');
});

test('the web host has no drawn menubar', () => {
  renderMenubar();
  expect(screen.queryByRole('menubar')).toBeNull();
});

test('macOS uses the native menubar instead of drawing one', () => {
  installBridge('darwin');
  renderMenubar();
  expect(screen.queryByRole('menubar')).toBeNull();
});

describe('Edit menu', () => {
  async function chooseEdit(name: RegExp) {
    await userEvent.click(within(await openMenu('Edit')).getByRole('menuitem', { name }));
  }

  function targetsOf(role: string) {
    const targets: (Element | null)[] = [];
    installBridge('linux').mockImplementation(async (request) => {
      if (request.kind === 'role' && request.role === role) targets.push(document.activeElement);
      return undefined;
    });
    return targets;
  }

  test.each([
    ['Cut', 'cut'],
    ['Copy', 'copy'],
    ['Paste', 'paste'],
    ['Select All', 'selectAll'],
    ['Undo', 'undo'],
    ['Redo', 'redo'],
  ])('%s reaches the original field and leaves it ready for typing', async (label, role) => {
    const targets = targetsOf(role);
    render(<input defaultValue="abc" />);
    renderMenubar();
    const field = screen.getByRole('textbox');
    await userEvent.click(field);
    await userEvent.keyboard('{End}{Shift>}{ArrowLeft}{/Shift}');

    await chooseEdit(new RegExp(`^${label}`));

    expect(targets).toEqual([field]);
    await userEvent.keyboard('d');
    expect(field).toHaveValue('abd');
  });

  function renderDrawing() {
    render(
      <section data-excalidraw-doc-editor="">
        <div data-testid="canvas" />
        <input />
      </section>,
    );
    renderMenubar();
  }

  test('Cut leaves a drawing as it is, because Paste and Undo from the menu would not bring a shape back', async () => {
    const targets = targetsOf('cut');
    renderDrawing();
    const canvas = screen.getByTestId('canvas');
    canvas.tabIndex = 0;
    canvas.focus();

    await chooseEdit(/^Cut/);

    expect(targets).toHaveLength(1);
    expect(targets).not.toContain(canvas);
  });

  test('Undo reaches a text field inside a drawing', async () => {
    const targets = targetsOf('undo');
    renderDrawing();
    const field = screen.getByRole('textbox');
    await userEvent.type(field, 'oak');

    await chooseEdit(/^Undo/);

    expect(targets).toEqual([field]);
  });

  test.each([
    ['field', <input key="field" />],
    ['read-only text', <ReadOnlyText key="text" />],
  ])('Select All cannot select the whole window when the %s has gone away', async (_, content) => {
    const dispatch = installBridge('win32');
    const field = render(content);
    renderMenubar();
    await userEvent.click(await screen.findByRole('textbox'));
    const menu = await openMenu('Edit');
    field.unmount();

    await userEvent.click(within(menu).getByRole('menuitem', { name: /^Select All/ }));

    expect(dispatch).not.toHaveBeenCalledWith({ kind: 'role', role: 'selectAll' });
  });

  test.each(['is still there', 'has gone away'])(
    'Copy sends the words selected outside a field when the button that had the keyboard %s',
    async (state) => {
      const dispatch = installBridge('linux');
      const copied: string[] = [];
      dispatch.mockImplementation(async (request) => {
        if (request.kind === 'role' && request.role === 'copy') {
          copied.push(String(window.getSelection()));
        }
        return undefined;
      });
      render(
        <p>
          Fresh <strong>parsley</strong> today
        </p>,
      );
      renderMenubar();
      const button = render(<button type="button">Add to chat</button>);
      screen.getByRole('button', { name: 'Add to chat' }).focus();
      const word = screen.getByText('parsley');
      window.getSelection()?.setBaseAndExtent(word, 0, word, 1);
      const menu = await openMenu('Edit');
      if (state === 'has gone away') button.unmount();

      await userEvent.click(within(menu).getByRole('menuitem', { name: /^Copy/ }));

      expect(copied).toEqual(['parsley']);
    },
  );

  test('Select All outside a field still goes to the window', async () => {
    const dispatch = installBridge('linux');
    render(<button type="button">Action</button>);
    renderMenubar();
    await userEvent.click(screen.getByRole('button', { name: 'Action' }));
    await chooseEdit(/^Select All/);
    expect(dispatch).toHaveBeenCalledWith({ kind: 'role', role: 'selectAll' });
  });

  test('Escape gives typing back to the field after moving between menus', async () => {
    installBridge('win32');
    render(<input />);
    renderMenubar();
    const field = screen.getByRole('textbox');
    await userEvent.click(field);
    await userEvent.tab();
    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() =>
      expect(screen.getByRole('menu', { name: 'File' })).toContainElement(
        document.activeElement as HTMLElement,
      ),
    );
    await userEvent.keyboard('{ArrowRight}');
    await screen.findByRole('menu', { name: 'Edit' });

    await userEvent.keyboard('{Escape}');
    await expect.poll(() => screen.queryByRole('menu')).toBeNull();
    await userEvent.keyboard('x');
    expect(field).toHaveValue('x');
  });

  test('Escape gives the keyboard back to a read-only text', async () => {
    installBridge('win32');
    render(<ReadOnlyText />);
    renderMenubar();
    const text = await screen.findByRole('textbox');
    await userEvent.click(text);
    await openMenu('Edit');

    await userEvent.keyboard('{Escape}');
    await expect.poll(() => screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(text).toHaveFocus());
  });

  test('Escape stays in the menu bar when the keyboard came from a button', async () => {
    installBridge('win32');
    render(<button type="button">Action</button>);
    renderMenubar();
    await commands.parkPointerOutsideViewport();
    screen.getByRole('button', { name: 'Action' }).focus();
    await userEvent.tab();
    await userEvent.keyboard('{ArrowDown}');
    await screen.findByRole('menu', { name: 'File' });

    await userEvent.keyboard('{Escape}');
    await expect.poll(() => screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'File' })).toHaveFocus());
  });

  test.skipIf(isMacOS())(
    'the page handles Select All, Undo and Redo with its own history',
    async () => {
      const dispatch = installBridge('linux');
      renderMenubar();
      const { container } = render(<div />);
      const editor = new Editor({
        element: container,
        extensions: [StarterKit],
        content: '<p>one</p>',
      });
      onTestFinished(() => editor.destroy());
      editor.view.focus();
      editor.commands.insertContent('two ');

      await chooseEdit(/^Undo/);
      expect(editor.getText()).toBe('one');
      await chooseEdit(/^Redo/);
      expect(editor.getText()).toBe('two one');
      await chooseEdit(/^Select All/);
      expect(window.getSelection()?.toString()).toBe('two one');
      expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'role' }));
    },
  );

  test.skipIf(isMacOS())('Select All marks a read-only text and nothing beside it', async () => {
    const dispatch = installBridge('linux');
    render(<p>Beside it</p>);
    renderMenubar();
    render(<ReadOnlyText />);
    await userEvent.click(await screen.findByRole('textbox'));

    await chooseEdit(/^Select All/);

    expect(window.getSelection()?.toString()).toBe('Client lunch');
    expect(dispatch).not.toHaveBeenCalledWith({ kind: 'role', role: 'selectAll' });
  });
});

describe('Help menu', () => {
  test('lists Help and resources in order', async () => {
    installBridge('win32');
    renderMenubar();
    const menu = await openMenu('Help');

    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual([
      'OpenKnowledge on GitHub',
      'Documentation',
      'Join us on Discord',
      'Report a bug…Ctrl+Shift+D',
      'Send feedback…',
      'About OpenKnowledge',
    ]);
  });

  const actions = [
    ['win32', /^Report a bug…/, { kind: 'menu-action', action: 'report-bug' }],
    ['win32', 'Send feedback…', { kind: 'menu-action', action: 'send-feedback' }],
    ['win32', 'Documentation', { kind: 'command', command: 'open-docs' }],
    ['win32', 'Join us on Discord', { kind: 'command', command: 'open-discord' }],
    ['win32', 'About OpenKnowledge', { kind: 'role', role: 'about' }],
    ['linux', 'About', { kind: 'role', role: 'about' }],
  ] as const satisfies readonly (readonly [Platform, string | RegExp, OkMenuUiDispatchRequest])[];

  test.each(actions)(
    'on %s selecting %s dispatches its Help action',
    async (platform, name, request) => {
      const dispatch = installBridge(platform);
      renderMenubar();
      const menu = await openMenu('Help');

      await userEvent.click(within(menu).getByRole('menuitem', { name }));

      expect(dispatch).toHaveBeenCalledWith(request);
    },
  );
});

test('a Cloud-only File menu keeps only Relative path available', async () => {
  const dispatch = installBridge('linux', {
    ...rendererSnapshot(brainWindow('linux')),
    localFs: false,
  });
  renderMenubar();

  const fileMenu = within(await openMenu('File'));
  await fileMenu.findByRole('menuitem', { name: 'Set up OpenKnowledge integrations…' });
  const reveal = fileMenu.getByRole('menuitem', { name: 'Open containing folder' });
  const openWithAi = fileMenu.getByRole('menuitem', { name: 'Open with AI' });
  await userEvent.click(fileMenu.getByRole('menuitem', { name: 'Copy path' }));
  const pathMenu = within(await screen.findByRole('menu', { name: 'Copy path' }));
  const full = pathMenu.getByRole('menuitem', { name: 'Full path' });
  const relative = pathMenu.getByRole('menuitem', { name: 'Relative path' });

  expect.soft(reveal).toHaveAttribute('aria-disabled', 'true');
  expect.soft(openWithAi).toHaveAttribute('aria-disabled', 'true');
  expect.soft(full).toHaveAttribute('aria-disabled', 'true');
  expect(relative).not.toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(relative);
  expect(dispatch).toHaveBeenCalledWith({ kind: 'menu-action', action: 'copy-relative-path' });
});

test('a Cloud File menu gains Reveal when its folder starts syncing', async () => {
  const host = installDesktopCloudHost({ bound: false, platform: 'linux', agent: 'running' });
  onTestFinished(host.uninstall);
  onTestFinished(subscribeSyncedFolderActive(() => {}));
  const dispatch = installBridge('linux', {
    ...rendererSnapshot(brainWindow('linux')),
    localFs: false,
  });
  renderMenubar();

  const fileMenu = within(await openMenu('File'));
  await fileMenu.findByRole('menuitem', { name: 'Set up OpenKnowledge integrations…' });
  const reveal = fileMenu.getByRole('menuitem', { name: 'Open containing folder' });
  expect.soft(reveal).toHaveAttribute('aria-disabled', 'true');

  await act(() => host.setBound(true));
  await expect.poll(syncedFolderActive).toBe(true);
  expect(reveal).not.toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(reveal);
  expect(dispatch).toHaveBeenCalledWith({ kind: 'menu-action', action: 'reveal-in-finder' });
});

describe('File menu duplication', () => {
  afterEach(() => {
    __resetFileOpsCapabilityStoreForTests();
  });

  test('offers Duplicate for a document on a server that can duplicate documents only', async () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, assetDuplicate: false });
    installBridge('linux', rendererSnapshot(brainWindow('linux')));
    renderMenubar();
    const menu = within(await openMenu('File'));
    await expect
      .poll(() => menu.getByRole('menuitem', { name: 'Rename' }).getAttribute('aria-disabled'))
      .not.toBe('true');

    const duplicate = menu.getByRole('menuitem', { name: 'Duplicate Ctrl+D' });
    expect(duplicate).not.toHaveAttribute('aria-disabled', 'true');
    expect(within(duplicate).queryByText('Unavailable on this server')).toBeNull();
  });

  test.each([
    [
      'a document',
      { kind: 'doc', identifier: storedDocumentPath('notes/today.md') },
      { duplicate: false },
    ],
    ['an asset', { kind: 'asset', identifier: 'images/cover.png' }, { assetDuplicate: false }],
  ] as const)(
    'explains why Duplicate is disabled for %s',
    async (_name, activeTarget, capabilities) => {
      setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, ...capabilities });
      installBridge('linux', rendererSnapshot(brainWindow('linux', { activeTarget })));
      renderMenubar();
      const menu = within(await openMenu('File'));

      const duplicate = await menu.findByRole('menuitem', {
        name: 'Duplicate is unavailable on this server',
      });
      expect(duplicate).toHaveAttribute('aria-disabled', 'true');
      expect(within(duplicate).getByText('Unavailable on this server')).toBeVisible();
    },
  );

  test('dispatches Duplicate for an asset when the server offers it', async () => {
    const snapshot = rendererSnapshot(
      brainWindow('linux', {
        activeTarget: { kind: 'asset', identifier: 'images/cover.png' },
      }),
    );
    const dispatch = installBridge('linux', snapshot);
    renderMenubar();
    const menu = within(await openMenu('File'));
    const openWithAi = menu.getByRole('menuitem', { name: 'Open with AI' });
    await expect.poll(() => openWithAi.getAttribute('aria-disabled')).toBe('true');

    await userEvent.click(menu.getByRole('menuitem', { name: 'Duplicate Ctrl+D' }));

    expect(dispatch).toHaveBeenCalledWith({ kind: 'menu-action', action: 'duplicate' });
  });
});

describe('View menu', () => {
  test('starts with Back and Forward, shows their shortcuts, and sends each action once', async () => {
    const dispatch = installBridge('win32');
    renderMenubar();
    const menu = await openMenu('View');
    const items = within(menu).getAllByRole('menuitem');
    expect(items.slice(0, 2).map((item) => item.textContent)).toEqual([
      'BackAlt+Left',
      'ForwardAlt+Right',
    ]);

    await userEvent.click(within(menu).getByRole('menuitem', { name: /^Back/ }));
    await userEvent.click(
      within(await openMenu('View')).getByRole('menuitem', { name: /^Forward/ }),
    );

    expect(dispatch.mock.calls.filter(([request]) => request.kind !== 'query')).toEqual([
      [{ kind: 'menu-action', action: 'navigate-back' }],
      [{ kind: 'menu-action', action: 'navigate-forward' }],
    ]);
  });

  test('a capable Linux window shows the Terminal shortcut and dispatches the toggle', async () => {
    const snapshot = rendererSnapshot(brainWindow('linux'));
    const dispatch = installBridge('linux', snapshot, true);
    renderMenubar();
    const item = within(await openMenu('View')).getByRole('menuitem', {
      name: 'Show Terminal Ctrl+J',
    });

    await userEvent.click(item);

    expect(dispatch).toHaveBeenCalledWith({ kind: 'menu-action', action: 'toggle-terminal' });
  });

  test('a visible Terminal offers Hide Terminal', async () => {
    const snapshot = rendererSnapshot(brainWindow('linux'));
    installBridge(
      'linux',
      { ...snapshot, viewMenuState: { ...snapshot.viewMenuState, terminalVisible: true } },
      true,
    );
    renderMenubar();
    const menu = within(await openMenu('View'));

    expect(await menu.findByRole('menuitem', { name: 'Hide Terminal Ctrl+J' })).toBeVisible();
  });

  test('a window that cannot run a terminal offers none', async () => {
    installBridge(
      'win32',
      rendererSnapshot(brainWindow('win32', { terminalCapable: false })),
      false,
    );
    renderMenubar();
    const menu = within(await openMenu('View'));
    await menu.findByRole('menuitem', { name: 'Toggle Developer Tools' });

    expect(menu.queryByRole('menuitem', { name: /^(Show|Hide) Terminal/ })).toBeNull();
  });

  test('omits Simulate Offline when the build does not offer it', async () => {
    const { simulatedOffline: _simulatedOffline, ...snapshot } = rendererSnapshot(
      brainWindow('win32'),
    );
    installBridge('win32', snapshot);
    renderMenubar();
    const menu = within(await openMenu('View'));
    await menu.findByRole('menuitem', { name: 'Toggle Developer Tools' });

    expect(menu.queryByRole('menuitemcheckbox', { name: 'Simulate Offline' })).toBeNull();
  });

  test('selecting the checked Simulate Offline item sends its command and closes the menu', async () => {
    const snapshot = rendererSnapshot(brainWindow('linux', { simulatedOffline: true }));
    const dispatch = installBridge('linux', snapshot);
    renderMenubar();
    const menu = await openMenu('View');
    const item = await within(menu).findByRole('menuitemcheckbox', {
      name: 'Simulate Offline',
      checked: true,
    });

    await userEvent.click(item);

    expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'toggle-simulate-offline' });
    await expect.poll(() => screen.queryByRole('menu', { name: 'View' })).toBeNull();
  });
});

describe('drawn menu and window chrome', () => {
  withAppStylesheet();

  test('hides the Help menu during bug-report capture', async () => {
    installBridge('win32');
    renderMenubar();
    const menu = await openMenu('Help');
    expect(menu).toBeVisible();

    const html = document.documentElement;
    onTestFinished(() => html.removeAttribute('data-bug-report-capturing'));
    html.setAttribute('data-bug-report-capturing', '');
    expect(menu).not.toBeVisible();
  });

  test('the window drag strip can receive a click to dismiss the open menu', async () => {
    installBridge('win32');
    const { getByTestId } = render(
      <div className="flex items-center">
        <AppMenubar />
        <div
          data-electron-drag=""
          data-testid="drag-strip"
          className="h-8 flex-1 [-webkit-app-region:drag]"
        />
      </div>,
    );
    const dragStrip = getByTestId('drag-strip');
    expect(getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region')).toBe('drag');

    await openMenu('View');
    expect(getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region')).toBe('no-drag');
    await userEvent.click(dragStrip);

    await expect.poll(() => screen.queryByRole('menu', { name: 'View' })).toBeNull();
    expect(getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region')).toBe('drag');
  });
});

test('arrow keys move through items and across menus, and Escape returns focus', async () => {
  installBridge('win32', rendererSnapshot(brainWindow('win32', { canChangeSpellCheck: false })));
  renderMenubar();
  const menubar = within(screen.getByRole('menubar'));
  const file = menubar.getByRole('menuitem', { name: 'File' });
  const edit = menubar.getByRole('menuitem', { name: 'Edit' });

  await userEvent.tab();
  expect(file).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  const fileMenu = within(await screen.findByRole('menu', { name: 'File' }));
  await expect
    .poll(() => document.activeElement)
    .toBe(fileMenu.getByRole('menuitem', { name: /^New file/ }));
  await userEvent.keyboard('{ArrowDown}');
  expect(fileMenu.getByRole('menuitem', { name: /^New folder/ })).toHaveFocus();

  await userEvent.keyboard('{ArrowRight}');
  const editMenu = await screen.findByRole('menu', { name: 'Edit' });
  await expect.poll(() => document.activeElement?.getAttribute('role')).toBe('menu');
  expect(editMenu).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  expect(within(editMenu).getByRole('menuitem', { name: /^Undo/ })).toHaveFocus();
  await userEvent.keyboard('{Escape}');

  await expect.poll(() => screen.queryByRole('menu')).toBeNull();
  await expect.poll(() => document.activeElement).toBe(edit);
});

test.each([
  { direction: 'right', from: 'File', to: 'Edit', key: '{ArrowRight}' },
  { direction: 'left', from: 'Edit', to: 'File', key: '{ArrowLeft}' },
])(
  'Escape returns focus to $to after switching $direction with overlapping menu exits',
  async ({ direction, from, to, key }) => {
    installBridge('win32', rendererSnapshot(brainWindow('win32', { canChangeSpellCheck: false })));
    renderMenubar();
    const menubar = within(screen.getByRole('menubar'));
    const trigger = menubar.getByRole('menuitem', { name: to });

    const holdExit = (popup: HTMLElement) => {
      popup.style.animation = 'none';
      popup.style.transition = 'none';
      const animation = popup.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 1 });
      animation.pause();
      animation.currentTime = 0;
      onTestFinished(() => animation.cancel());
      return animation;
    };

    await userEvent.tab();
    if (direction === 'left') await userEvent.keyboard('{ArrowRight}');
    expect(menubar.getByRole('menuitem', { name: from })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    const previous = await screen.findByRole('menu', { name: from });
    const firstItem = within(previous).getByRole('menuitem', {
      name: from === 'File' ? /^New file/ : /^Undo/,
    });
    await expect.poll(() => document.activeElement).toBe(firstItem);
    const previousExit = holdExit(previous);

    await userEvent.keyboard(key);
    const current = await screen.findByRole('menu', { name: to });
    await expect.poll(() => document.activeElement).toBe(current);
    await userEvent.keyboard('{ArrowDown}');
    expect(current.contains(document.activeElement)).toBe(true);
    const currentExit = holdExit(current);
    await userEvent.keyboard('{Escape}');

    expect(previous).toBeInTheDocument();
    expect(current).toBeInTheDocument();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        currentExit.finish();
        previousExit.finish();
        resolve();
      });
    });
    await waitFor(() => {
      expect(previous).not.toBeInTheDocument();
      expect(current).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  },
);
