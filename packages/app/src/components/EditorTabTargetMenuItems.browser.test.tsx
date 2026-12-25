import type { CloudSyncedItem, OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { EditorTabFileTarget } from './EditorTabTargetMenuItems';
import { pageListDouble } from './page-list-double.test-helper';

const scheduleClipboardWrite = vi.fn(() => Promise.resolve());

vi.doMock('@/components/ui/base-context-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-context-menu')>();
  return {
    ...actual,
    ContextMenuGroup: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuItem: ({
      children,
      disabled,
      onClick,
      ...props
    }: {
      children?: ReactNode;
      disabled?: boolean;
      onClick?: () => void;
      [key: string]: unknown;
    }) => (
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        onClick={() => {
          if (!disabled) onClick?.();
        }}
        {...props}
      >
        {children}
      </button>
    ),
    ContextMenuSeparator: () => <hr />,
    ContextMenuSub: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuSubContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuSubTrigger: ({
      children,
      disabled,
      ...props
    }: {
      children?: ReactNode;
      disabled?: boolean;
      [key: string]: unknown;
    }) => (
      <button type="button" role="menuitem" disabled={disabled} {...props}>
        {children}
      </button>
    ),
  };
});

const LOADED_BRAIN = { contentDir: '/workspace', pathSeparator: '/' };
let currentBrain: typeof LOADED_BRAIN | null = LOADED_BRAIN;

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => currentBrain };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return { ...actual, useHandoffDispatch: () => ({ dispatch: vi.fn() }) };
});

vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return { ...actual, useInstalledAgents: () => ({ states: {} }) };
});

vi.doMock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/handoff/OpenInAgentEmptySpaceSubmenu')>();
  return {
    ...actual,
    OpenInAgentEmptySpaceSubmenu: () => <div data-testid="open-with-ai-submenu" />,
  };
});

vi.doMock('@/lib/share/clipboard-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/share/clipboard-adapter')>();
  return { ...actual, scheduleClipboardWrite };
});

vi.doMock('@/lib/file-menu-target-resolvers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/file-menu-target-resolvers')>();
  return {
    ...actual,
    buildSendToAiInputForActiveTarget: () => null,
    resolveActiveTargetRelativePath: (target: EditorTabFileTarget) =>
      target.kind === 'folder'
        ? target.folderPath
        : ((target as { documentPath?: string }).documentPath ?? ''),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () =>
      pageListDouble({
        pages: new Set([
          'docs/.openknowledge/templates/note.md',
          '.openknowledge/templates/daily.md',
          'docs/note.md',
          'notes/meeting.md',
        ]),
      }),
  };
});

const { EditorTabTargetMenuItems } = await import('./EditorTabTargetMenuItems');
const {
  answerAsAnEmptyCloudBrain,
  answerWithAWebAddress,
  DESKTOP_CLOUD_WEB_ADDRESS,
  installDesktopCloudHost,
} = await import('@/lib/desktop-cloud-host.test-helper');
const { createLocalEndpointStandIn } = await import(
  '@/lib/data/clients/local-endpoint-stand-in.test-helper'
);

function renderMenu(target: EditorTabFileTarget) {
  return renderWithI18n(
    <div role="menu">
      <EditorTabTargetMenuItems target={target} onRename={() => {}} />
    </div>,
  );
}

function docTarget(documentPath: string): EditorTabFileTarget {
  return { kind: 'doc', target: documentPath, documentPath };
}

const OK_GATED_ACTIONS = ['Duplicate', 'Rename', 'Delete'];

afterEach(() => {
  cleanup();
  scheduleClipboardWrite.mockClear();
  currentBrain = LOADED_BRAIN;
});

describe('EditorTabTargetMenuItems — template doc tab', () => {
  test('a template allows copying its relative path but hides file mutations', async () => {
    renderMenu(docTarget('docs/.openknowledge/templates/note.md'));
    for (const label of OK_GATED_ACTIONS) {
      expect(screen.queryByRole('menuitem', { name: label })).toBeNull();
    }
    const relativePath = screen.getByRole('menuitem', { name: 'Relative path' });
    await userEvent.click(relativePath);
    expect(scheduleClipboardWrite).toHaveBeenCalledWith('docs/.openknowledge/templates/note.md');
  });

  test('a brain-root template tab is gated identically', () => {
    renderMenu(docTarget('.openknowledge/templates/daily.md'));
    for (const label of OK_GATED_ACTIONS) {
      expect(screen.queryByRole('menuitem', { name: label })).toBeNull();
    }
    expect(screen.getByRole('menuitem', { name: 'Relative path' })).toBeTruthy();
  });
});

describe('EditorTabTargetMenuItems — ordinary doc control', () => {
  test('a regular document allows file mutations and copying its relative path', async () => {
    renderMenu(docTarget('docs/note.md'));
    for (const label of OK_GATED_ACTIONS) {
      expect(screen.getByRole('menuitem', { name: label })).toBeTruthy();
    }
    await userEvent.click(screen.getByRole('menuitem', { name: 'Relative path' }));
    expect(scheduleClipboardWrite).toHaveBeenCalledWith('docs/note.md');
  });
});

function installDesktopBridge(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      windowKind: 'main',
      shell: { showItemInFolder: vi.fn() },
      config: {},
    },
  });
}

function removeDesktopBridge(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

describe('EditorTabTargetMenuItems — reveal in a window with no local filesystem', () => {
  afterEach(removeDesktopBridge);

  test('a cloud window hides local file actions and copies the relative path', async () => {
    installDesktopBridge();
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByRole('menuitem', { name: /Reveal in Finder/ })).toBeNull();
    expect(screen.queryByTestId('open-with-ai-submenu')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Copy path' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Copy relative path' }));
    expect(scheduleClipboardWrite).toHaveBeenCalledWith('notes/meeting.md');
  });
});

describe('EditorTabTargetMenuItems — reveal in a window showing a brain on this computer', () => {
  beforeEach(() => {
    installDesktopBridge();
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:54321',
      name: 'workspace',
      folder: '/workspace',
    });
  });

  afterEach(() => {
    switchBrainScope({ brainPath: null });
    removeDesktopBridge();
  });

  test('a local window offers Finder, Open with AI and both path formats', async () => {
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByRole('menuitem', { name: /Reveal in Finder/ })).not.toBeNull();
    expect(screen.queryByTestId('open-with-ai-submenu')).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Relative path' })).toBeTruthy();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Full path' }));
    expect(scheduleClipboardWrite).toHaveBeenCalledWith('/workspace/notes/meeting.md');
  });

  test('a local window greys Full path and copies nothing until the workspace loads', () => {
    currentBrain = null;
    renderMenu(docTarget('notes/meeting.md'));
    const fullPath = screen.getByRole('menuitem', { name: 'Full path' }) as HTMLButtonElement;
    expect(fullPath.disabled).toBe(true);
    fireEvent.click(fullPath);
    expect(scheduleClipboardWrite).not.toHaveBeenCalled();
  });
});

describe('EditorTabTargetMenuItems — a browser tab with no desktop bridge', () => {
  const advertiseLocalFs = (localFs: boolean) =>
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs } });

  afterEach(() => {
    __resetServerCapabilitiesStoreForTests();
  });

  test('a server with local files offers Open with AI and Full path', () => {
    advertiseLocalFs(true);
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByTestId('open-with-ai-submenu')).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Full path' })).toBeTruthy();
  });

  test('a server without local files offers only the relative path', () => {
    advertiseLocalFs(false);
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByTestId('open-with-ai-submenu')).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
  });
});

describe('EditorTabTargetMenuItems — a cloud window whose folder sync is on and its sync agent running', () => {
  let host: ReturnType<typeof installDesktopCloudHost> | null = null;

  afterEach(() => {
    host?.uninstall();
    host = null;
  });

  test.for<[EditorTabFileTarget, string]>([
    [docTarget('notes/meeting.md'), '~/notes/meeting.md'],
    [{ kind: 'folder', target: 'my notes', folderPath: 'my notes' }, '~/my%20notes/'],
  ])('Copy link on a tab copies the web address of what it shows: %s', async ([target, path]) => {
    host = installDesktopCloudHost({
      bound: false,
      endpoint: answerWithAWebAddress(answerAsAnEmptyCloudBrain(createLocalEndpointStandIn())),
    });
    renderMenu(target);

    await userEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }));

    await waitFor(() =>
      expect(scheduleClipboardWrite).toHaveBeenCalledExactlyOnceWith(
        `${DESKTOP_CLOUD_WEB_ADDRESS}${path}`,
      ),
    );
  });

  test('a document tab offers Reveal in Finder, by the document name, and still no other local file action', async () => {
    currentBrain = null;
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    renderMenu(docTarget('notes/meeting.md'));

    const reveal = await screen.findByRole('menuitem', { name: 'Reveal in Finder' });
    expect(host.syncedReveals).toEqual([]);
    expect(screen.queryByTestId('open-with-ai-submenu')).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
    await userEvent.click(reveal);

    await waitFor(() =>
      expect(host?.syncedReveals).toEqual([{ kind: 'document', documentPath: 'notes/meeting.md' }]),
    );
  });

  test.for<[string, EditorTabFileTarget, CloudSyncedItem, OkDesktopBridge['platform'], string]>([
    [
      'a folder',
      { kind: 'folder', target: 'notes', folderPath: 'notes' },
      { kind: 'folder', relPath: 'notes' },
      'win32',
      'Reveal in File Explorer',
    ],
    [
      'an asset',
      { kind: 'asset', target: 'img/plan.png', assetPath: 'img/plan.png', mediaKind: 'image' },
      { kind: 'asset', relPath: 'img/plan.png' },
      'linux',
      'Open containing folder',
    ],
  ])(
    '%s tab reveals its synced copy by its cloud path, in the words of the system',
    async ([, target, item, platform, label]) => {
      currentBrain = null;
      host = installDesktopCloudHost({ bound: true, agent: 'running', platform });
      renderMenu(target);

      await userEvent.click(await screen.findByRole('menuitem', { name: label }));

      await waitFor(() => expect(host?.syncedReveals).toEqual([item]));
    },
  );

  test('an open tab menu drops the entry when the sync agent stops or folder sync is turned off', async () => {
    currentBrain = null;
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    renderMenu(docTarget('notes/meeting.md'));
    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();

    act(() => host?.setAgent('could-not-start'));
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull(),
    );
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();

    act(() => host?.setAgent('running'));
    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();

    act(() => host?.setBound(false));
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull(),
    );
    expect(host.syncedReveals).toEqual([]);
  });

  test.for<[string, Parameters<typeof installDesktopCloudHost>[0], 'bind' | 'run']>([
    ['folder sync is off', { bound: false, agent: 'running', platform: 'darwin' }, 'bind'],
    [
      'the sync agent is not running',
      { bound: true, agent: 'could-not-start', platform: 'darwin' },
      'run',
    ],
  ])(
    'while %s the tab offers no Reveal until sync is on and running',
    async ([, options, start]) => {
      currentBrain = null;
      host = installDesktopCloudHost(options);
      renderMenu(docTarget('notes/meeting.md'));
      await act(async () => {});

      expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
      expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull();

      act(() => (start === 'bind' ? host?.setBound(true) : host?.setAgent('running')));
      expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();
    },
  );
});
