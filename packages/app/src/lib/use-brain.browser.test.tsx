import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cloudBrainAnswer } from './data/clients/cloud-answers.test-helper';
import { type PinnedPlace, PinnedPlaceContext } from './pinned-place';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from './server-capabilities-store';
import { useBrain } from './use-brain';

afterEach(() => {
  cleanup();
  __resetServerCapabilitiesStoreForTests();
  vi.unstubAllGlobals();
});

test('a browser page asks for the local brain only once its server says it has local files', async () => {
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
  vi.stubGlobal('fetch', fetchBrain);
  const { result } = renderHook(() => useBrain());
  await act(() => vi.dynamicImportSettled());
  expect(fetchBrain).not.toHaveBeenCalled();

  act(() => setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false } }));
  await act(() => vi.dynamicImportSettled());
  expect(fetchBrain).not.toHaveBeenCalled();
  expect(result.current).toBeNull();

  act(() => setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } }));
  await waitFor(() => expect(result.current).toEqual({ contentDir: '/repo', pathSeparator: '/' }));
  expect(fetchBrain.mock.calls.map(([input]) => String(input))).toEqual([
    `${window.location.origin}/v1/brains/local`,
  ]);
});

test.each([
  { answer: 'fails', respond: () => Response.json({}, { status: 500 }) },
  {
    answer: 'names no folder',
    respond: () =>
      Response.json(
        cloudBrainAnswer({
          brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
          workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd',
          alias: 'repo',
        }),
      ),
  },
])('says once that the folder cannot be read when the answer $answer', async ({ respond }) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  vi.stubGlobal('fetch', async () => respond());
  const onUnreadable = vi.fn();
  const { result } = renderHook(() => useBrain({ onUnreadable }));

  act(() => setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true } }));

  await expect.poll(() => onUnreadable.mock.calls.length).toBe(1);
  expect(result.current).toBeNull();
});

test("a chat kept from another brain gets the folder the window remembers of that brain, though the window's own brain has none", () => {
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
