import { screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import {
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { closeShell, openShellAt } from './shell-notification-toasts.test-helper';

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(402, 874);
});

afterEach(async () => {
  await closeShell();
});

async function enableTouch(): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
}

function pinnedAtPageTop(): Element | null {
  let element = document.elementFromPoint(window.innerWidth / 2, 2);
  while (element !== null && !['fixed', 'sticky'].includes(getComputedStyle(element).position)) {
    element = element.parentElement;
  }
  return element;
}

test('on a touch browser the top bar is pinned across the page top in a solid color', async () => {
  await enableTouch();
  await openShellAt('/acme');
  const bar = await screen.findByRole('banner', { name: 'Application' });

  expect(pinnedAtPageTop()).toBe(bar);
  expect(bar.getBoundingClientRect()).toMatchObject({ top: 0, width: window.innerWidth });
  expect(getComputedStyle(bar).backgroundColor).not.toMatch(/transparent|\/ |rgba/);
});

test('on a touch browser the open drawer reaches the page top in the top bar color', async () => {
  await enableTouch();
  await openShellAt('/acme');
  const bar = await screen.findByRole('banner', { name: 'Application' });

  await tapElementCenter(
    await screen.findByRole('button', { name: 'Workspace sidebar', hidden: true }),
  );
  const drawer = await screen.findByRole('dialog', { name: 'Workspace' });
  await waitFor(() => expect(drawer.getBoundingClientRect()).toMatchObject({ left: 0, top: 0 }));

  expect(getComputedStyle(drawer).backgroundColor).toBe(getComputedStyle(bar).backgroundColor);
});

test('a desktop window on a touch screen leaves the top bar unpinned', async () => {
  await enableTouch();
  await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
    },
  });
  const bar = await screen.findByRole('banner', { name: 'Application' });

  expect(bar.contains(document.elementFromPoint(window.innerWidth / 2, 2))).toBe(true);
  expect(pinnedAtPageTop()).toBeNull();
});
