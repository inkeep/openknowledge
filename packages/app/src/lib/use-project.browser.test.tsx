import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cloudBrainAnswer } from './data/clients/cloud-answers.test-helper';
import { type PinnedPlace, PinnedPlaceContext } from './pinned-place';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from './server-capabilities-store';
import { useBrain } from './use-brain';

const originalUrl = location.href;
const originalHistoryState: unknown = history.state;
const fetchBrain = vi.fn(async (_input: RequestInfo | URL) =>
  Response.json({
    kind: 'local',
    id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
    name: 'Repo',
    alias: 'repo',
    description: '',
    folder: '/repo',
  }),
);

beforeEach(() => {
  fetchBrain.mockClear();
  history.replaceState(null, '', '/');
  vi.stubGlobal('fetch', fetchBrain);
});

afterEach(() => {
  cleanup();
  __resetServerCapabilitiesStoreForTests();
  vi.unstubAllGlobals();
  history.replaceState(originalHistoryState, '', originalUrl);
});

describe('useProject in a browser', () => {
  test('waits for the server to confirm local files before asking for the local project', async () => {
    const { result } = renderHook(() => useBrain());
    await act(async () => {});
    expect(result.current).toBeNull();
    expect(fetchBrain).not.toHaveBeenCalled();

    act(() => setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } }));
    await waitFor(() =>
      expect(result.current).toEqual({ contentDir: '/repo', pathSeparator: '/' }),
    );
    expect(fetchBrain.mock.calls.map(([input]) => String(input))).toEqual([
      `${window.location.origin}/v1/brains/local`,
    ]);
  });

  test.each([
    { answer: 'fails', respond: async () => Response.json({}, { status: 500 }) },
    {
      answer: 'names no folder',
      respond: async () =>
        Response.json(
          cloudBrainAnswer({
            brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
            workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd',
            alias: 'repo',
          }),
        ),
    },
  ])('says once that the folder cannot be read when the answer $answer', async ({ respond }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchBrain.mockImplementation(respond);
    const onUnreadable = vi.fn();
    const { result } = renderHook(() => useBrain({ onUnreadable }));
    act(() => setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } }));

    await expect.poll(() => onUnreadable.mock.calls.length).toBe(1);
    expect(result.current).toBeNull();
  });

  test('never asks a server without local files for the local project', async () => {
    const { result } = renderHook(() => useBrain());
    await act(async () =>
      setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false } }),
    );

    expect(fetchBrain).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
  });

  test("gives a chat kept from another brain the folder the window remembers of that brain, though the window's own brain has none", () => {
    const kept: PinnedPlace = {
      live: false,
      shown: null,
      view: null,
      brain: { contentDir: '/fixture/kept', pathSeparator: '/' },
    };
    const { result } = renderHook(() => useBrain(), {
      wrapper: ({ children }) => <PinnedPlaceContext value={kept}>{children}</PinnedPlaceContext>,
    });

    expect(result.current).toEqual(kept.brain);
  });
});
