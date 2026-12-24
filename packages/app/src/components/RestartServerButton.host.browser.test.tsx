import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { RestartServerButton } from './RestartServerButton';

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('RestartServerButton by host', () => {
  test('a desktop local window offers the restart button', () => {
    vi.stubGlobal('okDesktop', { config: { projectKind: 'local' } });
    renderWithI18n(<RestartServerButton />);
    expect(screen.getByRole('button', { name: 'Restart server' })).toBeInTheDocument();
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
      .element(page.getByRole('region', { name: 'Notifications' }))
      .toMatchTextContent(
        "Couldn't restart the server. Quit and reopen OpenKnowledge, then try again.",
      );
    await expect.element(restart).toBeEnabled();
  });

  test('a browser tab renders nothing', () => {
    vi.stubGlobal('okDesktop', undefined);
    const { container } = renderWithI18n(<RestartServerButton />);
    expect(container).toBeEmptyDOMElement();
  });
});
