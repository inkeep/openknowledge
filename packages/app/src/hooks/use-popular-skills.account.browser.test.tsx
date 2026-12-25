import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { usePopularSkills } from './use-popular-skills';

const BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function signInAs(accountId: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(location.origin)), accountId },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(null);
  setBrowserBrainId(BRAIN);
  resetPageAccountForTests();
  bindPageAccount(accountId);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', accountId));
}

afterEach(() => {
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  resetPageAccountForTests();
  vi.unstubAllGlobals();
});

test('a list on screen when another account signs in is read again for that account', async () => {
  let reads = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      reads += 1;
      return Response.json({
        items: [{ name: `answer-${reads}`, source: 'o/r', description: null, installs: 1 }],
      });
    }),
  );
  signInAs('usr_ada');
  const { result, unmount } = renderHook(() => usePopularSkills());
  await waitFor(() => expect(result.current.skills.map(({ name }) => name)).toEqual(['answer-1']));

  act(() => signInAs('usr_grace'));

  await waitFor(() => expect(result.current.skills.map(({ name }) => name)).toEqual(['answer-2']));
  unmount();
});
