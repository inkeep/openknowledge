import {
  type WorkspaceCapabilityFacts,
  type WorkspacePermission,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, it } from 'vitest';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import {
  type CatalogWorkspace,
  catalogWorkspace,
  homeWorkspace,
  orderByRecent,
} from './cloud-brain-catalog';

function answered(
  granted: readonly WorkspacePermission[],
  facts: Partial<WorkspaceCapabilityFacts> = {},
  createsBrains = true,
) {
  return {
    capabilities: workspaceCapabilities(
      workspaceCapabilityInputs({
        ...facts,
        permissions: {
          membership: 'applied',
          granted: new Set(createsBrains ? [...granted, 'can_create_brains'] : granted),
        },
      }),
    ).capabilities,
  };
}

describe('homeWorkspace', () => {
  const workspace = (
    workspaceId: string,
    isOwner: boolean,
    lastOpenedAt: string | null = null,
  ): CatalogWorkspace => ({
    workspaceId,
    name: workspaceId,
    alias: workspaceId,
    kind: 'team',
    canCreateBrains: isOwner,
    atBrainLimit: false,
    canInviteMembers: true,
    canManageMembers: isOwner,
    canManageBilling: isOwner,
    canDelete: isOwner,
    plan: TEAMS_PRO_PLAN,
    billing: null,
    lastOpenedAt,
  });

  it('shows the workspace the person used most recently, even one they do not own', () => {
    const workspaces = [
      workspace('own', true, new Date(10).toISOString()),
      workspace('joined', false, new Date(20).toISOString()),
    ];
    expect(homeWorkspace(workspaces)?.workspaceId).toBe('joined');
  });

  it('shows the first workspace the person owns when none has been used', () => {
    expect(homeWorkspace([workspace('joined', false), workspace('own', true)])?.workspaceId).toBe(
      'own',
    );
  });

  it('prefers the requested workspace, such as one just created', () => {
    const workspaces = [workspace('own', true, new Date(30).toISOString()), workspace('new', true)];
    expect(homeWorkspace(workspaces, 'new')?.workspaceId).toBe('new');
    expect(homeWorkspace(workspaces, 'missing')?.workspaceId).toBe('own');
  });

  it('falls back to the first workspace, or none', () => {
    expect(homeWorkspace([workspace('a', false), workspace('b', false)])?.workspaceId).toBe('a');
    expect(homeWorkspace([])).toBeUndefined();
  });
});

describe('orderByRecent', () => {
  it('puts opened entries first, newest first, then the rest A to Z', () => {
    const ordered = orderByRecent([
      { name: 'zeta', lastOpenedAt: null },
      { name: 'old', lastOpenedAt: new Date(10).toISOString() },
      { name: 'Alpha', lastOpenedAt: null },
      { name: 'new', lastOpenedAt: new Date(30).toISOString() },
      { name: 'beta', lastOpenedAt: null },
    ]);
    expect(ordered.map((item) => item.name)).toEqual(['new', 'old', 'Alpha', 'beta', 'zeta']);
  });
});

describe('catalogWorkspace', () => {
  const listed = (role: string, access: ReturnType<typeof answered>) =>
    catalogWorkspace({
      id: 'o1',
      name: 'Acme',
      alias: 'acme',
      role,
      kind: 'team',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      plan: TEAMS_PRO_PLAN,
      billing: null,
      ...access,
    } as Parameters<typeof catalogWorkspace>[0]);

  it.each<[string, readonly WorkspacePermission[], boolean, readonly boolean[]]>([
    ['owner', [], false, [false, false, false, false, false]],
    ['none', [], true, [true, false, false, false, false]],
    [
      'admin,owner',
      ['can_invite_members', 'can_manage_members', 'can_update'],
      true,
      [true, true, true, false, false],
    ],
    ['member', ['can_update', 'can_delete'], true, [true, false, false, false, true]],
    ['member', ['can_manage_billing'], true, [true, false, false, true, false]],
  ])(
    'whatever the role %j says, a person granted %j who creates brains (%s) can create, invite, manage people, billing and delete: %j',
    (role, granted, createsBrains, expected) => {
      const workspace = listed(role, answered(granted, {}, createsBrains));
      expect([
        workspace.canCreateBrains,
        workspace.canInviteMembers,
        workspace.canManageMembers,
        workspace.canManageBilling,
        workspace.canDelete,
      ]).toEqual(expected);
    },
  );

  const atLimit = { limits: { brainCount: { used: 1, maximum: 1 } } };

  it.each<[string, Partial<WorkspaceCapabilityFacts>, boolean, boolean, boolean]>([
    ['below its limit', {}, true, true, false],
    ['at its limit', atLimit, true, false, true],
    ['at its limit and read-only', { ...atLimit, workspaceReadOnly: true }, true, false, false],
    ['at its limit for someone who creates no brains', atLimit, false, false, false],
  ])(
    "a workspace %s is marked at its limit only when its plan's brain limit is the one obstacle",
    (_case, facts, createsBrains, canCreateBrains, atBrainLimit) => {
      expect(listed('member', answered([], facts, createsBrains))).toMatchObject({
        canCreateBrains,
        atBrainLimit,
      });
    },
  );
});
