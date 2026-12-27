import { act, cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { setAdvertisedServerCapabilities } from '@/lib/server-capabilities-store';
import { useSkills } from './use-skills';

const OFFLINE = 'Not available offline. This will load when you reconnect.';
const CLOUD_BRAIN = '0195ca00-0000-7000-8000-000000000001';
const CLOUD_PATH = `/projects/${CLOUD_BRAIN}/`;
const originalUrl = location.href;
const originalHistoryState: unknown = history.state;
const fetchSkills = vi.fn<typeof fetch>();

function ignoreHostOnlineEvent(event: Event) {
  event.stopImmediatePropagation();
}

beforeAll(() => {
  window.addEventListener('online', ignoreHostOnlineEvent, { capture: true });
});

afterAll(() => {
  window.removeEventListener('online', ignoreHostOnlineEvent, { capture: true });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  history.replaceState(null, '', '/');
  fetchSkills.mockReset();
  fetchSkills.mockRejectedValue(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', fetchSkills);
  setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } });
});

afterEach(() => {
  cleanup();
  switchBrainScope(getBrainScope());
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  history.replaceState(originalHistoryState, '', originalUrl);
  vi.useRealTimers();
});

function Loader() {
  const state = useSkills();
  return <p>{state.status === 'error' ? state.message : state.status}</p>;
}

function openCloudBrain() {
  history.replaceState(null, '', CLOUD_PATH);
  setBrowserBrainId(CLOUD_BRAIN);
}

describe('skills offline loading', () => {
  test('cloud network failure shows plain copy and reloads on reconnect', async () => {
    openCloudBrain();
    render(<Loader />);
    await expect.element(page.getByText(OFFLINE)).toBeVisible();

    fetchSkills.mockImplementation(async () =>
      Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} }),
    );
    await act(async () => notifyConnectionRecovered());

    await expect.element(page.getByText('ready', { exact: true })).toBeVisible();
    expect(screen.queryByText(OFFLINE)).toBeNull();
  });

  test.each([
    {
      failure: 'a lost connection to a local brain',
      cloud: false,
      error: new TypeError('Failed to fetch'),
      shown: 'The server is unavailable right now. Try again in a moment.',
    },
    {
      failure: 'another failure in a Cloud brain',
      cloud: true,
      error: new Error('Permission denied'),
      shown: 'Permission denied',
    },
  ])(
    '$failure is not called offline, and is not read again on reconnect',
    async ({ cloud, error, shown }) => {
      if (cloud) openCloudBrain();
      fetchSkills.mockRejectedValue(error);
      render(<Loader />);
      await expect.element(page.getByText(shown)).toBeVisible();
      expect(screen.queryByText(OFFLINE)).toBeNull();
      expect(fetchSkills).toHaveBeenCalled();

      const attempts = fetchSkills.mock.calls.length;
      await act(async () => {
        notifyConnectionRecovered();
        await vi.runOnlyPendingTimersAsync();
      });

      expect(fetchSkills).toHaveBeenCalledTimes(attempts);
      expect(screen.getByText(shown)).toBeVisible();
    },
  );
});
