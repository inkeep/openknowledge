import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  brainCapabilities,
  type WorkspacePermission,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, test, vi } from 'vitest';
import { folderSyncCloud } from './folder-sync-cloud.ts';

function answering(code: 'TOO_MANY_REQUESTS' | 'BAD_REQUEST' | 'GATEWAY_TIMEOUT') {
  return folderSyncCloud({
    origin: 'https://cloud.example',
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async () => {
      const { status, headers, body } = publicApiErrorEnvelope(code, 'Cloud said no.');
      return new Response(body, { status, headers });
    },
  });
}

const CREATE = {
  workspaceId: 'ws1',
  name: 'Notes',
  alias: 'notes',
  idempotencyKey: 'key-1',
};

test('a create from an app below the minimum version Cloud accepts declares its version, and Cloud refusing it applied nothing and asks for the update', async () => {
  vi.stubEnv('OK_RELEASE_VERSION', '1.0.0-beta.1');
  const declared: (string | null)[] = [];
  const cloud = folderSyncCloud({
    origin: 'https://cloud.example',
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async (_url, init) => {
      declared.push(new Headers(init?.headers).get(CLOUD_REQUEST_HEADER.appVersion));
      return Response.json(
        {
          code: 'CONFLICT',
          message: 'The server requires a newer version of the client.',
          data: {
            reason: 'client-outdated',
            appVersion: '1.0.0-beta.1',
            minAppVersion: '1.0.0-beta.3',
          },
        },
        { status: 409 },
      );
    },
  });
  try {
    const refused = await cloud.createBrain(CREATE);
    expect(declared).toEqual(['1.0.0-beta.1']);
    expect(refused).toMatchObject({
      kind: 'refused',
      code: 'client-outdated',
      sent: 'not-applied',
      retryable: false,
    });
    if (refused.kind !== 'refused') throw new Error('unreachable');
    expect(refused.message).toContain(
      'This OpenKnowledge app (1.0.0-beta.1) is older than OpenKnowledge Cloud supports (1.0.0-beta.3 or newer), so nothing ran.',
    );
    expect(refused.message).toContain('Update the app');
  } finally {
    vi.unstubAllEnvs();
  }
});

test('a create Cloud rate-limits applied nothing and can be retried', async () => {
  expect(await answering('TOO_MANY_REQUESTS').createBrain(CREATE)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    sent: 'not-applied',
    retryable: true,
  });
});

test('a rate-limited read says how long Cloud asked to wait', async () => {
  const { status, headers, body } = publicApiErrorEnvelope('TOO_MANY_REQUESTS', 'Slow down.');
  const cloud = folderSyncCloud({
    origin: 'https://cloud.example',
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async () => new Response(body, { status, headers: { ...headers, 'retry-after': '7' } }),
  });
  expect(await cloud.brain('brn_notes')).toMatchObject({
    kind: 'refused',
    retryable: true,
    retryAfterMs: 7_000,
  });
});

test('a create Cloud refuses outright is a failed creation, and a refused read is not', async () => {
  const cloud = answering('BAD_REQUEST');
  expect(await cloud.createBrain(CREATE)).toMatchObject({
    kind: 'refused',
    code: 'brain-create-failed',
    retryable: false,
  });
  expect(await cloud.brain('brn_notes')).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    retryable: false,
  });
});

test('a workspace that no longer lists you asks for a workspace, and a missing brain asks for a Cloud brain', async () => {
  const notFound = (data: unknown) =>
    folderSyncCloud({
      origin: 'https://cloud.example',
      token: 'synthetic-token',
      signInCode: 'cloud-cli-sign-in-required',
      fetch: async () =>
        Response.json({ code: 'NOT_FOUND', message: 'Not found', data }, { status: 404 }),
    });
  expect(await notFound({ resource: 'workspace' }).createBrain(CREATE)).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
    retryable: false,
  });
  expect(await notFound({ resource: 'workspace' }).previewAlias('ws1', 'Notes')).toMatchObject({
    kind: 'refused',
    code: 'workspace-required',
  });
  expect(await notFound({ resource: 'brain' }).brain('op1')).toMatchObject({
    kind: 'refused',
    code: 'cloud-brain-required',
  });
});

test('a create Cloud timed out may have run, so its key is kept for the retry', async () => {
  expect(await answering('GATEWAY_TIMEOUT').createBrain(CREATE)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    sent: 'unknown',
    retryable: true,
  });
});

test('a create answered 503 under a code this build does not know may have run, so its key is kept for the retry, while a read so answered applied nothing', async () => {
  const cloud = folderSyncCloud({
    origin: 'https://cloud.example',
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async () =>
      Response.json(
        { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' },
        { status: 503 },
      ),
  });
  expect(await cloud.createBrain(CREATE)).toMatchObject({
    kind: 'refused',
    code: 'cloud-unavailable',
    sent: 'unknown',
  });
  expect(await cloud.brain('b1')).toMatchObject({ kind: 'refused', sent: 'not-applied' });
});

test('an answer this build cannot read is a fault of its own, not a Cloud outage', async () => {
  const cloud = folderSyncCloud({
    origin: 'https://cloud.example',
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async () =>
      new Response(JSON.stringify({ items: [{ id: 'ws1', alias: 'acme', name: 'Acme' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  await expect(cloud.workspaces()).rejects.toThrow(TypeError);
});

function workspaceItem(
  workspaceId: string,
  granted: readonly WorkspacePermission[],
  alias: string = workspaceId,
  limits: { readonly brainCount?: { readonly used: number; readonly maximum: number } } = {},
) {
  return {
    id: workspaceId,
    alias,
    name: workspaceId,
    kind: 'team',
    capabilities: workspaceCapabilities(
      workspaceCapabilityInputs({
        permissions: { membership: 'applied', granted: new Set(granted) },
        limits,
      }),
    ).capabilities,
  };
}

test('the Guest workspace alias comes from the brain even without directory access', async () => {
  const reads: string[] = [];
  const cloud = folderSyncCloud({
    origin: 'https://cloud.example',
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async (input) => {
      reads.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
      return Response.json({
        ...brainRead('ready'),
        workspaceStanding: 'guest',
        workspaceAlias: 'target-slug',
      });
    },
  });
  expect(await cloud.brain('brn_notes')).toMatchObject({
    kind: 'answered',
    value: { workspaceAlias: 'target-slug' },
  });
  expect(reads).toEqual(['/v1/brains/brn_notes']);
});

test('a workspace can hold a new brain only when Cloud lets this account create brains in it, and one that is only full says so', async () => {
  const full = { brainCount: { used: 1, maximum: 1 } };
  const cloud = folderSyncCloud({
    origin: 'https://cloud.example',
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async () =>
      Response.json({
        items: [
          workspaceItem('ws-maker', ['can_create_brains']),
          workspaceItem('ws-editor', ['can_update']),
          workspaceItem('ws-full', ['can_create_brains'], 'ws-full', full),
          workspaceItem('ws-full-editor', ['can_update'], 'ws-full-editor', full),
        ],
      }),
  });
  expect(await cloud.workspaces()).toMatchObject({
    kind: 'answered',
    value: [
      { id: 'ws-maker', canCreateBrains: true, atBrainLimit: false },
      { id: 'ws-editor', canCreateBrains: false, atBrainLimit: false },
      { id: 'ws-full', canCreateBrains: false, atBrainLimit: true },
      { id: 'ws-full-editor', canCreateBrains: false, atBrainLimit: false },
    ],
  });
});

function brainRead(status: string) {
  return {
    kind: 'cloud',
    id: 'brn_notes',
    brainId: 'brn_notes',
    workspaceId: 'ws1',
    workspaceAlias: 'acme',
    workspaceName: 'Acme',
    workspaceStanding: 'member',
    name: 'Notes',
    alias: status === 'failed' ? 'brn_notes' : 'notes',
    description: '',
    status,
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:00.000Z',
    ...brainCapabilities(
      status === 'ready'
        ? { kind: 'role', standing: 'member' as const, role: 'owner', workspaceReadOnly: false }
        : { kind: status === 'failed' ? 'creation_failed' : 'setting_up' },
    ),
  };
}

test.each([
  ['pending', 'pending'],
  ['ready', 'ready'],
  ['suspended', 'suspended'],
  ['reopening', 'pending'],
  ['provisioning', 'pending'],
  ['failed', 'failed'],
] as const)('one read of a new brain Cloud answers as %s finds it %s', async (answered, status) => {
  const reads: string[] = [];
  const cloud = folderSyncCloud({
    origin: 'https://cloud.example',
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async (request) => {
      reads.push(new URL(request instanceof Request ? request.url : String(request)).pathname);
      return Response.json(brainRead(answered));
    },
  });
  expect(await cloud.brain('brn_notes')).toMatchObject({
    kind: 'answered',
    value: { id: 'brn_notes', status },
  });
  expect(reads).toEqual(['/v1/brains/brn_notes']);
});

test('a brain being set up has its address, page and audience before Cloud gives out links to it', async () => {
  const cloud = folderSyncCloud({
    origin: 'https://cloud.example',
    token: 'synthetic-token',
    signInCode: 'cloud-cli-sign-in-required',
    fetch: async () =>
      Response.json({ ...brainRead('pending'), audience: 'team', origin: null, url: null }),
  });
  const brain = {
    id: 'brn_notes',
    status: 'pending',
    audience: 'team',
    url: 'https://cloud.example/acme/notes/',
    projectUrl: 'https://cloud.example/brains/brn_notes',
  };
  expect(await cloud.createBrain(CREATE)).toMatchObject({
    kind: 'answered',
    value: { brainId: 'brn_notes', settingUp: brain },
  });
  expect(await cloud.brain('brn_notes')).toMatchObject({ kind: 'answered', value: brain });
});

test.for([
  { audience: 'restricted', read: 'restricted' },
  { audience: 'organization', read: null },
])(
  'a brain whose audience Cloud answers as $audience reads as $read',
  async ({ audience, read }) => {
    const cloud = folderSyncCloud({
      origin: 'https://cloud.example',
      token: 'synthetic-token',
      signInCode: 'cloud-cli-sign-in-required',
      fetch: async () =>
        Response.json({
          brainId: 'b1',
          workspaceId: 'ws1',
          workspaceAlias: 'acme',
          workspaceName: 'Acme',
          workspaceStanding: 'member',
          name: 'Notes',
          alias: 'notes',
          description: '',
          kind: 'cloud',
          audience,
        }),
    });
    expect(await cloud.brain('b1')).toMatchObject({ kind: 'answered', value: { audience: read } });
  },
);
