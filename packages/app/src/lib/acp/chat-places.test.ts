import { brainKey, parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { reachChatPlace } from './chat-places';

const server = parseCloudServer('https://cloud.test') ?? expect.unreachable('the server parses');
const brainId =
  parseCloudBrainId('brn_01jcx3r7m8e9fq2v5w6yz0abcd') ?? expect.unreachable('the brain id parses');

const reachedAs = (accountId: string): CloudBrainRef => ({
  host: 'cloud',
  account: { server, accountId },
  workspaceId: 'ws_team',
  brainId,
});

test('a Cloud brain is reached only as the account this page was opened with', async () => {
  const openPlace = vi.fn();
  vi.stubGlobal('window', { okDesktop: { agents: { openPlace } } });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    resetPageAccountForTests();
  });
  bindPageAccount('acct_one');
  const host = brainKey({ host: 'cloud', server, brainId });
  const answer = (accountId: string) =>
    openPlace.mockResolvedValueOnce({
      view: { kind: 'brain', brain: reachedAs(accountId), name: 'Shared' },
      folder: null,
      endpoint: { threadUrl: `ws://agents.test/${accountId}`, apiBase: '', token: '' },
    });

  answer('acct_one');
  await expect(reachChatPlace(host)).resolves.toMatchObject({
    threadUrl: 'ws://agents.test/acct_one',
  });

  answer('acct_two');
  await expect(reachChatPlace(host)).rejects.toThrow('another account');
});
