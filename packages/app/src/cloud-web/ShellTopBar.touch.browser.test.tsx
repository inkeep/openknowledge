import { screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import {
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { closeShell, openShellAt, ROADMAP } from './shell-notification-toasts.test-helper';

await loadBrainListing();

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(402, 874);
});

afterEach(closeShell);

beforeEach(() => {
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
});

function pinnedAtPageTop(): Element | null {
  let element = document.elementFromPoint(window.innerWidth / 2, 2);
  while (element !== null && !['fixed', 'sticky'].includes(getComputedStyle(element).position)) {
    element = element.parentElement;
  }
  return element;
}

test('on a touch browser the top bar is pinned across the page top in a solid color, and a brain fills the screen from edge to edge', async () => {
  await openShellAt(`/acme/${ROADMAP.alias}/`);
  const bar = await screen.findByRole('banner', { name: 'Application' });
  const editor = await waitFor(() => {
    const pane = document.querySelector('[data-slot="pane-card"][data-pane="editor"]');
    if (pane === null) throw new Error('The brain shows no editor pane.');
    return pane.getBoundingClientRect();
  });

  expect([editor.left, window.innerWidth - editor.right]).toEqual([0, 0]);
  expect(pinnedAtPageTop()).toBe(bar);
  expect(bar.getBoundingClientRect()).toMatchObject({ top: 0, width: window.innerWidth });
  expect(getComputedStyle(bar).backgroundColor).not.toMatch(/transparent|\/ |rgba/);
});

test('on a touch browser the open drawer reaches the page top in the top bar color', async () => {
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
