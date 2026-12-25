import { screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { isCloudHost } from '@/lib/brain-capabilities';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const ROADMAP = {
  brainId: '9b2f6c1e-5d4a-4e3b-8c7d-1a2b3c4d5e6f',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};

afterEach(cleanupCloudWeb);

test('a shell mounted with renderCloudWebAt runs as the Cloud web, and cleanupCloudWeb returns the page to the host it had', async () => {
  expect(isCloudHost()).toBe(false);

  const { shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [] });
  await shownAt('/acme');
  expect(isCloudHost()).toBe(true);

  cleanupCloudWeb();
  expect(isCloudHost()).toBe(false);
});

test('a brain check that is still running when cleanupCloudWeb closes the page ends there, and does not start over', async () => {
  const { fake } = renderCloudWebAt('/acme/roadmap/', {
    workspaces: [ACME],
    brains: [{ ...ROADMAP, status: 'pending' }],
  });
  await screen.findByRole('heading', { name: 'Setting up Roadmap' });
  await recheckBrainAccess();
  const accountRead = fake.hold('me.get');
  void recheckBrainAccess();
  await accountRead.reached;
  const warned = vi.spyOn(console, 'warn');
  onTestFinished(() => warned.mockRestore());

  cleanupCloudWeb();

  const interruptions = () =>
    warned.mock.calls.filter(([line]) => line === '[brain-entry] access check interrupted');
  await waitFor(() => expect(interruptions()).toHaveLength(1));
  expect(interruptions()[0]?.[1]).toMatchObject({ outcome: 'unavailable' });
});
