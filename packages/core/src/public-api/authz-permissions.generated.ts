export const AUTHZ_PERMISSIONS = {
  brain: {
    comment: 'can_comment',
    createDocuments: 'can_create_page',
    delete: 'can_delete',
    edit: 'can_edit',
    import: 'can_import',
    manageExistingAccess: 'can_manage_existing_access',
    manageOwners: 'can_manage_owners',
    purgeTrash: 'can_purge_trash',
    rename: 'can_rename',
    share: 'can_share',
    changeSettings: 'can_update_settings',
    upload: 'can_upload',
    view: 'can_view',
  },
  workspace: {
    createBrains: 'can_create_brains',
    delete: 'can_delete',
    discover: 'can_discover',
    inviteBrainGuests: 'can_invite_brain_guests',
    inviteMembers: 'can_invite_members',
    manageBilling: 'can_manage_billing',
    manageBrains: 'can_manage_brains',
    manageCompanyDomains: 'can_manage_company_domains',
    manageMembers: 'can_manage_members',
    manageWorkspaceGuests: 'can_manage_workspace_guests',
    removeOwners: 'can_remove_owners',
    update: 'can_update',
    viewAdmin: 'can_view_admin',
  },
  document: {
    comment: 'can_comment',
    delete: 'can_delete',
    edit: 'can_edit',
    share: 'can_share',
    view: 'can_view',
  },
} as const;

export const AUTHZ_PERMISSION_RELATIONS = {
  brain: [
    'can_comment',
    'can_create_page',
    'can_delete',
    'can_edit',
    'can_import',
    'can_manage_existing_access',
    'can_manage_owners',
    'can_purge_trash',
    'can_rename',
    'can_share',
    'can_update_settings',
    'can_upload',
    'can_view',
  ],
  workspace: [
    'can_create_brains',
    'can_delete',
    'can_discover',
    'can_invite_brain_guests',
    'can_invite_members',
    'can_manage_billing',
    'can_manage_brains',
    'can_manage_company_domains',
    'can_manage_members',
    'can_manage_workspace_guests',
    'can_remove_owners',
    'can_update',
    'can_view_admin',
  ],
  document: ['can_comment', 'can_delete', 'can_edit', 'can_share', 'can_view'],
} as const;

export const AUTHZ_PERMISSION_HOLDERS = {
  workspace: {
    can_create_brains: ['owner', 'admin', 'member'],
    can_delete: ['owner'],
    can_discover: ['owner', 'admin', 'member'],
    can_invite_brain_guests: ['owner', 'admin', 'member'],
    can_invite_members: ['owner', 'admin', 'member'],
    can_manage_billing: ['owner'],
    can_manage_brains: ['owner', 'admin'],
    can_manage_company_domains: ['owner', 'admin'],
    can_manage_members: ['owner', 'admin'],
    can_manage_workspace_guests: ['owner', 'admin'],
    can_remove_owners: ['owner'],
    can_update: ['owner', 'admin'],
    can_view_admin: ['owner', 'admin'],
  },
} as const;

export const AUTHZ_PERMISSION_CONDITIONAL_HOLDERS = {
  workspace: {},
} as const;

export const AUTHZ_PERMISSION_ROLES = {
  brain: {
    can_comment: { member: ['owner', 'editor'], guest: ['editor'] },
    can_create_page: { member: ['owner', 'editor'], guest: ['editor'] },
    can_delete: { member: ['owner'], guest: [] },
    can_edit: { member: ['owner', 'editor'], guest: ['editor'] },
    can_import: { member: ['owner', 'editor'], guest: ['editor'] },
    can_manage_existing_access: { member: ['owner', 'editor'], guest: [] },
    can_manage_owners: { member: ['owner'], guest: [] },
    can_purge_trash: { member: ['owner', 'editor'], guest: [] },
    can_rename: { member: ['owner', 'editor'], guest: [] },
    can_share: { member: ['owner', 'editor'], guest: [] },
    can_update_settings: { member: ['owner', 'editor'], guest: [] },
    can_upload: { member: ['owner', 'editor'], guest: ['editor'] },
    can_view: { member: ['owner', 'editor', 'viewer'], guest: ['editor', 'viewer'] },
  },
} as const;

export type AuthzObjectType = keyof typeof AUTHZ_PERMISSIONS;

export type AuthzPermissionAction<Type extends AuthzObjectType> =
  keyof (typeof AUTHZ_PERMISSIONS)[Type];

export type AuthzPermissionRelation<Type extends AuthzObjectType> =
  (typeof AUTHZ_PERMISSIONS)[Type][AuthzPermissionAction<Type>];
