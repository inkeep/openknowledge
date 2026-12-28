import { screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ACME } from './switcher-search.test-helper';

afterEach(() => {
  try {
    cleanupCloudWeb();
  } finally {
    localStorage.clear();
    sessionStorage.clear();
  }
});

describe('old Appearance and editing addresses in the Cloud route tree', () => {
  test.each(['/acme/~/settings/plugins', '/~/account?colorThemes=open'])(
    '%s lands on Appearance and editing with the color themes open',
    async (address) => {
      const { router, shownAt } = renderCloudWebAt(address, { workspaces: [ACME] });

      await shownAt('/~/account/appearance');
      const disclosure = await screen.findByRole(
        'button',
        { name: 'Change color themes' },
        { timeout: 10_000 },
      );
      await vi.waitFor(() => expect(disclosure).toHaveAttribute('aria-expanded', 'true'));
      expect(router.state.location.pathname).toBe('/~/account/appearance');
      expect(router.history.length).toBe(1);
    },
  );
});
