import type { CloudServer } from '@inkeep/openknowledge-core/names';
import {
  type BrainRole,
  brainCapabilities,
  type CloudBrain,
  can,
  readBrainCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { pageBrainReadScope } from '@/lib/data/brain-read-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { documentAccessReadOptions, loadShareBrain } from './share-reads';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const OTHER_BRAIN_ID = '87654321-1234-4234-8234-123456789012';
const ACCOUNT_ID = 'account-ada';
const ORIGIN = 'https://cloud.example.test';
const DOCUMENT_ID = 'doc_01jd4m0n9p8q7r6s5t4v3w2x1y';

function brain(role: BrainRole): CloudBrain {
  return {
    id: BRAIN_ID,
    kind: 'cloud',
    workspaceId: 'test-workspace',
    workspaceAlias: 'test-workspace',
    workspaceName: 'Test workspace',
    workspaceStanding: 'member' as const,
    name: 'Specs',
    alias: 'specs',
    description: '',
    audience: 'team',
    status: 'ready',
    origin: null,
    url: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...brainCapabilities({ kind: 'role', standing: 'member', role, workspaceReadOnly: false }),
    lastOpenedAt: null,
    owners: [],
  };
}

const fetchMock = vi.fn<typeof fetch>();

function brainReads(): number {
  return fetchMock.mock.calls.filter(([input]) => {
    const address = input instanceof Request ? input.url : String(input);
    return new URL(address, ORIGIN).pathname === `/v1/brains/${BRAIN_ID}`;
  }).length;
}

function mayDelete(read: Awaited<ReturnType<typeof loadShareBrain>>): boolean {
  if (!read?.capabilities) throw new Error('the brain read carries no capabilities');
  return can(readBrainCapabilities(read.capabilities), 'delete');
}

beforeEach(() => {
  vi.stubGlobal('window', { location: new URL('/acme/specs/', ORIGIN) });
  installClients(createWebClients({ cloudServer: ORIGIN as CloudServer, onSignedIn: () => {} }));
  fetchMock.mockReset().mockImplementation(async () => Response.json(brain('editor')));
  vi.stubGlobal('fetch', fetchMock);
  bindPageAccount(ACCOUNT_ID);
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', ACCOUNT_ID));
});

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  setBrowserBrainId(null);
  resetPageAccountForTests();
});

describe('the brain read the share and publish surfaces decide rights from', () => {
  it("is the brain's own answer, even when the page holds a brain read that grants more", async () => {
    queryClient.setQueryData(settingsKeys(ACCOUNT_ID).brain(BRAIN_ID), brain('owner'));

    expect(mayDelete(await loadShareBrain())).toBe(false);
    expect(brainReads()).toBe(1);
  });

  it('shares one brain read between concurrent consumers', async () => {
    const [shared, concurrent] = await Promise.all([loadShareBrain(), loadShareBrain()]);

    expect(mayDelete(shared)).toBe(false);
    expect(mayDelete(concurrent)).toBe(false);
    expect(brainReads()).toBe(1);
  });

  it('answers an owner permission from the shared brain read', async () => {
    fetchMock.mockImplementation(async () => Response.json(brain('owner')));

    expect(mayDelete(await loadShareBrain())).toBe(true);
    expect(brainReads()).toBe(1);
  });

  it.each([
    ['in a shape this build cannot read', [{ action: 'share', allowed: true, reasons: [] }]],
    [
      'that contradict themselves',
      {
        ...brain('owner').capabilities,
        share: { allowed: true, reasons: ['workspace_read_only'] },
      },
    ],
  ])(
    'keeps the brain address but no capabilities when they come %s',
    async (_name, capabilities) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      fetchMock.mockImplementation(async () => Response.json({ ...brain('owner'), capabilities }));

      const read = await loadShareBrain();

      expect(read).toMatchObject({
        workspaceId: 'test-workspace',
        alias: 'specs',
        capabilities: null,
      });
      expect(warn).toHaveBeenCalledWith(
        '[share] public API response this build cannot read',
        expect.objectContaining({ procedure: 'brains.get' }),
      );
    },
  );
});

describe('the file access the share dialog shows', () => {
  it.each([
    ['restricted', 'restricted', 'restricted', 'restricted'],
    ['team', 'workspace', 'team', 'workspace'],
    ['company', 'workspace', 'team', 'workspace'],
    ['company', 'restricted', 'restricted', 'restricted'],
    ['restricted', 'anyone_with_link', 'restricted', 'unrecognized'],
    ['team', 'anyone_with_link', 'team', 'unrecognized'],
    ['company', 'anyone_with_link', 'restricted', 'unrecognized'],
  ])(
    'with brain audience %s and general access %s, shows audience %s and general access %s, claiming the workspace only when the answer does',
    async (audience, generalAccess, shownAudience, shownGeneralAccess) => {
      fetchMock.mockImplementation(async (input) => {
        const address = input instanceof Request ? input.url : String(input);
        if (new URL(address, ORIGIN).pathname.endsWith('/access'))
          return Response.json({
            documentId: DOCUMENT_ID,
            generalAccess,
            brain: { audience, inheritedCount: 0 },
            items: [],
            etag: '"setting-1"',
            nextCursor: null,
          });
        return Response.json(brain('editor'));
      });

      expect(
        await queryClient.query(documentAccessReadOptions(pageBrainReadScope(), DOCUMENT_ID)),
      ).toEqual({
        audience: shownAudience,
        generalAccess: shownGeneralAccess,
        generalAccessEtag: '"setting-1"',
        people: [],
      });
    },
  );

  it('is not asked for again in the next brain when it fails as the brain changes', async () => {
    retryReadsAtOnce();
    const asked: string[] = [];
    fetchMock.mockImplementation(async (input) => {
      const address = input instanceof Request ? input.url : String(input);
      asked.push(new URL(address, window.location.origin).pathname);
      setBrowserBrainId(OTHER_BRAIN_ID);
      throw new TypeError('Failed to fetch');
    });

    await expect(
      queryClient.query(documentAccessReadOptions(pageBrainReadScope(), DOCUMENT_ID)),
    ).rejects.toBeDefined();

    expect(asked).toEqual([`/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/access`]);
  });
});
