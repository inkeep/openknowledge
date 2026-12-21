import { describe, expect, test } from 'vitest';
import { brainRoleCapabilities, effectiveBrainAccess } from './effective-brain-access.ts';

const OWNER = {
  canView: true,
  canEdit: true,
  canComment: true,
  canShare: true,
  canManageExistingAccess: true,
  canPurgeTrash: true,
  canChangeSettings: true,
  canRename: true,
  canManageOwners: true,
  canDelete: true,
};
const EDITOR = { ...OWNER, canManageOwners: false, canDelete: false };
const VIEWER = {
  canView: true,
  canEdit: false,
  canComment: false,
  canShare: false,
  canManageExistingAccess: false,
  canPurgeTrash: false,
  canChangeSettings: false,
  canRename: false,
  canManageOwners: false,
  canDelete: false,
};

describe('one person’s effective access to a brain', () => {
  test('a guest owner cannot receive a view grant from the role helper', () => {
    expect(() => brainRoleCapabilities('owner', 'guest')).toThrow(
      'This role cannot open the brain',
    );
  });
  test.each([
    { named: 'owner', audience: 'team', role: 'owner', source: 'named', capabilities: OWNER },
    { named: 'editor', audience: 'team', role: 'editor', source: 'team', capabilities: EDITOR },
    { named: 'viewer', audience: 'team', role: 'editor', source: 'team', capabilities: EDITOR },
    { named: undefined, audience: 'team', role: 'editor', source: 'team', capabilities: EDITOR },
    {
      named: 'owner',
      audience: 'restricted',
      role: 'owner',
      source: 'named',
      capabilities: OWNER,
    },
    {
      named: 'editor',
      audience: 'restricted',
      role: 'editor',
      source: 'named',
      capabilities: EDITOR,
    },
    {
      named: 'viewer',
      audience: 'restricted',
      role: 'viewer',
      source: 'named',
      capabilities: VIEWER,
    },
  ] as const)(
    'a full member named $named on a $audience brain is $role, from $source',
    ({ named, audience, role, source, capabilities }) => {
      expect(
        effectiveBrainAccess({ named, audience, standing: 'member', workspaceReadOnly: false }),
      ).toEqual({ kind: 'role', role, source, capabilities });
    },
  );

  test('a full member with no named role on a Restricted brain has no access', () => {
    expect(
      effectiveBrainAccess({
        named: undefined,
        audience: 'restricted',
        standing: 'member',
        workspaceReadOnly: false,
      }),
    ).toEqual({ kind: 'none' });
  });

  test.each(['owner', 'editor', 'viewer', undefined] as const)(
    'someone with no standing in the workspace has no access, even named %s',
    (named) => {
      for (const audience of ['team', 'restricted'] as const)
        expect(
          effectiveBrainAccess({ named, audience, standing: 'none', workspaceReadOnly: false }),
        ).toEqual({ kind: 'none' });
    },
  );

  test.each([
    {
      named: 'owner',
      audience: 'restricted',
      role: 'owner',
      source: 'named',
      capabilities: {
        ...VIEWER,
        canManageExistingAccess: true,
        canRename: true,
        canManageOwners: true,
        canDelete: true,
      },
    },
    {
      named: 'editor',
      audience: 'team',
      role: 'editor',
      source: 'team',
      capabilities: { ...VIEWER, canManageExistingAccess: true, canRename: true },
    },
    {
      named: undefined,
      audience: 'team',
      role: 'editor',
      source: 'team',
      capabilities: { ...VIEWER, canManageExistingAccess: true, canRename: true },
    },
    {
      named: 'editor',
      audience: 'restricted',
      role: 'editor',
      source: 'named',
      capabilities: { ...VIEWER, canManageExistingAccess: true, canRename: true },
    },
    {
      named: 'viewer',
      audience: 'restricted',
      role: 'viewer',
      source: 'named',
      capabilities: VIEWER,
    },
  ] as const)(
    'a read-only workspace keeps a full member named $named on a $audience brain $role, with only viewing, renaming, managing owners and deleting left',
    ({ named, audience, role, source, capabilities }) => {
      expect(
        effectiveBrainAccess({ named, audience, standing: 'member', workspaceReadOnly: true }),
      ).toEqual({
        kind: 'role',
        role,
        source,
        capabilities,
      });
    },
  );

  test('a read-only workspace grants nothing to someone the brain does not admit', () => {
    expect(
      effectiveBrainAccess({
        named: undefined,
        audience: 'restricted',
        standing: 'member',
        workspaceReadOnly: true,
      }),
    ).toEqual({ kind: 'none' });
  });
});
