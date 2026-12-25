import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAccountLinks, workspaceSettingsUrl } from './account-links';
import { enterBrain, switchBrainScope } from './brain-scope';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';

const VALID = {
  workspaceId: 'test-workspace',
  signOutUrl: '/auth/sign-out',
  loginUrl: '/login',
} as const;

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://ok.example.com') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'test-workspace',
      brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Cloud project',
  });
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

describe('parseAccountLinks', () => {
  it('drops keys the payload adds beyond the account links', () => {
    expect(parseAccountLinks({ ...VALID, docsUrl: 'https://cp.example.com/docs' })).toEqual(VALID);
  });

  it.each([
    ['the field is absent', undefined],
    ['the workspace id is empty', { ...VALID, workspaceId: '' }],
    ['the sign-out path is not advertised', { ...VALID, signOutUrl: '/sign-out' }],
    [
      'the login path is absolute',
      { ...VALID, loginUrl: 'https://attacker.example/projects/x/login' },
    ],
  ])('reports no account links when %s', (_case, account) => {
    expect(parseAccountLinks(account)).toBeNull();
  });
});

describe('account links resolve against the Cloud origin', () => {
  it('the web shell opens app addresses on its Cloud origin', () => {
    const windowLike = { location: { origin: 'https://cloud.example.com' } };
    expect(workspaceSettingsUrl(VALID, 'billing', windowLike)).toBe(
      'https://cloud.example.com/~/workspaces/test-workspace/settings/billing',
    );
  });

  it('a desktop Cloud window opens app addresses on its Cloud origin', () => {
    showCloudBrain();
    const windowLike = { okDesktop: {}, location: { origin: 'http://127.0.0.1:5173' } };
    const links = { ...VALID, workspaceId: 'ws/with space' };
    expect(workspaceSettingsUrl(links, 'storage', windowLike)).toBe(
      'https://ok.example.com/~/workspaces/ws%2Fwith%20space/settings/storage',
    );
  });
});
