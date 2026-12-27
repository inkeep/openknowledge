import type { OkBugReportCrashDetectedEvent } from '@inkeep/openknowledge-core/logger-types';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { installCrashInviteListener } from '@/lib/crash-invite-store';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installOnboardingToastListener } from '@/lib/install-onboarding-toast';
import { startupWarning } from '@/lib/retired-env-vars-toast.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { openDesktopWindow } from './desktop-window.test-helper';
import { setupBridge } from './first-run-setup.test-helper';
import {
  OWN_PAGE,
  openStartingDesktopWindow,
  pageWaitsForTheAccount,
  signedInToAWorkspace,
  watchWhatThePageSays,
} from './starting-desktop-window.test-helper';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('a main window offered first-run setup shows the dialog on Home', async () => {
  const setup = setupBridge();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutThisComputer,
    ...setup,
  });

  await desktop.shownAt('/this-device/');
  await expect.element(page.getByRole('alertdialog')).toBeVisible();
  expect(screen.getByTestId('mcp-consent-add')).toBeTruthy();
});

test('a startup warning in the notification tray leaves Finish on the setup dialog clickable', async () => {
  await page.viewport(1280, 800);
  const setup = setupBridge();
  const confirm = vi.fn(setup.mcpWiring.confirm);
  const { bridge } = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutThisComputer,
    mcpWiring: { ...setup.mcpWiring, confirm },
    beforeStart: () => {
      setup.beforeStart();
      const uninstall = installOnboardingToastListener({ bridge: window.okDesktop });
      onTestFinished(() => uninstall?.());
    },
  });
  await expect.element(page.getByRole('alertdialog')).toBeVisible();

  bridge.sendOnboardingToast(startupWarning);
  await expect
    .element(
      page.getByRole('region', { name: 'Notifications', exact: true }).getByRole('dialog', {
        name: 'OpenKnowledge no longer reads these environment variables. Set the new names instead.',
      }),
    )
    .toBeVisible();

  await page.getByTestId('mcp-consent-add').click();
  await expect.poll(() => confirm.mock.calls.length).toBe(1);
});

test('a ready window shows no setup dialog until it is offered one', async () => {
  const setup = setupBridge({ offered: false });
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutThisComputer,
    ...setup,
  });

  await desktop.shownAt('/this-device/');
  await expect.poll(setup.readySignals).toBe(1);
  expect(screen.getByRole('button', { name: /^Open file/ })).toBeTruthy();
  expect(screen.queryByRole('alertdialog')).toBeNull();

  setup.offer();

  await expect.element(page.getByRole('alertdialog')).toBeVisible();
});

test('moving from Home to a brain keeps the setup choices and signals ready only once', async () => {
  serveBrainToThePage();
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (brainId === undefined) throw new Error('The fixture brain ID is invalid.');
  const setup = setupBridge();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutThisComputer,
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    ...setup,
  });

  await desktop.shownAt('/this-device/');
  await expect.element(page.getByRole('alertdialog')).toBeVisible();
  const dialog = screen.getByRole('alertdialog');
  expect(screen.getByTestId('mcp-consent-path-checkbox').getAttribute('aria-checked')).toBe('true');
  await userEvent.click(screen.getByTestId('mcp-consent-path-checkbox'));
  expect(screen.getByTestId('mcp-consent-path-checkbox').getAttribute('aria-checked')).toBe(
    'false',
  );

  desktop.bridge.sendTarget({ kind: 'brain', brain: { host: 'device', brainId } });

  await desktop.shownAt(`/this-device/${brainId}/`);
  await expect.poll(() => document.querySelector('[data-app-shell]')).not.toBeNull();
  expect(setup.readySignals()).toBe(1);
  expect(screen.getByRole('alertdialog')).toBe(dialog);
  expect(screen.getByTestId('mcp-consent-path-checkbox').getAttribute('aria-checked')).toBe(
    'false',
  );
});

test('a lone-file window signals ready and shows the setup it is offered', async () => {
  serveBrainToThePage();
  const setup = setupBridge();
  const desktop = await openDesktopWindow({
    windowKind: 'lone-file',
    loneFileSession: {
      origin: BRAIN_SERVER,
      documentName: 'note',
      fileName: 'note.md',
      path: '/Users/ada/note.md',
    },
    prepare: signedOutThisComputer,
    ...setup,
  });

  await desktop.shownAt('/lone_file');
  await expect.element(page.getByRole('alertdialog')).toBeVisible();
  expect(setup.readySignals()).toBe(1);
});

const LONE_FILE = {
  origin: BRAIN_SERVER,
  documentName: 'note',
  fileName: 'note.md',
  path: '/Users/ada/note.md',
};

const dialog = () => page.getByRole('alertdialog');
const working = () => page.getByRole('button', { name: 'Working' });

async function openSetupOverAStart(
  setup: ReturnType<typeof setupBridge>,
  {
    windowKind = 'main',
    prepare = signedOutThisComputer,
  }: {
    readonly windowKind?: 'main' | 'lone-file' | 'note';
    readonly prepare?: (endpoint: LocalEndpointStandIn) => void;
  } = {},
) {
  return openStartingDesktopWindow({
    windowKind,
    prepare,
    beforeStart: setup.beforeStart,
    members: { mcpWiring: setup.mcpWiring },
    ...(windowKind === 'lone-file' ? { loneFileSession: LONE_FILE } : {}),
  });
}

function whatIsBehindSetupAsItCloses(root: HTMLElement): () => string[] {
  const behind: string[] = [];
  const isOpen = () => document.querySelector('[data-first-run-setup]') !== null;
  let open = isOpen();
  const watching = new MutationObserver(() => {
    const now = isOpen();
    if (open && !now)
      behind.push(root.querySelector('[data-slot]')?.checkVisibility() === true ? 'page' : 'empty');
    open = now;
  });
  watching.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => watching.disconnect());
  return () => behind;
}

describe('while this computer has not answered who is signed in', () => {
  test.each(['main', 'lone-file', 'note'] as const)(
    'a %s window offers setup over an empty page',
    async (windowKind) => {
      const { root } = await openSetupOverAStart(setupBridge(), { windowKind });
      await expect.element(dialog()).toBeVisible();
      expect(root.innerText).toBe('');
    },
  );

  test.each([
    ['Skip for now', 'skip'],
    ['Finish setup', 'finish'],
  ] as const)(
    '%s is recorded at once, says it is working, and closes over the loading frame without waiting for Home',
    async (button, answer) => {
      const setup = setupBridge();
      const { endpoint, root } = await openSetupOverAStart(setup, {
        prepare: (standIn) => {
          signedOutThisComputer(standIn);
          standIn.answerLocal('brains.list', () => new Promise(() => {}));
        },
      });
      const behind = whatIsBehindSetupAsItCloses(root);
      await userEvent.click(page.getByRole('button', { name: button }));
      await expect.element(working()).toBeVisible();
      expect(setup.recorded).toEqual([answer]);

      endpoint.serve();

      await expect.element(dialog()).not.toBeInTheDocument();
      expect(behind()).toEqual(['page']);
      expect(screen.queryByRole('button', { name: /^Open file/ })).toBeNull();
    },
  );

  test('a slow answer closes Finish over the loading page, which names no other account, and then shows a signed-in person their own page', async () => {
    const setup = setupBridge();
    const answered = Promise.withResolvers<void>();
    const { endpoint, root, passTheWaitForASlowAnswer } = await openSetupOverAStart(setup, {
      prepare: (standIn) => signedInToAWorkspace(standIn, answered.promise),
    });
    endpoint.serve();
    const watch = watchWhatThePageSays();
    const behind = whatIsBehindSetupAsItCloses(root);
    await userEvent.click(page.getByRole('button', { name: 'Finish setup' }));
    await expect.element(working()).toBeVisible();

    passTheWaitForASlowAnswer();

    await expect.element(dialog()).not.toBeInTheDocument();
    expect(behind()).toEqual(['page']);
    await pageWaitsForTheAccount(endpoint);
    expect(window.location.pathname).toBe('/');

    answered.resolve();
    await expect.poll(() => window.location.pathname).toBe(OWN_PAGE);
    expect(watch.said).not.toEqual([]);
    expect(watch.ofAnotherAccount()).toEqual([]);
  });

  test('Skip closes over the page that says the background process needs the person', async () => {
    const { endpoint, root } = await openSetupOverAStart(setupBridge());
    const behind = whatIsBehindSetupAsItCloses(root);
    await userEvent.click(page.getByRole('button', { name: 'Skip for now' }));
    await expect.element(working()).toBeVisible();

    endpoint.setBackgroundHostStatus('could-not-start');

    await expect.element(dialog()).not.toBeInTheDocument();
    expect(behind()).toEqual(['page']);
    await expect
      .element(page.getByRole('main').getByRole('alert'))
      .toMatchTextContent("Can't open a brain on this computer right now");
  });

  test('the page arriving behind setup leaves the keyboard on Finish, and gets it for its heading once setup closes', async () => {
    const setup = setupBridge();
    const { endpoint } = await openSetupOverAStart(setup);
    await expect.element(page.getByRole('button', { name: 'Skip for now' })).toHaveFocus();
    await userEvent.keyboard('{Tab}');
    const finish = page.getByRole('button', { name: 'Finish setup' });
    await expect.element(finish).toHaveFocus();

    endpoint.serve();
    const heading = page.getByRole('heading', { includeHidden: true, level: 1 });
    await expect.element(heading).toMatchTextContent('Welcome to OpenKnowledge');
    await expect.element(finish).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.element(dialog()).not.toBeInTheDocument();
    expect(setup.recorded).toEqual(['finish']);
    await expect.element(heading).toHaveFocus();
  });

  test('a file opened with setup owed shows once setup over it is finished', async () => {
    serveBrainToThePage();
    const setup = setupBridge();
    const { endpoint, root } = await openSetupOverAStart(setup, { windowKind: 'lone-file' });
    await userEvent.click(page.getByRole('button', { name: 'Finish setup' }));
    await expect.element(working()).toBeVisible();

    endpoint.serve();

    await expect.element(dialog()).not.toBeInTheDocument();
    expect(setup.recorded).toEqual(['finish']);
    await expect.poll(() => window.location.pathname).toBe('/lone_file');
    expect(root.inert).toBe(false);
    await expect.element(page.getByRole('group', { name: 'note' })).toBeVisible();
  });
});

test('setup that moves to a window already in use gives focus back to where it was', async () => {
  const setup = setupBridge({ offered: false });
  const { endpoint } = await openSetupOverAStart(setup);
  endpoint.serve();
  const openFile = page.getByRole('button', { name: /^Open file/ });
  await expect.element(openFile).toBeVisible();
  openFile.element().focus();

  setup.offer();
  await userEvent.click(page.getByRole('button', { name: 'Skip for now' }));

  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(openFile).toHaveFocus();
});

test('the report of an earlier crash waits until setup is closed', async () => {
  const setup = setupBridge();
  const reports = new Set<(event: OkBugReportCrashDetectedEvent) => void>();
  const { endpoint } = await openStartingDesktopWindow({
    windowKind: 'main',
    prepare: signedOutThisComputer,
    beforeStart: () => {
      setup.beforeStart();
      const uninstall = installCrashInviteListener({ bridge: window.okDesktop });
      onTestFinished(() => uninstall?.());
    },
    members: {
      mcpWiring: setup.mcpWiring,
      bugReport: {
        onCrashDetected: (listener: (event: OkBugReportCrashDetectedEvent) => void) => {
          reports.add(listener);
          return () => reports.delete(listener);
        },
        crashAck: async () => ({ ok: true }),
      } as unknown as NonNullable<Window['okDesktop']>['bugReport'],
    },
  });
  for (const report of reports)
    report({
      eventId: 'boot:1751871600000',
      kind: 'boot',
      context: { dirtyShutdown: true, newMinidumps: 0 },
      minidumpAvailable: false,
    });
  endpoint.serve();
  await expect
    .element(page.getByRole('heading', { includeHidden: true, level: 1 }))
    .toMatchTextContent('Welcome to OpenKnowledge');
  const crashReport = page.getByText('OpenKnowledge quit unexpectedly last time.');
  await expect.element(dialog()).toBeVisible();
  await expect.element(crashReport).not.toBeInTheDocument();

  await userEvent.click(page.getByRole('button', { name: 'Skip for now' }));

  await expect.element(crashReport).toBeVisible();
  await expect.element(dialog()).not.toBeInTheDocument();
});
