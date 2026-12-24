import { screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

afterEach(cleanupCloudWeb);

async function openRecoveryLink(href: '/' | '/acme' = '/acme') {
  await page.viewport(1280, 800);
  const path = '/acme/no-such-brain/';
  let releaseWorkspaces: (() => void) | undefined;
  const shell = renderCloudWebAt(
    path,
    { workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }] },
    undefined,
    (fake) => {
      if (href === '/') {
        const workspaces = fake.hold('workspaces.list');
        onTestFinished(workspaces.release);
        releaseWorkspaces = workspaces.release;
      }
    },
  );
  await shell.shownAt(path);
  const link = await screen.findByRole('link', { name: 'Go to Home' });
  await expect.element(link).toHaveAttribute('href', href);
  return { shell, link, releaseWorkspaces };
}

test('Go to Home marks only the displayed page as current', async () => {
  const { shell, link } = await openRecoveryLink();
  const recoveryCurrent = link.getAttribute('aria-current');

  await userEvent.click(link);
  await shell.shownAt('/acme');
  const navigation = await screen.findByRole('navigation', { name: 'Workspace' });
  const home = within(navigation).getByRole('link', { name: 'Home' });
  await expect.element(home).toHaveAttribute('aria-current', 'page');
  expect(recoveryCurrent, 'current-page marker on the recovery link').toBeNull();
});

test('Go to Home keeps keyboard focus when the address it opens arrives', async () => {
  const { link, releaseWorkspaces } = await openRecoveryLink('/');
  link.focus();

  releaseWorkspaces?.();

  await expect.element(link).toHaveAttribute('href', '/acme');
  expect(document.activeElement).toBe(link);
});
