import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import type {
  BrainOpenAnswer,
  DeleteUnavailableBrainAnswer,
} from '@inkeep/openknowledge-core/shell-bridge';
import { notifyManager } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import type { TiptapEditorHTMLElement } from '@tiptap/core';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { localItem } from '@/lib/browser-storage/web-storage';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { bindPageAccount, endPageAccountSession, pageAccountId } from '@/lib/page-account';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { installUpdateNoticesBridge, resetUpdateNoticesForTests } from '@/lib/update-notices-store';
import { sidebarBrainRowLocator } from '../shell-brain-tree.test-helper';
import { setShellSidebarSavedOpen } from '../shell-sidebar-preference';
import { localBrain } from '../this-mac-home.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const BRAIN_ID = DeviceBrainIdSchema.parse('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');

beforeEach(() => {
  startPageSessionAfresh();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

function openSignedOutDesktop(startAddress: string) {
  return openDesktopWindow({
    windowKind: 'main',
    startAddress,
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({
        items: [localBrain(BRAIN_ID, 'Atlas')],
        nextCursor: null,
      }));
    },
  });
}

function openThisMac(account: 'signed in' | 'signed out', startAddress: string) {
  return openDesktopWindow({
    windowKind: 'main',
    startAddress,
    answers: { open: () => new Promise(() => {}) },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => account === 'signed in');
      endpoint.answerLocal('brains.list', () => ({
        items: [localBrain(OTHER_ID, 'Journal'), localBrain(BRAIN_ID, 'Atlas')],
        nextCursor: null,
      }));
      for (const operation of ['me.invitations.list', 'me.joinableWorkspaces.list'] as const)
        endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
    },
    beforeStart: answerBackgroundProcessSettings,
  });
}

function answerBackgroundProcessSettings() {
  const host = window.okDesktop?.cloud?.backgroundHost;
  if (!host) throw new Error('Desktop test requires a background host');
  Object.assign(host, { addresses: async () => null });
}

function thisMacSidebar() {
  const sidebar = page.getByRole('navigation', { name: 'Workspace' });
  return {
    switcher: sidebar.getByRole('button', { name: /^This Mac\b/ }),
    home: sidebar.getByRole('link', { name: 'Home', exact: true }),
    settings: sidebar.getByRole('link', { name: 'Settings', exact: true }),
    brains: sidebar.getByText('Brains', { exact: true }),
  };
}

function focusedFiles() {
  return [...document.querySelectorAll('file-tree-container')].map((tree) =>
    tree.shadowRoot?.activeElement?.getAttribute('data-item-path'),
  );
}

function inReadingOrder(...elements: Element[]): boolean {
  return elements.every((element, index) => {
    const next = elements[index + 1];
    return (
      next === undefined ||
      (element.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  });
}

test.each(['signed in', 'signed out'] as const)(
  '%s, Home search opens the matching brain on this computer',
  async (account) => {
    const opened = await openThisMac(account, '/this-device/');
    await opened.shownAt('/this-device/');
    await expect.element(sidebarBrainRowLocator('Atlas')).toBeVisible();
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    const dialog = page.getByRole('dialog', { name: 'Search', exact: true });
    const input = dialog.getByRole('combobox');
    await expect.element(input).toHaveFocus();
    await input.fill('Atlas');
    const options = dialog.getByRole('group', { name: 'Open brain' }).getByRole('option');
    await expect.element(options).toHaveAccessibleName('Atlas This Mac');
    expect(options.elements()).toHaveLength(1);
    await expect.element(input).toHaveAttribute('placeholder', 'Search brains or settings');
    await userEvent.keyboard('{Enter}');

    await opened.shownAt(`/this-device/${BRAIN_ID}/`);
    await expect
      .poll(() => opened.bridge.requests.open.map(({ brainId }) => brainId))
      .toEqual([BRAIN_ID]);
  },
);

test('Home search finds brains by their saved names, tells those of one name apart, and Enter opens one with its files in focus', async () => {
  const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(brain);
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/this-device/',
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brain);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          localBrain('0b9d7c52-6e1f-4a38-9c24-7d5e8f1a2b30', 'Atlas Notes', {
            lastOpenedAt: '2026-12-01T09:00:00.000Z',
          }),
          localBrain('3f8a1d64-2c7b-4e95-8b10-9a6c5d4e3f21', 'Research/Notes'),
          localBrain(OTHER_ID, 'Atlas', { folder: '/Users/ana/home/Atlas' }),
          localBrain(BRAIN_ID, 'Atlas', { folder: '/Users/ana/work/Atlas' }),
        ],
        nextCursor: null,
      }));
    },
  });
  await opened.shownAt('/this-device/');
  await expect.element(sidebarBrainRowLocator('Atlas (work)')).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  const dialog = page.getByRole('dialog', { name: 'Search', exact: true });
  const input = dialog.getByRole('combobox');
  const options = dialog.getByRole('group', { name: 'Open brain' }).getByRole('option');
  const found = () => options.elements().map((option) => option.textContent);
  await input.fill('Research/Notes');
  await expect.poll(found).toEqual(['Research∕NotesThis Mac']);
  await input.fill('Atlas work');
  await expect.poll(found).toEqual(['Atlas (work)This Mac']);
  await input.fill('Atlas');
  await expect
    .poll(found)
    .toEqual(['Atlas (home)This Mac', 'Atlas (work)This Mac', 'Atlas NotesThis Mac']);
  await userEvent.keyboard('{ArrowDown}{Enter}');

  await opened.shownAt(`/this-device/${BRAIN_ID}/`);
  await expect.poll(focusedFiles).toContain('note.md');
});

test('Home search puts focus in the files of a brain that opens after its first import', async () => {
  const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(brain);
  const answer = Promise.withResolvers<BrainOpenAnswer>();
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/this-device/',
    answers: { open: () => answer.promise },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brain);
      endpoint.answerLocal('brains.list', () => ({
        items: [localBrain(BRAIN_ID, 'Atlas')],
        nextCursor: null,
      }));
    },
  });
  await opened.shownAt('/this-device/');
  await expect.element(sidebarBrainRowLocator('Atlas')).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  const dialog = page.getByRole('dialog', { name: 'Search', exact: true });
  await dialog.getByRole('combobox').fill('Atlas');
  await expect
    .element(dialog.getByRole('group', { name: 'Open brain' }).getByRole('option'))
    .toHaveAccessibleName('Atlas This Mac');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => opened.bridge.requests.open).toHaveLength(1);
  const [request] = opened.bridge.requests.open;
  if (request === undefined) throw new Error('The brain was not opened');
  opened.bridge.sendOpenEvent({
    kind: 'progress',
    waiterId: request.waiterId,
    progress: { phase: 'importing', done: 3, total: 10 },
  });
  await expect.element(page.getByRole('heading', { name: 'Setting up Atlas' })).toBeVisible();
  await expect
    .element(page.getByRole('status').filter({ hasText: 'Opening Atlas' }))
    .not.toBeInTheDocument();
  answer.resolve({ kind: 'ready', origin: BRAIN_SERVER });

  await expect.poll(focusedFiles).toContain('note.md');
  await expect
    .element(page.getByRole('status').filter({ hasText: 'Opened Atlas' }))
    .toBeInTheDocument();
});

test.each(['signed in', 'signed out'] as const)(
  "%s, This Mac's Home sidebar lists Home then Settings between the switcher and the brains",
  async (account) => {
    const opened = await openThisMac(account, '/this-device/');
    await opened.shownAt('/this-device/');
    const { switcher, home, settings, brains } = thisMacSidebar();

    await expect.element(home).toBeVisible();
    await expect.element(settings).toBeVisible();
    await expect
      .poll(() =>
        inReadingOrder(switcher.element(), home.element(), settings.element(), brains.element()),
      )
      .toBe(true);
  },
);

test.each(['signed in', 'signed out'] as const)(
  "%s, a brain's page keeps Home then Settings under the switcher in This Mac's sidebar",
  async (account) => {
    const address = `/this-device/${BRAIN_ID}/`;
    const opened = await openThisMac(account, address);
    await opened.shownAt(address);
    const { switcher, home, settings } = thisMacSidebar();

    await expect.element(home).toBeVisible();
    await expect.element(settings).toBeVisible();
    await expect
      .poll(() => inReadingOrder(switcher.element(), home.element(), settings.element()))
      .toBe(true);
  },
);

test.each(['signed in', 'signed out'] as const)(
  "%s, Home takes the window from a brain to This Mac's Home and is marked current only there",
  async (account) => {
    const address = `/this-device/${BRAIN_ID}/`;
    const opened = await openThisMac(account, address);
    await opened.shownAt(address);
    const { home } = thisMacSidebar();
    await expect.element(home).toBeVisible();
    await expect.element(home).not.toHaveAttribute('aria-current');

    await userEvent.click(home);

    await opened.shownAt('/this-device/');
    await expect.element(home).toHaveAttribute('aria-current', 'page');
  },
);

test('the signed-out Home sidebar places Settings above Brains', async () => {
  const opened = await openSignedOutDesktop('/this-device/');
  await opened.shownAt('/this-device/');
  const sidebar = within(await screen.findByRole('navigation', { name: 'Workspace' }));
  const brains = await sidebar.findByText('Brains', { exact: true });
  const settings = await sidebar.findByRole('link', { name: 'Settings' });

  expect(brains).toBeVisible();
  expect(settings).toBeVisible();
  expect(settings.getBoundingClientRect().bottom).toBeLessThan(brains.getBoundingClientRect().top);
});

test.each(['signed in', 'signed out'] as const)(
  "%s, Settings in This Mac's sidebar opens this computer's first settings page and marks it current",
  async (account) => {
    const opened = await openThisMac(account, '/this-device/');
    await opened.shownAt('/this-device/');

    await userEvent.click(thisMacSidebar().settings);

    await opened.shownAt('/~/account/agent-connections');
    await expect
      .element(page.getByRole('heading', { name: 'Agent connections', level: 1 }))
      .toBeVisible();
    const agentConnections = page
      .getByRole('navigation', { name: 'Workspace' })
      .getByRole('link', { name: 'Agent connections' });
    await expect.element(agentConnections).toBeVisible();
    await expect.element(agentConnections).toHaveAttribute('aria-current', 'page');
  },
);

test.each(['/this-device/', '/~/account/background-process'])(
  '%s meets the docked sidebar and has equal outer margins when the sidebar becomes a drawer',
  async (address) => {
    const opened = await openThisMac('signed out', address);
    await opened.shownAt(address);
    const card = await screen.findByRole('main');
    const sidebar = screen.getByRole('navigation', { name: 'Workspace' });
    const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
    const initiallyOpen = toggle.element().getAttribute('aria-expanded') === 'true';
    onTestFinished(() => setShellSidebarSavedOpen(initiallyOpen));
    act(() => setShellSidebarSavedOpen(true));
    const expectDocked = (width: number) =>
      expect
        .poll(() => {
          const dock = sidebar.getBoundingClientRect();
          return [dock.width, card.getBoundingClientRect().left - dock.right];
        })
        .toEqual([width, 0]);
    await expectDocked(240);
    await toggle.click();
    await expectDocked(48);

    await page.viewport(390, 800);
    await expect
      .poll(() => {
        const { left, right } = card.getBoundingClientRect();
        return left > 0 && left === innerWidth - right;
      })
      .toBe(true);
  },
);

test('Back to app returns the signed-out window to This Mac Home', async () => {
  const opened = await openSignedOutDesktop('/~/account/appearance');
  await opened.shownAt('/~/account/appearance');
  const sidebar = within(await screen.findByRole('navigation', { name: 'Workspace' }));
  await userEvent.click(await sidebar.findByRole('link', { name: 'Back to app' }));

  const recentBrains = within(await screen.findByRole('region', { name: 'Jump back in' }));
  expect(await recentBrains.findByText('Atlas', { exact: true })).toBeVisible();
});

const SETTINGS_ENTRIES = [
  {
    entry: "This Mac's sidebar row",
    openMenu: () => userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' }),
  },
  {
    entry: "This Mac Home's card",
    openMenu: async () =>
      userEvent.click(await screen.findByRole('button', { name: 'More actions for Atlas' })),
  },
];

test.each(SETTINGS_ENTRIES)(
  "Settings on a brain's menu in $entry takes the desktop window to that brain's settings landing",
  async ({ openMenu }) => {
    const window = await openDesktopWindow({
      windowKind: 'main',
      answers: { open: () => new Promise(() => {}) },
      prepare: (endpoint) => {
        endpoint.answerLocal('account.get', () => ({
          kind: 'signed_out',
          cloudOrigin: DESKTOP_CLOUD_SERVER,
        }));
        endpoint.answerLocal('brains.list', () => ({
          items: [localBrain(BRAIN_ID, 'Atlas')],
          nextCursor: null,
        }));
      },
    });
    await window.shownAt('/this-device/');
    await openMenu();
    const menu = await screen.findByRole('menu');

    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Settings' }));

    await window.shownAt(`/this-device/${BRAIN_ID}/`);
    expect(window.router.state.location.searchStr).toBe('?settings=preferences');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(window.bridge.requests.open.map(({ brainId }) => brainId)).toEqual([BRAIN_ID]);
  },
);

const NAMED_WITHOUT_AN_ACCOUNT = [
  { link: 'home', name: 'This Mac', path: '/this-device/' },
  { link: 'settings', name: 'Agent connections', path: '/~/account/agent-connections' },
] as const;

test.each([
  ...NAMED_WITHOUT_AN_ACCOUNT.map((opening) => ({ ...opening, account: 'signed out' })),
  ...NAMED_WITHOUT_AN_ACCOUNT.map((opening) => ({ ...opening, account: 'session ended' })),
])(
  '$account, a window names $name while saving a local brain',
  async ({ account, link, name, path }) => {
    const brain = { WebSocket: brainDocumentSocket('Working draft') };
    serveBrainToThePage(brain);
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startTarget: {
        kind: 'brain',
        brain: { host: 'device', brainId: BRAIN_ID },
        destination: { kind: 'doc', path: storedDocumentPath('note.md') },
      },
      answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
      prepare: (endpoint) => {
        if (account === 'session ended') {
          bindPageAccount('usr_ada');
          endPageAccountSession();
        }
        signedOutThisComputer(endpoint, brain);
        endpoint.answerLocal('brains.list', () => ({
          items: [localBrain(BRAIN_ID, 'Atlas')],
          nextCursor: null,
        }));
      },
    });
    await expect
      .element(page.getByRole('paragraph').filter({ hasText: 'Working draft' }))
      .toBeVisible();
    expect(pageAccountId()).toBe(account === 'session ended' ? 'usr_ada' : null);
    const saved = Promise.withResolvers<void>();
    onTestFinished(registerBrainSessionRecovery({ save: () => saved.promise, resume: () => {} }));
    onTestFinished(() => saved.resolve());

    await userEvent.click(thisMacSidebar()[link]);

    const status = () => document.querySelector('[data-slot="shell-switch-status"]')?.textContent;
    await expect.poll(status).toBe(`Opening ${name}`);
    const notice = page.getByRole('dialog', { name: `Opening ${name}` });
    await expect.element(notice).toBeInTheDocument();
    saved.resolve();
    await opened.shownAt(path);
    await expect.element(notice).not.toBeInTheDocument();
    expect(status()).toBe('');
  },
);

test.each(['pointer', 'keyboard'])(
  'Settings keeps an unsaved local brain open on %s activation',
  async (activation) => {
    const address = `/this-device/${BRAIN_ID}/`;
    const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
    serveBrainToThePage(brain);
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startAddress: address,
      answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
      prepare: (endpoint) => signedOutThisComputer(endpoint, brain),
    });
    await opened.shownAt(address);
    await expect.poll(() => getBrainScope().brainPath).toBe(address.slice(0, -1));
    const sidebar = within(await screen.findByRole('navigation', { name: 'Workspace' }));
    const settings = await sidebar.findByRole('link', { name: 'Settings' });
    onTestFinished(
      registerBrainSessionRecovery({
        save: vi.fn().mockRejectedValueOnce(new Error('device full')),
        resume: () => {},
      }),
    );

    if (activation === 'keyboard') {
      settings.focus();
      await userEvent.keyboard('{Enter}');
    } else {
      await userEvent.click(settings);
    }

    expect(await screen.findByText(/Your edits could not be saved on this device/)).toBeVisible();
    expect(opened.router.state.location.pathname).toBe(address);
  },
);

const MISSING_FOLDER = '/private/tmp/atlas-gone';

const previewMissing = ({ brainId }: { readonly brainId: typeof BRAIN_ID }) =>
  ({
    kind: 'eligible',
    brainId,
    cause: 'folder-missing',
    name: 'Atlas',
    confirmationValue: 'Atlas',
    lastKnownFolder: MISSING_FOLDER,
  }) as const;

test.each(
  SETTINGS_ENTRIES.flatMap((surface) => [
    {
      ...surface,
      availability: { kind: 'unavailable', reason: 'folder-missing' } as const,
      cause: 'folder-missing' as const,
      notice: /connect the drive first/,
    },
    {
      ...surface,
      availability: { kind: 'setup_incomplete' } as const,
      cause: 'setup-incomplete' as const,
      notice: /The folder and its files stay where they are/,
    },
  ]),
)(
  "Delete brain on a $availability.kind brain's menu in $entry deletes it without leaving the brain listed",
  async ({ openMenu, availability, cause, notice }) => {
    let listed = true;
    const window = await openDesktopWindow({
      windowKind: 'main',
      answers: {
        open: () => ({
          kind: 'failed',
          failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
        }),
        checkBrainDeletion: (request) => ({ ...previewMissing(request), cause }),
        deleteUnavailableBrain: () => {
          listed = false;
          return { kind: 'deleted' };
        },
      },
      prepare: (endpoint) => {
        endpoint.answerLocal('account.get', () => ({
          kind: 'signed_out',
          cloudOrigin: DESKTOP_CLOUD_SERVER,
        }));
        endpoint.answerLocal('brains.list', () => ({
          items: listed
            ? [
                localBrain(BRAIN_ID, 'Atlas', {
                  folder: MISSING_FOLDER,
                  availability,
                }),
              ]
            : [],
          nextCursor: null,
        }));
      },
    });
    await window.shownAt('/this-device/');
    const card = page.getByRole('link', { name: 'Atlas', exact: true });
    await expect.element(card).toBeVisible();
    await expect.element(sidebarBrainRowLocator('Atlas')).toBeVisible();
    await openMenu();
    const menu = await screen.findByRole('menu');

    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));

    const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
    await expect.element(dialog.getByText(notice)).toBeVisible();
    await expect.element(dialog.getByRole('checkbox')).not.toBeInTheDocument();
    await window.shownAt('/this-device/');
    expect(window.bridge.requests.open).toEqual([]);
    await expect.poll(() => window.router.state.location.hash).toBe('');
    await dialog.getByRole('textbox').fill('Atlas');
    await dialog.getByRole('button', { name: 'Delete brain' }).click();

    await window.shownAt('/this-device/');
    await expect.element(page.getByText('Atlas deleted')).toBeVisible();
    expect(window.bridge.requests.checkBrainDeletion).toEqual([
      { brainId: BRAIN_ID, hintCause: cause },
    ]);
    expect(window.bridge.requests.deleteUnavailableBrain).toEqual([
      { brainId: BRAIN_ID, expectedCause: cause },
    ]);
    await expect.element(card).not.toBeInTheDocument();
    await expect.element(sidebarBrainRowLocator('Atlas')).not.toBeInTheDocument();
  },
);

test('Delete brain on the sidebar row of the missing-folder brain the window already shows opens its confirmation', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startAddress: `/this-device/${BRAIN_ID}/`,
    answers: {
      checkBrainDeletion: previewMissing,
      open: () => ({
        kind: 'failed',
        failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
      }),
    },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({
        items: [
          localBrain(BRAIN_ID, 'Atlas', {
            folder: MISSING_FOLDER,
            availability: { kind: 'unavailable', reason: 'folder-missing' },
          }),
        ],
        nextCursor: null,
      }));
    },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  expect(await screen.findByRole('button', { name: 'Delete brain' })).toBeVisible();
  const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
  if (toggle.element().getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle);

  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  const menu = await screen.findByRole('menu');
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));

  const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
  await expect.element(dialog.getByText(/connect the drive first/)).toBeVisible();
  await expect.element(dialog.getByText('Last known folder')).toBeVisible();
  await expect
    .element(dialog)
    .toHaveAccessibleDescription(/permanently deletes.*Existing backups are kept/);
  await expect.poll(() => window.router.state.location.hash).toBe('');
});

function missingAtlasList(endpoint: LocalEndpointStandIn) {
  endpoint.answerLocal('brains.list', () => ({
    items: [
      localBrain(BRAIN_ID, 'Atlas', {
        folder: MISSING_FOLDER,
        availability: { kind: 'unavailable', reason: 'folder-missing' },
      }),
    ],
    nextCursor: null,
  }));
}

test('Cancel restores the invoking sidebar row in its shadow root without opening the missing brain', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: {
      checkBrainDeletion: previewMissing,
      open: () => ({
        kind: 'failed',
        failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
      }),
    },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      missingAtlasList(endpoint);
    },
  });
  await window.shownAt('/this-device/');
  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  const menu = await screen.findByRole('menu');
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));
  const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
  await expect.element(dialog).toBeVisible();

  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await expect.element(dialog).not.toBeInTheDocument();
  const row = sidebarBrainRowLocator('Atlas').element();
  await expect
    .poll(() => row.getRootNode() instanceof ShadowRoot && row.matches(':focus'))
    .toBe(true);
  expect(window.bridge.requests.open).toEqual([]);
  expect(window.bridge.requests.deleteOpenBrain).toEqual([]);
});

test('Delete brain on a recovered brain offers Open without leaving Home or asking for confirmation', async () => {
  const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(brain);
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: {
      checkBrainDeletion: () => ({ kind: 'recovered' }),
      open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
    },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brain);
      missingAtlasList(endpoint);
    },
  });
  await window.shownAt('/this-device/');
  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  const menu = await screen.findByRole('menu');

  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));

  await expect.element(page.getByText('This brain is available again')).toBeVisible();
  expect(window.bridge.requests.open).toEqual([]);
  await window.shownAt('/this-device/');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  await expect.poll(() => getBrainScope().brainPath).toBe(`/this-device/${BRAIN_ID}`);
  await expect.poll(() => window.router.state.location.hash).toBe('');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(window.bridge.requests.deleteOpenBrain).toEqual([]);
});

test('deleting a brain whose folder is gone says where its pages were saved, though the receipt comes before the answer', async () => {
  const saved = '/Users/ada/.openknowledge/edit-backups/deleted-brains/Atlas 2027-01-01';
  const answer = Promise.withResolvers<DeleteUnavailableBrainAnswer>();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    answers: {
      checkBrainDeletion: previewMissing,
      deleteUnavailableBrain: () => answer.promise,
    },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      missingAtlasList(endpoint);
    },
  });
  await desktop.shownAt('/this-device/');
  await page.getByRole('button', { name: 'More actions for Atlas' }).click();
  await page.getByRole('menuitem', { name: 'Delete brain' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
  await dialog.getByRole('textbox').fill('Atlas');
  await dialog.getByRole('button', { name: 'Delete brain' }).click();
  await expect.element(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  expect(desktop.bridge.requests.deleteUnavailableBrain).toHaveLength(1);

  desktop.bridge.sendDeleted({ kind: 'brain-deleted', brainId: BRAIN_ID, requestId: 'atlas' });
  answer.resolve({
    kind: 'deleted',
    savedPages: { folder: saved, count: 1 },
    uncheckedPages: true,
  });

  await expect
    .element(
      page.getByText(
        `The latest changes to 1 page weren't in the folder, so that page was saved to ${saved}. OpenKnowledge couldn't check all pages, so the folder may be missing some changes.`,
      ),
    )
    .toBeVisible();
});

test('the notice about brains whose temporary folder is gone says where their pages were saved, and a later one leaves it there', async () => {
  const saved = '/Users/ada/.openknowledge/edit-backups/deleted-brains';
  const thisComputer = Promise.withResolvers<LocalEndpointStandIn>();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      thisComputer.resolve(endpoint);
    },
  });
  await desktop.shownAt('/this-device/');

  const endpoint = await thisComputer.promise;
  endpoint.sendNotice({
    type: 'temporary-brains-removed',
    count: 2,
    savedPages: { folder: saved, count: 3 },
  });

  await expect
    .element(page.getByText('Removed 2 brains whose temporary folders no longer exist.'))
    .toBeVisible();
  const whereTheyAre = page.getByText(
    `The latest changes to 3 pages weren't in the folder, so those pages were saved to ${saved}.`,
  );
  await expect.element(whereTheyAre).toBeVisible();

  endpoint.sendNotice({ type: 'temporary-brains-removed', count: 1 });
  await expect
    .element(page.getByText('Removed 1 brain whose temporary folder no longer exists.'))
    .toBeVisible();
  await expect.element(whereTheyAre).toBeVisible();
});

const OTHER_ID = '1810321c-f60a-4a58-8637-fa2b6e52e105';
const NAMED_ID = '0b7d4c52-8f1e-4d0a-9c63-5a2e7f9b1c84';

test('deleting an inactive newer-version row preserves the other editor and focuses a surviving row', async () => {
  const cause = 'newer-version';
  const current = { host: 'device', brainId: DeviceBrainIdSchema.parse(OTHER_ID) } as const;
  const target = { host: 'device', brainId: DeviceBrainIdSchema.parse(BRAIN_ID) } as const;
  const brain = { WebSocket: brainDocumentSocket('Working draft') };
  serveBrainToThePage(brain);
  let listed = true;
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: current,
      destination: { kind: 'doc', path: storedDocumentPath('note.md') },
    },
    answers: {
      open: () => ({ kind: 'ready', origin: BRAIN_SERVER }),
      recentBrains: () => [],
      checkBrainDeletion: (request) => ({ ...previewMissing(request), cause }),
      deleteUnavailableBrain: () => {
        listed = false;
        return { kind: 'deleted' };
      },
    },
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          ...(listed
            ? [
                localBrain(BRAIN_ID, 'Atlas', {
                  folder: MISSING_FOLDER,
                  availability: { kind: 'unavailable', reason: cause },
                }),
              ]
            : []),
          localBrain(OTHER_ID, 'Journal'),
        ],
        nextCursor: null,
      }));
    },
  });
  await desktop.shownAt(`/this-device/${OTHER_ID}/`);
  const note = page.getByRole('main').getByRole('paragraph').filter({ hasText: 'Working draft' });
  await expect.element(note).toBeVisible();
  await note.click();
  await userEvent.keyboard('{End} in progress');
  await expect.element(note).toHaveTextContent('Working draft in progress');
  const editor = note.element();
  const mounted = editor.closest<TiptapEditorHTMLElement>('.ProseMirror')?.editor;
  const scroll = editor.closest<HTMLElement>('[data-testid="editor-scroll-container"]');
  if (!mounted || !scroll) throw new Error('Expected an editable note in a scrolling pane');
  act(() => {
    mounted.commands.insertContentAt(
      mounted.state.doc.content.size,
      Array.from({ length: 70 }, () => ({
        type: 'paragraph',
        content: [{ type: 'text', text: 'More notes' }],
      })),
    );
    mounted.commands.setTextSelection({ from: 4, to: 9 });
  });
  await expect.poll(() => scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  const href = location.href;
  const save = vi.fn(async () => {
    throw new Error('Should not switch brains');
  });
  onTestFinished(registerBrainSessionRecovery({ save, resume: () => {} }));
  const cache = localItem('omnibar-recents-v1', { per: 'brain', brain: target });
  const other = localItem('omnibar-recents-v1', { per: 'brain', brain: current });
  const draft = localItem('ask-ai-draft-v2', { per: 'brain', brain: target });
  if (!cache || !other || !draft) throw new Error('Expected scoped items');
  onTestFinished(() => {
    cache.remove();
    other.remove();
    draft.remove();
  });
  for (const item of [cache, other, draft]) item.write('saved');
  const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
  if (toggle.element().getAttribute('aria-expanded') !== 'true') await toggle.click();
  await userEvent.hover(sidebarBrainRowLocator('Atlas'));
  scroll.scrollTop = 155;
  const before = scroll.scrollTop;
  expect(before).toBeGreaterThan(0);
  const caret = mounted.state.selection.toJSON();
  expect(caret).toMatchObject({ anchor: 4, head: 9 });
  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  const menu = await screen.findByRole('menu');
  expect(scroll.scrollTop).toBe(before);
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(['Copy path', 'Delete brain']);
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));
  const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
  await expect.element(dialog.getByText('Last known folder')).toBeVisible();
  await expect.element(dialog.getByText(MISSING_FOLDER)).toBeVisible();
  await expect.element(dialog).toHaveAccessibleDescription(/Existing backups are kept/);
  await expect.element(dialog.getByRole('checkbox')).not.toBeInTheDocument();
  expect(scroll.scrollTop).toBe(before);
  await dialog.getByRole('textbox').fill('Atlas');
  await dialog.getByRole('button', { name: 'Delete brain' }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(sidebarBrainRowLocator('Atlas')).not.toBeInTheDocument();
  await expect.poll(() => sidebarBrainRowLocator('Journal').element().matches(':focus')).toBe(true);
  expect(location.href).toBe(href);
  expect(note.element()).toBe(editor);
  expect(note.element().textContent).toContain('Working draft in progress');
  expect(scroll.scrollTop).toBe(before);
  expect(mounted.state.selection.toJSON()).toEqual(caret);
  expect(save).not.toHaveBeenCalled();
  expect(desktop.bridge.requests.open.map(({ brainId }) => brainId)).toEqual([OTHER_ID]);
  expect(desktop.bridge.requests.deleteUnavailableBrain).toEqual([
    { brainId: BRAIN_ID, expectedCause: cause },
  ]);
  expect(cache.read()).toBeNull();
  expect(other.read()).toBe('saved');
  expect(draft.read()).toBe('saved');
});

test.each(['More', 'context'])(
  'Home card %s restores its invoker and retains confirmation across a window scope reset and retry',
  async (surface) => {
    let listed = true;
    let attempts = 0;
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      answers: {
        checkBrainDeletion: (request) => ({ ...previewMissing(request), cause: 'damaged' }),
        deleteUnavailableBrain: () => {
          attempts++;
          if (attempts < 3)
            return { kind: 'refused', refusal: { reason: attempts === 1 ? 'busy' : 'unanswered' } };
          listed = false;
          return { kind: 'deleted' };
        },
      },
      prepare(endpoint) {
        signedOutThisComputer(endpoint);
        endpoint.answerLocal('brains.list', () => ({
          items: [
            localBrain(OTHER_ID, 'Almanac'),
            ...(listed
              ? [
                  localBrain(BRAIN_ID, 'Atlas', {
                    availability: { kind: 'unavailable', reason: 'damaged' },
                  }),
                ]
              : []),
          ],
          nextCursor: null,
        }));
      },
    });
    await desktop.shownAt('/this-device/');
    const card = page.getByRole('link', { name: 'Atlas', exact: true });
    const more = page.getByRole('button', { name: 'More actions for Atlas' });
    const choose = async () => {
      if (surface === 'More') await more.click();
      else await userEvent.click(card, { button: 'right' });
      await page.getByRole('menuitem', { name: 'Delete brain' }).click();
    };
    const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
    await choose();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect.element(surface === 'More' ? more : card).toHaveFocus();
    await choose();
    const input = dialog.getByRole('textbox');
    await input.fill('Atlas');
    act(() => switchBrainScope(getBrainScope()));
    const confirm = dialog.getByRole('button', { name: 'Delete brain' });
    for (const message of [/busy with other work/, /Couldn't check this brain/]) {
      await confirm.click();
      await expect.element(dialog.getByText(message)).toBeVisible();
      await expect.element(input).toHaveValue('Atlas');
    }
    await confirm.click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(page.getByRole('link', { name: 'Almanac' })).toHaveFocus();
    expect(desktop.bridge.requests.open).toEqual([]);
    expect(desktop.bridge.requests.deleteUnavailableBrain).toHaveLength(3);
  },
);

test.each([
  ['damaged', 'vendor', 'available'],
  ['newer-version', 'vendor', 'available'],
  ['newer-version', 'vendor', 'unavailable'],
  ['newer-version', 'self-managed', 'available'],
] as const)(
  'the %s failure page on %s with checks %s identifies the brain and offers only working actions',
  async (cause, build, updateChecks) => {
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      startAddress: `/this-device/${BRAIN_ID}/`,
      beforeStart: () => {
        Object.defineProperty(window.okDesktop?.config, 'updateEligibility', { value: build });
      },
      answers: {
        stateQuery: () => ({
          schemaIncompatibility: null,
          about: {
            productName: 'OpenKnowledge',
            version: '1.0.0',
            releasesUrl: 'https://example.test/releases',
            releaseNotesUrl: 'https://example.test/notes',
            updateChecks,
            syncPausedForUpdate: [],
          },
        }),
        checkNow: () => {},
        open: () => ({
          kind: 'failed',
          failure: { kind: 'cannot-open', unopenableCause: cause, message: 'Internal details' },
        }),
        checkBrainDeletion: (req) => ({ ...previewMissing(req), cause }),
        deleteUnavailableBrain: () => ({ kind: 'deleted' }),
      },
      prepare(endpoint) {
        signedOutThisComputer(endpoint);
        endpoint.answerLocal('brains.list', () => ({
          items: [
            localBrain(BRAIN_ID, 'Atlas', {
              folder: MISSING_FOLDER,
              availability: { kind: 'unavailable', reason: cause },
            }),
          ],
          nextCursor: null,
        }));
      },
    });
    await expect.element(page.getByRole('heading', { name: "Couldn't open Atlas" })).toBeVisible();
    await expect.element(page.getByText(MISSING_FOLDER, { exact: true })).toBeVisible();
    expect(screen.queryByText('Internal details')).toBeNull();
    if (build === 'self-managed')
      expect(screen.getByText(/Rebuild from newer source/)).toBeVisible();
    await expect
      .element(page.getByRole('main').getByRole('button', { name: 'Report a bug' }))
      .toBeVisible();
    const remove = page.getByRole('button', { name: 'Delete brain' });
    await remove.click();
    const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
    await expect
      .element(dialog)
      .toHaveAccessibleDescription(
        /Changes not yet written to its files are saved first if they can be read\. Existing backups are kept/,
      );
    expect(desktop.bridge.requests.checkBrainDeletion).toEqual([
      { brainId: BRAIN_ID, hintCause: cause },
    ]);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect.element(remove).toHaveFocus();
    const check = page.getByRole('button', { name: 'Check for updates' });
    if (cause === 'newer-version' && build === 'vendor' && updateChecks === 'available') {
      await check.click();
      await desktop.shownAt('/~/account/about');
      await expect.poll(() => desktop.bridge.requests.checkNow).toBe(1);
    } else {
      expect(check.query()).toBeNull();
      await remove.click();
      await dialog.getByRole('textbox').fill('Atlas');
      await dialog.getByRole('button', { name: 'Delete brain' }).click();
      await desktop.shownAt('/this-device/');
      await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
    }
  },
);

test('a brain whose name nobody knows has words for its name on the page that opens, in what the window reports as words and not as a name, and as what Delete brain asks for, while recent brains are told only the names that are known', async () => {
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startAddress: `/this-device/${BRAIN_ID}/`,
    answers: {
      open: () => ({
        kind: 'failed',
        failure: { kind: 'cannot-open', unopenableCause: 'damaged', message: 'Internal details' },
      }),
      checkBrainDeletion: (request) => ({
        ...previewMissing(request),
        cause: 'damaged',
        name: BRAIN_ID,
        confirmationValue: BRAIN_ID,
        lastKnownFolder: null,
      }),
      deleteUnavailableBrain: () => ({ kind: 'deleted' }),
    },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          ...[BRAIN_ID, OTHER_ID].sort().map((brainId) =>
            localBrain(brainId, brainId, {
              folder: null,
              availability: { kind: 'unavailable', reason: 'damaged' },
            }),
          ),
          localBrain(NAMED_ID, 'Garden plans'),
        ],
        nextCursor: null,
      }));
    },
  });
  const name = `Brain ${[BRAIN_ID, OTHER_ID].sort().indexOf(BRAIN_ID) + 1} (unnamed)`;
  await expect.element(page.getByRole('heading', { name: `Couldn't open ${name}` })).toBeVisible();
  await expect
    .poll(() => desktop.bridge.requests.reports.at(-1)?.view)
    .toMatchObject({ kind: 'brain', name, unnamed: true });
  await expect
    .poll(() => desktop.bridge.requests.nameRecents.flatMap(({ brains }) => brains))
    .toEqual([{ brain: { host: 'device', brainId: NAMED_ID }, name: 'Garden plans' }]);

  await page.getByRole('button', { name: 'Delete brain' }).click();
  const dialog = page.getByRole('alertdialog', { name: `Delete ${name}?` });
  await dialog.getByRole('textbox').fill(name);
  await dialog.getByRole('button', { name: 'Delete brain' }).click();

  await expect.element(page.getByText(`${name} deleted`)).toBeVisible();
  expect(desktop.bridge.requests.deleteUnavailableBrain).toEqual([
    { brainId: BRAIN_ID, expectedCause: 'damaged' },
  ]);
});

test('a brain on this computer that cannot open offers a downloaded update when the app is too old for the cloud, with no required-update notice', async () => {
  onTestFinished(resetUpdateNoticesForTests);
  onTestFinished(resetAppUpdateRequiredForTests);
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startAddress: `/this-device/${BRAIN_ID}/`,
    answers: {
      open: () => ({
        kind: 'failed',
        failure: { kind: 'cannot-open', unopenableCause: 'newer-version', message: 'Newer' },
      }),
    },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          localBrain(BRAIN_ID, 'Atlas', {
            availability: { kind: 'unavailable', reason: 'newer-version' },
          }),
        ],
        nextCursor: null,
      }));
    },
  });
  await expect.element(page.getByRole('heading', { name: "Couldn't open Atlas" })).toBeVisible();
  installUpdateNoticesBridge();
  act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: '1.3.0' }));
  act(() => desktop.bridge.updateEvents.downloaded({ version: '1.4.0' }));

  await expect
    .element(
      page
        .getByRole('dialog', { name: 'Version 1.4.0 is ready' })
        .getByRole('button', { name: 'Relaunch' }),
    )
    .toBeVisible();
  expect(page.getByTestId('app-update-required-banner').query()).toBeNull();
});

test.each(['busy', 'read-error', 'rejected', 'permission', 'timeout', 'binding', 'copy'] as const)(
  'a %s open failure never offers deletion',
  async (failure) => {
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      startAddress: `/this-device/${BRAIN_ID}/`,
      answers: {
        open: async () => {
          if (failure === 'rejected') throw new Error('Disconnected');
          if (failure === 'busy' || failure === 'read-error')
            return {
              kind: 'failed',
              failure: {
                kind: 'cannot-open',
                message: 'Busy',
                lockRefusal: { reason: failure, lockPath: '/held/server.lock' },
              },
            };
          return {
            kind: 'failed',
            failure: {
              kind: 'cannot-open',
              message: failure,
              ...(failure === 'copy' ? { retryable: false as const } : {}),
            },
          };
        },
      },
      prepare: (endpoint) => signedOutThisComputer(endpoint),
    });
    await expect
      .element(page.getByRole('heading', { name: "Couldn't open this brain" }))
      .toBeVisible();
    expect(screen.queryByRole('button', { name: 'Delete brain' })).toBeNull();
    const retry = page.getByRole('button', { name: 'Try again' });
    if (failure === 'copy' || failure === 'read-error') expect(retry.query()).toBeNull();
    else {
      const before = desktop.bridge.requests.open.length;
      await retry.click();
      await expect.poll(() => desktop.bridge.requests.open.length).toBeGreaterThan(before);
    }
  },
);

test.each(['eligible', 'absent'] as const)(
  'a receipt that arrives before an %s preview leaves the failure page instead of offering deletion again',
  async (preview) => {
    const answer =
      Promise.withResolvers<
        import('@inkeep/openknowledge-core/shell-bridge').CheckBrainDeletionAnswer
      >();
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      startAddress: `/this-device/${BRAIN_ID}/`,
      answers: {
        open: () => ({
          kind: 'failed',
          failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
        }),
        checkBrainDeletion: () => answer.promise,
      },
      prepare(endpoint) {
        signedOutThisComputer(endpoint);
        missingAtlasList(endpoint);
      },
    });
    await page.getByRole('button', { name: 'Delete brain' }).click();
    await expect.poll(() => desktop.bridge.requests.checkBrainDeletion.length).toBe(1);
    desktop.bridge.sendDeleted({ kind: 'brain-deleted', brainId: BRAIN_ID });
    answer.resolve(
      preview === 'eligible' ? previewMissing({ brainId: BRAIN_ID }) : { kind: 'absent' },
    );
    await desktop.shownAt('/this-device/');
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
    expect(desktop.bridge.requests.deleteUnavailableBrain).toEqual([]);
  },
);

test('a receipt that arrives as the preview is being shown leaves the failure page instead of offering deletion', async () => {
  const answer =
    Promise.withResolvers<
      import('@inkeep/openknowledge-core/shell-bridge').CheckBrainDeletionAnswer
    >();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startAddress: `/this-device/${BRAIN_ID}/`,
    answers: {
      open: () => ({
        kind: 'failed',
        failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
      }),
      checkBrainDeletion: () => answer.promise,
    },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      missingAtlasList(endpoint);
    },
  });
  await page.getByRole('button', { name: 'Delete brain' }).click();
  await expect.poll(() => desktop.bridge.requests.checkBrainDeletion.length).toBe(1);
  answer.resolve(previewMissing({ brainId: BRAIN_ID }));
  for (let hop = 0; hop < 20; hop += 1) await Promise.resolve();
  desktop.bridge.sendDeleted({ kind: 'brain-deleted', brainId: BRAIN_ID });
  await desktop.shownAt('/this-device/');
  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
  expect(desktop.bridge.requests.deleteUnavailableBrain).toEqual([]);
});

test('a receipt before the preview from a Home card moves focus to a surviving card', async () => {
  let listed = true;
  const answer =
    Promise.withResolvers<
      import('@inkeep/openknowledge-core/shell-bridge').CheckBrainDeletionAnswer
    >();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    answers: { checkBrainDeletion: () => answer.promise },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          localBrain(OTHER_ID, 'Almanac'),
          ...(listed
            ? [
                localBrain(BRAIN_ID, 'Atlas', {
                  availability: { kind: 'unavailable', reason: 'damaged' },
                }),
              ]
            : []),
        ],
        nextCursor: null,
      }));
    },
  });
  await desktop.shownAt('/this-device/');
  await page.getByRole('button', { name: 'More actions for Atlas' }).click();
  await page.getByRole('menuitem', { name: 'Delete brain' }).click();
  await expect.poll(() => desktop.bridge.requests.checkBrainDeletion.length).toBe(1);
  listed = false;
  desktop.bridge.sendDeleted({ kind: 'brain-deleted', brainId: BRAIN_ID });
  answer.resolve({ ...previewMissing({ brainId: BRAIN_ID }), cause: 'damaged' });

  await expect
    .element(page.getByRole('link', { name: 'Atlas', exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole('link', { name: 'Almanac' })).toHaveFocus();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(desktop.bridge.requests.deleteUnavailableBrain).toEqual([]);
});

function focusDecided(): Promise<void> {
  return new Promise((resolve) =>
    notifyManager.schedule(() => requestAnimationFrame(() => resolve())),
  );
}

test('a receipt before the preview from a Home card leaves focus where the person moved it', async () => {
  let listed = true;
  const answer =
    Promise.withResolvers<
      import('@inkeep/openknowledge-core/shell-bridge').CheckBrainDeletionAnswer
    >();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    answers: { checkBrainDeletion: () => answer.promise },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          localBrain(OTHER_ID, 'Almanac'),
          ...(listed
            ? [
                localBrain(BRAIN_ID, 'Atlas', {
                  availability: { kind: 'unavailable', reason: 'damaged' },
                }),
              ]
            : []),
        ],
        nextCursor: null,
      }));
    },
  });
  await desktop.shownAt('/this-device/');
  const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
  const initiallyOpen = toggle.element().getAttribute('aria-expanded') === 'true';
  onTestFinished(() => setShellSidebarSavedOpen(initiallyOpen));
  await page.getByRole('button', { name: 'More actions for Atlas' }).click();
  await page.getByRole('menuitem', { name: 'Delete brain' }).click();
  await expect.poll(() => desktop.bridge.requests.checkBrainDeletion.length).toBe(1);
  await userEvent.click(toggle);
  await expect.element(toggle).toHaveFocus();
  listed = false;
  desktop.bridge.sendDeleted({ kind: 'brain-deleted', brainId: BRAIN_ID });
  answer.resolve({ ...previewMissing({ brainId: BRAIN_ID }), cause: 'damaged' });

  await expect
    .element(page.getByRole('link', { name: 'Atlas', exact: true }))
    .not.toBeInTheDocument();
  await focusDecided();
  expect(document.activeElement).toBe(toggle.element());
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(desktop.bridge.requests.deleteUnavailableBrain).toEqual([]);
});

function atlasAndAlmanac(
  endpoint: LocalEndpointStandIn,
  listed: () => boolean,
  refetch?: Promise<void>,
) {
  endpoint.answerLocal('brains.list', async () => {
    if (!listed()) await refetch;
    return {
      items: [
        localBrain(OTHER_ID, 'Almanac'),
        ...(listed()
          ? [
              localBrain(BRAIN_ID, 'Atlas', {
                availability: { kind: 'unavailable', reason: 'damaged' },
              }),
            ]
          : []),
      ],
      nextCursor: null,
    };
  });
}

test('a dialog-less exit from a Home card leaves focus moved without a key or click on a surviving control', async () => {
  let listed = true;
  const answer =
    Promise.withResolvers<
      import('@inkeep/openknowledge-core/shell-bridge').CheckBrainDeletionAnswer
    >();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    answers: { checkBrainDeletion: () => answer.promise },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      atlasAndAlmanac(endpoint, () => listed);
    },
  });
  await desktop.shownAt('/this-device/');
  await page.getByRole('button', { name: 'More actions for Atlas' }).click();
  await page.getByRole('menuitem', { name: 'Delete brain' }).click();
  await expect.poll(() => desktop.bridge.requests.checkBrainDeletion.length).toBe(1);
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
  toggle.element().focus();
  await expect.element(toggle).toHaveFocus();
  listed = false;
  answer.resolve({ kind: 'absent' });

  await expect
    .element(page.getByRole('link', { name: 'Atlas', exact: true }))
    .not.toBeInTheDocument();
  await focusDecided();
  expect(document.activeElement).toBe(toggle.element());
});

test('a dialog-less exit from a Home card moves focus to a surviving card after a key that left focus on the removed card', async () => {
  let listed = true;
  const refetch = Promise.withResolvers<void>();
  onTestFinished(() => refetch.resolve());
  const answer =
    Promise.withResolvers<
      import('@inkeep/openknowledge-core/shell-bridge').CheckBrainDeletionAnswer
    >();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    answers: { checkBrainDeletion: () => answer.promise },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      atlasAndAlmanac(endpoint, () => listed, refetch.promise);
    },
  });
  await desktop.shownAt('/this-device/');
  const more = page.getByRole('button', { name: 'More actions for Atlas' });
  await more.click();
  await page.getByRole('menuitem', { name: 'Delete brain' }).click();
  await expect.poll(() => desktop.bridge.requests.checkBrainDeletion.length).toBe(1);
  await expect.element(more).toHaveFocus();
  await userEvent.keyboard('{Shift}');
  listed = false;
  answer.resolve({ kind: 'absent' });

  await expect.element(page.getByRole('link', { name: 'Almanac' })).toHaveFocus();
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

test('a delayed confirmation cannot leave a newer presentation of the same failed brain', async () => {
  const pending = Promise.withResolvers<{ kind: 'deleted' }>();
  const address = `/this-device/${BRAIN_ID}/`;
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startAddress: address,
    answers: {
      open: () => ({
        kind: 'failed',
        failure: { kind: 'folder-not-found', folder: MISSING_FOLDER },
      }),
      checkBrainDeletion: previewMissing,
      deleteUnavailableBrain: () => pending.promise,
    },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      missingAtlasList(endpoint);
    },
  });
  const remove = page.getByRole('button', { name: 'Delete brain' });
  await expect.element(remove).toBeVisible();
  const original = remove.element();
  await remove.click();
  const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
  await dialog.getByRole('textbox').fill('Atlas');
  await dialog.getByRole('button', { name: 'Delete brain' }).click();
  await expect.poll(() => desktop.bridge.requests.deleteUnavailableBrain.length).toBe(1);
  await desktop.router.navigate({ to: '/this-device/' });
  await expect.poll(() => original.isConnected).toBe(false);
  await desktop.router.navigate({ to: '/this-device/$brainId/', params: { brainId: BRAIN_ID } });
  await expect.poll(() => document.querySelector('[data-unavailable-brain-delete]')).not.toBeNull();
  pending.resolve({ kind: 'deleted' });
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.getByText('Atlas deleted')).toBeVisible();
  expect(desktop.router.state.location.pathname).toBe(address);
});

test('absence after a stale-target refusal dismisses the review without claiming deletion or clearing data', async () => {
  let listed = true;
  const recheck = Promise.withResolvers<{ kind: 'absent' }>();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/this-device/',
    answers: {
      checkBrainDeletion: (request) => (listed ? previewMissing(request) : recheck.promise),
      deleteUnavailableBrain: () => {
        listed = false;
        return { kind: 'refused', refusal: { reason: 'stale-target' } };
      },
    },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: listed
          ? [
              localBrain(BRAIN_ID, 'Atlas', {
                availability: { kind: 'unavailable', reason: 'folder-missing' },
              }),
            ]
          : [],
        nextCursor: null,
      }));
    },
  });
  await desktop.shownAt('/this-device/');
  const cache = localItem('omnibar-recents-v1', {
    per: 'brain',
    brain: { host: 'device', brainId: DeviceBrainIdSchema.parse(BRAIN_ID) },
  });
  if (!cache) throw new Error('Expected scoped cache');
  onTestFinished(() => {
    cache.remove();
  });
  cache.write('saved');
  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete brain' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Delete Atlas?' });
  await dialog.getByRole('textbox').fill('Atlas');
  await dialog.getByRole('button', { name: 'Delete brain' }).click();
  await expect.element(dialog.getByText(/This brain changed/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Check status' }).click();
  await expect
    .element(dialog.getByRole('status').filter({ hasText: 'Checking' }))
    .toBeInTheDocument();
  await expect.element(dialog.getByText('Deleting')).not.toBeInTheDocument();
  recheck.resolve({ kind: 'absent' });
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(sidebarBrainRowLocator('Atlas')).not.toBeInTheDocument();
  expect(cache.read()).toBe('saved');
  expect(screen.queryByText('Atlas deleted')).toBeNull();
});
