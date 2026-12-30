import { screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { installDesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { RestartServerButton } from './RestartServerButton';

afterEach(() => {
  toast.clearAll();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a browser tab and a desktop window showing a cloud brain offer no server restart', () => {
  const view = renderWithI18n(<RestartServerButton />);
  expect(screen.queryByRole('button')).toBeNull();
  view.unmount();

  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  renderWithI18n(<RestartServerButton />);
  expect(screen.queryByRole('button')).toBeNull();
});

test('a restart the desktop app never answers tells the person and can be pressed again', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('okDesktop', {
    config: { projectKind: 'local' },
    restartServer: () => Promise.reject(new Error('reply was never sent')),
  });
  renderWithI18n(
    <>
      <RestartServerButton />
      <BaseToaster />
    </>,
  );
  const restart = page.getByRole('button', { name: 'Restart server' });

  await restart.click();

  await expect
    .element(
      page.getByRole('dialog', {
        name: "Couldn't restart the server. Wait a moment, then try again. If that doesn't help, restart your computer.",
      }),
    )
    .toBeVisible();
  await expect.element(restart).toBeEnabled();
});
