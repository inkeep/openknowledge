import { screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { readSetupFollowUps, writeSetupFollowUps } from '@/lib/setup-follow-ups';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const submitSubscribe = vi.hoisted(() => vi.fn<typeof import('@/lib/subscribe').submitSubscribe>());
vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

const ACCOUNT = SETTINGS_API_ACCOUNT.id;
const workspace = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

function setupLeftTheSignUp() {
  writeSetupFollowUps(ACCOUNT, {
    workspaceId: workspace.workspaceId,
    membershipApplied: true,
    companyAccess: null,
    newsletter: { email: SETTINGS_API_ACCOUNT.email, state: 'pending' },
  });
}

beforeEach(() => {
  sessionStorage.clear();
  submitSubscribe.mockReset();
});

afterEach(() => {
  sessionStorage.clear();
  cleanupCloudWeb();
});

test('the page after setup signs up for the product updates setup left to it, and forgets them', async () => {
  submitSubscribe.mockResolvedValue({ ok: true });
  setupLeftTheSignUp();
  renderWithI18n(<BaseToaster />);
  renderCloudWebAt('/acme', { workspaces: [workspace], brains: [] });

  await waitFor(
    () => expect(submitSubscribe.mock.calls).toEqual([[SETTINGS_API_ACCOUNT.email, 'onboarding']]),
    { timeout: 5_000 },
  );
  await waitFor(() => expect(readSetupFollowUps(ACCOUNT)).toEqual([]), { timeout: 5_000 });
  expect(screen.queryByTestId('setup-follow-ups-notice')).toBeNull();
});

test('the page after setup says once that a sign-up it ran for setup did not finish', async () => {
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
  setupLeftTheSignUp();
  renderWithI18n(<BaseToaster />);
  renderCloudWebAt('/acme', { workspaces: [workspace], brains: [] });

  expect(
    await screen.findAllByTestId('setup-follow-ups-notice', undefined, { timeout: 5_000 }),
  ).toHaveLength(1);
  expect(readSetupFollowUps(ACCOUNT)).toEqual([]);
});
