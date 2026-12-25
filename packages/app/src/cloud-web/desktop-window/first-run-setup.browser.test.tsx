import type {
  OkDesktopBridge,
  OkMcpWiringShowPayload,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { installOnboardingToastListener } from '@/lib/install-onboarding-toast';
import { installMcpConsentListener } from '@/lib/mcp-consent-store';
import { startupWarning } from '@/lib/retired-env-vars-toast.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { openDesktopWindow } from './desktop-window.test-helper';

const FIRST_RUN: OkMcpWiringShowPayload = {
  origin: 'first-run',
  pathInstall: { shellDetected: true, rcFilesToTouch: ['~/.zshrc'], alreadyInstalled: false },
  globalSkills: [],
};

function setupBridge(offered = true) {
  const listeners = new Set<(payload: OkMcpWiringShowPayload) => void>();
  let readySignals = 0;
  const offer = () => {
    for (const listener of listeners) listener(FIRST_RUN);
  };
  const mcpWiring: OkDesktopBridge['mcpWiring'] = {
    onShow: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    signalReady: () => {
      readySignals += 1;
      if (offered) offer();
    },
    detectedEditors: async () => ({ editors: [], globalSkills: [] }),
    confirm: async () => ({ ok: true }),
    skip: async () => ({ ok: true }),
    reconfigure: async () => false,
  };
  return {
    mcpWiring,
    beforeStart: () => {
      const uninstall = installMcpConsentListener({ bridge: window.okDesktop });
      onTestFinished(() => uninstall?.());
    },
    readySignals: () => readySignals,
    offer,
  };
}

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
  const setup = setupBridge(false);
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
